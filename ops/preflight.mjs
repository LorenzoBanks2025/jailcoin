#!/usr/bin/env node
// Preflight for a deploy or a first real send (design document §19).
//
//   node ops/preflight.mjs --chain amoy
//   node ops/preflight.mjs --chain baseSepolia --json
//   node ops/preflight.mjs                  # every chain that has its own RPC URL set
//
// It answers five questions per chain, and nothing else:
//   1. does the RPC answer, and is it the chain you think it is?
//   2. which address does the deployer key control? (the key is never printed)
//   3. is there gas money on that address?
//   4. do the token, treasury and bridge escrow addresses have code?
//   5. can the RPC answer more than one call?
//
// Exit codes
//   0  every check passed (warnings allowed)
//   2  a check failed (wrong chain, no code, almost no gas)
//   1  nothing could be checked (no RPC, no key, an unreadable key, RPC unreachable)
//
// Env, per chain (the suffix matches contracts/deploy.mjs):
//   RPC_URL_AMOY | RPC_URL_BASESEPOLIA | RPC_URL_POLYGON | RPC_URL_BASE, else RPC_URL
//   DEPLOYER_KEY, else MINTER_KEY_POLYGON / MINTER_KEY_BASE
//   TOKEN_ADDRESS_<CHAIN>, TREASURY_ADDRESS_<CHAIN>, BRIDGE_ESCROW_<CHAIN>
//
// Nothing is signed and nothing is sent.

import { privateKeyToAccount } from "viem/accounts";
import { formatEther } from "viem";
import { rpcUrl as nodeUrl, headers, pace } from "../engine/rpc.mjs";

// The four chains contracts/deploy.mjs knows. `env` is the suffix the rest of the repo uses:
// a testnet deploy still points TOKEN_ADDRESS_POLYGON at the testnet token.
const CHAINS = {
  polygon: { name: "Polygon", id: 137, env: "POLYGON", native: "POL", rpc: ["RPC_URL_POLYGON", "RPC_URL"] },
  amoy: { name: "Polygon Amoy", id: 80002, env: "POLYGON", native: "POL", rpc: ["RPC_URL_AMOY", "RPC_URL"] },
  base: { name: "Base", id: 8453, env: "BASE", native: "ETH", rpc: ["RPC_URL_BASE", "RPC_URL"] },
  baseSepolia: {
    name: "Base Sepolia",
    id: 84532,
    env: "BASE",
    native: "ETH",
    rpc: ["RPC_URL_BASE_SEPOLIA", "RPC_URL_BASESEPOLIA", "RPC_URL"],
  },
};

// Gas money thresholds, in whole native coins. A testnet deploy is cheap, not free.
const FAIL_BELOW = 0.005;
const WARN_BELOW = 0.05;

const args = process.argv.slice(2);
const arg = (n, d) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : d;
};
const JSON_OUT = args.includes("--json");
const ONLY = arg("chain", null);

class ConfigError extends Error {}

const env = (k) => (process.env[k] || "").trim();
const firstEnv = (keys) => {
  for (const k of keys) if (env(k)) return { key: k, value: env(k) };
  return null;
};
const addressEnv = (chain, prefix) => env(`${prefix}_${chain.env}`) || null;
const isAddress = (v) => /^0x[0-9a-fA-F]{40}$/.test(v);

const results = [];
const add = (chain, name, ok, detail, warn = false) => {
  results.push({ chain, name, ok, detail, warn: ok && warn });
};

// --- JSON-RPC -----------------------------------------------------------------
async function rpcCall(url, method, params) {
  await pace(url);
  const res = await fetch(url, {
    method: "POST",
    headers: headers(url),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 429) throw new Error("rate limited (HTTP 429): wait a moment, or raise the plan");
  if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
  const body = await res.json();
  if (body.error) throw new Error(body.error.message || "RPC error");
  return body.result;
}

// --- one chain ----------------------------------------------------------------
async function checkChain(key) {
  const c = CHAINS[key];
  const keyName = key;

  let rpc = firstEnv(c.rpc);
  if (!rpc) {
    // No RPC of your own: the Tatum gateway covers every chain when the key is set.
    const gateway = nodeUrl(key);
    if (gateway) rpc = { key: "TATUM_API_KEY", value: gateway };
  }
  if (!rpc) {
    throw new ConfigError(`no RPC URL for ${key}: set ${c.rpc[0]} (or RPC_URL), or set TATUM_API_KEY`);
  }

  const pk = firstEnv(["DEPLOYER_KEY", `MINTER_KEY_${c.env}`]);
  if (!pk) {
    throw new ConfigError(`no key for ${key}: set DEPLOYER_KEY (the key is read, never printed)`);
  }

  let account;
  try {
    const hex = pk.value.startsWith("0x") ? pk.value : `0x${pk.value}`;
    if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) throw new Error("not 32 bytes");
    account = privateKeyToAccount(hex);
  } catch {
    throw new ConfigError(`${pk.key} is not a private key`);
  }
  add(keyName, "deployer", true, `${account.address} (from ${pk.key})`);
  add(keyName, "node", true, `${new URL(rpc.value).host} (${rpc.key})`);

  // 1. chain id
  let chainId;
  try {
    chainId = Number(BigInt(await rpcCall(rpc.value, "eth_chainId", [])));
  } catch (err) {
    add(keyName, "rpc", false, `${rpc.key} did not answer: ${err.message}`);
    return ["network"];
  }
  if (chainId === c.id) {
    add(keyName, "chain id", true, `${chainId} ${c.name}`);
  } else {
    add(
      keyName,
      "chain id",
      false,
      `${rpc.key} answers chain ${chainId}, but ${key} is ${c.id} (${c.name})`
    );
  }

  // 2. gas money
  try {
    const wei = BigInt(await rpcCall(rpc.value, "eth_getBalance", [account.address, "latest"]));
    const whole = Number(formatEther(wei));
    const text = `${formatEther(wei)} ${c.native}`;
    if (whole < FAIL_BELOW) {
      add(keyName, "balance", false, `${text}: below ${FAIL_BELOW} ${c.native}, a deploy will not send`);
    } else if (whole < WARN_BELOW) {
      add(keyName, "balance", true, `${text}: thin, top it up before the deploy`, true);
    } else {
      add(keyName, "balance", true, text);
    }
  } catch (err) {
    add(keyName, "balance", false, `could not read the balance: ${err.message}`);
    return ["network"];
  }

  // 3. code for the addresses that should exist
  for (const [label, prefix] of [
    ["token", "TOKEN_ADDRESS"],
    ["treasury", "TREASURY_ADDRESS"],
    ["bridge escrow", "BRIDGE_ESCROW"],
  ]) {
    const address = addressEnv(c, prefix);
    if (!address) continue;
    if (!isAddress(address)) {
      add(keyName, label, false, `${prefix}_${c.env} is not an address: ${address}`);
      continue;
    }
    try {
      const code = await rpcCall(rpc.value, "eth_getCode", [address, "latest"]);
      const hasCode = typeof code === "string" && code.length > 2 && code !== "0x";
      add(keyName, label, hasCode, hasCode ? `${address} has code` : `${address} has no code (a wallet, not a contract)`);
    } catch (err) {
      add(keyName, label, false, `could not read the code of ${address}: ${err.message}`);
      return ["network"];
    }
  }

  // 4. a second call, so a half-broken RPC does not pass
  try {
    const block = Number(BigInt(await rpcCall(rpc.value, "eth_blockNumber", [])));
    add(keyName, "latest block", true, String(block));
  } catch (err) {
    add(keyName, "latest block", false, `eth_blockNumber failed: ${err.message}`);
    return ["network"];
  }

  return [];
}

// --- run ----------------------------------------------------------------------
function chosenChains() {
  if (ONLY) {
    if (!CHAINS[ONLY]) {
      throw new ConfigError(`unknown chain '${ONLY}'; use ${Object.keys(CHAINS).join(", ")}`);
    }
    return [ONLY];
  }
  // Default: only chains with their own RPC URL. RPC_URL alone would match all four.
  const withEnv = Object.keys(CHAINS).filter((k) => env(CHAINS[k].rpc[0]));
  if (withEnv.length) return withEnv;
  // A Tatum key covers every chain. Default to the two testnets, so a plain preflight
  // never reads mainnet by surprise. Name a mainnet chain to check it.
  if (env("TATUM_API_KEY")) return ["amoy", "baseSepolia"];
  return [];
}

let networks = 0;
try {
  const chains = chosenChains();
  if (!chains.length) {
    throw new ConfigError(
      "no chain to check: set RPC_URL_AMOY or RPC_URL_BASE_SEPOLIA or TATUM_API_KEY, or pass --chain amoy|baseSepolia|polygon|base"
    );
  }
  for (const chain of chains) {
    const out = await checkChain(chain);
    if (out.includes("network")) networks += 1;
  }
} catch (err) {
  console.error(`preflight: ${err.message}`);
  process.exit(1);
}

const pass = results.filter((r) => r.ok && !r.warn).length;
const warn = results.filter((r) => r.warn).length;
const fail = results.filter((r) => !r.ok).length;

if (JSON_OUT) {
  console.log(
    JSON.stringify(
      {
        command: "preflight",
        ok: fail === 0 && networks === 0,
        chains: ONLY ? [ONLY] : null,
        checks: results.map((r) => ({ chain: r.chain, name: r.name, ok: r.ok, detail: r.detail })),
        summary: { pass, warn, fail },
      },
      null,
      2
    )
  );
} else {
  let current = null;
  for (const r of results) {
    if (r.chain !== current) {
      current = r.chain;
      console.log(`\n${current} — ${CHAINS[current].name} (chain ${CHAINS[current].id})`);
    }
    const mark = !r.ok ? "FAIL" : r.warn ? "WARN" : "PASS";
    console.log(`  ${mark}  ${r.name.padEnd(12)} ${r.detail}`);
  }
  console.log(`\npass ${pass}  warn ${warn}  fail ${fail}`);
  if (networks) console.log("a chain could not be read: this is not a pass\n");
}

if (networks) process.exit(1);
if (fail) process.exit(2);
process.exit(0);
