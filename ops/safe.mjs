#!/usr/bin/env node
// Safe multisig handover for the JailCoin treasury (design document §9.3).
//
//   node ops/safe.mjs plan      # offline: owners, threshold, and the exact calls to make
//   node ops/safe.mjs check     # read each chain: is the treasury a 2-of-N Safe with MINTER_ROLE?
//
// Exit codes
//   plan   0 ok, 1 bad configuration
//   check  0 every checked chain passed, 2 a check failed, 1 nothing checked or an error
// A missing RPC or a missing address is "unchecked", never a pass.
//
// Env
//   SAFE_OWNERS                  comma list of the signer addresses (3 by default)
//   SAFE_THRESHOLD               signatures needed (2 by default)
//   ADMIN_ADDRESS                the deployer that hands the roles over
//   DAILY_MINT_CAP               the cap to set after genesis (3000 by default)
//   TOKEN_ADDRESS_<CHAIN>        the token on polygon / base
//   TREASURY_ADDRESS_<CHAIN>     the Safe address on polygon / base
//   RPC_URL_<CHAIN>              a read-only RPC

import {
  encodeFunctionData,
  decodeAbiParameters,
  keccak256,
  toHex,
  getAddress,
  parseAbi,
} from "viem";
import { rpcUrl as nodeFor } from "../engine/rpc.mjs";

const CHAINS = ["polygon", "base"];
const VIRTUAL_CHAINS = ["solana"];

const roleId = (name) => keccak256(toHex(name));
const MINTER_ROLE = roleId("MINTER_ROLE");
const PAUSER_ROLE = roleId("PAUSER_ROLE");
const DEFAULT_ADMIN_ROLE = "0x" + "0".repeat(64);

const tokenAbi = parseAbi([
  "function grantRole(bytes32 role, address account)",
  "function renounceRole(bytes32 role, address account)",
  "function revokeRole(bytes32 role, address account)",
  "function setDailyMintCap(uint256 cap)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
]);
const safeAbi = parseAbi([
  "function getThreshold() view returns (uint256)",
  "function getOwners() view returns (address[])",
]);

const args = process.argv.slice(2);
const CMD = args[0] || "plan";
const JSON_OUT = args.includes("--json");

class ConfigError extends Error {}

// --- configuration ----------------------------------------------------------
function ownersFromEnv() {
  const raw = (process.env.SAFE_OWNERS || "").trim();
  const list = raw ? raw.split(",").map((s) => s.trim()).filter(Boolean) : [];
  const bad = list.filter((a) => !/^0x[0-9a-fA-F]{40}$/.test(a));
  if (bad.length) throw new ConfigError(`SAFE_OWNERS has a bad address: ${bad[0]}`);
  // A Safe rejects duplicate owners. Catch it before the plan looks fine.
  const seen = new Set(list.map((a) => a.toLowerCase()));
  if (seen.size !== list.length) throw new ConfigError("SAFE_OWNERS lists the same address twice");
  return list.map((a) => getAddress(a));
}

function thresholdFromEnv(owners) {
  const raw = (process.env.SAFE_THRESHOLD || "2").trim();
  const n = Number(raw);
  if (!Number.isInteger(n)) throw new ConfigError(`SAFE_THRESHOLD is not a whole number: ${raw}`);
  if (n < 2) throw new ConfigError("SAFE_THRESHOLD must be 2 or more: one signer is not a multisig");
  if (owners.length && n > owners.length) {
    throw new ConfigError(`SAFE_THRESHOLD ${n} is higher than the ${owners.length} owners`);
  }
  return n;
}

const tokenAddress = (chain) => (process.env[`TOKEN_ADDRESS_${chain.toUpperCase()}`] || "").trim() || null;
const treasuryAddress = (chain) => (process.env[`TREASURY_ADDRESS_${chain.toUpperCase()}`] || "").trim() || null;
// Your own RPC first, then the Tatum gateway when TATUM_API_KEY is set.
const rpcUrl = (chain) => (process.env[`RPC_URL_${chain.toUpperCase()}`] || "").trim() || nodeFor(chain);

// --- plan -------------------------------------------------------------------
function buildPlan() {
  const owners = ownersFromEnv();
  const threshold = thresholdFromEnv(owners);
  const cap = (process.env.DAILY_MINT_CAP || "3000").trim();
  if (!/^\d+$/.test(cap)) throw new ConfigError(`DAILY_MINT_CAP is not a whole number: ${cap}`);
  const deployer = (process.env.ADMIN_ADDRESS || "").trim();
  if (deployer && !/^0x[0-9a-fA-F]{40}$/.test(deployer)) {
    throw new ConfigError(`ADMIN_ADDRESS is not an address: ${deployer}`);
  }

  const plans = CHAINS.map((chain) => {
    const token = tokenAddress(chain);
    const safe = treasuryAddress(chain);
    // The calls are built against whatever address we have. A placeholder keeps
    // the calldata readable before the Safe exists; the plan warns about it.
    const to = token || `TOKEN_ADDRESS_${chain.toUpperCase()}`;
    // A missing address becomes the zero address so the calldata still encodes.
    // The warning below says the plan is a template until the real address is set.
    const ZERO = "0x" + "0".repeat(40);
    const safeArg = safe || ZERO;
    const fromArg = deployer || ZERO;

    const call = (fn, abiArgs) => ({
      to,
      function: fn,
      args: abiArgs,
      calldata: encodeFunctionData({ abi: tokenAbi, functionName: fn, args: abiArgs }),
      from: fromArg,
    });

    const steps = [
      {
        n: 1,
        why: "the Safe can mint the daily block",
        ...call("grantRole", [MINTER_ROLE, safeArg]),
      },
      {
        n: 2,
        why: "the Safe can pause mints and transfers",
        ...call("grantRole", [PAUSER_ROLE, safeArg]),
      },
      {
        n: 3,
        why: "lower the cap after genesis; the deployer still holds the admin role here",
        ...call("setDailyMintCap", [BigInt(cap)]),
      },
      {
        n: 4,
        why: "the deployer stops being the minter",
        ...call("renounceRole", [MINTER_ROLE, fromArg]),
      },
      {
        n: 5,
        why: "the deployer stops being the pauser",
        ...call("renounceRole", [PAUSER_ROLE, fromArg]),
      },
      {
        n: 6,
        why: "last: the deployer stops being the admin, so nothing can be granted again",
        ...call("revokeRole", [DEFAULT_ADMIN_ROLE, fromArg]),
      },
    ];

    return {
      chain,
      token: token || null,
      treasury: safe || null,
      steps,
      warnings: [
        token ? null : `TOKEN_ADDRESS_${chain.toUpperCase()} is not set: the calldata is a template`,
        safe ? null : `TREASURY_ADDRESS_${chain.toUpperCase()} is not set: the Safe does not exist yet`,
        deployer ? null : "ADMIN_ADDRESS is not set: step 4 to 6 use a placeholder",
      ].filter(Boolean),
    };
  });

  return {
    command: "plan",
    owners,
    threshold,
    daily_mint_cap: cap,
    deployer: deployer || null,
    roles: { MINTER_ROLE, PAUSER_ROLE, DEFAULT_ADMIN_ROLE },
    order: "grant first, then set the cap, then renounce the minter and pauser, then revoke admin",
    chains: plans,
    warnings: [
      owners.length ? null : "SAFE_OWNERS is empty: put the real signer addresses in .env first",
      owners.length && owners.length < 2 ? "fewer than 2 owners cannot make a multisig" : null,
    ].filter(Boolean),
  };
}

// A cap is a BigInt; JSON has no BigInt, so print it as a decimal string.
const jsonSafe = (value) =>
  JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2);

function printPlan(plan) {
  if (JSON_OUT) {
    console.log(jsonSafe(plan));
    return;
  }
  console.log(`\nSafe handover — ${plan.threshold}-of-${plan.owners.length} multisig`);
  console.log(`  owners    ${plan.owners.length ? plan.owners.join(", ") : "(none set)"}`);
  console.log(`  threshold ${plan.threshold}`);
  console.log(`  cap       ${plan.daily_mint_cap} coins per UTC day, set after genesis`);
  console.log(`  order     ${plan.order}`);
  for (const w of plan.warnings) console.log(`  WARNING   ${w}`);
  for (const p of plan.chains) {
    console.log(`\n${p.chain}`);
    console.log(`  token   ${p.token || "(not set)"}`);
    console.log(`  Safe    ${p.treasury || "(not set)"}`);
    for (const w of p.warnings) console.log(`  WARNING ${w}`);
    for (const s of p.steps) {
      console.log(`\n  ${s.n}. ${s.function}  <- ${s.why}`);
      console.log(`     to       ${s.to}`);
      console.log(`     from     ${s.from}`);
      console.log(`     args     ${s.args.map((a) => String(a)).join(", ")}`);
      console.log(`     calldata ${s.calldata}`);
    }
  }
  console.log("\nDo not revoke the admin role until every other step has a confirmed receipt.\n");
}

// --- check ------------------------------------------------------------------
async function rpc(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
  const json = await res.json();
  if (json.error) throw new Error(json.error.message || JSON.stringify(json.error));
  return json.result;
}

const call = (url, to, data) => rpc(url, { method: "eth_call", params: [{ to, data }, "latest"] });
const getCode = (url, address) => rpc(url, { method: "eth_getCode", params: [address, "latest"] });

const encodedCall = (fn, fnArgs) => encodeFunctionData({ abi: safeAbi, functionName: fn, args: fnArgs });

async function checkChain(chain) {
  const url = rpcUrl(chain);
  const treasury = treasuryAddress(chain);
  const token = tokenAddress(chain);
  const base = { chain, treasury, token, state: "unchecked", reasons: [] };

  if (!url) return { ...base, reasons: [`no node: set RPC_URL_${chain.toUpperCase()} or TATUM_API_KEY`] };
  if (!treasury) return { ...base, reasons: [`TREASURY_ADDRESS_${chain.toUpperCase()} is not set`] };
  if (!token) return { ...base, reasons: [`TOKEN_ADDRESS_${chain.toUpperCase()} is not set`] };

  try {
    const code = await getCode(url, treasury);
    const hasCode = typeof code === "string" && code !== "0x" && code.length > 2;

    let threshold = null;
    let owners = null;
    let isSafe = hasCode;
    if (hasCode) {
      try {
        const raw = await call(url, treasury, encodedCall("getThreshold", []));
        threshold = Number(BigInt(raw));
        const rawOwners = await call(url, treasury, encodedCall("getOwners", []));
        owners = decodeAbiParameters([{ type: "address[]" }], rawOwners)[0];
      } catch {
        isSafe = false; // a contract that is not a Safe reverts on getThreshold
      }
    }

    let minterRole = null;
    try {
      const raw = await call(
        url,
        token,
        encodeFunctionData({ abi: tokenAbi, functionName: "hasRole", args: [MINTER_ROLE, treasury] })
      );
      minterRole = BigInt(raw) === 1n;
    } catch (err) {
      return {
        ...base,
        code: "contract",
        state: "fail",
        reasons: [`the token did not answer hasRole: ${err.message}`],
      };
    }

    const reasons = [];
    if (!hasCode) reasons.push("the treasury address has no code: it is a plain wallet, not a Safe");
    else if (!isSafe) reasons.push("the treasury is a contract but not a Safe (getThreshold reverted)");
    if (threshold !== null && threshold < 2) reasons.push(`the Safe needs ${threshold} signature(s); 2 or more is required`);
    if (minterRole !== true) reasons.push("the Safe does not hold MINTER_ROLE on the token");

    return {
      ...base,
      code: hasCode ? "contract" : "eoa",
      is_safe: isSafe,
      threshold,
      owners,
      minter_role: minterRole,
      state: reasons.length ? "fail" : "pass",
      reasons,
    };
  } catch (err) {
    return { ...base, state: "unchecked", reasons: [`RPC error: ${err.message}`] };
  }
}

async function runCheck() {
  const results = [];
  for (const chain of CHAINS) results.push(await checkChain(chain));
  for (const chain of VIRTUAL_CHAINS) {
    if (treasuryAddress(chain)) {
      results.push({
        chain,
        treasury: treasuryAddress(chain),
        token: tokenAddress(chain),
        state: "unchecked",
        reasons: ["no EVM Safe on Solana: use a Solana multisig and check it by hand"],
      });
    }
  }

  const failures = results.filter((r) => r.state === "fail");
  const checked = results.filter((r) => r.state === "pass" || r.state === "fail");
  const out = {
    command: "check",
    ok: failures.length === 0 && checked.length > 0,
    threshold_required: 2,
    chains: results,
    summary: {
      pass: results.filter((r) => r.state === "pass").length,
      fail: failures.length,
      unchecked: results.filter((r) => r.state === "unchecked").length,
    },
  };

  if (JSON_OUT) {
    console.log(JSON.stringify(out, null, 2));
  } else {
    console.log("\nTreasury multisig check");
    for (const r of results) {
      const mark = r.state === "pass" ? "PASS" : r.state === "fail" ? "FAIL" : "----";
      console.log(`  ${mark}  ${r.chain.padEnd(8)} ${r.treasury || "(no address)"}`);
      if (r.threshold !== null && r.threshold !== undefined) {
        console.log(`        ${r.threshold}-of-${(r.owners || []).length} Safe, MINTER_ROLE ${r.minter_role ? "yes" : "no"}`);
      }
      for (const reason of r.reasons || []) console.log(`        ${reason}`);
    }
    console.log(`\npass ${out.summary.pass}  fail ${out.summary.fail}  unchecked ${out.summary.unchecked}\n`);
  }

  if (failures.length) return 2;
  if (checked.length === 0) return 1;
  return 0;
}

// --- main -------------------------------------------------------------------
// process.exitCode, not process.exit(): exit() can drop buffered output on a pipe.
if (CMD === "plan") {
  try {
    printPlan(buildPlan());
    process.exitCode = 0;
  } catch (err) {
    console.error(`safe plan: ${err.message}`);
    process.exitCode = 1;
  }
} else if (CMD === "check") {
  process.exitCode = await runCheck();
} else {
  console.error("usage: node ops/safe.mjs plan|check [--json]");
  process.exitCode = 1;
}
