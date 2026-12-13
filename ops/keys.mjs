// Which testnet keys this project needs, and whether the environment has them.
//
//   node ops/keys.mjs plan     # what to create, where to put it, nothing secret is read
//   node ops/keys.mjs check    # derive the addresses from the keys in the environment
//
// Keys live in project secrets, never in the repo. This script prints addresses only.
// It cannot print a private key, and it does not create one: a key made on a server is
// a key two parties know.

import { createRequire } from "node:module";
import { privateKeyToAccount } from "viem/accounts";

const require = createRequire(import.meta.url);
let solana = null;
try {
  solana = require("../contracts/node_modules/@solana/web3.js");
} catch {
  solana = null;
}

const KEYS = [
  {
    name: "DEPLOYER_KEY",
    chain: "amoy + baseSepolia",
    what: "pays for the two deploys and hands out the roles. A throwaway key with test gas only.",
    how: "MetaMask: new account, export the private key. Or: cast wallet new",
  },
  {
    name: "MINTER_KEY_AMOY",
    chain: "amoy",
    what: "the hot wallet the daily batcher mints from on Polygon Amoy.",
    how: "MetaMask: a second new account",
  },
  {
    name: "MINTER_KEY_BASE_SEPOLIA",
    chain: "baseSepolia",
    what: "the hot wallet the daily batcher mints from on Base Sepolia.",
    how: "MetaMask: a third new account",
  },
  {
    name: "TREASURY_KEY_AMOY",
    chain: "amoy",
    what: "pays test awards from the treasury on Amoy.",
    how: "MetaMask: a fourth new account",
  },
  {
    name: "TREASURY_KEY_BASE_SEPOLIA",
    chain: "baseSepolia",
    what: "pays test awards from the treasury on Base Sepolia.",
    how: "MetaMask: a fifth new account",
  },
  {
    name: "SOLANA_DEPLOYER_KEY",
    chain: "devnet",
    what: "creates the SPL mint on Solana devnet.",
    how: "solana-keygen new --outfile devnet.json, then paste the JSON array as one line",
  },
];

const RPCS = [
  { name: "RPC_URL_AMOY", what: "https RPC for Polygon Amoy (80002)", how: "https://rpc-amoy.polygon.technology or Alchemy" },
  { name: "RPC_URL_BASE_SEPOLIA", what: "https RPC for Base Sepolia (84532)", how: "https://sepolia.base.org or Alchemy" },
  { name: "RPC_URL_SOLANA", what: "https RPC for Solana devnet", how: "https://api.devnet.solana.com" },
];

const ADDRESSES = [
  { name: "MINTER_ADDRESS", what: "the address that gets MINTER_ROLE. For a testnet, the minter key above." },
  { name: "PAUSER_ADDRESS", what: "the address that may pause. A Safe later; the deployer is fine on a testnet." },
  { name: "ADMIN_ADDRESS", what: "keeps DEFAULT_ADMIN_ROLE. The deployer until the Safe takes over." },
  { name: "TOKEN_ADDRESS_POLYGON", what: "filled in after the Amoy deploy" },
  { name: "TOKEN_ADDRESS_BASE", what: "filled in after the Base Sepolia deploy" },
  { name: "TREASURY_ADDRESS_POLYGON", what: "the treasury that receives every minted coin on Amoy" },
  { name: "TREASURY_ADDRESS_BASE", what: "the treasury that receives every minted coin on Base Sepolia" },
];

const present = (n) => Boolean(process.env[n] && String(process.env[n]).trim());

function plan() {
  console.log("\nTestnet keys and settings to create\n");
  console.log("Private keys — one per job, all with testnet gas only:\n");
  for (const k of KEYS) {
    console.log(`  ${k.name}`);
    console.log(`    chain  ${k.chain}`);
    console.log(`    for    ${k.what}`);
    console.log(`    how    ${k.how}\n`);
  }
  console.log("RPC endpoints:\n");
  for (const r of RPCS) {
    console.log(`  ${r.name.padEnd(24)} ${r.what}`);
    console.log(`  ${"".padEnd(24)} e.g. ${r.how}`);
  }
  console.log("\nAddresses and token settings:\n");
  for (const a of ADDRESSES) console.log(`  ${a.name.padEnd(26)} ${a.what}`);
  console.log(`
Where to put them
  Freebuff -> Settings -> Project settings -> Secrets. One secret per name above.
  Never in a file, never in a chat message. The deploys read them from the environment.

Faucets for test gas
  Amoy          https://faucet.polygon.technology
  Base Sepolia  https://www.alchemy.com/faucets/base-sepolia
  Solana devnet https://faucet.solana.com

Then
  node ops/keys.mjs check
  node ops/preflight.mjs --chain amoy
  bash ops/deploy-testnet.sh --dry-run
`);
}

function evmAddress(key) {
  const k = key.startsWith("0x") ? key : `0x${key}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(k)) return null;
  return privateKeyToAccount(k).address;
}

function solanaAddress(key) {
  if (!solana) return null;
  try {
    const raw = key.trim().startsWith("[") ? Uint8Array.from(JSON.parse(key)) : solana.Keypair.fromSecretKey
      ? Uint8Array.from(Buffer.from(key, "base64"))
      : null;
    if (!raw) return null;
    return solana.Keypair.fromSecretKey(raw).publicKey.toBase58();
  } catch {
    return null;
  }
}

function check() {
  let pass = 0;
  let missing = 0;
  let bad = 0;
  console.log("\ntestnet keys\n");
  for (const k of KEYS) {
    if (!present(k.name)) {
      console.log(`  MISSING  ${k.name.padEnd(24)} ${k.what}`);
      missing += 1;
      continue;
    }
    const value = String(process.env[k.name]).trim();
    if (k.name === "SOLANA_DEPLOYER_KEY") {
      const addr = solanaAddress(value);
      if (addr) {
        console.log(`  ok       ${k.name.padEnd(24)} ${addr}`);
        pass += 1;
      } else {
        console.log(`  unknown  ${k.name.padEnd(24)} present, address not derived (needs contracts/node_modules)`);
        pass += 1;
      }
      continue;
    }
    const addr = evmAddress(value);
    if (!addr) {
      console.log(`  BAD KEY  ${k.name.padEnd(24)} not a 32-byte hex private key`);
      bad += 1;
      continue;
    }
    console.log(`  ok       ${k.name.padEnd(24)} ${addr}`);
    pass += 1;
  }

  console.log("\ntestnet settings\n");
  for (const r of RPCS) {
    const ok = present(r.name);
    console.log(`  ${ok ? "ok      " : "MISSING "} ${r.name.padEnd(24)} ${r.what}`);
    ok ? (pass += 1) : (missing += 1);
  }
  for (const a of ADDRESSES) {
    const ok = present(a.name);
    console.log(`  ${ok ? "ok      " : "missing "} ${a.name.padEnd(24)} ${a.what}`);
    ok ? (pass += 1) : null;
  }
  console.log(`\npass ${pass}  missing ${missing}  bad ${bad}\n`);
  // A missing token address is expected before the first deploy; a missing key or RPC is not.
  process.exitCode = bad ? 2 : missing && missing > ADDRESSES.length ? 2 : 0;
}

const cmd = process.argv[2] || "plan";
if (cmd === "plan") plan();
else if (cmd === "check") check();
else {
  console.error("usage: node ops/keys.mjs plan|check");
  process.exit(1);
}
