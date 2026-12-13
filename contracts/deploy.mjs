// Deploy JailCoin to one chain, then hand the roles to the addresses you name.
//
//   node contracts/deploy.mjs --chain polygon
//
// Chains: polygon (canonical), amoy, base, baseSepolia. Ethereum is not supported.
//
// Environment (never put these in a file in the repo):
//   RPC_URL            https RPC endpoint for the chain (optional: falls back to RPC_URL_<CHAIN>,
//                      then to the Tatum gateway when TATUM_API_KEY is set)
//   DEPLOYER_KEY       0x private key that pays for the deploy
//   MINTER_ADDRESS     gets MINTER_ROLE (the batcher hot wallet or a multisig)
//   PAUSER_ADDRESS     gets PAUSER_ROLE (default: deployer)
//   ADMIN_ADDRESS      keeps DEFAULT_ADMIN_ROLE (default: deployer)
//   NAME, SYMBOL       token name and symbol (default JailCoin / JAIL)
//   DAILY_MINT_CAP     whole coins per day (default 500)
//   CONFIRM_MAINNET    must be the word deploy before a polygon or base deploy will sign
//
// The deployer key is never printed. Nothing is signed until the chain and RPC are checked.

import { readFileSync } from "node:fs";
import path from "node:path";
import { createPublicClient, createWalletClient, http, formatEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base, baseSepolia, polygon, polygonAmoy } from "viem/chains";
import { rpcUrl, rpcSource, headers as rpcHeaders } from "../engine/rpc.mjs";

const ROOT = path.dirname(new URL(import.meta.url).pathname);
const CHAINS = { polygon, amoy: polygonAmoy, base, baseSepolia };
const EXPLORER = {
  polygon: "https://polygonscan.com/address/",
  amoy: "https://amoy.polygonscan.com/address/",
  base: "https://basescan.org/address/",
  baseSepolia: "https://sepolia.basescan.org/address/",
};
// The batcher names env vars after the chain, not the testnet: a testnet deploy still
// points RPC_URL_POLYGON or RPC_URL_BASE at the testnet RPC.
const ENV = { polygon: "POLYGON", amoy: "POLYGON", base: "BASE", baseSepolia: "BASE" };

const args = process.argv.slice(2);
const arg = (n, d) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : d;
};

const chainName = arg("chain");
if (!chainName || !CHAINS[chainName]) {
  console.error(`usage: node contracts/deploy.mjs --chain ${Object.keys(CHAINS).join("|")}`);
  process.exit(1);
}

const fail = (m) => {
  console.error(`cannot deploy: ${m}`);
  process.exit(1);
};

const RPC_URL = String(process.env.RPC_URL || "").trim() || rpcUrl(chainName);
const KEY = process.env.DEPLOYER_KEY;
if (!RPC_URL) {
  fail(`no node for ${chainName}: set RPC_URL or RPC_URL_${chainName.toUpperCase()}, or set TATUM_API_KEY`);
}
if (!KEY) fail("DEPLOYER_KEY is not set");

// A mainnet deploy spends real money and cannot be undone. A testnet must stay one word.
const MAINNET = new Set(["polygon", "base"]);
if (MAINNET.has(chainName) && process.env.CONFIRM_MAINNET !== "deploy") {
  fail(`refusing to deploy to ${chainName} mainnet: set CONFIRM_MAINNET=deploy (this spends real gas)`);
}

const chain = CHAINS[chainName];
let build;
try {
  build = JSON.parse(readFileSync(path.join(ROOT, "build", "JailCoin.json"), "utf8"));
} catch {
  fail("no build. Run `node contracts/compile.mjs` first.");
}

const account = privateKeyToAccount(KEY.startsWith("0x") ? KEY : `0x${KEY}`);
const name = process.env.NAME || "JailCoin";
const symbol = process.env.SYMBOL || "JAIL";
const cap = BigInt(process.env.DAILY_MINT_CAP || 500);
const admin = (process.env.ADMIN_ADDRESS || account.address);
const minter = process.env.MINTER_ADDRESS;
const pauser = process.env.PAUSER_ADDRESS || account.address;

const transport = http(RPC_URL, { fetchOptions: { headers: rpcHeaders(RPC_URL) } });
const publicClient = createPublicClient({ chain, transport });
const walletClient = createWalletClient({ chain, account, transport });

const balance = await publicClient.getBalance({ address: account.address });
const source = String(process.env.RPC_URL || "").trim() ? "RPC_URL" : rpcSource(chainName);
console.log(`chain     ${chain.name} (id ${chain.id}) ${MAINNET.has(chainName) ? "MAINNET" : "testnet"}`);
console.log(`node      ${new URL(RPC_URL).host} (${source})`);
console.log(`deployer  ${account.address}`);
console.log(`balance   ${formatEther(balance)} ${chain.nativeCurrency.symbol}`);
if (balance === 0n) fail("the deployer has no gas money on this chain");

console.log(`name      ${name} (${symbol})`);
console.log(`cap       ${cap} coins per day`);
console.log(`admin     ${admin}`);

const hash = await walletClient.deployContract({
  abi: build.abi,
  bytecode: build.bytecode,
  args: [name, symbol, cap, admin],
});
console.log(`\ndeploy tx ${hash}`);
const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 240_000 });
if (receipt.status !== "success") fail(`deploy reverted in tx ${hash}`);

const address = receipt.contractAddress;
console.log(`contract  ${address}`);
console.log(`explorer  ${EXPLORER[chainName]}${address}`);

// Hand out the roles. The deployer keeps admin only until you move it to a multisig.
async function grant(role, to, label) {
  const abi = build.abi.find((x) => x.type === "function" && x.name === "grantRole");
  const roleHash = await publicClient.readContract({
    address,
    abi: build.abi,
    functionName: role,
  });
  const tx = await walletClient.writeContract({
    address,
    abi: build.abi,
    functionName: "grantRole",
    args: [roleHash, to],
  });
  const r = await publicClient.waitForTransactionReceipt({ hash: tx, timeout: 240_000 });
  console.log(`  ${label.padEnd(14)} ${to}  tx ${tx}  ${r.status}`);
}

if (minter && minter.toLowerCase() !== account.address.toLowerCase()) {
  console.log("\nroles");
  await grant("MINTER_ROLE", minter, "MINTER_ROLE");
}
if (pauser.toLowerCase() !== account.address.toLowerCase()) {
  await grant("PAUSER_ROLE", pauser, "PAUSER_ROLE");
}

console.log(`
next steps
  1. Verify the source on the explorer (name, symbol, cap, admin as constructor args).
  2. Point the batcher at this address: TOKEN_ADDRESS_${ENV[chainName]}=${address}
  3. Move DEFAULT_ADMIN_ROLE to a 3-of-5 multisig, then let the deployer key go.
  4. Never give MINTER_ROLE to the key the API uses. The batcher holds it, nothing else.
`);
