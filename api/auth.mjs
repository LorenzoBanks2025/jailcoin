// Wallet sign-in for the JailCoin API. Design document §15.1.
//
//   challenge -> the wallet signs an exact text -> verify -> a session token
//
// A signing wallet is not an API key. It gets the `holder` role, or `admin` when its address is in
// ADMIN_WALLETS. A session token lives 12 hours and is stored as a SHA-256 hash.
//
// The tables are created here, not in engine/db.mjs, so the mint code stays untouched.

import { createHash, randomBytes } from "node:crypto";
import { verifyMessage } from "viem";

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

const sha = (s) => createHash("sha256").update(s).digest("hex");
const nowIso = () => new Date().toISOString();
const isEvm = (a) => /^0x[0-9a-fA-F]{40}$/.test(a);

const adminWallets = () =>
  new Set(
    String(process.env.ADMIN_WALLETS || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );

export const roleFor = (wallet) =>
  adminWallets().has(String(wallet).toLowerCase()) ? "admin" : "holder";

export function ensureAuthTables(db) {
  db.exec(`
    create table if not exists wallet_challenge (
      id          integer primary key,
      wallet      text    not null,
      challenge   text    not null,
      created_at  text    not null,
      expires_at  text    not null,
      used_at     text
    );
    create index if not exists wallet_challenge_wallet on wallet_challenge (wallet, id desc);

    create table if not exists session (
      id          integer primary key,
      wallet      text    not null,
      token_hash  text    not null unique,
      role        text    not null,
      created_at  text    not null,
      expires_at  text    not null,
      revoked_at  text,
      last_used_at text
    );
    create index if not exists session_hash on session (token_hash);
  `);
}

/// Make a challenge for a wallet. The text is what the wallet must sign, byte for byte.
export function makeChallenge(db, rawWallet) {
  const wallet = String(rawWallet || "").trim();
  if (!isEvm(wallet)) return { error: "wallet must be a 0x address" };
  const walletLc = wallet.toLowerCase();
  const nonce = randomBytes(32).toString("hex");
  const issued = nowIso();
  const expires = new Date(Date.now() + CHALLENGE_TTL_MS).toISOString();
  const challenge =
    `JailCoin sign-in\n` +
    `wallet: ${walletLc}\n` +
    `nonce: ${nonce}\n` +
    `issued: ${issued}\n` +
    `This signature proves you hold the key. It moves no coins and costs no gas.`;

  db.prepare(
    "insert into wallet_challenge (wallet, challenge, created_at, expires_at) values (?,?,?,?)"
  ).run(walletLc, challenge, issued, expires);
  // one live challenge per wallet keeps the table small
  db.prepare("delete from wallet_challenge where wallet = ? and (used_at is not null or expires_at < ?)").run(
    walletLc,
    nowIso()
  );
  return { wallet: walletLc, challenge, expires_at: expires, sign: "personal_sign over this exact text" };
}

/// Check a signature against the newest live challenge and open a session.
export async function verifyLogin(db, rawWallet, signature) {
  const wallet = String(rawWallet || "").trim().toLowerCase();
  if (!isEvm(wallet)) return { error: "wallet must be a 0x address" };
  if (typeof signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(signature)) {
    return { error: "signature must be a 0x 65-byte hex string", status: 400 };
  }
  const row = db
    .prepare(
      "select * from wallet_challenge where wallet = ? and used_at is null and expires_at >= ? order by id desc limit 1"
    )
    .get(wallet, nowIso());
  if (!row) return { error: "no live challenge for this wallet: call /auth/challenge first", status: 401 };

  let ok = false;
  try {
    ok = await verifyMessage({ address: wallet, message: row.challenge, signature });
  } catch {
    ok = false;
  }
  if (!ok) return { error: "signature does not match the challenge", status: 401 };

  db.prepare("update wallet_challenge set used_at = ? where id = ?").run(nowIso(), row.id);
  const token = `sess_${randomBytes(32).toString("hex")}`;
  const role = roleFor(wallet);
  const expires = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  db.prepare(
    "insert into session (wallet, token_hash, role, created_at, expires_at) values (?,?,?,?,?)"
  ).run(wallet, sha(token), role, nowIso(), expires);
  return { token, wallet, role, expires_at: expires };
}

export const isSessionToken = (t) => /^sess_[0-9a-f]{64}$/.test(String(t || ""));

/// The session behind a token, or null. Expired and revoked sessions do not count.
export function sessionFrom(db, token) {
  if (!isSessionToken(token)) return null;
  const s = db
    .prepare("select * from session where token_hash = ? and revoked_at is null and expires_at >= ?")
    .get(sha(token), nowIso());
  if (!s) return null;
  db.prepare("update session set last_used_at = ? where id = ?").run(nowIso(), s.id);
  return { id: s.id, wallet: s.wallet, role: s.role, kind: "session", expires_at: s.expires_at };
}

export function killSession(db, token) {
  if (!isSessionToken(token)) return false;
  const r = db.prepare("update session set revoked_at = ? where token_hash = ? and revoked_at is null").run(
    nowIso(),
    sha(token)
  );
  return r.changes > 0;
}
