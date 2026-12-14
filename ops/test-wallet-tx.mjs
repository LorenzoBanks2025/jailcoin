#!/usr/bin/env node
// Tests for engine/wallet-tx.mjs. No network, no real chain: a mock JSON-RPC and a mock faucet
// answer every call, and the vault is a throwaway file in a temp directory.
//
//   node ops/test-wallet-tx.mjs
//
// Covers: a balance read (native and JAIL), a dead node reported instead of thrown, a native send,
// a JAIL send with the ERC-20 transfer calldata, every refusal code, and the faucet mapping with
// and without a key. The key is the one the vault made, never a real one.

import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { balances, send, faucet, faucetChain, faucetStatus, formatUnits, toUnits } from "../engine/wallet-tx.mjs";
import { createVault, vaultStatus } from "../engine/wallets.mjs";
import { rpcUrl } from "../engine/rpc.mjs";

const PASSPHRASE = "test passphrase 1234";
const TOKEN = "0x1111111111111111111111111111111111111111";
const RECIPIENT = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const HASH = `0x${"ab".repeat(32)}`;

let pass = 0;
let fail = 0;
const ok = (name, cond, detail = "") => {
  cond ? pass++ : fail++;
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : ` — ${detail}`}`);
};
const eq = (name, got, want) => ok(name, String(got) === String(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

// Run a call and return either its value or the code it refused with.
async function attempt(fn) {
  try {
    return { value: await fn() };
  } catch (err) {
    return { code: err.code || "no_code", message: err.message };
  }
}

// --- mock JSON-RPC ------------------------------------------------------------
function mockRpc() {
  const seen = { calls: [], raw: [] };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      let msg = {};
      try {
        msg = JSON.parse(body);
      } catch {
        res.writeHead(400).end("{}");
        return;
      }
      seen.calls.push({ method: msg.method, params: msg.params });
      const result = (() => {
        switch (msg.method) {
          case "eth_chainId":
            return "0x13882"; // 80002, Amoy
          case "eth_getBalance":
            return "0xde0b6b3a7640000"; // 1.0
          case "eth_call":
            return `0x${(2n * 10n ** 18n).toString(16).padStart(64, "0")}`; // 2.0 JAIL
          case "eth_getTransactionCount":
            return "0x0";
          case "eth_estimateGas":
            return "0x5208";
          case "eth_gasPrice":
          case "eth_maxPriorityFeePerGas":
            return "0x3b9aca00";
          case "eth_getBlockByNumber":
            return {
              number: "0x1",
              hash: `0x${"11".repeat(32)}`,
              parentHash: `0x${"22".repeat(32)}`,
              gasLimit: "0x1c9c380",
              baseFeePerGas: "0x3b9aca00",
              timestamp: "0x66000000",
            };
          case "eth_sendRawTransaction":
            seen.raw.push(msg.params[0]);
            return HASH;
          // Solana, so the account-method read can be proven without a real node.
          case "getBalance":
            return { context: { slot: 1 }, value: 2_000_000_000 }; // 2 SOL
          case "getTokenAccountsByOwner":
            return { context: { slot: 1 }, value: [] };
          case "getLatestBlockhash":
            return { context: { slot: 1 }, value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 } };
          case "getVersion":
            return { "solana-core": "1.18.0" };
          default:
            return null;
        }
      })();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? 1, result }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, seen }));
  });
}

const listenRpc = mockRpc();

// --- vault ---------------------------------------------------------------------
const DIR = mkdtempSync(path.join(tmpdir(), "jailcoin-wallettx-"));
const saved = { ...process.env };
const setEnv = (vars) => {
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
};

const main = async () => {
  setEnv({
    WALLET_VAULT: path.join(DIR, "wallets.vault.json"),
    WALLET_PASSPHRASE: PASSPHRASE,
    DATA_DIR: DIR,
  });
  await createVault();
  const wallets = vaultStatus().wallets;
  const deployer = wallets.find((w) => w.role === "deployer").address;
  const minter = wallets.find((w) => w.role === "minter-polygon").address;

  const { server, port, seen } = await listenRpc;
  const rpc = `http://127.0.0.1:${port}`;
  setEnv({
    RPC_URL_AMOY: rpc,
    RPC_URL_BASE_SEPOLIA: rpc,
    TOKEN_ADDRESS_POLYGON: TOKEN,
    TOKEN_ADDRESS_BASE: TOKEN,
    TATUM_API_KEY: undefined,
    RPC_URL_SOLANA_DEVNET: rpc,
    WALLET_MAINNET_SEND: undefined,
    WALLET_SEND_CAP: undefined,
    FAUCET_API_KEY: undefined,
    FAUCET_URL: undefined,
  });

  // --- units -------------------------------------------------------------------
  eq("1.5 ether in units", toUnits("1.5", 18).toString(), "1500000000000000000");
  eq("units back to 1.5", formatUnits(1500000000000000000n, 18), "1.5");
  eq("a whole number has no dot", formatUnits(3n * 10n ** 18n, 18), "3");
  ok("a bad amount is refused", (await attempt(() => toUnits("abc", 18))).code === "bad_amount");
  ok("zero is refused", (await attempt(() => toUnits("0", 18))).code === "bad_amount");
  ok("too many decimals is refused", (await attempt(() => toUnits("1.0000000000000000001", 18))).code === "bad_amount");

  // --- balances ----------------------------------------------------------------
  const bal = await balances();
  eq("seven wallets are listed", bal.balances.length, 7);
  const row = bal.balances.find((b) => b.role === "deployer" && b.chain === "amoy");
  ok("the deployer is on the testnet name", !!row, JSON.stringify(bal.balances.map((b) => b.chain)));
  eq("the deployer address is the vault address", row.address, deployer);
  eq("the native balance is read", row.native.amount, "1");
  eq("the JAIL balance is read", row.token.amount, "2");
  eq("the token address is reported", row.token.address, TOKEN);
  eq("a good read is ok", row.state, "ok");
  // Solana reads through web3.js against whatever node rpc.mjs picks. The free Tatum plan refuses
  // getBalance, so the default is the public devnet node; here it is the mock.
  const solRow = bal.balances.find((b) => b.role === "solana-deployer");
  eq("the Solana balance is read through web3.js", solRow.state, "ok");
  eq("the Solana gas balance is in SOL", solRow.native.symbol, "SOL");
  eq("2_000_000_000 lamports is 2 SOL", solRow.native.amount, "2");
  ok("the cap is reported", bal.cap === 1000, String(bal.cap));

  // With no node named, Solana answers from the public node: Tatum's free plan gates getBalance.
  setEnv({ RPC_URL_SOLANA_DEVNET: undefined });
  ok(
    "solana falls back to the public devnet node",
    /devnet\.solana\.com/.test(rpcUrl("solanaDevnet") || ""),
    String(rpcUrl("solanaDevnet"))
  );
  setEnv({ RPC_URL_SOLANA_DEVNET: rpc });

  // A dead node is a row, not an exception.
  setEnv({ RPC_URL_AMOY: "http://127.0.0.1:1" });
  const dead = await balances();
  const deadRow = dead.balances.find((b) => b.role === "deployer" && b.chain === "amoy");
  ok("a dead node is reported on the row", /^error: /.test(deadRow.state), deadRow.state);
  setEnv({ RPC_URL_AMOY: rpc });

  // --- sends -------------------------------------------------------------------
  const nativeSend = await attempt(() => send({ from: "deployer", chain: "amoy", to: RECIPIENT, amount: "0.1", confirmSend: "send" }));
  ok("a native send goes out", nativeSend.value?.ok === true, JSON.stringify(nativeSend));
  eq("the send returns the tx hash", nativeSend.value?.tx, HASH);
  ok("the explorer link holds the hash", String(nativeSend.value?.explorer).includes(HASH.slice(2, 12)));
  eq("the send names the testnet", nativeSend.value?.net, "testnet");
  eq("the raw tx carries the recipient", seen.raw.at(-1).includes(RECIPIENT.slice(2).toLowerCase()), true);

  const jailSend = await attempt(() => send({ from: "deployer", chain: "amoy", to: RECIPIENT, amount: "2", token: "jail", confirmSend: "send" }));
  const jailRaw = seen.raw.at(-1) || "";
  ok("a JAIL send goes out", jailSend.value?.ok === true, JSON.stringify(jailSend));
  ok("the JAIL send targets the token contract", jailRaw.includes(TOKEN.slice(2)), jailRaw.slice(0, 80));
  ok("the JAIL send carries transfer(address,uint256)", jailRaw.includes("a9059cbb"), jailRaw.slice(0, 80));
  ok("the JAIL amount is 2e18", jailRaw.includes((2n * 10n ** 18n).toString(16).padStart(64, "0")), jailRaw.slice(0, 80));

  // --- refusals ----------------------------------------------------------------
  const refusal = async (vars, args) => {
    setEnv(vars);
    const r = await attempt(() => send({ from: "deployer", chain: "amoy", to: RECIPIENT, amount: "0.1", confirmSend: "send", ...args }));
    setEnv({ WALLET_SEND_CAP: undefined, WALLET_MAINNET_SEND: undefined, TOKEN_ADDRESS_POLYGON: TOKEN, RPC_URL_AMOY: rpc });
    return r.code;
  };
  setEnv({ RPC_URL_AMOY: rpc, TOKEN_ADDRESS_POLYGON: TOKEN });
  eq("no confirm word is refused", (await attempt(() => send({ from: "deployer", chain: "amoy", to: RECIPIENT, amount: "1" }))).code, "confirm_required");
  eq("an unknown role is refused", (await attempt(() => send({ from: "nobody", chain: "amoy", to: RECIPIENT, amount: "1", confirmSend: "send" }))).code, "bad_role");
  eq("an unknown token is refused", (await attempt(() => send({ from: "deployer", chain: "amoy", to: RECIPIENT, amount: "1", token: "gold", confirmSend: "send" }))).code, "bad_token");
  eq("a role on the wrong chain is refused", (await attempt(() => send({ from: "minter-polygon", chain: "baseSepolia", to: RECIPIENT, amount: "1", confirmSend: "send" }))).code, "wrong_chain");
  eq("a mainnet send is off by default", await refusal({ WALLET_MAINNET_SEND: undefined }, { chain: "polygon", net: "mainnet" }), "mainnet_disabled");
  eq(
    "a treasury send on mainnet is never allowed",
    await refusal({ WALLET_MAINNET_SEND: "1" }, { from: "treasury-polygon", chain: "polygon", net: "mainnet" }),
    "mainnet_treasury"
  );
  eq("over the cap is refused", await refusal({ WALLET_SEND_CAP: "1" }, { amount: "2" }), "over_cap");
  eq("a bad recipient is refused", (await attempt(() => send({ from: "deployer", chain: "amoy", to: "0x1234", amount: "1", confirmSend: "send" }))).code, "bad_address");
  eq("a bad amount is refused", (await attempt(() => send({ from: "deployer", chain: "amoy", to: RECIPIENT, amount: "-1", confirmSend: "send" }))).code, "bad_amount");
  eq("JAIL without a token address is refused", await refusal({ TOKEN_ADDRESS_POLYGON: undefined }, { token: "jail" }), "no_token");
  eq(
    "no node is refused",
    await refusal({ RPC_URL_AMOY: undefined, TATUM_API_KEY: undefined }, {}),
    "no_rpc"
  );

  setEnv({ WALLET_PASSPHRASE: undefined });
  eq(
    "a locked vault cannot sign",
    (await attempt(() => send({ from: "deployer", chain: "amoy", to: RECIPIENT, amount: "1", confirmSend: "send" }))).code,
    "vault_locked"
  );
  setEnv({ WALLET_PASSPHRASE: PASSPHRASE, RPC_URL_AMOY: rpc });

  // --- faucet ------------------------------------------------------------------
  eq("polygon maps to the amoy faucet", faucetChain("polygon"), "amoy");
  eq("base maps to the base sepolia faucet", faucetChain("base"), "base");
  eq("solana maps to the solana faucet", faucetChain("solana"), "solana");
  eq("an unknown chain has no faucet", faucetChain("sui"), null);

  const off = faucetStatus();
  eq("the faucet is off without a key", off.enabled, false);
  eq("three manual links are offered", off.chains.length, 3);
  ok("every manual link is https", off.chains.every((c) => c.manual_url.startsWith("https://")));

  const noKey = await faucet({ chain: "polygon", address: deployer });
  eq("a drip without a key says so", noKey.code, "faucet_disabled");

  eq("the faucet is on with a key", ((setEnv({ FAUCET_API_KEY: "faucet_test_key_1234" }), faucetStatus().enabled)), true);

  // A mock faucet: one route answers 200, one answers 500 with the key in the body.
  const faucetServer = createServer((req, res) => {
    if (req.url.endsWith("/base")) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end('{"message":"boom for faucet_test_key_1234"}');
      return;
    }
    if (req.url.endsWith("/solana")) {
      // What the real gateway answers for a wrong or expired key: nginx HTML, not JSON.
      res.writeHead(401, { "content-type": "text/html" });
      res.end("<html><head><title>401 Authorization Required</title></head></html>");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ url: "https://amoy.polygonscan.com/tx/0xfeed" }));
  });
  const faucetPort = await new Promise((resolve) =>
    faucetServer.listen(0, "127.0.0.1", () => resolve(faucetServer.address().port))
  );
  setEnv({ FAUCET_URL: `http://127.0.0.1:${faucetPort}` });

  const drip = await faucet({ chain: "polygon", address: deployer });
  ok("a drip returns the explorer link", drip.ok === true && drip.url.includes("0xfeed"), JSON.stringify(drip));
  eq("the drip names the faucet chain", drip.chain, "amoy");
  const byRole = await faucet({ chain: "amoy", role: "minter-polygon" });
  eq("a role resolves to its address", byRole.address, minter);

  const failed = await faucet({ chain: "base", address: deployer });
  eq("a provider error is a code, not a throw", failed.code, "faucet_failed");
  ok("the key is scrubbed from the message", !failed.message.includes("faucet_test_key_1234") && failed.message.includes("***"), failed.message);
  eq("a 500 says so in words", failed.reason, "the faucet answered HTTP 500");
  eq("the provider status is kept", failed.status, 500);

  const refused = await faucet({ chain: "solana", address: "LgoDewjmgbGwPE3RgUMf4LA7q5AFZm3j54XkNXTqo8R" });
  eq("a refused key is named as the cause", refused.reason, "the faucet refused the key: check FAUCET_API_KEY");
  eq("a refused key keeps its status", refused.status, 401);
  ok("the html body is not the reason", !refused.reason.includes("<html>"), refused.reason);

  const badAddr = await faucet({ chain: "polygon", address: "0x12" });
  eq("a bad faucet address is refused", badAddr.code, "bad_address");

  faucetServer.close();
  server.close();
  rmSync(DIR, { recursive: true, force: true });
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
};

main()
  .then(() => {
    console.log(`pass ${pass}  fail ${fail}`);
    process.exit(fail ? 1 : 0);
  })
  .catch((err) => {
    console.log(`FAIL  the test run itself threw: ${err.stack || err}`);
    process.exit(1);
  });
