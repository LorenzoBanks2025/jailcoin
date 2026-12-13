// One command for the whole daily cycle: crawl -> ingest -> anchor -> batch -> reconcile.
//
//   node engine/daily.mjs                      # real run, sends transactions
//   node engine/daily.mjs --no-send            # real crawl, builds batches, sends nothing
//   node engine/daily.mjs --dry-run            # no crawl and no writes: checks only
//   node engine/daily.mjs --label 2026-12-15   # force the block label
//
// One lock, one log row per step, stop on the first failure.
// Exit codes: 0 ok · 1 a step failed · 3 another cycle holds the lock.

import { spawnSync } from "node:child_process";
import { openSync, closeSync, writeSync, readFileSync, existsSync, unlinkSync, mkdirSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { openLedger } from "./db.mjs";
import { bridgeStep, safeStep } from "./daily-steps.mjs";

const ROOT = process.cwd();
const args = process.argv.slice(2);
const has = (n) => args.includes(`--${n}`);
const arg = (n, d) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : d;
};

const DRY = has("dry-run");
const SEND = !has("no-send") && !DRY;
const DB = arg("db", path.join("data", "ledger.db"));
const LOCK = path.join("data", ".daily.lock");
mkdirSync("data", { recursive: true });

// --- lock: one cycle at a time, even if cron and a human both press go -------
function takeLock() {
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(LOCK, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return true;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      const pid = Number(readFileSync(LOCK, "utf8").trim() || 0);
      let alive = false;
      if (pid > 0) {
        try {
          process.kill(pid, 0);
          alive = true;
        } catch {
          alive = false;
        }
      }
      if (alive) {
        console.error(`another cycle is running (pid ${pid}, lock ${LOCK})`);
        return false;
      }
      console.error(`stale lock from pid ${pid}, taking it`);
      unlinkSync(LOCK);
    }
  }
  return false;
}

if (!takeLock()) process.exit(3);
process.on("exit", () => {
  try {
    if (existsSync(LOCK) && readFileSync(LOCK, "utf8").trim() === String(process.pid)) unlinkSync(LOCK);
  } catch {}
});

const db = openLedger(DB);
const now = () => new Date().toISOString();
const log = (job, ok, detail, label = null) =>
  db.prepare("insert into run_log (at, job, label, ok, detail) values (?,?,?,?,?)")
    .run(now(), job, label, ok ? 1 : 0, String(detail || "").slice(0, 500));

// --- label: the block name. One per day, UTC. -------------------------------
// Where the crawl writes. On a server the repo directory is read-only (the container runs as
// an unprivileged user), so SNAPSHOT_ROOT points at the writable disk instead.
const SNAPSHOT_ROOT = process.env.SNAPSHOT_ROOT
  ? path.resolve(ROOT, process.env.SNAPSHOT_ROOT)
  : path.join("scraper", "data", "snapshots");

function newestSnapshot() {
  const dir = path.resolve(ROOT, SNAPSHOT_ROOT);
  if (!existsSync(dir)) return null;
  const dirs = readdirSync(dir)
    .filter((d) => existsSync(path.join(dir, d, "rows.jsonl")))
    .map((d) => ({ d, m: statSync(path.join(dir, d)).mtimeMs }))
    .sort((a, b) => b.m - a.m);
  return dirs.length ? dirs[0].d : null;
}

// A dry run follows the newest block already in the ledger, not the newest folder name.
// Folder names and block labels are not the same string (sim-2026-12-15 vs 2026-12-15).
const lastLabel = () => db.prepare("select label from crawl order by id desc limit 1").get()?.label || null;
const LABEL = arg("label", DRY ? lastLabel() || newestSnapshot() : new Date().toISOString().slice(0, 10));
if (!LABEL) {
  console.error("no snapshot to replay and no --label given");
  process.exit(1);
}
// The snapshot directory and the block label are two things. A real run writes the crawl
// into snapshots/<label>. A replay uses any snapshot you point it at.
const LABEL_SNAP = path.join(SNAPSHOT_ROOT, LABEL);
const NEWEST = newestSnapshot();
const EXPLICIT_SNAP = arg("snapshot");
// A real run has not crawled yet, so its snapshot cannot exist: the crawl step below
// writes it. Only check it afterwards. A dry run and an explicit path must exist now.
const SNAP = EXPLICIT_SNAP ||
  (DRY
    ? existsSync(path.join(LABEL_SNAP, "rows.jsonl"))
      ? LABEL_SNAP
      : NEWEST && path.join(SNAPSHOT_ROOT, NEWEST)
    : LABEL_SNAP);
const snapReady = (p) => Boolean(p) && existsSync(path.join(p, "rows.jsonl"));
if ((DRY || EXPLICIT_SNAP) && !snapReady(SNAP)) {
  console.error(`no snapshot to replay for label ${LABEL} (looked in ${SNAP || LABEL_SNAP}). Pass --snapshot <dir>.`);
  process.exit(1);
}

// --- steps -------------------------------------------------------------------
function step(job, cmd, cmdArgs, cwd = ROOT) {
  console.log(`\n=== ${job} ===  ${path.basename(cmd)} ${cmdArgs.join(" ")}`);
  const t0 = Date.now();
  const r = spawnSync(cmd, cmdArgs, { cwd, encoding: "utf8", timeout: 45 * 60 * 1000 });
  const out = `${r.stdout || ""}${r.stderr || ""}`.trim();
  if (out) console.log(out);
  const ms = Date.now() - t0;
  const ok = r.status === 0;
  const tail = out.split("\n").slice(-4).join(" | ");
  log(job, ok, `${r.status === null ? `signal ${r.signal}` : `exit ${r.status}`} in ${ms}ms: ${tail}`, LABEL);
  if (!ok) {
    console.error(`\n${job} FAILED (exit ${r.status}${r.signal ? `, ${r.signal}` : ""}) — stopping the cycle`);
    process.exit(1);
  }
  return out;
}

const node = process.execPath;
console.log(`daily cycle  label=${LABEL}  ${DRY ? "DRY RUN" : SEND ? "sending" : "no-send"}`);
log("cycle", 1, `start (${DRY ? "dry-run" : SEND ? "send" : "no-send"})`);

// 1. crawl. Runs inside scraper/ because that is where cheerio lives.
//    The session cookie is part of crawl.mjs itself: GET search.pl, then POST results.pl.
if (DRY) {
  console.log(`\n=== crawl ===  skipped (--dry-run), replaying ${SNAP}`);
  log("crawl", 1, "skipped (dry-run)");
} else {
  // --out is absolute on a server, so the crawl does not depend on its own working directory.
  step("crawl", node, ["crawl.mjs", "--out", path.resolve(ROOT, SNAPSHOT_ROOT, LABEL)], path.join(ROOT, "scraper"));
  // The crawl exited 0, so it should have written the rows. If it did not, stop here:
  // ingest would otherwise fail with a less useful message.
  if (!snapReady(SNAP)) {
    console.error(`crawl finished but wrote no rows to ${SNAP} — stopping the cycle`);
    log("crawl", 0, `no rows.jsonl in ${SNAP}`, LABEL);
    process.exit(1);
  }
}

// 2. ingest and 3. anchor. Both write. A dry run must not write, or a "test" replay
//    becomes a real block with its own anchor, and the count on the dashboard is wrong.
if (DRY) {
  console.log(`\n=== ingest ===  skipped (--dry-run: no writes), would replay ${SNAP}`);
  log("ingest", 1, "skipped (dry-run)");
  console.log("\n=== anchor ===  skipped (--dry-run: no writes)");
  log("anchor", 1, "skipped (dry-run)");
} else {
  // Exit 0 with "already ingested" is not an error: the label is the guard.
  step("ingest", node, [path.join("engine", "run.mjs"), "--snapshot", SNAP, "--label", LABEL, "--db", DB]);
  step("anchor", node, [path.join("engine", "anchor.mjs"), "--label", LABEL, "--db", DB]);
}

// 4. batch. Optional: the ledger is useful before its token exists.
if (existsSync(path.join(ROOT, "engine", "batch.mjs"))) {
  const bArgs = [path.join("engine", "batch.mjs"), "--label", LABEL, "--db", DB];
  if (SEND) bArgs.push("--send");
  step("batch", node, bArgs);
} else {
  console.log("\n=== batch ===  skipped: engine/batch.mjs does not exist yet");
  log("batch", 1, "skipped: no batcher");
}

// 4b. confirm. A mint is not confirmed until its receipt has confirm_blocks behind it.
if (SEND && existsSync(path.join(ROOT, "engine", "batch.mjs"))) {
  step("confirm", node, [path.join("engine", "batch.mjs"), "--confirm", "--db", DB]);
} else {
  const why = SEND ? "no batcher" : DRY ? "dry run: nothing was sent" : "no-send: nothing was sent";
  console.log(`\n=== confirm ===  skipped (${why})`);
  log("confirm", 1, `skipped (${why})`);
}

// 5. reconcile. A dry run still checks the ledger arithmetic, it just cannot read the chains.
step("reconcile", node, [path.join("engine", "reconcile.mjs"), "--db", DB, ...(DRY ? ["--dry-run"] : [])]);

// 6. bridge backing (§7.4). No network on a dry run or a no-send run.
//    A gap pauses the minter and makes this cycle exit 2. Native mode is not a failure.
console.log("\n=== bridge ===");
let exitCode = 0;
exitCode = Math.max(
  exitCode,
  await bridgeStep({ db, dryRun: DRY || !SEND, label: LABEL, log })
);

// 7. treasury multisig (§9.3). Skipped when ops/safe.mjs is absent.
console.log("\n=== safe ===");
exitCode = Math.max(
  exitCode,
  safeStep({ db, root: ROOT, label: LABEL, log })
);

log("cycle", exitCode ? 0 : 1, exitCode ? `done with exit ${exitCode}` : "done");
console.log(`\ndaily cycle ${exitCode ? `finished with exit ${exitCode}` : "done"}: ${LABEL}\n`);
process.exitCode = exitCode;
