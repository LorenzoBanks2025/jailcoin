// Ledger for JailCoin episode tracking.
// SQLite now; the schema maps 1:1 to the Postgres tables in docs/JAILCOIN-PLAN.md §4.
//
// Rules implemented here (see docs/RULES.md):
//   genesis block  -> 1 coin per row that is `Incarcerated`
//   later blocks   -> episode n mints n coins (1, 2, 3, ...), release 0 coins
//   a release is recorded as a closed episode, never as a mint
//   every coin goes to the treasury; awards leave the treasury, they never mint
//   a change must be seen on 2 crawls in a row before it counts (confirmed)

import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

// Polygon is the canonical chain. Base and Solana hold the same coins.
export const CHAINS = ["polygon", "base", "solana"];
export const SCHEMA_VERSION = 3;

// config defaults. A row in the config table always wins.
export const DEFAULTS = {
  confirm_crawls: "2",
  confirm_blocks: "12",      // a mint is confirmed after this many blocks on top of its own
  min_pages: "250",
  max_row_change_pct: "15",
  daily_mint_cap: "3000",   // above genesis (2,532); lower it after the genesis batch
  cap_award_wallet_daily: "10",
  cap_award_key_daily: "40",
  paused: "0",
};

const SCHEMA = `
create table if not exists crawl (
  id            integer primary key,
  label         text not null unique,
  source        text,
  ingested_at   text not null,
  rows          integer not null,
  incarcerated  integer not null,
  community     integer not null,
  pages         integer,
  suspect       integer not null default 0,
  reason        text,
  genesis       integer not null default 0
);

create table if not exists person (
  person_key    text primary key,          -- sha256(pepper || mdoc_number)
  first_crawl   integer not null,
  last_crawl    integer not null,
  episodes      integer not null default 0
);

create table if not exists observation (
  crawl_id      integer not null references crawl(id),
  person_key    text    not null references person(person_key),
  custody       text    not null,          -- incarcerated | community | absent
  flag          text,
  status        text,                      -- the raw status cell, kept for audit
  facility      text,
  release_date  text,
  primary key (crawl_id, person_key)
);

create table if not exists episode (
  id            integer primary key,
  person_key    text    not null references person(person_key),
  episode_no    integer not null,
  opened_crawl  integer not null,
  closed_crawl  integer,                   -- null = still in custody
  unique (person_key, episode_no)
);

-- a change that has been seen, but not yet on enough crawls in a row to count
create table if not exists pending (
  person_key    text    not null,
  kind          text    not null check (kind in ('open','close')),
  since_crawl   integer not null,
  last_crawl    integer not null,
  streak        integer not null default 1,
  primary key (person_key, kind)
);

create table if not exists mint (
  id            integer primary key,
  episode_id    integer not null references episode(id),
  chain         text    not null,
  amount        integer not null default 1, -- episode n mints n coins
  destination   text    not null default 'treasury' check (destination in ('pool','treasury')),
  tx_hash       text,                      -- null = queued, not on chain
  batch_id      integer,                   -- set when a batch takes it
  confirmed_at  text,                      -- set when the receipt has confirm_blocks behind it
  created_at    text    not null,
  unique (episode_id, chain)               -- the guard against a double mint
);

create table if not exists anchor (
  id            integer primary key,
  crawl_id      integer not null unique references crawl(id),
  label         text not null,
  roster_root   text not null,
  mint_root     text not null,
  prev_root     text,
  counts_json   text,
  tx_hash       text,
  created_at    text
);

create table if not exists api_key (
  id            integer primary key,
  name          text not null unique,
  prefix        text not null,
  hash          text not null unique,
  role          text not null check (role in ('admin','operator','reader')),
  created_at    text not null,
  revoked_at    text,
  last_used_at  text
);

-- coins handed out for games and promotions. Paid out of the treasury, never minted.
create table if not exists award (
  id            integer primary key,
  idem          text not null unique,
  wallet        text not null,
  chain         text not null,
  amount        integer not null check (amount > 0),
  reason        text not null,
  game          text,
  source        text not null default 'treasury',
  status        text not null default 'queued' check (status in ('queued','sent','void')),
  tx_hash       text,
  batch_id      integer,
  key_id        integer references api_key(id),
  created_at    text not null,
  voided_at     text
);

-- one row per batch that was built, so a retry can find what it already sent
create table if not exists batch (
  id            integer primary key,
  label         text not null,             -- one block has several batches: per chain, per kind
  chain         text not null,
  kind          text not null check (kind in ('mint','award')),
  destination   text not null default '',     -- treasury for mints ('' for awards)
  amount        integer not null,
  to_address    text,
  calldata      text,
  tx_hash       text,
  status        text not null default 'built' check (status in ('built','sent','failed','skipped')),
  error         text,
  created_at    text not null,
  sent_at       text,
  unique (label, chain, kind, destination)
);

create table if not exists config (
  k text primary key,
  v text not null
);

create table if not exists audit (
  id            integer primary key,
  at            text not null,
  key_id        integer,
  role          text,
  ip            text,
  method        text not null,
  path          text not null,
  status        integer not null,
  detail        text
);

create table if not exists run_log (
  id            integer primary key,
  at            text not null,
  job           text not null,
  label         text,
  ok            integer not null,
  detail        text
);

create view if not exists open_episode as
  select e.*, p.person_key from episode e join person p using (person_key)
  where e.closed_crawl is null;
`;

function columns(db, table) {
  return db.prepare(`pragma table_info(${table})`).all().map((r) => r.name);
}

function addCol(db, table, col, ddl) {
  if (!columns(db, table).includes(col)) db.exec(`alter table ${table} add column ${col} ${ddl}`);
}

// Additive only. A new column here, a new table above. Never drop a table with data in it.
export function migrate(db) {
  addCol(db, "crawl", "pages", "integer");
  addCol(db, "crawl", "suspect", "integer not null default 0");
  addCol(db, "crawl", "reason", "text");
  addCol(db, "observation", "status", "text");
  addCol(db, "mint", "batch_id", "integer");
  addCol(db, "mint", "confirmed_at", "text");
  addCol(db, "anchor", "tx_hash", "text");
  addCol(db, "award", "batch_id", "integer");
  addCol(db, "batch", "destination", "text not null default ''");
  addCol(db, "pending", "last_crawl", "integer not null default 0");

  const v = db.prepare("select v from config where k = 'schema_version'").get();
  if (!v) {
    db.prepare("insert into config (k, v) values ('schema_version', ?)").run(String(SCHEMA_VERSION));
  } else if (Number(v.v) < SCHEMA_VERSION) {
    db.prepare("update config set v = ? where k = 'schema_version'").run(String(SCHEMA_VERSION));
  }
  for (const [k, val] of Object.entries(DEFAULTS)) {
    db.prepare("insert or ignore into config (k, v) values (?, ?)").run(k, val);
  }
}

export function openLedger(dbPath = path.join("data", "ledger.db")) {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("pragma journal_mode = wal;");
  db.exec("pragma foreign_keys = on;");
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

export function cfg(db, k, d = null) {
  const r = db.prepare("select v from config where k = ?").get(k);
  if (r) return r.v;
  return d !== null ? d : DEFAULTS[k] ?? null;
}

export function setCfg(db, k, v) {
  db.prepare("insert into config (k, v) values (?, ?) on conflict(k) do update set v = excluded.v").run(k, String(v));
}

// Salted key: the raw MDOC number never leaves the ledger, and it is not reversible
// without the pepper file.
export function pepper(dir = "data") {
  mkdirSync(dir, { recursive: true });
  const f = path.join(dir, "pepper.txt");
  if (!existsSync(f)) writeFileSync(f, createHash("sha256").update(String(Math.random)).digest("hex"), { mode: 0o600 });
  return readFileSync(f, "utf8").trim();
}

export function personKey(p, mdoc) {
  return createHash("sha256").update(`${p}:${mdoc}`).digest("hex").slice(0, 32);
}

export function custodyOf(status) {
  return /^Incarcerated/.test(status || "") ? "incarcerated" : "community";
}

export function flagOf(status) {
  const s = status || "";
  const m = s.match(/^Incarcerated\s*(.*)$/) || s.match(/^In Community\s*(.*)$/);
  const f = (m ? m[1] : s).trim();
  return f === "Incarcerated" || f === "" ? null : f;
}

// A status string this code has never seen is a data change, not a release.
// Fail loudly: the crawl becomes suspect and nothing is minted.
const KNOWN_STATUS = /^(Incarcerated|In Community|Warrant Absconded)\b/i;
export function isKnownStatus(status) {
  return KNOWN_STATUS.test(String(status || "").trim());
}
