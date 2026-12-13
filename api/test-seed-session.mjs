// Test helper, used by api/smoke.sh only.
//
//   LEDGER_DB=/tmp/x.db node api/test-seed-session.mjs <wallet> <admin|holder> <token>
//
// Writes a session row straight into the database, so smoke.sh can test session auth without a
// real wallet key to sign with. Never use this on a live ledger.

import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const [wallet, role, token] = process.argv.slice(2);
if (!wallet || !role || !token) {
  console.error("usage: node api/test-seed-session.mjs <wallet> <role> <token>");
  process.exit(1);
}
if (!process.env.LEDGER_DB) {
  console.error("LEDGER_DB must point at a test database");
  process.exit(1);
}
if (!/^sess_[0-9a-f]{64}$/.test(token)) {
  console.error("token must look like sess_<64 hex>");
  process.exit(1);
}

const db = new DatabaseSync(process.env.LEDGER_DB);
const sha = (s) => createHash("sha256").update(s).digest("hex");
const iso = (ms) => new Date(ms).toISOString();
db.prepare("delete from session where token_hash = ?").run(sha(token));
db.prepare(
  "insert into session (wallet, token_hash, role, created_at, expires_at) values (?,?,?,?,?)"
).run(wallet, sha(token), role, iso(Date.now()), iso(Date.now() + 3_600_000));
console.log(`seeded a ${role} session for ${wallet}`);
db.close();
