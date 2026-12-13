// Builds a small throwaway ledger so the API smoke run needs no real data.
//
//   node api/fixture.mjs          # prints the path of the ledger it made
//
// 60 people in custody at a genesis block, labelled 2026-12-13, so every public,
// admin and award route has something to read. Nothing personal: the numbers are
// 100000.. and the names are "Fixture n". The pepper is written next to the ledger
// inside a temp folder, and the folder is never reused.

import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import path from "node:path";

const root = process.cwd();
const dir = mkdtempSync(path.join(tmpdir(), "jailcoin-fixture-"));
const db = path.join(dir, "ledger.db");

const person = (i, status) => ({
  mdoc_number: String(100000 + i),
  name: `Fixture ${i}`,
  status,
  location: "Fixture Unit",
  earliest_release_date: "2030-01-01",
});

const snapshot = path.join(dir, "snap");
mkdirSync(snapshot);
const rows = [];
for (let i = 0; i < 60; i++) rows.push(person(i, "Incarcerated"));
for (let i = 60; i < 70; i++) rows.push(person(i, "In Community"));
writeFileSync(path.join(snapshot, "rows.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
writeFileSync(path.join(snapshot, "meta.json"), JSON.stringify({ pages: 300 }));

const run = (args) => {
  const r = spawnSync(process.execPath, args, { cwd: root, encoding: "utf8" });
  if (r.status !== 0) {
    process.stderr.write(`${r.stdout || ""}${r.stderr || ""}`);
    process.exit(r.status ?? 1);
  }
  return r.stdout || "";
};

run(["engine/run.mjs", "--snapshot", snapshot, "--label", "2026-12-13", "--db", db]);
run(["engine/anchor.mjs", "--label", "2026-12-13", "--db", db]);

process.stdout.write(db);
