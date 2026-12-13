// Ingests one snapshot and applies the mint rule against the previous crawl.
//
//   node engine/run.mjs --snapshot scraper/data/snapshots/full-2026-12-13 --label 2026-12-13
//
// First crawl is the genesis block: every incarcerated row opens episode 1 and mints 1.
// Later crawls: episode n mints n coins. A new inmate opens episode 1 (1 coin). A return
// opens episode 2 (2 coins), then 3, 4 and so on. A release closes the episode and mints 0.
// Every coin goes to the treasury. Awards leave the treasury; they never mint.
//
// A change must be seen on `confirm_crawls` crawls in a row before it counts (default 2).
// That is what stops one bad day from minting fake coins or closing the wrong episodes.
// A crawl that looks broken (too few pages, too big a jump, an unknown status string)
// writes no changes at all and exits non-zero.

import { readFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  openLedger,
  personKey,
  pepper,
  custodyOf,
  flagOf,
  isKnownStatus,
  cfg,
  CHAINS,
} from "./db.mjs";

const args = process.argv.slice(2);
const arg = (n, d) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : d;
};

const SNAP = arg("snapshot");
const LABEL = arg("label", path.basename(SNAP || ""));
const DB = arg("db", path.join("data", "ledger.db"));
if (!SNAP) {
  console.error("usage: node engine/run.mjs --snapshot <dir> [--label <name>] [--db <file>]");
  process.exit(1);
}

const db = openLedger(DB);
const salt = pepper(path.dirname(DB));

const CONFIRM = Math.max(1, Number(cfg(db, "confirm_crawls", "2")));
const MIN_PAGES = Number(cfg(db, "min_pages", "250"));
const MAX_CHANGE = Number(cfg(db, "max_row_change_pct", "15"));

// --- read + dedupe ----------------------------------------------------------
const rows = (await readFile(path.join(SNAP, "rows.jsonl"), "utf8"))
  .split("\n").filter(Boolean).map((l) => JSON.parse(l));

const metaPath = path.join(SNAP, "meta.json");
const meta = existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, "utf8")) : null;

const byPerson = new Map();
for (const r of rows) {
  if (!r.mdoc_number) continue;
  const key = personKey(salt, r.mdoc_number);
  if (!byPerson.has(key)) byPerson.set(key, r); // page-boundary duplicates: keep first
}

const current = new Map();
for (const [key, r] of byPerson) {
  current.set(key, {
    custody: custodyOf(r.status),
    flag: flagOf(r.status),
    status: r.status || null,
    facility: r.location || null,
    release_date: r.earliest_release_date || null,
  });
}

const incarcerated = [...current.values()].filter((v) => v.custody === "incarcerated").length;

// --- crawl row (idempotent on label) ---------------------------------------
const existing = db.prepare("select id from crawl where label = ?").get(LABEL);
if (existing) {
  console.error(`crawl '${LABEL}' is already ingested (id ${existing.id}). Nothing to do.`);
  process.exit(0);
}

const prev = db.prepare("select * from crawl order by id desc limit 1").get();
const isGenesis = !prev;

// --- suspect checks: a broken crawl must change nothing ---------------------
const reasons = [];
const pages = Number.isFinite(meta?.pages) ? meta.pages : null;
if (pages !== null && pages < MIN_PAGES) reasons.push(`only ${pages} pages (minimum ${MIN_PAGES})`);

if (prev) {
  const before = prev.incarcerated + prev.community;
  if (before > 0) {
    const pct = ((current.size - before) / before) * 100;
    if (Math.abs(pct) > MAX_CHANGE) {
      reasons.push(`roster changed ${pct.toFixed(1)}% in one block (maximum ${MAX_CHANGE}%)`);
    }
  }
}

const unknownStatus = [...current.values()].filter((v) => !isKnownStatus(v.status));
if (unknownStatus.length) {
  const sample = [...new Set(unknownStatus.slice(0, 20).map((v) => v.status))].slice(0, 5);
  reasons.push(`${unknownStatus.length} rows have a status this code does not know: ${JSON.stringify(sample)}`);
}

db.prepare(
  `insert into crawl (label, source, ingested_at, rows, incarcerated, community, pages, suspect, reason, genesis)
   values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
).run(
  LABEL,
  SNAP,
  new Date().toISOString(),
  rows.length,
  incarcerated,
  current.size - incarcerated,
  pages,
  reasons.length ? 1 : 0,
  reasons.length ? reasons.join("; ") : null,
  isGenesis ? 1 : 0
);
const crawlId = db.prepare("select id from crawl where label = ?").get(LABEL).id;

if (reasons.length) {
  console.log(`\ncrawl #${crawlId} "${LABEL}"  <-- SUSPECT, nothing ingested`);
  for (const r of reasons) console.log(`  - ${r}`);
  console.log("  no person was touched, no coin was minted. Fix the source or the parser, then re-run.\n");
  process.exit(1);
}

// --- statements -------------------------------------------------------------
const insObs = db.prepare(
  `insert into observation (crawl_id, person_key, custody, flag, status, facility, release_date)
   values (?, ?, ?, ?, ?, ?, ?)`
);
const findPerson = db.prepare("select * from person where person_key = ?");
const insPerson = db.prepare(
  "insert into person (person_key, first_crawl, last_crawl, episodes) values (?, ?, ?, 0)"
);
const touchPerson = db.prepare("update person set last_crawl = ? where person_key = ?");
const openEpisode = db.prepare("select * from episode where person_key = ? and closed_crawl is null");
const nextNo = db.prepare(
  "select coalesce(max(episode_no), 0) + 1 as n from episode where person_key = ?"
);
const insEpisode = db.prepare(
  "insert into episode (person_key, episode_no, opened_crawl) values (?, ?, ?)"
);
const closeEpisode = db.prepare("update episode set closed_crawl = ? where id = ?");
const bumpEpisodes = db.prepare("update person set episodes = episodes + 1 where person_key = ?");
const insMint = db.prepare(
  "insert or ignore into mint (episode_id, chain, amount, destination, created_at) values (?, ?, ?, 'treasury', ?)"
);
const pendGet = db.prepare("select * from pending where person_key = ? and kind = ?");
const pendIns = db.prepare(
  "insert into pending (person_key, kind, since_crawl, last_crawl, streak) values (?, ?, ?, ?, 1)"
);
const pendBump = db.prepare("update pending set last_crawl = ?, streak = streak + 1 where person_key = ? and kind = ?");
const pendDel = db.prepare("delete from pending where person_key = ? and kind = ?");
const countEpisodes = db.prepare("select count(*) c from episode where person_key = ?");

const events = { newPerson: 0, returns: 0, releases: 0, absent: 0, genesis: 0 };
const now = new Date().toISOString();

let coinsTreasury = 0;

const mintFor = (episodeId, coins) => {
  for (const chain of CHAINS) insMint.run(episodeId, chain, coins, now);
};

// Episode n mints n coins. Episode 1 is a first stint, episode 2 a return, and so on.
let coinsLast = 0;
const openNewEpisode = (key) => {
  const no = nextNo.get(key).n;
  insEpisode.run(key, no, crawlId);
  const ep = db.prepare("select id from episode where person_key = ? and episode_no = ?").get(key, no);
  coinsLast = no;
  coinsTreasury += no;
  mintFor(ep.id, no);
  bumpEpisodes.run(key);
  return no;
};

// One observation of a change is not a change. Count the run of agreeing crawls.
const streakFor = (key, kind) => {
  const p = pendGet.get(key, kind);
  if (!p) {
    pendIns.run(key, kind, crawlId, crawlId);
    return 1;
  }
  if (p.last_crawl !== (prev ? prev.id : null)) {
    // not the next crawl after the last one: start the count again
    db.prepare("update pending set since_crawl = ?, last_crawl = ?, streak = 1 where person_key = ? and kind = ?")
      .run(crawlId, crawlId, key, kind);
    return 1;
  }
  pendBump.run(crawlId, key, kind);
  return p.streak + 1;
};

// --- apply -----------------------------------------------------------------
const prevCustody = new Map();
if (!isGenesis) {
  for (const r of db.prepare("select person_key, custody from observation where crawl_id = ?").all(prev.id)) {
    prevCustody.set(r.person_key, r.custody);
  }
}

let mints = 0;
db.exec("begin immediate"); // one transaction: 8k persons x 4 statements is otherwise minutes of fsync
for (const [key, obs] of current) {
  const person = findPerson.get(key);
  if (!person) insPerson.run(key, crawlId, crawlId); // parent row before the observation (FK)
  insObs.run(crawlId, key, obs.custody, obs.flag, obs.status, obs.facility, obs.release_date);

  const inCustody = obs.custody === "incarcerated";
  const open = openEpisode.get(key);

  if (inCustody && !open) {
    if (!person) {
      // first time seen: genesis counts it now, a later block needs the second crawl
      if (isGenesis) {
        openNewEpisode(key);
        mints += 1;
        events.genesis += 1;
        continue;
      }
    }
    pendDel.run(key, "close"); // it flipped back before we counted the close
    const streak = streakFor(key, "open");
    if (streak >= CONFIRM) {
      pendDel.run(key, "open");
      const hadEpisode = countEpisodes.get(key).c > 0;
      openNewEpisode(key);
      mints += 1;
      hadEpisode ? events.returns++ : events.newPerson++;
    }
    if (person) touchPerson.run(crawlId, key);
    continue;
  }

  if (!person) continue; // present but not in custody, and never seen before: nothing to track

  touchPerson.run(crawlId, key);

  if (!inCustody && open) {
    pendDel.run(key, "open"); // flipped back before we counted the open
    const streak = streakFor(key, "close");
    if (streak >= CONFIRM) {
      pendDel.run(key, "close");
      closeEpisode.run(crawlId, open.id);
      events.releases += 1; // no mint
    }
  } else {
    // steady state: a name that is not moving keeps no pending row
    pendDel.run(key, "open");
    pendDel.run(key, "close");
  }
}

// people from the last crawl who are not in this one at all: treat as not in custody
if (!isGenesis) {
  for (const [key, was] of prevCustody) {
    if (current.has(key)) continue;
    insObs.run(crawlId, key, "absent", null, null, null, null);
    touchPerson.run(crawlId, key);
    const open = openEpisode.get(key);
    if (open) {
      const streak = streakFor(key, "close");
      if (streak >= CONFIRM) {
        pendDel.run(key, "close");
        closeEpisode.run(crawlId, open.id);
        events.releases += 1;
      }
    }
    events.absent += 1;
  }
}
db.exec("commit");

// --- report ----------------------------------------------------------------
const total = db.prepare("select count(*) c from mint").get().c;
const queued = db.prepare("select count(*) c from mint where tx_hash is null").get().c;
const eps = db.prepare("select count(*) c from episode").get().c;
const openEps = db.prepare("select count(*) c from episode where closed_crawl is null").get().c;
const pending = db.prepare("select kind, count(*) n from pending group by kind").all();
const pendOpen = pending.find((p) => p.kind === "open")?.n || 0;
const pendClose = pending.find((p) => p.kind === "close")?.n || 0;
const chainRows = db
  .prepare("select chain, count(*) c, sum(amount) supply from mint group by chain order by chain")
  .all();

console.log(`\ncrawl #${crawlId} "${LABEL}"${isGenesis ? "  <-- GENESIS BLOCK" : ""}`);
console.log(`  rows ${rows.length}  unique ${current.size}  incarcerated ${incarcerated}  community ${current.size - incarcerated}`);
console.log(`  episodes opened ${eps}  open now ${openEps}  closed ${eps - openEps}`);
console.log(`  this crawl: new ${events.newPerson}  returned ${events.returns}  released ${events.releases}  absent ${events.absent}  genesis ${events.genesis}`);
console.log(`  needs ${CONFIRM} agreeing crawls: pending opens ${pendOpen}, pending closes ${pendClose}`);
console.log(`  mints queued ${mints} episode(s)  |  total mint rows ${total}, awaiting chain ${queued}`);
console.log(`  coins this block: ${coinsTreasury}, all to the treasury (last episode ${coinsLast})`);
console.log(`  per chain:`);
for (const c of chainRows) console.log(`    ${c.chain.padEnd(9)} ${c.supply} coins queued from ${c.c} episodes (1 tx per block)`);
console.log("");
