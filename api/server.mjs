// JailCoin API. Node http only, no framework, no extra dependency.
//
//   node api/server.mjs                # PORT=3000, db data/ledger.db
//   node api/cli.mjs create-key --name game1 --role operator
//
// Auth: Authorization: Bearer jc_<prefix>_<secret>. The secret is shown once, at creation.
// Roles: admin (all), operator (awards), reader (reads only).

import { createServer } from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { openLedger, CHAINS, DEFAULTS } from "../engine/db.mjs";
import { bridgeMode, provider as bridgeProvider, ledgerSide } from "../engine/bridge.mjs";
import { ensureAuthTables, makeChallenge, verifyLogin, sessionFrom, killSession } from "./auth.mjs";
import { createJobRunner, networksStatus } from "./jobs.mjs";
import { createVault, importVault, openVault, passphraseSet, readVault, vaultPath, vaultStatus } from "../engine/wallets.mjs";
import { balances, faucet, faucetStatus, send as walletSend } from "../engine/wallet-tx.mjs";

const PORT = Number(process.env.PORT || 3000);
const DB_PATH = process.env.LEDGER_DB || path.join("data", "ledger.db");
const MAX_BODY = 8 * 1024;
// Where Render mounts the disk. A file outside it is gone after the next deploy, so the panel
// says so instead of leaving the user to find out.
const diskPath = () => String(process.env.DATA_DIR || "/app/data").replace(/\/+$/, "");

// Optional allowlist. Empty = allow every IP (the default).
// Only trust x-forwarded-for when a proxy you control sets it.
const TRUST_PROXY = process.env.TRUST_PROXY === "1";
const ALLOW_IPS = new Set(
  String(process.env.ALLOW_IPS || "").split(",").map((s) => s.trim()).filter(Boolean)
);
const clientIp = (req) =>
  (TRUST_PROXY ? String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() : "") ||
  req.socket.remoteAddress ||
  "";

const db = openLedger(DB_PATH);
ensureAuthTables(db);
const sha = (s) => createHash("sha256").update(s).digest("hex");
const nowIso = () => new Date().toISOString();

// --- rate limit: per key, 120 writes a minute, 600 reads ---------------------
const buckets = new Map();
function rateOk(keyId, isWrite) {
  const limit = isWrite ? 120 : 600;
  const t = Date.now();
  const b = buckets.get(keyId) || { start: t, n: 0 };
  if (t - b.start > 60_000) { b.start = t; b.n = 0; }
  b.n += 1;
  buckets.set(keyId, b);
  return b.n <= limit;
}

// --- helpers -----------------------------------------------------------------
function send(res, status, body, headers = {}) {
  const payload = typeof body === "string" ? body : JSON.stringify(body, null, 2);
  res.writeHead(status, {
    "content-type": typeof body === "string" ? "text/html; charset=utf-8" : "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  res.end(payload);
}
const fail = (res, status, code, message) => send(res, status, { error: { code, message } });

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("body is not valid JSON"), { status: 400 });
  }
}

function audit(req, key, status, detail) {
  db.prepare(
    "insert into audit (at, key_id, role, ip, method, path, status, detail) values (?,?,?,?,?,?,?,?)"
  ).run(
    nowIso(),
    key ? key.id : null,
    key ? key.role : null,
    clientIp(req),
    req.method,
    req.url.split("?")[0],
    status,
    detail ? String(detail).slice(0, 500) : null
  );
}

// Two kinds of caller: a long-lived API key (jc_...) and a wallet session (sess_...).
// A key carries reader/operator/admin. A session carries holder, or admin when the wallet is in
// ADMIN_WALLETS. See design document §15.
function auth(req) {
  const h = String(req.headers.authorization || "");
  // the secret is base64url, so it can contain '-' and '_'
  const m = h.match(/^Bearer\s+(jc_[a-z0-9]{6}_[A-Za-z0-9_-]{20,})$/);
  if (m) {
    const key = db.prepare("select * from api_key where hash = ? and revoked_at is null").get(sha(m[1]));
    if (!key) return null;
    // constant-time compare of the stored hash, belt and braces
    const a = Buffer.from(key.hash, "hex");
    const b = Buffer.from(sha(m[1]), "hex");
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    db.prepare("update api_key set last_used_at = ? where id = ?").run(nowIso(), key.id);
    return { ...key, kind: "key" };
  }
  const s = h.match(/^Bearer\s+(sess_[0-9a-f]{64})$/);
  if (s) {
    const sess = sessionFrom(db, s[1]);
    if (!sess) return null;
    return { id: null, wallet: sess.wallet, role: sess.role, kind: "session" };
  }
  return null;
}

const cfg = (k, d = null) => {
  const r = db.prepare("select v from config where k = ?").get(k);
  return r ? r.v : d;
};
const setCfg = (k, v) =>
  db.prepare("insert into config (k, v) values (?, ?) on conflict(k) do update set v = excluded.v").run(k, String(v));

// --- treasury: every minted coin lands here --------------------------------
// All new coins go to the treasury (design document §3.1 and §9.1). An award is a transfer out
// of the treasury, never a new mint. There is no pool and no skim.
//   supply = minted   ·   spendable = minted - awarded
// The treasury address is read from the environment, one per chain. A key is never returned.
const treasuryAddress = (chain) => {
  const v = process.env[`TREASURY_ADDRESS_${String(chain).toUpperCase()}`];
  return v && v.trim() ? v.trim() : null;
};

export function treasuryBalance(chain) {
  const minted = db.prepare("select coalesce(sum(amount),0) s from mint where chain = ?").get(chain).s;
  const awarded = db
    .prepare("select coalesce(sum(amount),0) s from award where status != 'void' and chain = ?")
    .get(chain).s;
  return { chain, minted, awarded, remaining: minted - awarded };
}

export function treasury() {
  const chains = CHAINS.map((chain) => ({
    ...treasuryBalance(chain),
    treasury_address: treasuryAddress(chain),
  }));
  // All three chains hold the same coins, so the supply is one number: the canonical chain.
  const canonical = chains.find((c) => c.chain === CHAINS[0]) || chains[0];
  return {
    chains,
    total_minted: canonical.minted,
    total_awarded: chains.reduce((a, c) => a + c.awarded, 0),
  };
}

// --- daily award caps ---------------------------------------------------------
// One wallet cannot drain the vault, and one game key cannot drain it either.
const today = () => new Date().toISOString().slice(0, 10);
const capWalletDaily = () => Number(cfg("cap_award_wallet_daily", DEFAULTS.cap_award_wallet_daily));
const capKeyDaily = () => Number(cfg("cap_award_key_daily", DEFAULTS.cap_award_key_daily));

const awardedToday = (wallet, chain) =>
  db.prepare(
    "select coalesce(sum(amount),0) s from award where status != 'void' and wallet = ? and chain = ? and substr(created_at,1,10) = ?"
  ).get(wallet, chain, today()).s;
const awardedTodayByKey = (keyId) =>
  db.prepare(
    "select coalesce(sum(amount),0) s from award where status != 'void' and key_id = ? and substr(created_at,1,10) = ?"
  ).get(keyId, today()).s;

// --- validation --------------------------------------------------------------
const isEvm = (a) => /^0x[0-9a-fA-F]{40}$/.test(a);
const isSol = (a) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a);

function checkAward(b) {
  const errs = [];
  if (!b || typeof b !== "object") return ["body must be a JSON object"];
  if (!CHAINS.includes(b.chain)) errs.push(`chain must be one of ${CHAINS.join(", ")}`);
  const wallet = String(b.wallet || "").trim();
  if (b.chain === "solana") {
    if (!isSol(wallet)) errs.push("wallet is not a valid Solana address");
  } else if (CHAINS.includes(b.chain)) {
    if (!isEvm(wallet)) errs.push("wallet is not a valid 0x EVM address");
  }
  if (!Number.isInteger(b.amount) || b.amount < 1 || b.amount > 1000) errs.push("amount must be a whole number from 1 to 1000");
  if (typeof b.reason !== "string" || b.reason.trim().length < 3 || b.reason.length > 120) errs.push("reason must be 3-120 characters");
  if (b.game !== undefined && b.game !== null && (typeof b.game !== "string" || b.game.length > 40)) errs.push("game must be up to 40 characters");
  return errs;
}

// --- routes ------------------------------------------------------------------
const ROUTES = [];
const route = (method, pattern, role, fn) => ROUTES.push({ method, pattern, role, fn });

route("GET", /^\/health$/, null, (req, res) => send(res, 200, { ok: true, at: nowIso() }));

// For a dead-man check: is the daily cycle still moving, and is anything paused?
route("GET", /^\/v1\/health$/, null, (req, res) => {
  const last = db.prepare("select * from crawl order by id desc limit 1").get();
  const a = db.prepare("select * from anchor order by id desc limit 1").get();
  const ageHours = last ? Math.round(((Date.now() - Date.parse(last.ingested_at)) / 3_600_000) * 10) / 10 : null;
  send(res, 200, {
    ok: true,
    paused: cfg("paused", "0") === "1",
    last_block: last ? last.label : null,
    last_anchor_label: a ? a.label : null,
    block_age_hours: ageHours,
  });
});

route("GET", /^\/v1\/stats$/, null, (req, res) => {
  const c = (q, ...a) => db.prepare(q).get(...a).c;
  const supply = (chain) =>
    db.prepare("select coalesce(sum(amount),0) s from mint where chain = ?").get(chain).s;
  const last = db.prepare("select * from crawl order by id desc limit 1").get();
  const lastAnchor = db.prepare("select * from anchor order by id desc limit 1").get();
  send(res, 200, {
    blocks: c("select count(*) c from crawl"),
    people_seen: c("select count(*) c from person"),
    episodes: c("select count(*) c from episode"),
    in_custody: c("select count(*) c from episode where closed_crawl is null"),
    released: c("select count(*) c from episode where closed_crawl is not null"),
    supply: Object.fromEntries(CHAINS.map((ch) => [ch, supply(ch)])),
    awards: treasury(),
    paused: cfg("paused", "0") === "1",
    last_block: last ? { label: last.label, at: last.ingested_at, incarcerated: last.incarcerated } : null,
    last_anchor: lastAnchor ? { label: lastAnchor.label, roster_root: lastAnchor.roster_root, mint_root: lastAnchor.mint_root } : null,
  });
});

route("GET", /^\/v1\/blocks$/, null, (req, res) => {
  send(res, 200, {
    blocks: db.prepare(
      `select c.id, c.label, c.ingested_at, c.rows, c.incarcerated, c.community, c.genesis,
              a.roster_root, a.mint_root, a.prev_root
         from crawl c left join anchor a on a.crawl_id = c.id
        order by c.id`
    ).all(),
  });
});

route("GET", /^\/v1\/blocks\/([A-Za-z0-9._-]+)\/anchor$/, null, (req, res, label) => {
  const a = db.prepare("select * from anchor where label = ?").get(label);
  if (!a) return fail(res, 404, "no_anchor", `no anchor for block ${label}`);
  send(res, 200, {
    schema: "jailcoin.anchor.v1",
    label: a.label,
    roster_root: a.roster_root,
    mint_root: a.mint_root,
    prev_root: a.prev_root,
    counts: JSON.parse(a.counts_json || "{}"),
    created_at: a.created_at,
  });
});

route("GET", /^\/v1\/wallet\/([^/]+)$/, "reader", (req, res, addr) => {
  const rows = db.prepare("select id, chain, amount, reason, game, status, tx_hash, created_at from award where wallet = ? order by id desc limit 100").all(addr);
  const total = rows.filter((r) => r.status !== "void").reduce((a, r) => a + r.amount, 0);
  send(res, 200, { wallet: addr, total_awarded: total, awards: rows });
});

route("GET", /^\/v1\/awards$/, "reader", (req, res, url) => {
  const status = url.searchParams.get("status");
  const chain = url.searchParams.get("chain");
  const before = Number(url.searchParams.get("before_id") || 0);
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 50), 1), 200);
  const where = [];
  const params = [];
  if (status) { where.push("status = ?"); params.push(status); }
  if (chain) { where.push("chain = ?"); params.push(chain); }
  if (Number.isFinite(before) && before > 0) { where.push("id < ?"); params.push(before); }
  // ask for one extra row: it tells us whether another page exists
  const sql = `select id, wallet, chain, amount, reason, game, status, tx_hash, created_at
                 from award ${where.length ? "where " + where.join(" and ") : ""}
                order by id desc limit ?`;
  const rows = db.prepare(sql).all(...params, limit + 1);
  const page = rows.slice(0, limit);
  const next = rows.length > limit && page.length ? page[page.length - 1].id : null;
  send(res, 200, { awards: page, next_before_id: next });
});

route("GET", /^\/v1\/awards\/(\d+)$/, "reader", (req, res, idStr) => {
  const a = db.prepare("select * from award where id = ?").get(Number(idStr));
  if (!a) return fail(res, 404, "not_found", `no award ${idStr}`);
  send(res, 200, { award: a });
});

route("POST", /^\/v1\/awards$/, "operator", async (req, res) => {
  if (cfg("paused", "0") === "1") return fail(res, 409, "paused", "the minter is paused");
  const idem = String(req.headers["idempotency-key"] || "").trim();
  if (idem.length < 8 || idem.length > 100) return fail(res, 400, "idempotency_key_required", "send an Idempotency-Key header of 8-100 characters");

  const body = await readJson(req);
  const errs = checkAward(body);
  if (errs.length) return fail(res, 400, "invalid_award", errs.join("; "));

  const existing = db.prepare("select * from award where idem = ?").get(idem);
  if (existing) return send(res, 200, { award: existing, replay: true }, { "idempotent-replay": "true" });

  const wallet = body.chain === "solana" ? String(body.wallet).trim() : String(body.wallet).trim().toLowerCase();

  const walletCap = capWalletDaily();
  const walletSoFar = awardedToday(wallet, body.chain);
  if (walletSoFar + body.amount > walletCap) {
    return fail(
      res,
      409,
      "wallet_cap",
      `this wallet already got ${walletSoFar} coins on ${body.chain} today; the daily cap is ${walletCap}`
    );
  }

  const keyCap = capKeyDaily();
  const keySoFar = awardedTodayByKey(req.key.id);
  if (keySoFar + body.amount > keyCap) {
    return fail(
      res,
      409,
      "key_cap",
      `this key already awarded ${keySoFar} coins today; the daily cap is ${keyCap}`
    );
  }

  const t = treasuryBalance(body.chain);
  if (body.amount > t.remaining) {
    return fail(
      res,
      409,
      "treasury_empty",
      `only ${t.remaining} of the ${t.minted} minted coins on ${body.chain} are left to award`
    );
  }

  const info = db
    .prepare("insert into award (idem, wallet, chain, amount, reason, game, key_id, created_at) values (?,?,?,?,?,?,?,?)")
    .run(idem, wallet, body.chain, body.amount, body.reason.trim(), body.game || null, req.key.id, nowIso());

  const award = db.prepare("select * from award where id = ?").get(info.lastInsertRowid);
  audit(req, req.key, 201, `award ${award.id} ${award.amount} ${award.chain} ${wallet}`);
  send(res, 201, { award, treasury: treasury() });
});

route("POST", /^\/v1\/awards\/(\d+)\/void$/, "admin", async (req, res, idStr) => {
  const id = Number(idStr);
  const a = db.prepare("select * from award where id = ?").get(id);
  if (!a) return fail(res, 404, "not_found", `no award ${id}`);
  if (a.status === "sent") return fail(res, 409, "already_sent", "an award that is on chain cannot be voided");
  if (a.status === "void") return send(res, 200, { award: a, replay: true });
  db.prepare("update award set status = 'void', voided_at = ? where id = ?").run(nowIso(), id);
  audit(req, req.key, 200, `void award ${id}`);
  send(res, 200, { award: db.prepare("select * from award where id = ?").get(id), treasury: treasury() });
});

route("GET", /^\/v1\/batches$/, "admin", (req, res) => {
  const episodeMints = db.prepare(
    "select chain, count(*) episodes, sum(amount) coins from mint where tx_hash is null group by chain"
  ).all();
  const awardMints = db.prepare(
    "select chain, count(*) awards, sum(amount) coins from award where status = 'queued' group by chain"
  ).all();
  send(res, 200, {
    queued_episode_mints: episodeMints,
    queued_award_transfers: awardMints,
    note: "episode mints are new coins sent to the treasury; awards are transfers out of the treasury, not new coins",
  });
});

route("GET", /^\/v1\/admin\/keys$/, "admin", (req, res) => {
  send(res, 200, {
    keys: db.prepare("select id, name, prefix, role, created_at, revoked_at, last_used_at from api_key order by id").all(),
  });
});

route("POST", /^\/v1\/admin\/keys$/, "admin", async (req, res) => {
  const b = await readJson(req);
  const name = String(b.name || "").trim();
  const role = String(b.role || "");
  if (!/^[a-zA-Z0-9._-]{3,40}$/.test(name)) return fail(res, 400, "invalid_name", "name must be 3-40 letters, digits, dot, dash or underscore");
  if (!["admin", "operator", "reader"].includes(role)) return fail(res, 400, "invalid_role", "role must be admin, operator or reader");
  if (db.prepare("select 1 from api_key where name = ?").get(name)) return fail(res, 409, "name_taken", "that key name exists");

  const prefix = randomBytes(3).toString("hex");
  const secret = randomBytes(24).toString("base64url");
  const key = `jc_${prefix}_${secret}`;
  db.prepare("insert into api_key (name, prefix, hash, role, created_at) values (?,?,?,?,?)").run(name, prefix, sha(key), role, nowIso());
  audit(req, req.key, 201, `created key ${name} (${role})`);
  send(res, 201, { name, role, key, note: "store this now — it is not shown again" });
});

route("POST", /^\/v1\/admin\/keys\/(\d+)\/revoke$/, "admin", async (req, res, idStr) => {
  const id = Number(idStr);
  if (req.key.id === id) return fail(res, 409, "self_revoke", "do not revoke the key you are using");
  const r = db.prepare("update api_key set revoked_at = ? where id = ? and revoked_at is null").run(nowIso(), id);
  if (!r.changes) return fail(res, 404, "not_found", `no live key ${id}`);
  audit(req, req.key, 200, `revoked key ${id}`);
  send(res, 200, { revoked: id });
});

// The public treasury totals: what exists, what was given away, and the public address per chain.
route("GET", /^\/v1\/treasury$/, null, (req, res) => send(res, 200, treasury()));

// Admin view: the same numbers, plus the mints still waiting for a chain and the last settled block.
route("GET", /^\/v1\/admin\/treasury$/, "admin", (req, res) => {
  const queued = db
    .prepare(
      "select chain, count(*) episodes, coalesce(sum(amount),0) coins from mint where tx_hash is null group by chain"
    )
    .all();
  // Newest block whose mints all have an on-chain hash and a finality stamp.
  const settled = db
    .prepare(
      `select c.label, c.ingested_at, a.mint_root
         from crawl c left join anchor a on a.crawl_id = c.id
        where not exists (
          select 1 from mint m join episode e on e.id = m.episode_id
           where e.opened_crawl = c.id and (m.tx_hash is null or m.confirmed_at is null))
        order by c.id desc limit 1`
    )
    .get();
  send(res, 200, {
    ...treasury(),
    queued_mints: queued,
    last_confirmed_block: settled
      ? { label: settled.label, at: settled.ingested_at, mint_root: settled.mint_root }
      : null,
  });
});

// Treasury outflows, newest first. Same paging shape as /v1/awards.
route("GET", /^\/v1\/admin\/treasury\/transactions$/, "admin", (req, res, url) => {
  const before = Number(url.searchParams.get("before_id") || 0);
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 50), 1), 200);
  const where = [];
  const params = [];
  if (Number.isFinite(before) && before > 0) { where.push("id < ?"); params.push(before); }
  const sql = `select id, wallet, chain, amount, reason, game, status, tx_hash, created_at
                 from award ${where.length ? "where " + where.join(" and ") : ""}
                order by id desc limit ?`;
  const rows = db.prepare(sql).all(...params, limit + 1);
  const page = rows.slice(0, limit);
  const next = rows.length > limit && page.length ? page[page.length - 1].id : null;
  send(res, 200, { transactions: page, next_before_id: next });
});

route("POST", /^\/v1\/admin\/caps$/, "admin", async (req, res) => {
  const b = await readJson(req);
  const pairs = [
    ["wallet_daily", "cap_award_wallet_daily"],
    ["key_daily", "cap_award_key_daily"],
  ];
  const given = pairs.filter(([k]) => b[k] !== undefined);
  if (!given.length) return fail(res, 400, "nothing_to_do", "send {wallet_daily} and/or {key_daily}");
  for (const [k] of given) {
    if (!Number.isInteger(b[k]) || b[k] < 0 || b[k] > 1000) {
      return fail(res, 400, "invalid_cap", `${k} must be a whole number 0-1000`);
    }
  }
  for (const [k, dbKey] of given) setCfg(dbKey, b[k]);
  audit(req, req.key, 200, given.map(([k]) => `${k}=${b[k]}`).join(" "));
  send(res, 200, { caps: { wallet_daily: capWalletDaily(), key_daily: capKeyDaily() } });
});

route("POST", /^\/v1\/admin\/(pause|resume)$/, "admin", async (req, res, action) => {
  setCfg("paused", action === "pause" ? "1" : "0");
  audit(req, req.key, 200, action);
  send(res, 200, { paused: action === "pause" });
});

route("GET", /^\/v1\/admin\/audit$/, "admin", (req, res, url) => {
  const limit = Math.min(Number(url.searchParams.get("limit") || 50), 500);
  send(res, 200, { audit: db.prepare("select * from audit order by id desc limit ?").all(limit) });
});

// --- design document §12.1: chains, token, supply, issuance ------------------
const CHAIN_INFO = {
  polygon: { name: "Polygon PoS", canonical: true, decimals: 18, standard: "ERC-20" },
  base: { name: "Base", canonical: false, decimals: 18, standard: "ERC-20" },
  solana: { name: "Solana", canonical: false, decimals: 9, standard: "SPL" },
};
const mintedOn = (chain) =>
  db.prepare("select coalesce(sum(amount),0) s from mint where chain = ?").get(chain).s;
const addressFor = (envPrefix, chain) => {
  const v = process.env[`${envPrefix}_${chain.toUpperCase()}`];
  return v && v.trim() ? v.trim() : null;
};

function awardPage(url, sentOnly = false) {
  const before = Number(url.searchParams.get("before_id") || 0);
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 50), 1), 200);
  const where = ["status != 'void'"];
  const params = [];
  if (sentOnly) where.push("tx_hash is not null");
  if (Number.isFinite(before) && before > 0) {
    where.push("id < ?");
    params.push(before);
  }
  const rows = db
    .prepare(
      `select id, wallet, chain, amount, reason, game, status, tx_hash, created_at
         from award where ${where.join(" and ")} order by id desc limit ?`
    )
    .all(...params, limit + 1);
  const page = rows.slice(0, limit);
  const next = rows.length > limit && page.length ? page[page.length - 1].id : null;
  return { transactions: page, next_before_id: next };
}

function blockList() {
  return db
    .prepare(
      `select c.id, c.label, c.ingested_at as at, c.rows, c.incarcerated, c.community,
              c.genesis, c.suspect, a.roster_root, a.mint_root, a.prev_root,
              coalesce((select sum(m.amount) from mint m join episode e on e.id = m.episode_id
                         where e.opened_crawl = c.id and m.chain = ?), 0) as coins,
              (select count(*) from episode e2 where e2.opened_crawl = c.id) as episodes
         from crawl c left join anchor a on a.crawl_id = c.id
        order by c.id`
    )
    .all(CHAINS[0]);
}

const notYet = (what, reason) => ({ enabled: false, reason, [what]: [] });

route("GET", /^\/v1\/chains$/, null, (req, res) => {
  send(res, 200, {
    chains: CHAINS.map((c) => ({ chain: c, ...CHAIN_INFO[c], contract: addressFor("TOKEN_ADDRESS", c) })),
    canonical: CHAINS[0],
  });
});

route("GET", /^\/v1\/token$/, null, (req, res) => {
  send(res, 200, {
    name: "JAILCOIN",
    symbol: "JAIL",
    supply_model: "event-driven, no maximum",
    mint_rule: "episode n mints n coins; a release mints 0",
    networks: CHAINS.map((c) => ({
      chain: c,
      ...CHAIN_INFO[c],
      total_supply: mintedOn(c),
      contract: addressFor("TOKEN_ADDRESS", c),
    })),
  });
});

route("GET", /^\/v1\/supply$/, null, (req, res) => {
  const t = treasury();
  send(res, 200, {
    chains: t.chains.map(({ chain, minted, awarded, remaining }) => ({ chain, minted, awarded, remaining })),
    canonical_total: t.total_minted,
    canonical_chain: CHAINS[0],
  });
});

route("GET", /^\/v1\/supply\/history$/, null, (req, res) => {
  const rows = db
    .prepare(
      `select c.label, c.ingested_at as at, coalesce(sum(m.amount),0) coins
         from crawl c
         left join episode e on e.opened_crawl = c.id
         left join mint m on m.episode_id = e.id and m.chain = ?
        group by c.id order by c.id`
    )
    .all(CHAINS[0]);
  let running = 0;
  const points = rows.map((r) => {
    running += r.coins;
    return { label: r.label, at: r.at, coins: r.coins, supply: running };
  });
  send(res, 200, { chain: CHAINS[0], points });
});

route("GET", /^\/v1\/treasury\/transactions$/, null, (req, res, url) => {
  send(res, 200, awardPage(url));
});

route("GET", /^\/v1\/issuance\/batches$/, null, (req, res) => {
  send(res, 200, { chain: CHAINS[0], batches: blockList() });
});

route("GET", /^\/v1\/issuance\/statistics$/, null, (req, res) => {
  const blocks = db.prepare("select count(*) c from crawl").get().c;
  const episodes = db.prepare("select count(*) c from episode").get().c;
  const coins = mintedOn(CHAINS[0]);
  const last = db.prepare("select label, ingested_at from crawl order by id desc limit 1").get();
  send(res, 200, {
    blocks,
    episodes,
    coins,
    last_block: last ? { label: last.label, at: last.ingested_at } : null,
    average_coins_per_block: blocks ? Math.round((coins / blocks) * 100) / 100 : 0,
  });
});

// These four subsystems have a contract or a provider that is not live yet. Say so; do not invent
// numbers (§12.1 lists the routes, §8 lists the contracts that do not exist yet).
route("GET", /^\/v1\/staking\/statistics$/, null, (req, res) =>
  send(res, 200, {
    ...notYet("positions", "the staking contract is not deployed and no reward pool is funded"),
    total_staked: 0,
    reward_pool: 0,
    stakers: 0,
  })
);

route("GET", /^\/v1\/liquidity$/, null, (req, res) =>
  send(res, 200, {
    ...notYet("pools", "no liquidity pool is funded or listed"),
    total_liquidity: 0,
  })
);

route("GET", /^\/v1\/governance\/proposals$/, null, (req, res) =>
  send(res, 200, notYet("proposals", "the governance contract is not deployed"))
);

route("GET", /^\/v1\/bridge\/transactions$/, null, (req, res) => {
  const mode = bridgeMode();
  send(res, 200, {
    ...notYet(
      "transactions",
      mode === "lock-mint"
        ? "a bridge is configured; run node engine/bridge.mjs for the live backing check"
        : "there is no bridge: each chain mints its own copy from the same ledger"
    ),
    enabled: mode === "lock-mint",
    mode,
    provider: bridgeProvider() || null,
    ledger: ledgerSide(db),
    note: "polygon is canonical; base and solana hold the same coins, minted in the same block",
  });
});

// --- design document §15: wallet sign-in ------------------------------------
route("POST", /^\/v1\/auth\/challenge$/, null, async (req, res) => {
  const b = await readJson(req);
  const out = makeChallenge(db, b.wallet);
  if (out.error) return fail(res, 400, "invalid_wallet", out.error);
  audit(req, null, 200, `challenge ${out.wallet}`);
  send(res, 200, out);
});

route("POST", /^\/v1\/auth\/verify$/, null, async (req, res) => {
  const b = await readJson(req);
  const out = await verifyLogin(db, b.wallet, b.signature);
  if (out.error) {
    audit(req, null, out.status || 401, `verify failed ${String(b.wallet || "").slice(0, 12)}`);
    return fail(res, out.status || 401, "login_failed", out.error);
  }
  audit(req, null, 200, `session ${out.wallet} (${out.role})`);
  send(res, 200, out);
});

route("POST", /^\/v1\/auth\/logout$/, "holder", (req, res) => {
  const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
  const gone = req.key.kind === "session" ? killSession(db, token) : false;
  audit(req, req.key, 200, "logout");
  send(res, 200, { logged_out: gone });
});

// --- design document §12.3: admin --------------------------------------------
route("GET", /^\/v1\/admin\/status$/, "admin", (req, res) => {
  const last = db.prepare("select label, ingested_at from crawl order by id desc limit 1").get();
  const a = db.prepare("select label, roster_root, mint_root from anchor order by id desc limit 1").get();
  const run = db.prepare("select * from run_log order by id desc limit 1").get();
  send(res, 200, {
    paused: cfg("paused", "0") === "1",
    schema_version: cfg("schema_version"),
    chains: CHAINS,
    last_block: last ? { label: last.label, at: last.ingested_at } : null,
    last_anchor: a || null,
    last_run: run || null,
    unconfirmed_mints: db
      .prepare("select count(*) c from mint where tx_hash is not null and confirmed_at is null")
      .get().c,
    queued_mints: db.prepare("select count(*) c from mint where tx_hash is null").get().c,
    pending_changes: db.prepare("select count(*) c from pending").get().c,
  });
});

route("GET", /^\/v1\/admin\/reconciliation$/, "admin", (req, res) => {
  const rows = CHAINS.map((chain) => {
    const b = treasuryBalance(chain);
    return {
      chain,
      ledger_supply: b.minted,
      awarded: b.awarded,
      treasury_balance: b.remaining,
    };
  });
  const settled = db
    .prepare(
      `select c.label, c.ingested_at, a.mint_root
         from crawl c left join anchor a on a.crawl_id = c.id
        where not exists (
          select 1 from mint m join episode e on e.id = m.episode_id
           where e.opened_crawl = c.id and (m.tx_hash is null or m.confirmed_at is null))
        order by c.id desc limit 1`
    )
    .get();
  send(res, 200, {
    checked_at: nowIso(),
    chain_check: false,
    note: "ledger only. POST /v1/admin/issuance/reconcile reads totalSupply() from each chain.",
    chains: rows,
    canonical_supply: rows.find((r) => r.chain === CHAINS[0])?.ledger_supply || 0,
    last_confirmed_block: settled ? { label: settled.label, at: settled.ingested_at } : null,
  });
});

route("GET", /^\/v1\/admin\/issuance$/, "admin", (req, res) => {
  const queued = db
    .prepare(
      "select chain, count(*) episodes, coalesce(sum(amount),0) coins from mint where tx_hash is null group by chain"
    )
    .all();
  const last = db
    .prepare(
      `select c.label, c.ingested_at, coalesce(sum(m.amount),0) coins
         from crawl c
         left join episode e on e.opened_crawl = c.id
         left join mint m on m.episode_id = e.id and m.chain = ?
        group by c.id order by c.id desc limit 1`
    )
    .get(CHAINS[0]);
  send(res, 200, {
    paused: cfg("paused", "0") === "1",
    daily_mint_cap: Number(cfg("daily_mint_cap", DEFAULTS.daily_mint_cap)),
    queued,
    last_block: last ? { label: last.label, at: last.ingested_at, coins: last.coins } : null,
    totals: {
      blocks: db.prepare("select count(*) c from crawl").get().c,
      episodes: db.prepare("select count(*) c from episode").get().c,
      coins: mintedOn(CHAINS[0]),
    },
  });
});

route("GET", /^\/v1\/admin\/issuance\/batches$/, "admin", (req, res) => {
  send(res, 200, { chain: CHAINS[0], batches: blockList() });
});

// Run the real reconciler as a child process. It reads each chain, so this is admin only and slow.
let lastReconcile = 0;
route("POST", /^\/v1\/admin\/issuance\/reconcile$/, "admin", async (req, res) => {
  if (Date.now() - lastReconcile < 30_000) {
    return fail(res, 429, "too_soon", "the reconciler ran less than 30 seconds ago");
  }
  lastReconcile = Date.now();
  const child = spawn(process.execPath, ["engine/reconcile.mjs"], {
    cwd: process.cwd(),
    env: process.env,
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  const timer = setTimeout(() => child.kill("SIGKILL"), 45_000);
  const code = await new Promise((resolve) => child.on("close", resolve));
  clearTimeout(timer);
  const lines = `${out}${err ? "\n" + err : ""}`.trim().split("\n").filter(Boolean);
  audit(req, req.key, 200, `reconcile exit ${code}`);
  send(res, code === 0 ? 200 : 502, {
    exit_code: code,
    tail: lines.slice(-25),
    note: "exit 0 = every chain agrees; exit 2 = not in agreement, which includes unchecked chains when an RPC is missing",
  });
});

// --- admin console: network readout and long jobs ------------------------------
// A scrape takes minutes and a deploy longer, so both are jobs: start once, then read the log
// by line number. One local job and one deploy at a time. See api/jobs.mjs.
const jobs = createJobRunner({ cwd: process.cwd(), dbPath: DB_PATH, audit });

route("GET", /^\/v1\/admin\/networks$/, "admin", async (req, res) => {
  const out = await networksStatus();
  audit(req, req.key, 200, `networks ${out.summary.ok}/${out.summary.total}`);
  send(res, 200, out);
});

route("GET", /^\/v1\/admin\/jobs$/, "admin", (req, res) => {
  const running = jobs.list().filter((j) => j.state === "running");
  send(res, 200, {
    jobs: jobs.list(),
    running: running.length,
    tasks: Object.entries(jobs.tasks).map(([task, spec]) => ({
      task,
      label: spec.label,
      kind: spec.kind,
      confirm: spec.confirm || null,
    })),
    deploy: { enabled: Boolean(String(process.env.GITHUB_TOKEN || "").trim()) },
  });
});

route("POST", /^\/v1\/admin\/jobs$/, "admin", async (req, res) => {
  const b = await readJson(req);
  const out = jobs.start({
    task: String(b.task || ""),
    confirm: b.confirm === undefined || b.confirm === null ? null : String(b.confirm),
    key: req.key,
    req,
  });
  if (out.error) {
    audit(req, req.key, out.error.status, `job refused: ${out.error.code}`);
    return fail(res, out.error.status, out.error.code, out.error.message);
  }
  // The runner writes its own start row, so this route adds none.
  send(res, 202, out);
});

// The page asks for lines after the ones it already has: ?since=<last line number>.
route("GET", /^\/v1\/admin\/jobs\/([A-Za-z0-9_]+)$/, "admin", (req, res, id, url) => {
  const out = jobs.get(id, url.searchParams.get("since") || 0);
  if (!out) return fail(res, 404, "not_found", `no job ${id}`);
  send(res, 200, out);
});

route("POST", /^\/v1\/admin\/jobs\/([A-Za-z0-9_]+)\/cancel$/, "admin", (req, res, id) => {
  const out = jobs.cancel(id, req.key, req);
  if (out.error) return fail(res, out.error.status, out.error.code, out.error.message);
  send(res, 200, out);
});

// --- admin console: the wallet vault -------------------------------------------
// One encrypted file holds the mnemonic for every wallet this project needs. The API can read
// the addresses (they are public) and can create the vault once. It never returns a key or the
// mnemonic: a key that reaches a browser has to be treated as lost.

const vaultView = () => {
  const s = vaultStatus();
  return {
    vault: {
      path: s.path,
      exists: s.exists,
      locked: s.locked,
      passphrase_set: s.passphrase_set,
      created_at: s.created_at,
    },
    wallets: s.wallets,
    // A vault off the data disk is gone after the next deploy, so the panel can say it.
    data_dir: diskPath(),
    on_disk: s.path === diskPath() || s.path.startsWith(`${diskPath()}/`),
    // Public addresses the server remembers when the vault file itself is missing.
    known: s.known,
    known_created_at: s.known_created_at,
    missing: s.missing,
  };
};

route("GET", /^\/v1\/admin\/wallets$/, "admin", (req, res) => {
  send(res, 200, vaultView());
});

// Create the whole set in one go. Refuses to overwrite: a second vault would strand every address
// the first one made, and the accounts that already hold coins.
route("POST", /^\/v1\/admin\/wallets\/generate$/, "admin", async (req, res) => {
  const b = await readJson(req);
  if (String(b.confirm || "") !== "generate") {
    return fail(res, 400, "confirm_required", "type generate in the confirm box");
  }
  try {
    const out = await createVault();
    audit(req, req.key, 201, `wallets created: ${out.wallets.length}`);
    send(res, 201, { ok: true, wallets: out.wallets, vault: vaultView().vault });
  } catch (err) {
    const code = err.code || "vault_failed";
    const status = code === "vault_exists" || code === "passphrase_missing" ? 409 : 500;
    audit(req, req.key, status, `wallet vault refused: ${code}`);
    fail(res, status, code, err.message || "the vault could not be created");
  }
});

// Put an exported file back. The way to move a set to a new server, or to recover one that ran
// without a disk. Refuses to overwrite, and refuses a file this passphrase cannot open.
route("POST", /^\/v1\/admin\/wallets\/import$/, "admin", async (req, res) => {
  const b = await readJson(req);
  if (String(b.confirm || "") !== "import") {
    return fail(res, 400, "confirm_required", "type import in the confirm box");
  }
  try {
    const out = importVault({ vault: b.vault });
    audit(req, req.key, 201, `wallets imported: ${out.wallets.length}`);
    send(res, 201, { ok: true, wallets: out.wallets, vault: vaultView().vault });
  } catch (err) {
    const code = err.code || "import_failed";
    const status =
      code === "bad_vault" ? 400 : ["vault_exists", "passphrase_missing", "passphrase_mismatch"].includes(code) ? 409 : 500;
    audit(req, req.key, status, `wallet import refused: ${code}`);
    fail(res, status, code, err.message || "the vault could not be imported");
  }
});

// Prove the passphrase in the server environment opens the file. Returns no secret.
route("POST", /^\/v1\/admin\/wallets\/unlock$/, "admin", async (req, res) => {
  if (!readVault()) return fail(res, 409, "vault_missing", "no vault file yet: generate the wallets first");
  if (!passphraseSet()) return fail(res, 409, "passphrase_missing", "set WALLET_PASSPHRASE on the server first");
  const ok = await openVault(process.env.WALLET_PASSPHRASE);
  audit(req, req.key, ok ? 200 : 409, `wallet vault unlock ${ok ? "ok" : "wrong passphrase"}`);
  if (!ok) return fail(res, 409, "passphrase_wrong", "the passphrase on the server does not open this vault");
  send(res, 200, { ok: true });
});

// The file for a backup. It is encrypted, so it is useless without the passphrase.
route("GET", /^\/v1\/admin\/wallets\/export$/, "admin", async (req, res) => {
  if (!readVault()) return fail(res, 409, "vault_missing", "no vault file yet: generate the wallets first");
  const data = (await readFile(vaultPath())).toString("base64");
  audit(req, req.key, 200, `wallet vault exported (${data.length} b64 chars)`);
  send(res, 200, { name: "wallets.vault.json", data });
});

// What each wallet holds. Reads every chain, so it is slow and admin only. A dead node is a row
// with a state, never an error for the whole page.
route("GET", /^\/v1\/admin\/wallets\/balances$/, "admin", async (req, res) => {
  const net = new URL(req.url || "/", "http://localhost").searchParams.get("net") === "mainnet" ? "mainnet" : "testnet";
  const out = await balances({ net });
  send(res, 200, out);
});

// The status a refusal code answers with. Input problems are 400, state problems 409 or 403.
const SEND_STATUS = {
  confirm_required: 400,
  bad_role: 400,
  bad_token: 400,
  bad_chain: 400,
  wrong_chain: 400,
  bad_address: 400,
  bad_amount: 400,
  over_cap: 400,
  no_token: 409,
  vault_missing: 409,
  vault_locked: 409,
  mainnet_disabled: 403,
  mainnet_treasury: 403,
  no_rpc: 502,
  solana_unsupported: 501,
  solana_token_unsupported: 501,
};

// Move money out of one wallet. This is the only route that signs with a vault key, so it says
// every refusal in words and writes an audit row whether it sent or not.
route("POST", /^\/v1\/admin\/wallets\/send$/, "admin", async (req, res) => {
  const b = await readJson(req);
  const net = b.net === "mainnet" ? "mainnet" : "testnet";
  try {
    const out = await walletSend({
      from: String(b.from || ""),
      chain: String(b.chain || ""),
      to: String(b.to || ""),
      amount: b.amount,
      token: b.token === "jail" ? "jail" : "native",
      net,
      confirmSend: b.confirm,
    });
    audit(req, req.key, 201, `wallet send ${b.amount} ${b.token || "native"} ${b.from} ${b.chain} tx ${out.tx}`);
    send(res, 201, out);
  } catch (err) {
    const code = err.code || "send_failed";
    const status = SEND_STATUS[code] || 502;
    audit(req, req.key, status, `wallet send refused: ${code}`);
    fail(res, status, code, err.message || "the send failed");
  }
});

// Test gas from a faucet. No key means the panel shows the manual faucet links instead.
route("GET", /^\/v1\/admin\/wallets\/faucet$/, "admin", (req, res) => {
  send(res, 200, faucetStatus());
});

// One drip per chain per minute: a faucet has its own limits, and a loop must not burn them.
const lastDrip = new Map();
route("POST", /^\/v1\/admin\/wallets\/faucet$/, "admin", async (req, res) => {
  const b = await readJson(req);
  const chain = String(b.chain || "");
  const role = String(b.role || "deployer");
  const wait = 60_000 - (Date.now() - (lastDrip.get(chain) || 0));
  if (wait > 0) {
    return fail(res, 429, "too_soon", `a drip on ${chain} was requested less than a minute ago: wait ${Math.ceil(wait / 1000)} s`);
  }
  const out = await faucet({ chain, role, address: b.address ? String(b.address) : undefined });
  if (!out.ok) {
    const status = out.code === "faucet_disabled" ? 409 : out.code === "bad_address" || out.code === "bad_chain" ? 400 : 502;
    audit(req, req.key, status, `faucet refused: ${out.code}${out.status ? ` HTTP ${out.status}` : ""}`);
    // `reason` is the plain-words answer, `message` is the raw body: the panel shows the reason.
    return fail(res, status, out.code, out.reason || out.message);
  }
  lastDrip.set(chain, Date.now());
  audit(req, req.key, 200, `faucet drip ${chain} -> ${out.address}`);
  send(res, 200, out);
});

// A proposal is an award row that waits for the batcher. Nothing is sent from here.
route("POST", /^\/v1\/admin\/treasury\/proposals$/, "admin", async (req, res) => {
  const b = await readJson(req);
  const errs = [];
  const wallet = String(b.wallet || "").trim();
  if (!CHAINS.includes(b.chain)) errs.push(`chain must be one of ${CHAINS.join(", ")}`);
  else if (b.chain === "solana" ? !isSol(wallet) : !isEvm(wallet)) errs.push("wallet does not match the chain");
  if (!Number.isInteger(b.amount) || b.amount < 1 || b.amount > 1000) errs.push("amount must be a whole number 1-1000");
  if (b.reason !== undefined && (typeof b.reason !== "string" || b.reason.length > 100)) {
    errs.push("reason must be up to 100 characters");
  }
  if (errs.length) return fail(res, 400, "invalid_proposal", errs.join("; "));

  const stored = b.chain === "solana" ? wallet : wallet.toLowerCase();
  const t = treasuryBalance(b.chain);
  if (b.amount > t.remaining) {
    return fail(res, 409, "treasury_empty", `only ${t.remaining} coins are left to award on ${b.chain}`);
  }
  const reason = `proposal: ${String(b.reason || "treasury proposal").trim()}`.slice(0, 120);
  const idem = `proposal-${randomBytes(8).toString("hex")}`;
  const info = db
    .prepare("insert into award (idem, wallet, chain, amount, reason, game, key_id, created_at) values (?,?,?,?,?,?,?,?)")
    .run(idem, stored, b.chain, b.amount, reason, b.game || null, null, nowIso());
  const award = db.prepare("select * from award where id = ?").get(info.lastInsertRowid);
  audit(req, req.key, 201, `proposal ${award.id} ${award.amount} ${award.chain}`);
  send(res, 201, { proposal: award, note: "queued as an award; the batcher pays it" });
});

route("POST", /^\/v1\/admin\/system\/(pause|resume)$/, "admin", async (req, res, action) => {
  setCfg("paused", action === "pause" ? "1" : "0");
  audit(req, req.key, 200, action);
  send(res, 200, { paused: action === "pause" });
});

// --- public stats page -------------------------------------------------------
// Numbers only. No names, no MDOC numbers, no release dates. Nothing loaded from another host.
const esc = (s) =>
  String(s).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
const shortAddr = (w) => (w && w.length > 14 ? `${w.slice(0, 6)}…${w.slice(-4)}` : w || "");
const shortHash = (h) => (h && h.length > 18 ? `${h.slice(0, 10)}…${h.slice(-6)}` : h || "-");

route("GET", /^\/stats$/, null, (req, res) => {
  const supply = (chain) => db.prepare("select coalesce(sum(amount),0) s from mint where chain = ?").get(chain).s;
  const t = treasury();
  const last = db.prepare("select * from crawl order by id desc limit 1").get();
  const a = db.prepare("select * from anchor order by id desc limit 1").get();
  const open = db.prepare("select count(*) c from episode where closed_crawl is null").get().c;
  const closed = db.prepare("select count(*) c from episode where closed_crawl is not null").get().c;
  const recent = db
    .prepare("select id, wallet, chain, amount, reason, status, created_at from award order by id desc limit 10")
    .all();

  const kv = (k, v) => `<tr><th>${k}</th><td>${v}</td></tr>`;
  const supplyRows = CHAINS.map((ch) => kv(ch, supply(ch))).join("");
  const awardRows = recent.length
    ? recent
        .map(
          (x) =>
            `<tr><td>${x.id}</td><td><code>${esc(shortAddr(x.wallet))}</code></td><td>${esc(x.chain)}</td>` +
            `<td>${x.amount}</td><td>${esc(x.reason)}</td><td>${esc(x.status)}</td></tr>`
        )
        .join("")
    : `<tr><td colspan="6">no awards yet</td></tr>`;

  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>JailCoin — public stats</title>
<style>body{font:16px/1.6 system-ui,sans-serif;max-width:56rem;margin:2rem auto;padding:0 1rem;color:#1b1b1b}
th{text-align:left;font-weight:600;padding:.25rem 1.5rem .25rem 0;white-space:nowrap;color:#444}
td{padding:.25rem 0}table{border-collapse:collapse;margin:.5rem 0 1.5rem}
h1{margin:0 0 .2rem}small{color:#666}h2{font-size:1rem;margin:1.6rem 0 .2rem;text-transform:uppercase;letter-spacing:.06em;color:#666}
code{background:#f3f3f3;padding:.05rem .3rem;border-radius:3px;font-size:.9em}.big{font-size:1.6rem;font-weight:600}
</style>
<h1>JailCoin</h1><small>public numbers · updated on every scrape block</small>
<h2>Coins</h2>
<p class="big">${supply(CHAINS[0]).toLocaleString("en-US")} <small>per chain</small></p>
<table>${supplyRows}</table>
<h2>Treasury</h2>
<table>
${kv("Minted coins", t.total_minted)}
${kv("Awarded so far", t.total_awarded)}
${kv("Left to award", t.total_minted - t.total_awarded)}
${kv("Treasury address", esc(treasuryAddress(CHAINS[0]) || "not set"))}
</table>
<h2>Custody episodes</h2>
<table>${kv("Open (in custody)", open)}${kv("Closed (released)", closed)}</table>
<h2>Last block</h2>
<table>
${kv("Label", last ? esc(last.label) : "-")}
${kv("Ingested", last ? esc(last.ingested_at) : "-")}
${kv("Rows ", last ? last.rows : "-")}
${kv("Incarcerated", last ? last.incarcerated : "-")}
${kv("Roster root", a ? `<code>${esc(shortHash(a.roster_root))}</code>` : "-")}
${kv("Mint root", a ? `<code>${esc(shortHash(a.mint_root))}</code>` : "-")}
</table>
<h2>Last 10 awards</h2>
<table><tr><th>id</th><th>wallet</th><th>chain</th><th>coins</th><th>reason</th><th>status</th></tr>${awardRows}</table>
<p><a href="/">API routes</a></p>`;
  send(res, 200, html);
});

// --- index page --------------------------------------------------------------
const INDEX = `<!doctype html><meta charset="utf-8"><title>JailCoin API</title>
<style>body{font:15px/1.6 system-ui,sans-serif;max-width:52rem;margin:2rem auto;padding:0 1rem;color:#222}
code{background:#f2f2f2;padding:.1rem .3rem;border-radius:3px}td{padding:.2rem .8rem .2rem 0;vertical-align:top}
h1{margin-bottom:.2rem}small{color:#666}</style>
<h1>JailCoin API</h1><small>v1 · bearer key required except where noted</small>
<table>
<tr><td><code>GET /health</code> · <code>GET /v1/health</code></td><td>public</td></tr>
<tr><td><code>GET /api/v1/…</code></td><td>the same routes; <code>/api/v1</code> is the document's canonical path</td></tr>
<tr><td><code>GET /v1/chains</code> · <code>/v1/token</code> · <code>/v1/supply</code></td><td>public</td></tr>
<tr><td><code>GET /v1/supply/history</code> · <code>/v1/issuance/statistics</code></td><td>public</td></tr>
<tr><td><code>GET /v1/treasury/transactions</code></td><td>public</td></tr>
<tr><td><code>POST /v1/auth/challenge</code> · <code>/v1/auth/verify</code></td><td>public — wallet sign-in, returns <code>sess_…</code></td></tr>
<tr><td><code>POST /v1/auth/logout</code></td><td>session</td></tr>
<tr><td><code>GET /v1/admin/status</code> · <code>/reconciliation</code> · <code>/issuance</code></td><td>admin</td></tr>
<tr><td><code>GET /v1/admin/networks</code> · <code>GET|POST /v1/admin/jobs</code> · <code>/jobs/:id</code></td><td>admin — devnet and mainnet, long jobs with a log</td></tr>
<tr><td><code>POST /v1/admin/issuance/reconcile</code></td><td>admin — reads the chains</td></tr>
<tr><td><code>POST /v1/admin/treasury/proposals</code></td><td>admin</td></tr>
<tr><td><code>POST /v1/admin/system/pause</code> · <code>resume</code></td><td>admin</td></tr>
<tr><td><a href="/app">/app</a></td><td>public dashboard (Svelte build in <code>ui/dist</code>)</td></tr>
<tr><td><code>GET /stats</code></td><td>public — <a href="/stats">numbers page</a></td></tr>
<tr><td><code>GET /v1/stats</code></td><td>public</td></tr>
<tr><td><code>GET /v1/blocks</code></td><td>public</td></tr>
<tr><td><code>GET /v1/blocks/:label/anchor</code></td><td>public</td></tr>
<tr><td><code>GET /v1/treasury</code></td><td>public</td></tr>
<tr><td><code>GET /v1/wallet/:address</code></td><td>reader</td></tr>
<tr><td><code>GET /v1/awards</code> · <code>GET /v1/awards/:id</code></td><td>reader</td></tr>
<tr><td><code>POST /v1/awards</code></td><td>operator — needs <code>Idempotency-Key</code></td></tr>
<tr><td><code>POST /v1/awards/:id/void</code></td><td>admin</td></tr>
<tr><td><code>GET /v1/batches</code></td><td>admin</td></tr>
<tr><td><code>GET/POST /v1/admin/keys</code></td><td>admin</td></tr>
<tr><td><code>POST /v1/admin/keys/:id/revoke</code></td><td>admin</td></tr>
<tr><td><code>GET /v1/admin/treasury</code></td><td>admin</td></tr>
<tr><td><code>GET /v1/admin/treasury/transactions</code></td><td>admin</td></tr>
<tr><td><code>POST /v1/admin/caps</code></td><td>admin — daily award caps</td></tr>
<tr><td><code>POST /v1/admin/pause</code> · <code>resume</code></td><td>admin</td></tr>
<tr><td><code>GET /v1/admin/audit</code></td><td>admin</td></tr>
</table>
<p>First key: <code>node api/cli.mjs create-key --name admin --role admin</code></p>`;

// --- static files for the dashboard (§14) ------------------------------------
// The Svelte build in ui/dist wins. The old hand-written pages in web/ stay as a fallback,
// so a checkout without a UI build still serves something at /app/.
const WEB_DIR = existsSync(path.join(process.cwd(), "ui", "dist", "index.html"))
  ? path.join(process.cwd(), "ui", "dist")
  : path.join(process.cwd(), "web");
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

async function serveStatic(res, pathname, headOnly) {
  let rel = pathname.replace(/^\/app/, "");
  if (!rel || rel === "/") rel = "/index.html";
  if (rel.endsWith("/")) rel += "index.html";
  if (rel.includes("..") || rel.includes("\0")) return fail(res, 400, "bad_path", "bad path");
  const file = path.join(WEB_DIR, path.normalize(rel));
  if (!file.startsWith(WEB_DIR + path.sep)) return fail(res, 400, "bad_path", "bad path");
  try {
    const buf = await readFile(file);
    // Vite writes content hashes into asset names, so those never change under the same URL.
    const hashed = rel.startsWith("/assets/");
    res.writeHead(200, {
      "content-type": MIME[path.extname(file)] || "application/octet-stream",
      "cache-control": hashed ? "public, max-age=31536000, immutable" : "no-store",
      "x-content-type-options": "nosniff",
    });
    return res.end(headOnly ? undefined : buf);
  } catch {
    // One page, two routes: /app/admin and the old /app/admin.html are client-side routes,
    // so they get the shell. A missing asset keeps its 404.
    const ext = path.extname(rel);
    if (ext === "" || ext === ".html") {
      try {
        const shell = await readFile(path.join(WEB_DIR, "index.html"));
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        return res.end(headOnly ? undefined : shell);
      } catch {
        // No build and no fallback page: report the missing path.
      }
    }
    return fail(res, 404, "not_found", `${pathname} is not a file`);
  }
}

// --- dispatch ----------------------------------------------------------------
const CORS_ORIGIN = String(process.env.CORS_ORIGIN || "").trim();

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  // /api/v1 is the base path in design document §12. /v1 stays as an alias.
  const routePath = url.pathname.replace(/^\/api\/v1(?=\/|$)/, "/v1");
  const view = new URL(routePath + url.search, "http://localhost");

  if (CORS_ORIGIN) {
    res.setHeader("access-control-allow-origin", CORS_ORIGIN);
    res.setHeader("vary", "origin");
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "authorization, content-type, idempotency-key",
        "access-control-max-age": "600",
      });
      return res.end();
    }
  }

  // /app must end in a slash, or the page's own relative links (style.css, app.js)
  // would resolve against the root and 404.
  if (req.method === "GET" && routePath === "/app") {
    res.writeHead(301, { location: "/app/" });
    return res.end();
  }
  if (req.method === "GET" && routePath.startsWith("/app/")) {
    return serveStatic(res, routePath, false);
  }
  if (req.method === "GET" && (routePath === "/" || routePath === "/index.html")) {
    return send(res, 200, INDEX);
  }
  if (req.method !== "GET" && !String(req.headers["content-type"] || "").includes("application/json")) {
    return fail(res, 415, "json_required", "send content-type: application/json");
  }

  for (const r of ROUTES) {
    if (r.method !== req.method) continue;
    const m = routePath.match(r.pattern);
    if (!m) continue;

    let key = null;
    if (r.role) {
      key = auth(req);
      if (!key) {
        audit(req, null, 401, "bad or missing key");
        return fail(res, 401, "unauthorized", "send Authorization: Bearer <key>");
      }
      const order = { holder: 0, reader: 1, operator: 2, admin: 3 };
      if ((order[key.role] ?? -1) < order[r.role]) {
        audit(req, key, 403, `role ${key.role} < ${r.role}`);
        return fail(res, 403, "forbidden", `this route needs the ${r.role} role`);
      }
      if (ALLOW_IPS.size && !ALLOW_IPS.has(clientIp(req))) {
        audit(req, key, 403, `ip ${clientIp(req)} not allowed`);
        return fail(res, 403, "ip_not_allowed", "this network is not on the allowlist");
      }
      if (!rateOk(key.id ?? key.wallet ?? "anon", req.method !== "GET")) {
        return fail(res, 429, "rate_limited", "slow down");
      }
    }

    req.key = key;
    try {
      return await r.fn(req, res, ...m.slice(1), view);
    } catch (err) {
      const status = err.status || 500;
      if (status === 500) console.error(err);
      audit(req, key, status, err.message);
      return fail(res, status, status === 500 ? "server_error" : "bad_request", status === 500 ? "internal error" : err.message);
    }
  }
  audit(req, null, 404, "no route");
  return fail(res, 404, "not_found", `${req.method} ${url.pathname} is not a route`);
});

// A cycle or a deploy must not outlive the server: Render sends SIGTERM on every deploy.
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    jobs.shutdown();
    process.exit(0);
  });
}

server.listen(PORT, "0.0.0.0", () => {
  const keys = db.prepare("select count(*) c from api_key where revoked_at is null").get().c;
  console.log(`JailCoin API on http://0.0.0.0:${PORT}  db=${DB_PATH}  live keys=${keys}`);
  if (!keys) console.log("no keys yet: node api/cli.mjs create-key --name admin --role admin");
});
