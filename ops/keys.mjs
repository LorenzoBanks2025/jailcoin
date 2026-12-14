// Which keys this project needs, and whether the environment has them.
//
//   node ops/keys.mjs plan     # what to create, where it goes, and what reads it
//   node ops/keys.mjs check    # derive the addresses from the keys in the environment
//
// Keys live in project secrets, never in the repo. This script prints addresses only.
// It cannot print a private key, and it does not create one: a key made on a server is
// a key two parties know.
//
// The names below are the names the code reads. grep for one before you rename it.

import { createRequire } from "node:module";
import { privateKeyToAccount } from "viem/accounts";

const require = createRequire(import.meta.url);
// Root first: web3.js is a runtime dependency now, so a checkout with no contracts install still
// derives a Solana address. The contracts copy stays as the fallback.
let solana = null;
for (const id of ["@solana/web3.js", "../contracts/node_modules/@solana/web3.js"]) {
  try {
    solana = require(id);
    break;
  } catch {
    solana = null;
  }
}

// --- what the code actually reads -------------------------------------------
const REQUIRED = [
  {
    name: "DEPLOYER_KEY",
    what: "pays for the deploy and hands out the roles. One throwaway key per network set.",
    how: "cast wallet new, or MetaMask: a new account, export the key",
    readers: "contracts/deploy.mjs, ops/preflight.mjs",
  },
];

const ENGINE = [
  {
    name: "MINTER_KEY_POLYGON",
    what: "the hot wallet the daily batcher mints from on Polygon.",
    readers: "engine/batch.mjs",
  },
  {
    name: "MINTER_KEY_BASE",
    what: "the hot wallet the daily batcher mints from on Base.",
    readers: "engine/batch.mjs",
  },
  {
    name: "TREASURY_KEY_POLYGON",
    what: "pays awards from the treasury on Polygon. Testnet only: on mainnet the Safe holds the coins and no treasury key may exist.",
    readers: "engine/batch.mjs, engine/daily.mjs",
  },
  {
    name: "TREASURY_KEY_BASE",
    what: "pays awards from the treasury on Base. Testnet only, same rule.",
    readers: "engine/batch.mjs, engine/daily.mjs",
  },
  {
    name: "SOLANA_DEPLOYER_KEY",
    what: "creates the SPL mint on Solana. The JSON array from a keypair file, or the base58 key.",
    how: "solana-keygen new --outfile devnet.json",
    readers: "contracts/solana-setup.mjs",
  },
];

const RPCS = [
  { name: "TATUM_API_KEY", what: "one key for every chain: gateway.tatum.io, sent as x-api-key" },
  { name: "RPC_URL_POLYGON", what: "optional: your own Polygon node. Wins over Tatum." },
  { name: "RPC_URL_AMOY", what: "optional: your own Amoy node. Wins over Tatum." },
  { name: "RPC_URL_BASE", what: "optional: your own Base node. Wins over Tatum." },
  { name: "RPC_URL_BASE_SEPOLIA", what: "optional: your own Base Sepolia node. Wins over Tatum." },
  { name: "RPC_URL_SOLANA", what: "optional: your own Solana node. Wins over Tatum." },
];

const SETTINGS = [
  { name: "MINTER_ADDRESS", what: "gets MINTER_ROLE. The batcher wallet, or the Safe on mainnet." },
  { name: "PAUSER_ADDRESS", what: "may pause. The Safe on mainnet." },
  { name: "ADMIN_ADDRESS", what: "keeps DEFAULT_ADMIN_ROLE until the Safe takes over." },
  { name: "SAFE_OWNERS", what: "three signer addresses, comma separated. ops/safe.mjs requires it." },
  { name: "SAFE_THRESHOLD", what: "signatures needed, 2 by default. Never 1." },
  { name: "DAILY_MINT_CAP", what: "whole coins per day, 3000 by default." },
];

const ADDRESSES = [
  { name: "TOKEN_ADDRESS_POLYGON", what: "the token on Polygon mainnet (or Amoy, in a testnet set)" },
  { name: "TOKEN_ADDRESS_BASE", what: "the token on Base mainnet (or Base Sepolia, in a testnet set)" },
  { name: "TREASURY_ADDRESS_POLYGON", what: "receives every minted coin on Polygon. The Safe on mainnet." },
  { name: "TREASURY_ADDRESS_BASE", what: "receives every minted coin on Base. The Safe on mainnet." },
  { name: "SOLANA_MINT", what: "the SPL mint address on Solana" },
  { name: "TREASURY_ADDRESS_SOLANA", what: "receives every minted coin on Solana" },
];

const present = (n) => Boolean(process.env[n] && String(process.env[n]).trim());
const value = (n) => String(process.env[n] || "").trim();

function plan() {
  const line = (s = "") => console.log(s);
  line("\nKeys and settings this project reads\n");
  line("One set per network. Testnet and mainnet use the SAME names, so keep the two sets");
  line("apart: deploy-testnet.yml runs in the `testnet` GitHub environment, deploy-mainnet.yml");
  line("runs in the `JAILCOIN` environment. A name with no environment value falls back to the");
  line("repository secret. Never point a testnet key at a mainnet run.\n");

  line("Deploy (both networks)\n");
  for (const k of REQUIRED) {
    line(`  ${k.name}`);
    line(`    for      ${k.what}`);
    line(`    how      ${k.how}`);
    line(`    read by  ${k.readers}\n`);
  }

  line("Engine and roles (one set per network)\n");
  for (const k of ENGINE) {
    line(`  ${k.name}`);
    line(`    for      ${k.what}`);
    if (k.how) line(`    how      ${k.how}`);
    line(`    read by  ${k.readers}\n`);
  }

  line("RPC (one is enough: Tatum, or your own node per chain)\n");
  for (const r of RPCS) line(`  ${r.name.padEnd(22)} ${r.what}`);

  line("\nAddresses and settings (not secret, but the run needs them)\n");
  for (const s of SETTINGS) line(`  ${s.name.padEnd(22)} ${s.what}`);
  for (const a of ADDRESSES) line(`  ${a.name.padEnd(22)} ${a.what}`);

  line(`
Where to put them
  Freebuff -> Settings -> Project settings -> Secrets. One secret per name above.
  Never in a file, never in a chat message. Every script reads them from the environment.

Faucets for test gas
  Amoy          https://faucet.polygon.technology
  Base Sepolia  https://www.alchemy.com/faucets/base-sepolia
  Solana devnet https://faucet.solana.com

Then, testnet
  node ops/keys.mjs check
  node ops/preflight.mjs --chain amoy
  bash ops/deploy-testnet.sh --send

Then, mainnet (real money, cannot be undone)
  node ops/preflight.mjs --chain polygon
  bash ops/deploy-mainnet.sh
  CONFIRM_MAINNET=deploy bash ops/deploy-mainnet.sh --send
`);
}

// --- address derivation -------------------------------------------------------
function evmAddress(key) {
  const k = key.startsWith("0x") ? key : `0x${key}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(k)) return null;
  return privateKeyToAccount(k).address;
}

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

function solanaAddress(key) {
  if (!solana) return null;
  try {
    const raw = key.startsWith("[")
      ? Uint8Array.from(JSON.parse(key))
      : key.split(/\s+/).length === 1 && /^[1-9A-HJ-NP-Za-km-z]{80,100}$/.test(key)
      ? fromBase58(key)
      : Uint8Array.from(Buffer.from(key, "base64"));
    if (!raw || (raw.length !== 64 && raw.length !== 32)) return null;
    const kp = raw.length === 64 ? solana.Keypair.fromSecretKey(raw) : solana.Keypair.fromSeed(raw);
    return kp.publicKey.toBase58();
  } catch {
    return null;
  }
}

function check() {
  let pass = 0;
  let missing = 0;
  let bad = 0;

  const group = (title, rows, { required = false } = {}) => {
    console.log(`\n${title}\n`);
    for (const r of rows) {
      if (!present(r.name)) {
        const tag = required ? "MISSING " : "missing ";
        console.log(`  ${tag} ${r.name.padEnd(22)} ${r.what}`);
        missing += 1;
        continue;
      }
      if (/KEY$/.test(r.name) && r.name !== "TATUM_API_KEY") {
        const addr = r.name === "SOLANA_DEPLOYER_KEY" ? solanaAddress(value(r.name)) : evmAddress(value(r.name));
        if (addr) {
          console.log(`  ok       ${r.name.padEnd(22)} ${addr}`);
          pass += 1;
        } else if (r.name === "SOLANA_DEPLOYER_KEY") {
          console.log(`  unknown  ${r.name.padEnd(22)} present, address not derived (needs contracts/node_modules)`);
          pass += 1;
        } else {
          console.log(`  BAD KEY  ${r.name.padEnd(22)} not a 32-byte hex private key`);
          bad += 1;
        }
        continue;
      }
      console.log(`  ok       ${r.name.padEnd(22)} ${r.what}`);
      pass += 1;
    }
  };

  console.log("\nkeys\n");
  group("deploy", REQUIRED, { required: true });
  group("engine and roles (one set per network)", ENGINE);
  group("rpc", RPCS);

  console.log("\naddresses and settings\n");
  for (const s of SETTINGS) {
    const ok = present(s.name);
    console.log(`  ${(ok ? "ok       " : "missing  ") + s.name.padEnd(22)} ${s.what}`);
    if (ok) pass += 1;
  }
  for (const a of ADDRESSES) {
    const ok = present(a.name);
    console.log(`  ${(ok ? "ok       " : "missing  ") + a.name.padEnd(22)} ${a.what}`);
    if (ok) pass += 1;
  }

  const noRpc = !present("TATUM_API_KEY") && !RPCS.some((r) => r.name !== "TATUM_API_KEY" && present(r.name));
  console.log(`\npass ${pass}  missing ${missing}  bad ${bad}${noRpc ? "  no RPC: set TATUM_API_KEY or an RPC_URL_*" : ""}\n`);
  // A missing token or treasury address is expected before the first deploy.
  // A missing deployer key, a bad key, or no way to reach a chain is not.
  process.exitCode = bad || noRpc || !present("DEPLOYER_KEY") ? 2 : 0;
}

const cmd = process.argv[2] || "plan";
if (cmd === "plan") plan();
else if (cmd === "check") check();
else {
  console.error("usage: node ops/keys.mjs plan|check");
  process.exit(1);
}
