// The ledger guard protects the database across a deploy. These tests use a real sqlite file
// and a temporary data directory, so every case is a real copy or a real restore.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const require_read = (file) => readFileSync(file, "utf8");
import { tmpdir } from "node:os";
import path from "node:path";

let pass = 0;
let fail = 0;
const ok = (label, cond, extra = "") => {
  if (cond) {
    pass += 1;
    console.log(`PASS  ${label}`);
  } else {
    fail += 1;
    console.log(`FAIL  ${label}${extra ? `  ${extra}` : ""}`);
  }
};

const GUARD = "ops/docker/ledger-guard.sh";
const fresh = () => mkdtempSync(path.join(tmpdir(), "jailcoin-guard-"));

// A real ledger file, made the same way the app makes one.
async function makeDb(dir) {
  const { openLedger } = await import("../engine/db.mjs");
  const file = path.join(dir, "ledger.db");
  const db = openLedger(file);
  db.prepare("insert into config (k, v) values ('guard_marker', 'kept') on conflict(k) do update set v = excluded.v").run();
  db.close();
  return file;
}

function guard(env) {
  // A mark inside the temporary directory, so one test cannot skip a copy another test expects.
  const mark = env.LEDGER_GUARD_MARK ?? path.join(env.DATA_DIR, ".guard-mark");
  return {
    out: execFileSync("sh", [GUARD], {
      env: { PATH: process.env.PATH, LEDGER_GUARD_MARK: mark, ...env },
      encoding: "utf8",
    }),
  };
}

const marker = async (file) => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file);
  try {
    return db.prepare("select v from config where k = 'guard_marker'").get()?.v ?? null;
  } finally {
    db.close();
  }
};

// 1. A ledger that is there gets copied before the app opens it.
{
  const dir = fresh();
  const db = await makeDb(dir);
  const r = guard({ DATA_DIR: dir, LEDGER_DB: db });
  const copies = readdirSync(path.join(dir, "backups")).filter((f) => f.endsWith(".db"));
  ok("a present ledger gets one copy", copies.length === 1, String(copies));
  ok("the guard says it copied", /copied to/.test(r.out), r.out.trim());
  ok("the ledger itself is untouched", (await marker(db)) === "kept");
  rmSync(dir, { recursive: true, force: true });
}

// 2. A missing ledger comes back from the newest copy, with its data.
{
  const dir = fresh();
  const db = await makeDb(dir);
  guard({ DATA_DIR: dir, LEDGER_DB: db });
  rmSync(db, { force: true });
  const r = guard({ DATA_DIR: dir, LEDGER_DB: db });
  ok("a missing ledger is restored", existsSync(db));
  ok("the guard says it restored", /restored/.test(r.out), r.out.trim());
  ok("the restored ledger still has its rows", (await marker(db)) === "kept");
  rmSync(dir, { recursive: true, force: true });
}

// 3. Writes that sit in the -wal file survive the round trip. A copy without the WAL is a
//    copy of an older ledger, which is the one bug this guard must not have.
{
  const dir = fresh();
  const db = await makeDb(dir);
  const { DatabaseSync } = await import("node:sqlite");
  const live = new DatabaseSync(db);
  live.exec("pragma journal_mode = wal;");
  live.prepare("update config set v = 'in the wal' where k = 'guard_marker'").run();
  // The handle stays open, so the write is still in -wal when the guard copies.
  ok("the wal file exists at copy time", existsSync(`${db}-wal`));
  guard({ DATA_DIR: dir, LEDGER_DB: db });
  live.close();
  rmSync(db, { force: true });
  rmSync(`${db}-wal`, { force: true });
  guard({ DATA_DIR: dir, LEDGER_DB: db });
  ok("a write held in the wal survives the round trip", (await marker(db)) === "in the wal", String(await marker(db)));
  rmSync(dir, { recursive: true, force: true });
}

// 4. LEDGER_RESTORE=0 leaves an empty start alone: a deliberate reset must stay a reset.
{
  const dir = fresh();
  const db = await makeDb(dir);
  guard({ DATA_DIR: dir, LEDGER_DB: db });
  rmSync(db, { force: true });
  const r = guard({ DATA_DIR: dir, LEDGER_DB: db, LEDGER_RESTORE: "0" });
  ok("restore off leaves the ledger missing", !existsSync(db));
  ok("restore off says a copy exists", /set LEDGER_RESTORE=1/.test(r.out), r.out.trim());
  rmSync(dir, { recursive: true, force: true });
}

// 5. Copies are capped, so a daily deploy does not fill the disk.
{
  const dir = fresh();
  const db = await makeDb(dir);
  const backups = path.join(dir, "backups");
  for (let i = 1; i <= 12; i += 1) {
    execFileSync("mkdir", ["-p", backups]);
    writeFileSync(path.join(backups, `ledger-2020${String(i).padStart(2, "0")}01T000000Z.db`), "old");
  }
  guard({ DATA_DIR: dir, LEDGER_DB: db, LEDGER_BACKUPS_KEEP: "10" });
  const left = readdirSync(backups).filter((f) => f.endsWith(".db"));
  ok("old copies are pruned to the cap", left.length === 10, String(left.length));
  rmSync(dir, { recursive: true, force: true });
}

// 6. A ledger outside the data disk is named in the log: that is the path a deploy loses.
{
  const dir = fresh();
  const outside = fresh();
  const db = await makeDb(outside);
  const r = guard({ DATA_DIR: dir, LEDGER_DB: db });
  ok("a ledger off the disk is a warning", /not under the data disk/.test(r.out), r.out.trim());
  rmSync(dir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
}

// 6b. The pepper and the wallet vault are copied and restored too. A vault without its file
//     strands every wallet, so a deploy must not lose it either.
{
  const dir = fresh();
  const db = await makeDb(dir);
  writeFileSync(path.join(dir, "pepper.txt"), "pepper-value");
  writeFileSync(path.join(dir, "wallets.vault.json"), '{"v":1,"secret":"x"}');
  const r = guard({ DATA_DIR: dir, LEDGER_DB: db });
  const backups = readdirSync(path.join(dir, "backups"));
  ok("the pepper is copied", backups.some((f) => f.startsWith("pepper.txt-")), String(backups));
  ok("the vault is copied", backups.some((f) => f.startsWith("wallets.vault.json-")), String(backups));
  ok("the copy is named in the log", /copied wallets.vault.json/.test(r.out), r.out.trim());

  // Delete both and start again: the guard must put them back before the app opens.
  rmSync(path.join(dir, "pepper.txt"));
  rmSync(path.join(dir, "wallets.vault.json"));
  rmSync(db, { force: true });
  const again = guard({ DATA_DIR: dir, LEDGER_DB: db });
  ok("the pepper comes back", require_read(path.join(dir, "pepper.txt")) === "pepper-value");
  ok("the vault comes back", require_read(path.join(dir, "wallets.vault.json")) === '{"v":1,"secret":"x"}');
  ok("the restore is named in the log", /restored wallets.vault.json/.test(again.out), again.out.trim());
  rmSync(dir, { recursive: true, force: true });
}

// 6c. The vault can go missing while the ledger stays. The restore must not wait for the ledger.
{
  const dir = fresh();
  const db = await makeDb(dir);
  writeFileSync(path.join(dir, "wallets.vault.json"), '{"v":1,"secret":"y"}');
  guard({ DATA_DIR: dir, LEDGER_DB: db });
  rmSync(path.join(dir, "wallets.vault.json"));
  const r = guard({ DATA_DIR: dir, LEDGER_DB: db });
  ok("a vault lost on its own comes back", existsSync(path.join(dir, "wallets.vault.json")));
  ok("that restore is named in the log", /restored wallets.vault.json/.test(r.out), r.out.trim());
  ok("the ledger stays put", existsSync(db));
  rmSync(dir, { recursive: true, force: true });
}

// 6d. A vault outside the data disk is named, because the panel would look healthy until a deploy.
{
  const dir = fresh();
  const outside = fresh();
  const db = await makeDb(dir);
  writeFileSync(path.join(outside, "wallets.vault.json"), '{"v":1}');
  const r = guard({ DATA_DIR: dir, LEDGER_DB: db, WALLET_VAULT: path.join(outside, "wallets.vault.json") });
  ok("a vault off the disk is a warning", /WARNING: the vault .* is not under the data disk/.test(r.out), r.out.trim());
  ok("the vault path is printed on every start", /vault .*wallets.vault.json \(/.test(r.out), r.out.trim());
  rmSync(dir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
}

// 6e. A data directory inside the image is said out loud: that is the folder a deploy wipes.
//     In this test the directory is on the same device as /, so the warning must appear.
{
  const dir = fresh();
  writeFileSync(path.join(dir, "pepper.txt"), "p");
  const r = guard({ DATA_DIR: dir, LEDGER_DB: path.join(dir, "ledger.db") });
  ok("a data folder that is not a mount is a warning", /WARNING: .* is not a mounted disk/.test(r.out), r.out.trim());
  ok("the warning names the mount path", r.out.includes(dir), r.out.trim());
  rmSync(dir, { recursive: true, force: true });
}

// 7. The entrypoint and start.sh both run the guard. One start must make one copy, not two:
//    a deploy should not push a real backup out of the ten it keeps.
{
  const dir = fresh();
  const db = await makeDb(dir);
  const first = guard({ DATA_DIR: dir, LEDGER_DB: db });
  const second = guard({ DATA_DIR: dir, LEDGER_DB: db });
  const copies = readdirSync(path.join(dir, "backups")).filter((f) => f.endsWith(".db"));
  ok("a second run in the same start copies nothing", copies.length === 1, String(copies.length));
  ok("the second run says it skipped", /skipping/.test(second.out), second.out.trim());
  ok("the first run still copied", /copied to/.test(first.out), first.out.trim());
  rmSync(dir, { recursive: true, force: true });
}

// 8. Nothing at all: say so, and do not fail. The app creates the empty ledger.
{
  const dir = fresh();
  const r = guard({ DATA_DIR: dir, LEDGER_DB: path.join(dir, "ledger.db") });
  ok("a first start does not fail", /will create an empty ledger/.test(r.out), r.out.trim());
  rmSync(dir, { recursive: true, force: true });
}

console.log(`pass ${pass}  fail ${fail}`);
if (fail) process.exit(1);
