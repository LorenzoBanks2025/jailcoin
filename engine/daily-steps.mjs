// The two guard steps at the end of the daily cycle, kept in one small module so they
// can be tested without crawling or touching a chain.
//
//   bridgeStep  the design document's backing invariant (§7.4): the base and solana
//               representations must never be larger than the polygon escrow.
//   safeStep    the treasury must be a 2-of-N Safe that holds MINTER_ROLE (§9.3).
//
// Both take a `log(job, ok, detail, label)` and a `say(line)` so the caller decides
// where the output goes. Both return an exit code: 0 ok, 1 a setting problem,
// 2 stop the cycle (and the minter is paused).

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { setCfg } from "./db.mjs";
import { bridgeReport } from "./bridge.mjs";

// A bridge that is not configured (native) is not a failure.
export async function bridgeStep({
  db,
  dryRun,
  label,
  log,
  say = console.log,
  report = null,
  reportFn = bridgeReport,
}) {
  let r = report;
  if (!r) {
    try {
      r = await reportFn(db, { dryRun });
    } catch (err) {
      r = { state: "fail", mode: "unknown", reason: err.message, chains: {} };
    }
  }

  say(`  mode ${r.mode}${r.provider ? ` (${r.provider})` : ""}  state ${r.state}${r.reason ? `: ${r.reason}` : ""}`);
  for (const c of Object.values(r.chains || {})) {
    const onChain = c.supply === null || c.supply === undefined ? "-" : c.supply;
    say(`  ${String(c.chain).padEnd(8)} on chain ${onChain}   ledger ${c.ledger_supply}`);
  }
  if (r.state === "ok" || r.state === "unbacked") {
    say(`  locked ${r.escrow_locked}  representations ${r.representations}  effective ${r.effective_circulating}`);
  }

  if (r.state === "unbacked") {
    setCfg(db, "paused", "1");
    say(`  FAILED: the representations exceed the escrow by ${r.gap} — minter paused`);
    log("bridge", 0, `unbacked by ${r.gap}: ${r.reason}`, label);
    return 2;
  }
  if (r.state === "fail") {
    say(`  FAILED: ${r.reason}`);
    log("bridge", 0, `bad setting: ${r.reason}`, label);
    return 1;
  }
  log("bridge", 1, `state ${r.state}${r.reason ? `: ${r.reason}` : ""}`, label);
  return 0;
}

const defaultRun = (file) =>
  spawnSync(process.execPath, [file, "check", "--json"], {
    cwd: process.cwd(),
    encoding: "utf8",
    timeout: 30_000,
  });

// A pass is fine. "unchecked" is not a failure but must be printed as one. A real
// failure (the treasury is a plain wallet, threshold below 2, no MINTER_ROLE) stops
// the cycle and pauses the minter.
export function safeStep({ db, root, label, log, say = console.log, run = defaultRun }) {
  const file = path.join(root, "ops", "safe.mjs");
  if (!existsSync(file)) {
    say("  skipped: ops/safe.mjs does not exist");
    log("safe", 1, "skipped: no ops/safe.mjs", label);
    return 0;
  }

  const r = run(file);
  const out = `${r.stdout || ""}${r.stderr || ""}`.trim();
  let body = null;
  try {
    body = JSON.parse(r.stdout || "");
  } catch {}

  if (body?.summary) {
    say(`  pass ${body.summary.pass}  fail ${body.summary.fail}  unchecked ${body.summary.unchecked}`);
  }
  for (const c of body?.chains || []) {
    const mark = c.state === "pass" ? "PASS" : c.state === "fail" ? "FAIL" : "----";
    say(`  ${mark}  ${String(c.chain).padEnd(8)} ${c.treasury || "(no address)"}${c.threshold ? `  ${c.threshold}-of-${(c.owners || []).length}` : ""}`);
    for (const reason of c.reasons || []) say(`        ${reason}`);
  }
  if (!body) {
    const tail = out.split("\n").slice(-3).join(" | ");
    if (tail) say(`  ${tail}`);
  }

  if (r.status === 2) {
    setCfg(db, "paused", "1");
    say("  FAILED: the treasury is not a 2-of-N Safe holding MINTER_ROLE — minter paused");
    log("safe", 0, `fail: ${body ? `pass ${body.summary.pass}, fail ${body.summary.fail}` : out.slice(-200)}`, label);
    return 2;
  }
  if (r.status === 0) {
    log("safe", 1, "pass", label);
    return 0;
  }
  // exit 1 is "nothing could be checked": a missing RPC, or no treasury address yet.
  say("  unchecked: the Safe could not be read (no RPC, or no treasury address)");
  log("safe", 1, "unchecked: nothing could be checked", label);
  return 0;
}
