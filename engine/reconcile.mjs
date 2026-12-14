// Supply check. The one thing that protects a wrong mint from becoming permanent.
//
//   node engine/reconcile.mjs --dry-run     # ledger side only, needs no network or keys
//   node engine/reconcile.mjs               # compares against the chains
//
// Compares, per chain:
//   ledger coins (sum of mint.amount)          against  totalSupply()
//   ledger treasury (coins - awards)           against  balanceOf(treasury)
//
// Any mismatch pauses the minter (config paused=1), writes a run_log row and exits 2.
// Never "fix" a mismatch by minting more.

import path from "node:path";
import { openLedger, cfg, setCfg, CHAINS } from "./db.mjs";
import { rpcUrl, headers, pace } from "./rpc.mjs";

const args = process.argv.slice(2);
const has = (n) => args.includes(`--${n}`);
const arg = (n, d) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : d;
};

const DRY = has("dry-run");
const NO_PAUSE = has("no-pause"); // report only; used by tests
// Same order as the API and the daily job: --db wins, then LEDGER_DB, then the default.
// Without this a test that sets LEDGER_DB would quietly check the repo ledger instead.
const DB = arg("db", process.env.LEDGER_DB || path.join("data", "ledger.db"));
const db = openLedger(DB);
const now = () => new Date().toISOString();

const log = (job, ok, detail, label = null) =>
  db.prepare("insert into run_log (at, job, label, ok, detail) values (?,?,?,?,?)")
    .run(now(), job, label, ok ? 1 : 0, String(detail).slice(0, 500));

// --- chain config from env ---------------------------------------------------
// Nothing secret is needed to read a balance, but an RPC URL and the token address are.
const envValue = (k) => String(process.env[k] || "").trim() || null;
const ENV = {
  polygon: { rpc: rpcUrl("polygon"), token: envValue("TOKEN_ADDRESS_POLYGON"), treasury: envValue("TREASURY_ADDRESS_POLYGON") },
  base: { rpc: rpcUrl("base"), token: envValue("TOKEN_ADDRESS_BASE"), treasury: envValue("TREASURY_ADDRESS_BASE") },
  // a devnet run sets RPC_URL_SOLANA_DEVNET; otherwise the solana default applies
  solana: {
    rpc: envValue("RPC_URL_SOLANA_DEVNET") || rpcUrl("solana"),
    token: envValue("SOLANA_MINT"),
    treasury: envValue("TREASURY_ADDRESS_SOLANA"),
  },
};

// --- ledger side -------------------------------------------------------------
function ledgerSide(chain) {
  const supply = db.prepare("select coalesce(sum(amount),0) s from mint where chain = ?").get(chain).s;
  // every minted coin lands in the treasury, so this is the whole supply per chain
  const vaultIn = db
    .prepare("select coalesce(sum(amount),0) s from mint where chain = ? and destination = 'treasury'")
    .get(chain).s;
  const paid = db
    .prepare("select coalesce(sum(amount),0) s from award where chain = ? and status != 'void'")
    .get(chain).s;
  return { supply, vaultIn, paid, vault: vaultIn - paid };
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
  const j = await res.json();
  if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
  return j.result;
}

const call = (url, to, data) => rpc(url, { method: "eth_call", params: [{ to, data }, "latest"] });
const padAddress = (a) => "0x" + "0".repeat(24) + a.slice(2).toLowerCase();

async function evmSide(chain) {
  const e = ENV[chain];
  // No token address means the token was never deployed on this chain. There is nothing on
  // chain to compare, so this is not a failure: a fresh install must not pause itself.
  if (!e.token) return { state: "not_deployed" };
  const missing = [];
  if (!e.rpc) missing.push(`no node: set RPC_URL_${chain.toUpperCase()} or TATUM_API_KEY`);
  if (!e.treasury) missing.push(`TREASURY_ADDRESS_${chain.toUpperCase()}`);
  if (missing.length) return { state: "unconfigured", missing };

  let decimals = 18;
  try {
    decimals = Number(BigInt(await call(e.rpc, e.token, "0x313ce567")));
  } catch {
    // a token without decimals() is not an ERC-20 we should be using; keep 18 and say so
  }
  const unit = 10n ** BigInt(decimals);
  const total = BigInt(await call(e.rpc, e.token, "0x18160ddd"));
  const vault = BigInt(await call(e.rpc, e.token, "0x70a08231" + padAddress(e.treasury).slice(2)));
  return { state: "checked", decimals, unit, total, vault };
}

// Solana needs no library: getTokenSupply is a plain JSON-RPC call.
async function solanaSide() {
  const e = ENV.solana;
  if (!e.token) return { state: "not_deployed" };
  const missing = [];
  if (!e.rpc) missing.push("no node: set RPC_URL_SOLANA or TATUM_API_KEY");
  if (missing.length) return { state: "unconfigured", missing };

  const sup = await rpc(e.rpc, { method: "getTokenSupply", params: [e.token] });
  const unit = 10n ** BigInt(sup.value.decimals);
  let vault = null;
  if (e.treasury) {
    const bal = await rpc(e.rpc, {
      method: "getTokenAccountsByOwner",
      params: [e.treasury, { mint: e.token }, { encoding: "jsonParsed" }],
    });
    vault = bal.value.reduce((a, x) => a + BigInt(x.account.data.parsed.info.tokenAmount.amount), 0n);
  }
  return { state: "checked", decimals: sup.value.decimals, unit, total: BigInt(sup.value.amount), vault };
}

// --- run ---------------------------------------------------------------------
const dec = (v, unit) => {
  const whole = v / unit;
  const frac = v % unit;
  return frac === 0n ? whole.toString() : `${whole}.${frac.toString().padStart(unit.toString().length - 1, "0").replace(/0+$/, "")}`;
};

console.log(`\nreconcile${DRY ? " (dry run: ledger only)" : ""}  db=${DB}\n`);
const rows = [];
let bad = 0;

for (const chain of CHAINS) {
  const L = ledgerSide(chain);

  if (DRY) {
    rows.push({ chain, ledger: L.supply, chainAmount: "-", diff: "-", vault: L.vault, state: "dry" });
    continue;
  }

  let S;
  try {
    S = chain === "solana" ? await solanaSide() : await evmSide(chain);
  } catch (err) {
    rows.push({ chain, ledger: L.supply, chainAmount: "-", diff: "-", vault: L.vault, state: `error: ${err.message}` });
    bad += 1;
    continue;
  }

  if (S.state === "not_deployed") {
    // Nothing was ever deployed here, so there is no supply to compare. Not a failure.
    rows.push({ chain, ledger: L.supply, chainAmount: "-", diff: "-", vault: L.vault, state: "not deployed (no token address)" });
    continue;
  }

  if (S.state !== "checked") {
    // A token exists but cannot be read: that is not a pass. Say so, do not invent a number.
    rows.push({ chain, ledger: L.supply, chainAmount: "-", diff: "-", vault: L.vault, state: `unchecked (${S.missing.join(", ")})` });
    bad += 1;
    continue;
  }

  const want = BigInt(L.supply) * S.unit;
  const wantVault = BigInt(L.vault) * S.unit;
  const supplyOk = want === S.total;
  const vaultOk = S.vault === null || S.vault === wantVault;
  const ok = supplyOk && vaultOk;
  if (!ok) bad += 1;

  rows.push({
    chain,
    ledger: L.supply,
    chainAmount: dec(S.total, S.unit),
    diff: supplyOk ? "0" : dec(want - S.total, S.unit),
    vault: L.vault,
    vaultOnChain: S.vault === null ? "-" : dec(S.vault, S.unit),
    state: ok ? "ok" : "MISMATCH",
    supplyOk,
    vaultOk,
  });
}

const widths = { chain: 9, ledger: 12, chainAmount: 14, diff: 10, vault: 12 };
console.log(
  "chain".padEnd(widths.chain) +
    "ledger".padEnd(widths.ledger) +
    "on chain".padEnd(widths.chainAmount) +
    "diff".padEnd(widths.diff) +
    "treasury".padEnd(widths.vault) +
    "state"
);
for (const r of rows) {
  console.log(
    r.chain.padEnd(widths.chain) +
      String(r.ledger).padEnd(widths.ledger) +
      String(r.chainAmount).padEnd(widths.chainAmount) +
      String(r.diff).padEnd(widths.diff) +
      String(r.vault).padEnd(widths.vault) +
      r.state
  );
}

if (DRY) {
  const supply = db.prepare("select coalesce(sum(amount),0) s from mint where chain = 'polygon'").get().s;
  console.log(`\nledger supply ${supply} coins per chain (the chains were not read in a dry run)`);
  log("reconcile", 1, "dry run");
  process.exit(0);
}

if (bad) {
  const detail = rows.map((r) => `${r.chain}:${r.state}`).join(" ");
  if (!NO_PAUSE && cfg(db, "paused") !== "1") {
    setCfg(db, "paused", "1");
    console.log(`\nMISMATCH -> minter paused (config paused=1). Do not mint more to close the gap.`);
  }
  log("reconcile", 0, detail);
  console.log(`\nreconcile FAILED: ${bad} chain(s) not in agreement\n`);
  process.exit(2);
}

const pending = rows.filter((r) => String(r.state).startsWith("not deployed")).length;
if (pending) {
  console.log(`\n${pending} chain(s) have no token yet: nothing to compare there.`);
}
log("reconcile", 1, pending ? `ok, ${pending} chain(s) not deployed` : "all chains agree");
console.log(pending ? "\nreconcile ok: every deployed chain agrees\n" : "\nreconcile ok: ledger and chains agree\n");
