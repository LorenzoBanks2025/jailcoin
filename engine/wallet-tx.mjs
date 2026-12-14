// Money in, money out: read a wallet balance, send from a wallet, and drip test gas.
//
// The vault (engine/wallets.mjs) owns the keys. This file owns the two things a person does with
// them: see the balance, and move a coin. Nothing here prints a key, and nothing here throws for a
// state the caller can show: a dead node is a row with a reason, not a crash.
//
// Two rules keep a hot wallet from becoming a hot loss:
//   1. Polygon, Base and Solana are MAINNET names. A mainnet send is refused unless
//      WALLET_MAINNET_SEND=1, and a treasury role may never send on mainnet: on mainnet the
//      treasury is a Safe, so no treasury key belongs on this server.
//   2. A per-send cap in whole coins, WALLET_SEND_CAP, default 1000.
//
// A chain name may be a family name (polygon, base, solana) or a testnet name (amoy, baseSepolia,
// solanaDevnet). A family name means the testnet unless the caller says net: "mainnet", which is
// the order the rest of the repo uses.

import { createRequire } from "node:module";
import { ROLES, keyFor, vaultStatus } from "./wallets.mjs";
import { jsonRpc, rpcUrl, httpOptions } from "./rpc.mjs";

const env = (k) => String(process.env[k] || "").trim();

const MAINNET = new Set(["polygon", "base", "solana"]);
const TESTNET_FOR = { polygon: "amoy", base: "baseSepolia", solana: "solanaDevnet" };
const FAMILY_OF = {
  polygon: "polygon",
  amoy: "polygon",
  base: "base",
  baseSepolia: "base",
  solana: "solana",
  solanaDevnet: "solana",
};
const CHAIN_ID = { polygon: 137, amoy: 80002, base: 8453, baseSepolia: 84532 };
const GAS = { polygon: "POL", amoy: "POL", base: "ETH", baseSepolia: "ETH", solana: "SOL", solanaDevnet: "SOL" };
const EXPLORER = {
  polygon: "https://polygonscan.com/tx/",
  amoy: "https://amoy.polygonscan.com/tx/",
  base: "https://basescan.org/tx/",
  baseSepolia: "https://sepolia.basescan.org/tx/",
  solana: "https://solana.fm/tx/",
  solanaDevnet: "https://solana.fm/tx/",
};
// The repo names a token by chain family, so a testnet deploy shares the mainnet name.
const TOKEN_ENV = {
  polygon: "TOKEN_ADDRESS_POLYGON",
  amoy: "TOKEN_ADDRESS_POLYGON",
  base: "TOKEN_ADDRESS_BASE",
  baseSepolia: "TOKEN_ADDRESS_BASE",
  solana: "SOLANA_MINT",
  solanaDevnet: "SOLANA_MINT",
};
const JAIL_DECIMALS = 18;
const SOLANA_DECIMALS = 9;

const fault = (code, message) => Object.assign(new Error(message), { code });

// Which chain family a role signs on. The deployer pays gas on both EVM chains.
const FAMILIES = {
  deployer: ["polygon", "base"],
  "minter-polygon": ["polygon"],
  "minter-base": ["base"],
  "treasury-polygon": ["polygon"],
  "treasury-base": ["base"],
  "solana-deployer": ["solana"],
};
const TREASURY_ROLES = new Set(["treasury-polygon", "treasury-base"]);

// polygon + testnet -> amoy. A testnet name is already final.
export function actualChain(chain, net = "testnet") {
  if (
    !MAINNET.has(chain) &&
    !Object.values(TESTNET_FOR).includes(chain) &&
    !Object.keys(FAMILY_OF).some((c) => c === chain)
  ) {
    throw fault("bad_chain", "chain must be polygon, base, solana, amoy, baseSepolia or solanaDevnet");
  }
  if (MAINNET.has(chain)) return net === "mainnet" ? chain : TESTNET_FOR[chain];
  return chain;
}

// --- units --------------------------------------------------------------------
// Whole coins in, raw units out, and back, without a float anywhere.
export function formatUnits(value, decimals) {
  const v = value < 0n ? -value : value;
  const base = 10n ** BigInt(decimals);
  const whole = v / base;
  const frac = v % base;
  const text = frac === 0n ? `${whole}` : `${whole}.${frac.toString().padStart(decimals, "0").replace(/0+$/, "")}`;
  return value < 0n ? `-${text}` : text;
}

export function toUnits(amount, decimals) {
  const text = String(amount ?? "").trim();
  if (!/^\d+(\.\d+)?$/.test(text)) throw fault("bad_amount", "amount must be a positive decimal, for example 1.5");
  const [whole, frac = ""] = text.split(".");
  if (frac.length > decimals) throw fault("bad_amount", `amount has more than ${decimals} decimal places`);
  const raw = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
  if (raw <= 0n) throw fault("bad_amount", "amount must be more than zero");
  return raw;
}

const cap = () => {
  const n = Number(env("WALLET_SEND_CAP") || 1000);
  return Number.isFinite(n) && n > 0 ? n : 1000;
};

// --- addresses ----------------------------------------------------------------
const isEvmAddress = (a) => /^0x[0-9a-fA-F]{40}$/.test(String(a || ""));
// A Solana public key is base58 of 32 bytes: 32-44 characters, and never 0, O, I or l.
const isSolAddress = (a) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(a || ""));
const padAddress = (a) => a.slice(2).toLowerCase().padStart(64, "0");

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function fromBase58(text) {
  let n = 0n;
  for (const ch of text) {
    const i = B58.indexOf(ch);
    if (i < 0) return null;
    n = n * 58n + BigInt(i);
  }
  const bytes = [];
  while (n > 0n) {
    bytes.unshift(Number(n % 256n));
    n /= 256n;
  }
  for (const ch of text) {
    if (ch !== "1") break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

// --- balances -----------------------------------------------------------------
// Every wallet, every chain it holds money on. The addresses come from the vault file, which lists
// them even while it is locked, so the panel shows balances before anyone unlocks a key.
function plan(net) {
  const rows = [];
  for (const role of ROLES) {
    for (const family of FAMILIES[role.role] || []) {
      rows.push({ role: role.role, label: role.label, family, chain: actualChain(family, net) });
    }
  }
  return rows;
}

async function evmBalance(chain, address) {
  const url = rpcUrl(chain);
  if (!url) return { state: "no_rpc", native: null, token: null };
  try {
    const nativeRaw = BigInt(await jsonRpc(url, "eth_getBalance", [address, "latest"]));
    let token = null;
    const tokenAddress = env(TOKEN_ENV[chain]);
    if (tokenAddress) {
      const hex = await jsonRpc(url, "eth_call", [{ to: tokenAddress, data: `0x70a08231${padAddress(address)}` }, "latest"]);
      const raw = BigInt(hex && hex !== "0x" ? hex : "0x0");
      token = { symbol: "JAIL", address: tokenAddress, amount: formatUnits(raw, JAIL_DECIMALS), raw: raw.toString() };
    }
    return {
      state: "ok",
      native: { symbol: GAS[chain], amount: formatUnits(nativeRaw, 18), raw: nativeRaw.toString() },
      token,
    };
  } catch (err) {
    return { state: `error: ${String(err.message || err).replace(/\s+/g, " ").slice(0, 160)}`, native: null, token: null };
  }
}

// web3.js is a root dependency. Solana reads go through it and not through `jsonRpc`, because the
// free Tatum plan answers getBalance with "paid plans only" and a public Solana node does not.
// The contracts copy is the fallback, for a checkout that has not run the root install.
function web3js() {
  const require = createRequire(import.meta.url);
  for (const id of ["@solana/web3.js", "../contracts/node_modules/@solana/web3.js"]) {
    try {
      return require(id);
    } catch {
      // try the next one
    }
  }
  return null;
}

async function solanaBalance(chain, address) {
  const url = rpcUrl(chain);
  if (!url) return { state: "no_rpc", native: null, token: null };
  const web3 = web3js();
  if (!web3) return { state: "error: @solana/web3.js is not installed", native: null, token: null };
  try {
    const connection = new web3.Connection(url, "confirmed");
    const owner = new web3.PublicKey(address);
    const raw = BigInt(await connection.getBalance(owner));
    let token = null;
    const mint = env(TOKEN_ENV[chain]);
    if (mint) {
      const accounts = await connection.getParsedTokenAccountsByOwner(owner, { mint: new web3.PublicKey(mint) });
      const sum = (accounts?.value || []).reduce(
        (a, x) => a + BigInt(x.account?.data?.parsed?.info?.tokenAmount?.amount ?? 0),
        0n
      );
      token = { symbol: "JAIL", address: mint, amount: formatUnits(sum, SOLANA_DECIMALS), raw: sum.toString() };
    }
    return {
      state: "ok",
      native: { symbol: GAS[chain], amount: formatUnits(raw, SOLANA_DECIMALS), raw: raw.toString() },
      token,
    };
  } catch (err) {
    return { state: `error: ${String(err.message || err).replace(/\s+/g, " ").slice(0, 160)}`, native: null, token: null };
  }
}

export async function balances({ net = "testnet" } = {}) {
  const status = vaultStatus();
  const byRole = new Map(status.wallets.map((w) => [w.role, w]));
  const rows = [];
  for (const item of plan(net)) {
    const wallet = byRole.get(item.role);
    if (!wallet) {
      rows.push({ ...item, net, address: null, state: "no_wallet", native: null, token: null });
      continue;
    }
    const read =
      item.family === "solana" ? await solanaBalance(item.chain, wallet.address) : await evmBalance(item.chain, wallet.address);
    rows.push({ role: item.role, label: item.label, chain: item.chain, family: item.family, net, address: wallet.address, ...read });
  }
  return { balances: rows, cap: cap(), mainnet_send: env("WALLET_MAINNET_SEND") === "1", net };
}

// --- send ---------------------------------------------------------------------
function chainDef(viem, chain) {
  return viem.defineChain({
    id: CHAIN_ID[chain],
    name: chain,
    nativeCurrency: { name: GAS[chain], symbol: GAS[chain], decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl(chain)] } },
  });
}

async function sendEvm({ role, chain, to, amount, token }) {
  // viem keeps the account helpers in a second entry point.
  const [viem, accounts] = await Promise.all([import("viem"), import("viem/accounts")]);
  const url = rpcUrl(chain);
  if (!url) throw fault("no_rpc", `no node for ${chain}: set RPC_URL_${chain.toUpperCase()} or TATUM_API_KEY`);

  const privateKey = await keyFor(role);
  if (!privateKey) throw fault("vault_locked", "the wallet vault is locked: set WALLET_PASSPHRASE, or generate the wallets first");

  const account = accounts.privateKeyToAccount(privateKey.startsWith("0x") ? privateKey : `0x${privateKey}`);
  const client = viem.createWalletClient({
    account,
    chain: chainDef(viem, chain),
    transport: viem.http(url, httpOptions(url)),
  });

  let tx;
  if (token === "native") {
    tx = await client.sendTransaction({ to, value: viem.parseEther(String(amount)) });
  } else {
    const tokenAddress = env(TOKEN_ENV[chain]);
    if (!tokenAddress) throw fault("no_token", `set ${TOKEN_ENV[chain]} before sending JAIL on ${chain}`);
    const units = toUnits(amount, JAIL_DECIMALS);
    const data = `0xa9059cbb${padAddress(to)}${units.toString(16).padStart(64, "0")}`;
    tx = await client.sendTransaction({ to: tokenAddress, data, value: 0n });
  }
  return { tx, address: account.address };
}

async function sendSolana({ role, chain, to, amount }) {
  const web3 = web3js();
  if (!web3) throw fault("solana_unsupported", "Solana needs @solana/web3.js: run npm ci in the project root");
  const url = rpcUrl(chain);
  if (!url) throw fault("no_rpc", `no node for ${chain}: set RPC_URL_SOLANA_DEVNET`);

  const secret = await keyFor(role);
  if (!secret) throw fault("vault_locked", "the wallet vault is locked: set WALLET_PASSPHRASE, or generate the wallets first");

  const bytes = fromBase58(secret);
  if (!bytes || bytes.length !== 64) throw fault("vault_locked", "the Solana key in the vault is not a 64-byte keypair");
  const from = web3.Keypair.fromSecretKey(bytes);

  const connection = new web3.Connection(url, "confirmed");
  const lamports = toUnits(amount, SOLANA_DECIMALS);
  const tx = new web3.Transaction().add(
    web3.SystemProgram.transfer({
      fromPubkey: from.publicKey,
      toPubkey: new web3.PublicKey(to),
      lamports: Number(lamports),
    })
  );
  const signature = await web3.sendAndConfirmTransaction(connection, tx, [from]);
  return { tx: signature, address: from.publicKey.toBase58() };
}

// Move coins out of one wallet. Every refusal is a code, so the API can answer with a sentence
// instead of a stack trace.
export async function send({ from, chain, to, amount, token = "native", net = "testnet", confirmSend } = {}) {
  if (String(confirmSend || "") !== "send") throw fault("confirm_required", "type send in the confirm box");

  if (!ROLES.some((r) => r.role === from)) throw fault("bad_role", `from must be one of ${ROLES.map((r) => r.role).join(", ")}`);
  if (!["native", "jail"].includes(token)) throw fault("bad_token", "token must be native or jail");

  const actual = actualChain(chain, net);
  const family = FAMILY_OF[actual];
  if (!(FAMILIES[from] || []).includes(family)) {
    throw fault("wrong_chain", `${from} signs on ${(FAMILIES[from] || []).join(" and ")}, not on ${actual}`);
  }

  const mainnet = MAINNET.has(actual);
  if (mainnet && env("WALLET_MAINNET_SEND") !== "1") {
    throw fault("mainnet_disabled", `${actual} is mainnet: set WALLET_MAINNET_SEND=1 only when you mean to spend real money`);
  }
  if (mainnet && TREASURY_ROLES.has(from)) {
    throw fault(
      "mainnet_treasury",
      `${from} may not send on mainnet: the mainnet treasury is a Safe, and no treasury key belongs on this server`
    );
  }

  const validTo = family === "solana" ? isSolAddress(to) : isEvmAddress(to);
  if (!validTo) throw fault("bad_address", `to is not a ${family === "solana" ? "Solana" : "0x"} address`);

  const decimals = family === "solana" ? SOLANA_DECIMALS : JAIL_DECIMALS;
  const raw = toUnits(amount, decimals);
  if (Number(formatUnits(raw, decimals)) > cap()) {
    throw fault("over_cap", `${formatUnits(raw, decimals)} is over the ${cap()} coin send cap (WALLET_SEND_CAP)`);
  }

  if (family === "solana" && token === "jail") {
    throw fault("solana_token_unsupported", "an SPL transfer is not built here yet: send native SOL, or pay JAIL on an EVM chain");
  }

  const sent =
    family === "solana"
      ? await sendSolana({ role: from, chain: actual, to, amount })
      : await sendEvm({ role: from, chain: actual, to, amount, token });

  return {
    ok: true,
    chain: actual,
    net: mainnet ? "mainnet" : "testnet",
    from,
    from_address: sent.address,
    to,
    amount: String(amount),
    token,
    tx: sent.tx,
    explorer: `${EXPLORER[actual]}${sent.tx}`,
  };
}

// --- faucets ------------------------------------------------------------------
// A public faucet page needs a human and a captcha, so a panel button cannot call one. Chainstack
// has a small API for the same job; with no key the panel shows the manual links instead.
const FAUCET = {
  polygon: "amoy",
  amoy: "amoy",
  base: "base",
  baseSepolia: "base",
  solana: "solana",
  solanaDevnet: "solana",
};

const MANUAL = [
  { chain: "amoy", label: "Polygon Amoy", manual_url: "https://faucet.polygon.technology" },
  { chain: "base", label: "Base Sepolia", manual_url: "https://www.alchemy.com/faucets/base-sepolia" },
  { chain: "solana", label: "Solana devnet", manual_url: "https://faucet.solana.com" },
];

export function faucetChain(chain) {
  return FAUCET[chain] || null;
}

export function faucetStatus() {
  return { enabled: Boolean(env("FAUCET_API_KEY")), provider: "chainstack", chains: MANUAL };
}

// The base URL is overridable so a test can answer without the real faucet. Nothing else uses it.
const faucetUrl = () => env("FAUCET_URL") || "https://api.chainstack.com/v1/faucet";

// One drip. The address may be a role name, which is nicer to use from the panel.
export async function faucet({ chain, address, role } = {}) {
  const key = env("FAUCET_API_KEY");
  if (!key) return { ok: false, code: "faucet_disabled", message: "set FAUCET_API_KEY to drip test gas from the panel" };

  const target = faucetChain(chain);
  if (!target) return { ok: false, code: "bad_chain", message: "a faucet exists for amoy, base Sepolia and Solana devnet" };

  let to = String(address || "").trim();
  if (!to && role) to = vaultStatus().wallets.find((w) => w.role === role)?.address || "";
  const solana = target === "solana";
  if (!(solana ? isSolAddress(to) : isEvmAddress(to))) {
    return { ok: false, code: "bad_address", message: `that is not a ${solana ? "Solana" : "0x"} address` };
  }

  try {
    const res = await fetch(`${faucetUrl()}/${target}`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ address: to }),
      signal: AbortSignal.timeout(15_000),
    });
    const text = (await res.text()).split(key).join("***");
    if (!res.ok) {
      // The body is often an HTML error page, so say in words what the status means. The raw
      // body stays in `message` for the log, with the key scrubbed.
      const reason =
        res.status === 401 || res.status === 403
          ? "the faucet refused the key: check FAUCET_API_KEY"
          : res.status === 429
            ? "the faucet limit for today is used up: try again later"
            : `the faucet answered HTTP ${res.status}`;
      return {
        ok: false,
        code: "faucet_failed",
        status: res.status,
        reason,
        message: text.replace(/\s+/g, " ").trim().slice(0, 200) || `HTTP ${res.status}`,
      };
    }
    let body = {};
    try {
      body = JSON.parse(text);
    } catch {}
    return { ok: true, chain: target, address: to, url: body.url || null };
  } catch (err) {
    const text = String(err.message || err);
    return {
      ok: false,
      code: "faucet_failed",
      reason:
        err?.name === "TimeoutError"
          ? "the faucet did not answer within 15 s"
          : "the faucet could not be reached from this server",
      message: text.split(key).join("***").replace(/\s+/g, " ").slice(0, 200),
    };
  }
}
