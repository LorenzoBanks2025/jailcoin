// Cross-chain supply accounting (design document §7.4 and §7.5).
//
//   node engine/bridge.mjs              # read the chains and report
//   node engine/bridge.mjs --dry-run    # ledger side only, no network
//   node engine/bridge.mjs --json       # one object
//
// Two modes:
//   native      (default) each chain mints its own copy from the same ledger.
//               There is no escrow, so there is nothing to back. The three
//               supplies are kept equal by the ledger, not by a bridge.
//   lock-mint   a bridge holds the canonical coins in escrow on polygon and
//               mints a representation on base and solana. The representations
//               must never be larger than the escrow.
//
// Env
//   BRIDGE_PROVIDER            empty = native, or layerzero / ccip / wormhole
//   BRIDGE_ESCROW_POLYGON      the address that holds the locked canonical coins
//   RPC_URL_<CHAIN>            polygon and base
//   TOKEN_ADDRESS_POLYGON      the canonical token
//   TOKEN_ADDRESS_BASE         the base representation
//   SOLANA_MINT                the solana representation
//
// Exit: 0 ok, 2 the representations are not backed, 1 nothing could be read.

import path from "node:path";
import { openLedger, CHAINS } from "./db.mjs";
import { rpcUrl, headers, pace } from "./rpc.mjs";

export const DECIMALS = { polygon: 18, base: 18, solana: 9 };
const PROVIDERS = ["layerzero", "ccip", "wormhole"];

export const provider = () => (process.env.BRIDGE_PROVIDER || "").trim().toLowerCase();
export const bridgeMode = () => (provider() ? "lock-mint" : "native");
export const isEnabled = () => bridgeMode() === "lock-mint";

const value = (k) => String(process.env[k] || "").trim() || null;
const env = {
  polygon: { rpc: rpcUrl("polygon"), token: value("TOKEN_ADDRESS_POLYGON") },
  base: { rpc: rpcUrl("base"), token: value("TOKEN_ADDRESS_BASE") },
  solana: { rpc: value("RPC_URL_SOLANA_DEVNET") || rpcUrl("solana"), token: value("SOLANA_MINT") },
};
const escrowAddress = () => (process.env.BRIDGE_ESCROW_POLYGON || "").trim() || null;

// --- ledger side -------------------------------------------------------------
// This is what the operator says happened. It needs no network and never changes.
export function ledgerSide(db) {
  return Object.fromEntries(
    CHAINS.map((chain) => {
      const minted = db.prepare("select coalesce(sum(amount),0) s from mint where chain = ?").get(chain).s;
      const paid = db
        .prepare("select coalesce(sum(amount),0) s from award where chain = ? and status != 'void'")
        .get(chain).s;
      return [chain, { minted, paid, treasury: minted - paid }];
    })
  );
}

// --- chain side --------------------------------------------------------------
async function rpc(url, body) {
  await pace(url);
  const res = await fetch(url, {
    method: "POST",
    headers: headers(url),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
  const json = await res.json();
  if (json.error) throw new Error(json.error.message || JSON.stringify(json.error));
  return json.result;
}

const call = (url, to, data) => rpc(url, { method: "eth_call", params: [{ to, data }, "latest"] });
const padAddress = (a) => "0x" + "0".repeat(24) + a.slice(2).toLowerCase();

async function evmSupply(chain) {
  const { rpc: url, token } = env[chain];
  if (!url) throw new Error(`no node for ${chain}: set RPC_URL_${chain.toUpperCase()} or TATUM_API_KEY`);
  if (!token) throw new Error(`TOKEN_ADDRESS_${chain.toUpperCase()} is not set`);
  const raw = await call(url, token, "0x18160ddd"); // totalSupply()
  return Number(BigInt(raw)) / 10 ** DECIMALS[chain];
}

async function evmBalance(chain, address) {
  const url = env[chain].rpc;
  if (!url) throw new Error(`no node for ${chain}: set RPC_URL_${chain.toUpperCase()} or TATUM_API_KEY`);
  const { token } = env[chain];
  if (!token) throw new Error(`TOKEN_ADDRESS_${chain.toUpperCase()} is not set`);
  const raw = await call(url, token, "0x70a08231" + padAddress(address).slice(2));
  return Number(BigInt(raw)) / 10 ** DECIMALS[chain];
}

async function solanaSupply() {
  const { rpc: url, token } = env.solana;
  if (!url) throw new Error("no node for solana: set RPC_URL_SOLANA or TATUM_API_KEY");
  if (!token) throw new Error("SOLANA_MINT is not set");
  const out = await rpc(url, { method: "getTokenSupply", params: [token] });
  return Number(out.value.amount) / 10 ** (out.value.decimals ?? DECIMALS.solana);
}

// Base units to whole coins. Used by the tests and by every reader.
export function toCoins(baseUnits, decimals) {
  return Number(BigInt(baseUnits)) / 10 ** decimals;
}

// The document's supply formula (§7.4), in one place.
//   effective = canonical - escrow + representations
// The invariant: representations may never be larger than the escrow.
export function computeSupply({ polygonSupply, escrow, baseSupply, solanaSupply }) {
  const representations = baseSupply + solanaSupply;
  const gap = representations - escrow;
  return {
    representations,
    gap: gap > 0 ? gap : 0,
    backed: gap <= 0,
    effectiveCirculating: polygonSupply - escrow + representations,
  };
}

// --- one report --------------------------------------------------------------
export async function bridgeReport(db, { dryRun = false } = {}) {
  const mode = bridgeMode();
  const led = ledgerSide(db);
  const base = {
    mode,
    provider: provider() || null,
    enabled: mode === "lock-mint",
    decimals: DECIMALS,
    ledger: led,
    note:
      mode === "lock-mint"
        ? "canonical coins are locked on polygon; base and solana hold mints that must be backed by that escrow"
        : "no bridge: each chain mints its own copy from the same ledger, so the three supplies are equal by construction",
  };

  // A provider name we do not know is a setting error, not a supply problem.
  if (mode === "lock-mint" && !PROVIDERS.includes(provider())) {
    return {
      ...base,
      state: "fail",
      reason: `BRIDGE_PROVIDER "${provider()}" is not one of ${PROVIDERS.join(", ")}`,
      chains: {},
    };
  }

  if (mode === "native" || dryRun) {
    return {
      ...base,
      state: "unchecked",
      reason: mode === "native" ? "no bridge is configured" : "dry run: the chains were not read",
      chains: Object.fromEntries(
        CHAINS.map((chain) => [
          chain,
          {
            chain,
            supply: null,
            escrow: null,
            ledger_supply: led[chain].minted,
            state: "unchecked",
          },
        ])
      ),
    };
  }

  const reads = {};
  const errors = [];
  const need = [
    ["polygon", () => evmSupply("polygon")],
    ["base", () => evmSupply("base")],
    ["solana", () => solanaSupply()],
  ];
  for (const [name, fn] of need) {
    try {
      reads[name] = await fn();
    } catch (err) {
      errors.push(`${name}: ${err.message}`);
    }
  }

  const escrow = escrowAddress();
  if (!escrow) errors.push("BRIDGE_ESCROW_POLYGON is not set");
  else {
    try {
      reads.escrow = await evmBalance("polygon", escrow);
    } catch (err) {
      errors.push(`escrow: ${err.message}`);
    }
  }

  // A map keyed by chain, so a reader can ask for chains.base without searching.
  const chains = Object.fromEntries(
    CHAINS.map((chain) => [
      chain,
      {
        chain,
        supply: reads[chain] ?? null,
        escrow: chain === "polygon" ? reads.escrow ?? null : null,
        ledger_supply: led[chain].minted,
        state: reads[chain] === undefined ? "unchecked" : "checked",
      },
    ])
  );

  if (errors.length) {
    return {
      ...base,
      state: "unchecked",
      reason: errors.join("; "),
      chains,
      representations: (reads.base ?? 0) + (reads.solana ?? 0),
    };
  }

  const { representations, gap, backed, effectiveCirculating } = computeSupply({
    polygonSupply: reads.polygon,
    escrow: reads.escrow,
    baseSupply: reads.base,
    solanaSupply: reads.solana,
  });
  const effective = effectiveCirculating;

  return {
    ...base,
    state: backed ? "ok" : "unbacked",
    chains,
    escrow_locked: reads.escrow,
    representations,
    // The document's formula (§7.4): canonical supply minus escrow, plus representations.
    effective_circulating: Number(effective.toFixed(9)),
    backed,
    gap: backed ? 0 : Number(gap.toFixed(9)),
    reason: backed ? null : `base and solana hold ${gap} more coins than the escrow locks`,
  };
}

// --- CLI ---------------------------------------------------------------------
const isMain = process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]));
if (isMain) {
  const args = process.argv.slice(2);
  const dbAt = args.indexOf("--db");
  const dbFile = dbAt >= 0 && args[dbAt + 1] ? args[dbAt + 1] : path.join("data", "ledger.db");
  const db = openLedger(dbFile);
  const report = await bridgeReport(db, { dryRun: args.includes("--dry-run") });

  if (args.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`\nbridge: ${report.mode}${report.provider ? ` (${report.provider})` : ""}`);
    console.log(`  ${report.note}`);
    for (const c of Object.values(report.chains)) {
      console.log(
        `  ${c.chain.padEnd(8)} on chain ${c.supply === null ? "  -  " : String(c.supply).padStart(6)}` +
          `   ledger ${String(c.ledger_supply).padStart(6)}` +
          (c.escrow === null ? "" : `   escrow ${c.escrow}`)
      );
    }
    if (report.state === "ok" || report.state === "unbacked") {
      console.log(`  locked ${report.escrow_locked}  representations ${report.representations}  effective ${report.effective_circulating}`);
    }
    console.log(`  state ${report.state}${report.reason ? `: ${report.reason}` : ""}\n`);
  }

  const dry = args.includes("--dry-run");
  if (report.state === "unbacked") process.exitCode = 2;
  else if (report.state === "fail") process.exitCode = 1; // a bad setting, not a supply problem
  else if (report.state === "unchecked" && report.enabled && !dry) process.exitCode = 1;
  else process.exitCode = 0;
}
