// Tests for the part that mints. No network, no chain, no fixtures on disk to maintain:
// each test writes its own small snapshots and runs the real ingester against them.
//
//   node engine/test.mjs
//
// Rules under test:
//   episode n mints n coins (1, 2, 3, ...), on all three chains
//   every coin goes to the treasury, no pool split
//   a change needs 2 agreeing crawls; a suspect crawl writes nothing
//   a sent mint is not confirmed without a receipt

import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import { custodyOf, flagOf, isKnownStatus, CHAINS, openLedger } from "./db.mjs";
import { computeSupply, toCoins, DECIMALS } from "./bridge.mjs";
import { bridgeStep, safeStep } from "./daily-steps.mjs";

let pass = 0;
let fail = 0;

function eq(label, got, want) {
  const a = JSON.stringify(got);
  const b = JSON.stringify(want);
  if (a === b) {
    pass += 1;
    console.log(`PASS  ${label}`);
  } else {
    fail += 1;
    console.log(`FAIL  ${label}\n        got  ${a}\n        want ${b}`);
  }
}

function ok(label, cond, detail = "") {
  eq(label + (detail ? ` (${detail})` : ""), Boolean(cond), true);
}

// --- the pure rules ---------------------------------------------------------
eq("three chains: polygon, base, solana", CHAINS, ["polygon", "base", "solana"]);
eq("Incarcerated counts as in custody", custodyOf("Incarcerated Incarcerated"), "incarcerated");
eq("Incarcerated SCCP counts as in custody", custodyOf("Incarcerated SCCP"), "incarcerated");
eq("In Community is not in custody", custodyOf("In Community Probation"), "community");
eq("Warrant Absconded is not in custody", custodyOf("Warrant Absconded"), "community");
eq("SCCP becomes a flag", flagOf("Incarcerated SCCP"), "SCCP");
eq("plain Incarcerated has no flag", flagOf("Incarcerated Incarcerated"), null);
ok("a known status passes", isKnownStatus("Incarcerated Incarcerated"));
ok("an unknown status fails", !isKnownStatus("Deceased Pending Review"));

// --- the real ingester, on tiny snapshots -----------------------------------
const WORK = mkdtempSync(path.join(os.tmpdir(), "jailcoin-test-"));
const DB = path.join(WORK, "ledger.db");
const ROOT = process.cwd();
let snapNo = 0;

function writeSnap({ people, pages = 278 }) {
  const dir = path.join(WORK, `snap-${++snapNo}`);
  mkdirSync(dir, { recursive: true });
  const rows = people.map((p) => ({
    mdoc_number: p.mdoc,
    name: `Test, Person ${p.mdoc}`,
    status: p.status,
    location: p.facility || "Facility - Maine State Prison",
    earliest_release_date: "2030-01-01",
  }));
  writeFileSync(path.join(dir, "rows.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ pages, rows: rows.length }));
  return dir;
}

function ingest(dir, label) {
  const r = spawnSync(process.execPath, [path.join(ROOT, "engine", "run.mjs"), "--snapshot", dir, "--label", label, "--db", DB], {
    cwd: ROOT,
    encoding: "utf8",
  });
  return { code: r.status, out: (r.stdout || "") + (r.stderr || "") };
}

function q(sql, ...a) {
  const db = new DatabaseSync(DB);
  const r = db.prepare(sql).get(...a);
  db.close();
  return r;
}

function run(sql, ...a) {
  const db = new DatabaseSync(DB);
  db.prepare(sql).run(...a);
  db.close();
}

const perChain = () => q("select coalesce(sum(amount),0) s from mint where chain = 'polygon'").s;
const allChains = () => q("select coalesce(sum(amount),0) s from mint").s;

const INC = "Incarcerated Incarcerated";
const five = [
  { mdoc: "100001", status: INC },
  { mdoc: "100002", status: INC },
  { mdoc: "100003", status: INC },
  { mdoc: "100004", status: INC },
  { mdoc: "100005", status: INC },
];

// block 1: genesis. Episode 1 mints 1 coin, on each of the three chains, all to the treasury.
let r = ingest(writeSnap({ people: five }), "t1");
eq("genesis exits 0", r.code, 0);
eq("genesis opens 5 episodes", q("select count(*) c from episode").c, 5);
eq("genesis mints 5 coins on polygon", perChain(), 5);
eq("genesis mints 5 coins on all three chains", allChains(), 15);
eq("genesis writes 15 mint rows: 5 episodes x 3 chains", q("select count(*) c from mint").c, 15);
eq("every mint row goes to the treasury", q("select count(*) c from mint where destination != 'treasury'").c, 0);
eq("genesis leaves nothing pending", q("select count(*) c from pending").c, 0);

// A 5 person roster means one release is a 20 % drop. Raise the guard for the test snapshots so
// the small fixtures exercise the mint rule, not the roster-size guard (a 300x jump is still caught).
run("update config set v = '50' where k = 'max_row_change_pct'");

// the same label twice must not mint twice
r = ingest(writeSnap({ people: five }), "t1");
eq("a repeated label is refused", r.code, 0);
eq("a repeated label mints nothing", perChain(), 5);

// block 2: one release, seen once
const fourIn = five.map((p) => (p.mdoc === "100005" ? { ...p, status: "In Community Probation" } : p));
r = ingest(writeSnap({ people: fourIn }), "t2");
eq("a single release mints nothing", perChain(), 5);
eq("a single release closes no episode", q("select count(*) c from episode where closed_crawl is not null").c, 0);
eq("a single release is pending", q("select kind from pending").kind, "close");

// block 3: same state again -> the release counts
r = ingest(writeSnap({ people: fourIn }), "t3");
eq("a confirmed release closes 1 episode", q("select count(*) c from episode where closed_crawl is not null").c, 1);
eq("a release still mints nothing", perChain(), 5);
eq("the pending row is gone", q("select count(*) c from pending").c, 0);

// block 4: the same person comes back, seen once
r = ingest(writeSnap({ people: five }), "t4");
eq("a single return mints nothing", perChain(), 5);
eq("a single return is pending", q("select kind from pending").kind, "open");

// block 5: still back -> episode 2 mints 2 coins
r = ingest(writeSnap({ people: five }), "t5");
eq("a confirmed return mints 2", perChain(), 7);
eq("the second episode minted 2 coins", q("select amount from mint where episode_id = (select id from episode order by id desc limit 1) and chain = 'polygon'").amount, 2);
eq("the return is named a return", /returned 1/.test(r.out), true);
eq("the person has 2 episodes", q("select count(*) c from episode where person_key = (select person_key from episode group by person_key having count(*) > 1)").c, 2);
eq("the return adds 2 on every chain", allChains(), 21);

// a person who flips twice within the queue mints once, not twice
r = ingest(writeSnap({ people: [five[0], five[1], five[2], five[3]] }), "t6"); // 100005 out, seen once
r = ingest(writeSnap({ people: five }), "t7"); // back again: pending close is dropped
eq("a flip back before the count mints nothing", perChain(), 7);
eq("a flip back leaves nothing pending", q("select count(*) c from pending").c, 0);
eq("a flip back opens no episode", q("select max(episode_no) n from episode").n, 2);

// a third episode mints 3: release twice, then return twice
r = ingest(writeSnap({ people: [five[0], five[1], five[2], five[3]] }), "t8");
r = ingest(writeSnap({ people: [five[0], five[1], five[2], five[3]] }), "t9");
r = ingest(writeSnap({ people: five }), "t10");
r = ingest(writeSnap({ people: five }), "t11");
eq("episode 3 mints 3 coins", q("select amount from mint where episode_id = (select id from episode order by id desc limit 1) and chain = 'polygon'").amount, 3);
eq("supply after 1 + 2 + 3 episodes is 10", perChain(), 10);

// an unknown status stops the whole block
const before = perChain();
const odd = five.map((p) => (p.mdoc === "100001" ? { ...p, status: "Deceased Pending Review" } : p));
r = ingest(writeSnap({ people: odd }), "t12");
eq("an unknown status exits non-zero", r.code, 1);
eq("an unknown status says why", /does not know/.test(r.out), true);
eq("an unknown status writes no mints", perChain(), before);
eq("the suspect crawl is recorded", q("select suspect from crawl where label = 't12'").suspect, 1);

// a crawl with too few pages stops the block
r = ingest(writeSnap({ people: five, pages: 40 }), "t13");
eq("a short crawl exits non-zero", r.code, 1);
eq("a short crawl is recorded as suspect", q("select suspect from crawl where label = 't13'").suspect, 1);

// a huge jump in the roster stops the block
const many = Array.from({ length: 2000 }, (_, i) => ({ mdoc: String(200000 + i), status: INC }));
r = ingest(writeSnap({ people: many }), "t14");
eq("a 300x roster jump exits non-zero", r.code, 1);
eq("a 300x jump says why", /changed/.test(r.out), true);

// --- the confirm pass -------------------------------------------------------
// A hash in the ledger is not a receipt. With no RPC the pass must confirm nothing and say so.
run("update mint set tx_hash = '0x' || printf('%064d', 1) where id = (select min(id) from mint)");
const cleanEnv = { ...process.env, RPC_URL_POLYGON: "", RPC_URL_BASE: "", RPC_URL_SOLANA: "", TATUM_API_KEY: "" };
const c = spawnSync(process.execPath, [path.join(ROOT, "engine", "batch.mjs"), "--confirm", "--db", DB], {
  cwd: ROOT,
  encoding: "utf8",
  env: cleanEnv,
});
const cOut = (c.stdout || "") + (c.stderr || "");
eq("confirm exits 0 when it cannot check", c.status, 0);
eq("confirm confirms nothing without a receipt", q("select count(*) c from mint where confirmed_at is not null").c, 0);
eq("confirm says it did not check", /not checked/.test(cOut), true);

// a receipt that is still shallow must not confirm either
eq("confirm_blocks defaults to 12", q("select v from config where k = 'confirm_blocks'").v, "12");

// --- bridge supply accounting (§7.4) ----------------------------------------
const BRIDGE = path.join(ROOT, "engine", "bridge.mjs");

const s1 = computeSupply({ polygonSupply: 1000, escrow: 400, baseSupply: 200, solanaSupply: 200 });
eq("the document formula: 1000 - 400 + 200 + 200", s1.effectiveCirculating, 1000);
eq("representations are base + solana", s1.representations, 400);
eq("a funded escrow has no gap", s1.gap, 0);
eq("a funded escrow is backed", s1.backed, true);

const s2 = computeSupply({ polygonSupply: 1000, escrow: 400, baseSupply: 201, solanaSupply: 200 });
eq("one coin over the escrow is a gap of 1", s2.gap, 1);
eq("a gap is not backed", s2.backed, false);

eq("9 decimals: 200e9 base units is 200 coins", toCoins(200n * 10n ** 9n, 9), 200);
eq("18 decimals: 200e18 base units is 200 coins", toCoins(200n * 10n ** 18n, 18), 200);
eq("solana uses 9 decimals", DECIMALS.solana, 9);

const bridgeEnv = { ...cleanEnv, BRIDGE_PROVIDER: "", BRIDGE_ESCROW_POLYGON: "" };
const nativeRun = spawnSync(process.execPath, [BRIDGE, "--dry-run", "--json", "--db", DB], {
  cwd: ROOT,
  encoding: "utf8",
  env: bridgeEnv,
});
const nativeJson = JSON.parse(nativeRun.stdout);
eq("native mode exits 0", nativeRun.status, 0);
eq("native mode is not enabled", nativeJson.enabled, false);
eq("native mode says there is no bridge", /no bridge/.test(nativeJson.reason), true);
eq("native mode reports the ledger per chain", nativeJson.ledger.polygon.minted, perChain());

const lockEnv = {
  ...bridgeEnv,
  BRIDGE_PROVIDER: "layerzero",
  BRIDGE_ESCROW_POLYGON: "0x1111111111111111111111111111111111111111",
};
const lockRun = spawnSync(process.execPath, [BRIDGE, "--dry-run", "--json", "--db", DB], {
  cwd: ROOT,
  encoding: "utf8",
  env: lockEnv,
});
const lockJson = JSON.parse(lockRun.stdout);
eq("a lock-mint dry run exits 0", lockRun.status, 0);
eq("a lock-mint dry run reads no chain", lockJson.chains.base.state, "unchecked");
eq("a lock-mint dry run is unchecked, not a pass", lockJson.state, "unchecked");
eq("a lock-mint dry run still names the provider", lockJson.provider, "layerzero");

const badRun = spawnSync(process.execPath, [BRIDGE, "--dry-run", "--json", "--db", DB], {
  cwd: ROOT,
  encoding: "utf8",
  env: { ...bridgeEnv, BRIDGE_PROVIDER: "napkin" },
});
eq("an unknown provider exits 1", badRun.status, 1);

// --- the daily guard steps (§7.4, §9.3) -------------------------------------
// The daily job runs these two after reconcile. The report and the child process are
// injected here, so the exit codes and the pause rule are tested without a chain.
const stepLog = [];
const logger = (job, ok, detail, label) => {
  stepLog.push({ job, ok, detail, label });
  run(
    "insert into run_log (at, job, label, ok, detail) values (?,?,?,?,?)",
    new Date().toISOString(),
    job,
    label,
    ok ? 1 : 0,
    String(detail).slice(0, 500)
  );
};
const quiet = () => {};
const stepDb = openLedger(DB);
const pausedNow = () => q("select v from config where k = 'paused'").v;

let code = await bridgeStep({
  db: stepDb,
  dryRun: false,
  label: "t-bridge",
  log: logger,
  say: quiet,
  report: { mode: "native", enabled: false, state: "unchecked", reason: "no bridge is configured", chains: {} },
});
eq("a native bridge does not stop the cycle", code, 0);
eq("a native bridge does not pause the minter", pausedNow(), "0");
eq("the bridge step is logged", q("select ok from run_log where job = 'bridge' order by id desc limit 1").ok, 1);

code = await bridgeStep({
  db: stepDb,
  dryRun: false,
  label: "t-bridge-gap",
  log: logger,
  say: quiet,
  report: {
    mode: "lock-mint",
    provider: "layerzero",
    state: "unbacked",
    gap: 5,
    reason: "base and solana hold 5 more coins than the escrow locks",
    escrow_locked: 400,
    representations: 405,
    effective_circulating: 1000,
    chains: {},
  },
});
eq("an unbacked bridge exits 2", code, 2);
eq("an unbacked bridge pauses the minter", pausedNow(), "1");
eq("an unbacked bridge is logged as a failure", q("select ok from run_log where job = 'bridge' order by id desc limit 1").ok, 0);

run("update config set v = '0' where k = 'paused'");
code = await bridgeStep({
  db: stepDb,
  dryRun: false,
  label: "t-bridge-bad",
  log: logger,
  say: quiet,
  report: { mode: "lock-mint", provider: "napkin", state: "fail", reason: "BRIDGE_PROVIDER is not known", chains: {} },
});
eq("a bad bridge provider exits 1", code, 1);
eq("a bad bridge provider does not pause the minter", pausedNow(), "0");
eq("a bad bridge provider is logged as a failure", q("select ok from run_log where job = 'bridge' order by id desc limit 1").ok, 0);

const safePass = JSON.stringify({
  command: "check",
  ok: true,
  chains: [{ chain: "polygon", treasury: "0xabc", state: "pass", threshold: 2, owners: ["0xa", "0xb", "0xc"], minter_role: true, reasons: [] }],
  summary: { pass: 1, fail: 0, unchecked: 0 },
});
code = safeStep({ db: stepDb, root: ROOT, label: "t-safe", log: logger, say: quiet, run: () => ({ status: 0, stdout: safePass }) });
eq("a 2-of-3 Safe passes", code, 0);
eq("a passing Safe check does not pause", pausedNow(), "0");eq("a passing Safe check is logged", q("select ok from run_log where job = 'safe' order by id desc limit 1").ok, 1);

const safeFail = JSON.stringify({
  command: "check",
  ok: false,
  chains: [{ chain: "polygon", treasury: "0xabc", state: "fail", threshold: 1, owners: ["0xa"], minter_role: true, reasons: ["threshold 1 is below 2"] }],
  summary: { pass: 0, fail: 1, unchecked: 0 },
});
code = safeStep({ db: stepDb, root: ROOT, label: "t-safe-fail", log: logger, say: quiet, run: () => ({ status: 2, stdout: safeFail }) });
eq("a 1-of-1 treasury exits 2", code, 2);
eq("a 1-of-1 treasury pauses the minter", pausedNow(), "1");

run("update config set v = '0' where k = 'paused'");
code = safeStep({ db: stepDb, root: ROOT, label: "t-safe-unchecked", log: logger, say: quiet, run: () => ({ status: 1, stdout: "" }) });
eq("an unreadable Safe check exits 0", code, 0);
eq("an unreadable Safe check does not pause", pausedNow(), "0");

const emptyRoot = mkdtempSync(path.join(os.tmpdir(), "jailcoin-noroot-"));
code = safeStep({
  db: stepDb,
  root: emptyRoot,
  label: "t-safe-missing",
  log: logger,
  say: quiet,
  run: () => {
    throw new Error("safeStep must not run a missing script");
  },
});
eq("a missing ops/safe.mjs is skipped", code, 0);
eq("a missing ops/safe.mjs is logged as skipped", /skipped/.test(q("select detail from run_log where job = 'safe' order by id desc limit 1").detail), true);

console.log(`\npass ${pass}  fail ${fail}`);
process.exit(fail ? 1 : 0);
