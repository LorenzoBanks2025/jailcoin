// Builds the anchor for one crawl: a fingerprint of the roster and of the mint
// instructions, small enough to sit in a single transaction.
//
//   node engine/anchor.mjs --label 2026-12-13 [--db data/ledger.db]
//
// Writes data/anchors/<label>.private.json (leaf list, local only)
//    and data/anchors/<label>.public.json  (roots + counts, safe to publish)
// Then verifies 3 inclusion proofs against the root before it prints OK.

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { openLedger } from "./db.mjs";

const args = process.argv.slice(2);
const arg = (n, d) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : d;
};
const LABEL = arg("label");
const DB = arg("db", path.join("data", "ledger.db"));
if (!LABEL) {
  console.error("usage: node engine/anchor.mjs --label <crawl label> [--db <file>]");
  process.exit(1);
}

const sha = (buf) => createHash("sha256").update(buf).digest();
const hex = (b) => "0x" + Buffer.from(b).toString("hex");
const shaHex = (s) => hex(sha(Buffer.from(s, "utf8")));

// --- merkle: odd node is promoted, never duplicated (avoids the CVE-2012-2459 shape) ---
function buildLevels(leaves) {
  const levels = [leaves.slice()];
  while (levels.at(-1).length > 1) {
    const cur = levels.at(-1);
    const next = [];
    for (let i = 0; i < cur.length; i += 2) {
      next.push(i + 1 === cur.length ? cur[i] : sha(Buffer.concat([cur[i], cur[i + 1]])));
    }
    levels.push(next);
  }
  return levels;
}

function root(levels) {
  const top = levels.at(-1);
  return top.length ? hex(top[0]) : "0x" + "0".repeat(64);
}

function proofFor(levels, index) {
  const out = [];
  let idx = index;
  for (let l = 0; l < levels.length - 1; l++) {
    const cur = levels[l];
    if (idx % 2 === 0) {
      if (idx + 1 < cur.length) out.push({ side: "right", hash: hex(cur[idx + 1]) });
    } else {
      out.push({ side: "left", hash: hex(cur[idx - 1]) });
    }
    idx = Math.floor(idx / 2);
  }
  return out;
}

function verify(leafHex, proof, expected) {
  let h = Buffer.from(leafHex.slice(2), "hex");
  for (const step of proof) {
    const s = Buffer.from(step.hash.slice(2), "hex");
    h = sha(step.side === "right" ? Buffer.concat([h, s]) : Buffer.concat([s, h]));
  }
  return hex(h) === expected;
}

// --- build ------------------------------------------------------------------
const db = openLedger(DB);
const crawl = db.prepare("select * from crawl where label = ?").get(LABEL);
if (!crawl) {
  console.error(`no crawl '${LABEL}' in ${DB}`);
  process.exit(1);
}

const obs = db
  .prepare("select person_key, custody from observation where crawl_id = ? order by person_key")
  .all(crawl.id);
const mints = db
  .prepare(
    `select e.person_key, e.episode_no, m.amount, m.destination
       from mint m join episode e on e.id = m.episode_id
      where e.opened_crawl = ? and m.chain = 'polygon'
      order by e.person_key, e.episode_no`
  )
  .all(crawl.id);

// leaves: a person's custody in this block, and one entry per episode that earned coins
const rosterLeaves = obs.map((o) => sha(Buffer.from(`roster|${o.person_key}|${o.custody}`, "utf8")));
// the destination is part of the leaf, so the treasury payment is provable on chain
const mintLeaves = mints.map((m) =>
  sha(Buffer.from(`mint|${m.person_key}|${m.episode_no}|${m.amount}|${m.destination}`, "utf8"))
);

const rosterLevels = buildLevels(rosterLeaves);
const mintLevels = buildLevels(mintLeaves);
const rosterRoot = root(rosterLevels);
const mintRoot = root(mintLevels);

const prev = db.prepare("select * from anchor order by id desc limit 1").get();
// A block with no mints has the zero mint root. Chain to the last real one, or the
// hash chain would point at a hole and anyone could splice a block in there.
const ZERO32 = "0x" + "0".repeat(64);
const head = prev ? (prev.mint_root !== ZERO32 ? prev.mint_root : prev.prev_root || null) : null;
// supply as it stood at this crawl, not today: sum coins from episodes opened up to here
const supply = db
  .prepare(
    `select coalesce(sum(m.amount),0) s from mint m join episode e on e.id = m.episode_id
      where m.chain = 'polygon' and e.opened_crawl <= ?`
  )
  .get(crawl.id).s;

const publicDoc = {
  schema: "jailcoin.anchor.v1",
  label: LABEL,
  crawl_id: crawl.id,
  genesis: crawl.genesis === 1,
  prev_anchor: prev ? { label: prev.label, roster_root: prev.roster_root, mint_root: prev.mint_root } : null,
  counts: {
    roster: obs.length,
    incarcerated: crawl.incarcerated,
    community: crawl.community,
    mints: mints.length,
    to_treasury: mints.filter((m) => m.destination === "treasury").length,
    coins: mints.reduce((a, m) => a + m.amount, 0),
    supply: supply,
  },
  roster_root: rosterRoot,
  mint_root: mintRoot,
  created_at: new Date().toISOString(),
};

const privateDoc = {
  ...publicDoc,
  roster_leaves: obs.map((o, i) => ({
    person_key: o.person_key,
    custody: o.custody,
    leaf: hex(rosterLeaves[i]),
    proof: proofFor(rosterLevels, i),
  })),
  mint_leaves: mints.map((m, i) => ({
    person_key: m.person_key,
    episode_no: m.episode_no,
    amount: m.amount,
    leaf: hex(mintLeaves[i]),
    proof: proofFor(mintLevels, i),
  })),
};

// --- self-check before anything is published --------------------------------
const checks = [...rosterLeaves.slice(0, 2), ...mintLeaves.slice(0, 1)];
const privChecks = [
  ...privateDoc.roster_leaves.slice(0, 2).map((x) => ({ leaf: x.leaf, proof: x.proof, root: rosterRoot })),
  ...privateDoc.mint_leaves.slice(0, 1).map((x) => ({ leaf: x.leaf, proof: x.proof, root: mintRoot })),
];
const ok = privChecks.every((c) => verify(c.leaf, c.proof, c.root));
if (!ok || checks.length === 0) {
  console.error("proof self-check failed — not writing anchors");
  process.exit(1);
}

await mkdir(path.join("data", "anchors"), { recursive: true });
await writeFile(path.join("data", "anchors", `${LABEL}.public.json`), JSON.stringify(publicDoc, null, 2));
await writeFile(path.join("data", "anchors", `${LABEL}.private.json`), JSON.stringify(privateDoc, null, 2));

db.prepare(
  `insert or replace into anchor (crawl_id, label, roster_root, mint_root, prev_root, counts_json, created_at)
   values (?, ?, ?, ?, ?, ?, ?)`
).run(crawl.id, LABEL, rosterRoot, mintRoot, head, JSON.stringify(publicDoc.counts), publicDoc.created_at);

console.log(`\nanchor "${LABEL}"${publicDoc.genesis ? "  <-- GENESIS" : ""}`);
console.log(`  roster_root ${rosterRoot}`);
console.log(`  mint_root   ${mintRoot}`);
console.log(`  prev        ${head || "(none — first anchor)"}`);
console.log(`  counts      ${JSON.stringify(publicDoc.counts)}`);
console.log(`  leaves      roster ${rosterLeaves.length}, mint ${mintLeaves.length}`);
console.log(`  proofs ok   ${privChecks.length}/${privChecks.length}`);
console.log(`  calldata    ${Math.ceil(JSON.stringify(publicDoc).length - 0)} bytes public json; ${32 * 5} bytes on chain (roots + counts)`);
console.log("");
