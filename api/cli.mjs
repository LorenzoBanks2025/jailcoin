// Operator CLI. Bootstrap and admin actions, no HTTP.
//
//   node api/cli.mjs create-key --name admin --role admin
//   node api/cli.mjs create-key --name game1 --role operator
//   node api/cli.mjs list-keys
//   node api/cli.mjs revoke --id 2
//   node api/cli.mjs treasury
//   node api/cli.mjs caps --wallet 10 --key 40
//   node api/cli.mjs pause | resume
//   node api/cli.mjs audit

import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { openLedger, CHAINS, DEFAULTS } from "../engine/db.mjs";

const DB = process.env.LEDGER_DB || path.join("data", "ledger.db");
const db = openLedger(DB);
const sha = (s) => createHash("sha256").update(s).digest("hex");
const nowIso = () => new Date().toISOString();

const [cmd, ...rest] = process.argv.slice(2);
const arg = (n, d) => {
  const i = rest.indexOf(`--${n}`);
  return i >= 0 && rest[i + 1] ? rest[i + 1] : d;
};

const cfg = (k, d = null) => {
  const r = db.prepare("select v from config where k = ?").get(k);
  return r ? r.v : d;
};
const setCfg = (k, v) =>
  db.prepare("insert into config (k, v) values (?, ?) on conflict(k) do update set v = excluded.v").run(k, String(v));

// Every minted coin lands in the treasury. Awards are the only thing that leaves it.
function treasury() {
  const minted = db.prepare("select coalesce(sum(amount),0) s from mint where chain = 'polygon'").get().s;
  const used = db.prepare("select coalesce(sum(amount),0) s from award where status != 'void'").get().s;
  return { minted, used, remaining: minted - used };
}

switch (cmd) {
  case "create-key": {
    const name = arg("name");
    const role = arg("role", "operator");
    if (!name) {
      console.error("usage: create-key --name <name> [--role admin|operator|reader]");
      process.exit(1);
    }
    if (!["admin", "operator", "reader"].includes(role)) {
      console.error("role must be admin, operator or reader");
      process.exit(1);
    }
    if (db.prepare("select 1 from api_key where name = ?").get(name)) {
      console.error(`key name '${name}' already exists`);
      process.exit(1);
    }
    const prefix = randomBytes(3).toString("hex");
    const key = `jc_${prefix}_${randomBytes(24).toString("base64url")}`;
    db.prepare("insert into api_key (name, prefix, hash, role, created_at) values (?,?,?,?,?)").run(
      name, prefix, sha(key), role, nowIso()
    );
    console.log(`\n  name  ${name}\n  role  ${role}\n  key   ${key}\n`);
    console.log("  Save it now. Only the hash is stored, so it cannot be shown again.\n");
    break;
  }
  case "list-keys": {
    const rows = db.prepare("select id, name, prefix, role, created_at, revoked_at, last_used_at from api_key order by id").all();
    if (!rows.length) console.log("no keys");
    for (const r of rows) {
      console.log(
        `${String(r.id).padStart(3)}  ${r.role.padEnd(8)} ${r.name.padEnd(20)} ${r.prefix}  ${r.revoked_at ? "REVOKED " + r.revoked_at : "live"}`
      );
    }
    break;
  }
  case "revoke": {
    const id = Number(arg("id"));
    if (!Number.isInteger(id)) { console.error("usage: revoke --id <n>"); process.exit(1); }
    const r = db.prepare("update api_key set revoked_at = ? where id = ? and revoked_at is null").run(nowIso(), id);
    console.log(r.changes ? `revoked key ${id}` : `no live key ${id}`);
    break;
  }
  case "treasury": {
    const t = treasury();
    console.log(`minted to the treasury ${t.minted} · awarded ${t.used} · left ${t.remaining}`);
    break;
  }
  case "caps": {
    const w = arg("wallet");
    const k = arg("key");
    for (const [name, v] of [["wallet", w], ["key", k]]) {
      if (v === undefined) continue;
      const n = Number(v);
      if (!Number.isInteger(n) || n < 0 || n > 1000) {
        console.error(`${name} cap must be a whole number 0-1000`);
        process.exit(1);
      }
    }
    if (w !== undefined) setCfg("cap_award_wallet_daily", Number(w));
    if (k !== undefined) setCfg("cap_award_key_daily", Number(k));
    console.log(
      `daily award caps: wallet ${cfg("cap_award_wallet_daily", DEFAULTS.cap_award_wallet_daily)} coins · key ${cfg("cap_award_key_daily", DEFAULTS.cap_award_key_daily)} coins`
    );
    break;
  }
  case "pause":
  case "resume": {
    db.prepare("insert into config (k,v) values ('paused',?) on conflict(k) do update set v=excluded.v").run(cmd === "pause" ? "1" : "0");
    console.log(`minter ${cmd === "pause" ? "paused" : "running"}`);
    break;
  }
  case "audit": {
    const rows = db.prepare("select * from audit order by id desc limit 20").all();
    for (const r of rows) console.log(`${r.at}  ${r.role || "-"}  ${r.method} ${r.path} -> ${r.status}  ${r.detail || ""}`);
    break;
  }
  case "chains":
    console.log(CHAINS.join(", "));
    break;
  default:
    console.log(`commands:
  create-key --name <name> [--role admin|operator|reader]
  list-keys | revoke --id <n>
  treasury
  caps [--wallet 10] [--key 40]
  pause | resume | audit | chains`);
}
