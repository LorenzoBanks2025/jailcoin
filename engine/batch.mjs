#!/usr/bin/env node
// The batcher. Turns queued ledger rows into chain transactions, one per chain per block.
//
//   node engine/batch.mjs --label 2026-12-13              # dry run: build, print, send nothing
//   node engine/batch.mjs --label 2026-12-13 --send       # build and broadcast
//   node engine/batch.mjs --label 2026-12-13 --chain evm  # the two EVM chains only
//   node engine/batch.mjs --status                        # what is waiting, per chain
//   node engine/batch.mjs --confirm                       # mark sent mints confirmed at finality
//
// What it sends for one block:
//   1. episode coins  -> mintAndAnchor(treasury, amount, rosterRoot, mintRoot, prevRoot, rosterCount)
//      one call per chain. The treasury receives every coin. Episode n mints n coins.
//   2. awards         -> ERC-20 transfer(wallet, amount) from the treasury, not from the minter
//      awards are paid out of the treasury balance, they never mint a new coin
//
// State lives in the `batch` table, one row per (block, chain, kind, destination). A row that is
// already 'sent' is never sent again, so a re-run is safe. On success the tx hash is copied onto
// every mint and award row in that batch.
//
// SOLANA IS NOT BUILT. There is no sender here: it needs the SPL token program, a funded
// authority and a memo or a small program for the anchor. This file writes one 'skipped' row per
// Solana batch with the amount and the reason, and it does not pretend to have sent anything.
//
// A key comes from the environment, or from the wallet vault that the admin panel fills (see
// engine/wallets.mjs). The environment wins, so a key you set by hand still works. A key is never
// printed, logged or stored, only the address it derives. Missing keys do not throw in a dry run:
// the batch is marked 'skipped' with the name of the missing variable.
//
// One row per (label, chain, kind, destination) is unique in the `batch` table, so a re-run of a
// block can find what it already built and skip what it already sent.
//
// Note on units: every `amount` in the ledger and in the batch table is a whole coin (an integer).
// Solidity and SPL take base units, so the scaling to 10**18 / 10**9 happens in one place,
// toBaseUnits(), at the moment the calldata is built. batch.amount stays in whole coins because
// 2,532e18 does not fit in a SQLite integer.

import path from "node:path";
import { openLedger, cfg } from "./db.mjs";
import { rpcUrl, httpOptions } from "./rpc.mjs";
import { ROLES as VAULT_ROLES, keyFor } from "./wallets.mjs";

const args = process.argv.slice(2);
const arg = (n, d) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : d;
};
const flag = (n) => args.includes(`--${n}`);

const DB = arg("db", path.join("data", "ledger.db"));
const MODE_STATUS = flag("status");
const SEND = flag("send");
const LABEL = arg("label");
const CHAIN_ARG = arg("chain", "all");
const CONFIRM_FLAG = flag("confirm");

const db = openLedger(DB);
const nowIso = () => new Date().toISOString();

const ALL_CHAINS = ["polygon", "base", "solana"];
const chainsInScope = () => {
  if (CHAIN_ARG === "evm") return ["polygon", "base"];
  if (CHAIN_ARG === "all") return ALL_CHAINS;
  if (!ALL_CHAINS.includes(CHAIN_ARG)) {
    console.error(`--chain must be evm, all, ${ALL_CHAINS.join(", ")}`);
    process.exit(1);
  }
  return [CHAIN_ARG];
};

// --- units: the only place base units are made -------------------------------
const DECIMALS = { polygon: 18, base: 18, solana: 9 };
export function toBaseUnits(coins, chain) {
  return BigInt(coins) * 10n ** BigInt(DECIMALS[chain]);
}

// --- env per EVM chain -------------------------------------------------------
const EVM = {
  polygon: {
    chainId: 137,
    name: "Polygon",
    symbol: "POL",
    rpc: "RPC_URL_POLYGON",
    minterKey: "MINTER_KEY_POLYGON",
    treasuryKey: "TREASURY_KEY_POLYGON",
    token: "TOKEN_ADDRESS_POLYGON",
    treasury: "TREASURY_ADDRESS_POLYGON",
  },
  base: {
    chainId: 8453,
    name: "Base",
    symbol: "ETH",
    rpc: "RPC_URL_BASE",
    minterKey: "MINTER_KEY_BASE",
    treasuryKey: "TREASURY_KEY_BASE",
    token: "TOKEN_ADDRESS_BASE",
    treasury: "TREASURY_ADDRESS_BASE",
  },
};

const env = (name) => String(process.env[name] || "").trim() || null;

const MINT_ABI_SIG = [
  "function mintAndAnchor(address to, uint256 amount, bytes32 rosterRoot, bytes32 mintRoot, bytes32 prevRoot, uint32 rosterCount)",
];
const ERC20_ABI_SIG = ["function transfer(address to, uint256 amount) returns (bool)"];

// viem is loaded on first use, so --status and a dry run do not need it.
let viem = null;
async function getViem() {
  if (!viem) {
    const v = await import("viem");
    // viem 2.x keeps account helpers in viem/accounts, not in the root export
    const accounts = await import("viem/accounts");
    viem = {
      ...v,
      ...accounts,
      mintAbi: v.parseAbi(MINT_ABI_SIG),
      erc20Abi: v.parseAbi(ERC20_ABI_SIG),
    };
  }
  return viem;
}

async function encodeMint({ to, coins, chain, rosterRoot, mintRoot, prevRoot, rosterCount }) {
  const { encodeFunctionData, mintAbi } = await getViem();
  return encodeFunctionData({
    abi: mintAbi,
    functionName: "mintAndAnchor",
    args: [to, toBaseUnits(coins, chain), rosterRoot, mintRoot, prevRoot, rosterCount],
  });
}

async function encodeTransfer({ to, coins, chain }) {
  const { encodeFunctionData, erc20Abi } = await getViem();
  return encodeFunctionData({
    abi: erc20Abi,
    functionName: "transfer",
    args: [to, toBaseUnits(coins, chain)],
  });
}

// one batch per (block, chain, kind, destination); the label stays the plain block label

// --- ledger reads ------------------------------------------------------------
// Every minted coin lands in the treasury. Awards are the only money that leaves it.
function treasuryOf(chain) {
  const treasury = db
    .prepare("select coalesce(sum(amount),0) s from mint where chain = ? and destination = 'treasury'")
    .get(chain).s;
  const spent = db
    .prepare("select coalesce(sum(amount),0) s from award where chain = ? and status = 'sent'")
    .get(chain).s;
  return { treasury, spent, left: treasury - spent };
}

function queuedEpisodeCoins(chain, crawlId = null) {
  const row = db
    .prepare(
      `select count(*) rows, coalesce(sum(m.amount),0) coins
         from mint m join episode e on e.id = m.episode_id
        where m.chain = ? and m.tx_hash is null and (? is null or e.opened_crawl = ?)`
    )
    .get(chain, crawlId, crawlId);
  return row;
}

function queuedAwards(chain) {
  return db
    .prepare("select count(*) rows, coalesce(sum(amount),0) coins from award where chain = ? and status = 'queued'")
    .get(chain);
}

function lastSentBatch(chain) {
  return db
    .prepare("select label, amount, tx_hash, sent_at from batch where chain = ? and status = 'sent' order by id desc limit 1")
    .get(chain);
}

// --- confirm pass ------------------------------------------------------------
// A sent transaction is not a confirmed one. This pass reads the receipt, counts the blocks on
// top of it, and only then sets mint.confirmed_at. A reverted receipt is never confirmed.
// No receipt, no confirmation: nothing here trusts the absence of an error.
async function rpcCall(url, method, params) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
  const j = await res.json();
  if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
  return j.result;
}

async function confirmPass() {
  const need = Math.max(1, Number(cfg(db, "confirm_blocks", "12")));
  const waiting = db
    .prepare("select id, chain, tx_hash from mint where tx_hash is not null and confirmed_at is null order by id")
    .all();
  console.log(`\nconfirm pass  need ${need} block(s) on top of the mint tx  db=${DB}`);
  if (!waiting.length) {
    console.log("  nothing waiting: no mint row has an unconfirmed transaction\n");
    return 0;
  }
  const byChain = new Map();
  for (const r of waiting) {
    if (!byChain.has(r.chain)) byChain.set(r.chain, []);
    byChain.get(r.chain).push(r);
  }
  let confirmed = 0;
  let short = 0;
  let unchecked = 0;
  let reverted = 0;
  for (const [chain, group] of byChain) {
    const e = chain === "solana" ? null : EVM[chain];
    const url = e ? env(e.rpc) : null;
    if (!url) {
      unchecked += group.length;
      const why = e ? `${e.rpc} is not set` : "solana receipt check not built";
      console.log(`  ${chain.padEnd(8)} ${group.length} tx waiting, not checked (${why})`);
      continue;
    }
    let latest = null;
    try {
      latest = Number(BigInt(await rpcCall(url, "eth_blockNumber", [])));
    } catch (err) {
      unchecked += group.length;
      console.log(`  ${chain.padEnd(8)} ${group.length} tx waiting, not checked (${String(err.message || err).slice(0, 120)})`);
      continue;
    }
    for (const r of group) {
      let receipt = null;
      try {
        receipt = await rpcCall(url, "eth_getTransactionReceipt", [r.tx_hash]);
      } catch (err) {
        unchecked += 1;
        console.log(`  ${chain.padEnd(8)} ${String(r.tx_hash).slice(0, 12)}…  not checked (${String(err.message || err).slice(0, 100)})`);
        continue;
      }
      if (!receipt) {
        short += 1;
        console.log(`  ${chain.padEnd(8)} ${String(r.tx_hash).slice(0, 12)}…  not mined yet`);
        continue;
      }
      if (receipt.status !== "0x1") {
        reverted += 1;
        console.log(`  ${chain.padEnd(8)} ${String(r.tx_hash).slice(0, 12)}…  reverted, never confirmed`);
        continue;
      }
      const depth = latest - Number(BigInt(receipt.blockNumber)) + 1;
      if (depth >= need) {
        db.prepare("update mint set confirmed_at = ? where id = ?").run(nowIso(), r.id);
        confirmed += 1;
      } else {
        short += 1;
        console.log(`  ${chain.padEnd(8)} ${String(r.tx_hash).slice(0, 12)}…  ${depth}/${need} blocks`);
      }
    }
  }
  console.log(`\n  confirmed now ${confirmed}  still short ${short}  reverted ${reverted}  not checked ${unchecked}\n`);
  return 0;
}

if (CONFIRM_FLAG) {
  process.exit(await confirmPass());
}

// --- status mode -------------------------------------------------------------
if (MODE_STATUS) {
  const last = db.prepare("select label, suspect from crawl order by id desc limit 1").get();
  const paused = cfg(db, "paused", "0") === "1";
  console.log(`\nJailCoin batches — db ${DB}`);
  console.log(`  last block ${last ? last.label : "(none)"}${last && last.suspect ? "  SUSPECT" : ""}   paused ${paused}`);
  for (const chain of ALL_CHAINS) {
    const eps = queuedEpisodeCoins(chain);
    const aw = queuedAwards(chain);
    const v = treasuryOf(chain);
    const lastBatch = lastSentBatch(chain);
    console.log(`\n  ${chain}`);
    console.log(`    queued episode coins  ${String(eps.coins).padStart(6)}  from ${eps.rows} episode(s)`);
    console.log(`    queued award coins    ${String(aw.coins).padStart(6)}  from ${aw.rows} award(s)`);
    console.log(`    treasury             ${String(v.left).padStart(6)}  of ${v.treasury} minted to it, ${v.spent} sent`);
    console.log(`    last sent batch       ${lastBatch ? `${lastBatch.label} ${lastBatch.tx_hash}` : "(none)"}`);
  }
  console.log("");
  process.exit(0);
}

// --- one block ---------------------------------------------------------------
if (!LABEL) {
  console.error(`usage:
  node engine/batch.mjs --label <block label> [--chain evm|polygon|base|solana|all] [--send] [--db <file>]
  node engine/batch.mjs --status
  node engine/batch.mjs --confirm [--db <file>]`);
  process.exit(1);
}

const crawl = db.prepare("select * from crawl where label = ?").get(LABEL);
if (!crawl) {
  console.error(`no block '${LABEL}' in ${DB}`);
  process.exit(1);
}

const anchor = db.prepare("select * from anchor where crawl_id = ?").get(crawl.id);
const chains = chainsInScope();

// Guard 1: paused.
if (cfg(db, "paused", "0") === "1") {
  console.error(`refused: the minter is paused (config paused=1). Nothing written.`);
  process.exit(1);
}

// The live schema in some ledgers predates the `suspect` column; read it defensively.
const suspect = Number(
  db.prepare("select count(*) c from crawl where id = ? and suspect = 1").get(crawl.id).c
);
if (suspect) {
  const why = db.prepare("select reason from crawl where id = ?").get(crawl.id).reason;
  console.error(`refused: block '${LABEL}' is suspect (${why || "no reason recorded"}). Nothing written.`);
  process.exit(1);
}

// Guard 3: an anchor must exist, because the roots go in the calldata.
if (!anchor) {
  console.error(
    `refused: block '${LABEL}' has no anchor. Run: node engine/anchor.mjs --label ${LABEL}. Nothing written.`
  );
  process.exit(1);
}

// Guard 4: the per-chain mint cap for one block.
const MINT_CAP = Number(cfg(db, "daily_mint_cap", "500"));
for (const chain of chains) {
  const { coins } = queuedEpisodeCoins(chain, crawl.id);
  if (coins > MINT_CAP) {
    console.error(
      `refused: ${chain} would mint ${coins} coins this block, above daily_mint_cap ${MINT_CAP}. Nothing written.\n` +
        `  Raise it on purpose for a known block (genesis is ${crawl.genesis ? coins : "2,532"}):\n` +
        `  update config set v = '${Math.max(coins, MINT_CAP)}' where k = 'daily_mint_cap';\n` +
        `  The token contract has its own cap; set it above this block before you send.`
    );
    process.exit(1);
  }
}

// Guard 5: the treasury must cover every queued award on that chain.
for (const chain of chains) {
  const q = queuedAwards(chain);
  if (q.coins > 0) {
    const v = treasuryOf(chain);
    if (q.coins > v.left) {
      console.error(
        `refused: ${chain} has ${q.coins} queued award coins against a treasury of ${v.left}. Nothing written.`
      );
      process.exit(1);
    }
  }
}

const counts = anchor.counts_json ? JSON.parse(anchor.counts_json) : {};
const ZERO32 = "0x" + "0".repeat(64);
const rosterRoot = anchor.roster_root;
const mintRoot = anchor.mint_root;
const prevRoot = anchor.prev_root || ZERO32;
const rosterCount = Number(counts.roster || crawl.rows || 0);

// --- build -------------------------------------------------------------------
const rows = []; // what we did, for the summary table

function upsertBatch({ chain, kind, destination, amount, to, data, status, error }) {
  const dest = destination || "";
  const existing = db
    .prepare("select * from batch where label = ? and chain = ? and kind = ? and destination = ?")
    .get(LABEL, chain, kind, dest);
  if (existing && existing.status === "sent") {
    return { id: existing.id, status: "sent", tx: existing.tx_hash, skip: true };
  }
  if (existing) {
    db.prepare(
      `update batch set amount = ?, to_address = ?, calldata = ?, status = ?, error = ?, tx_hash = null
        where id = ?`
    ).run(amount, to, data, status, error, existing.id);
    return { id: existing.id, status, tx: null, skip: false };
  }
  const info = db
    .prepare(
      `insert into batch (label, chain, kind, destination, amount, to_address, calldata, status, error, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(LABEL, chain, kind, dest, amount, to, data, status, error, nowIso());
  return { id: info.lastInsertRowid, status, tx: null, skip: false };
}

async function sendEvm({ chain, data, to, keyName }) {
  const e = EVM[chain];
  const rpc = env(e.rpc) || rpcUrl(chain);
  let priv = env(keyName);
  if (!priv) {
    // Second place to look: the vault the panel generated. A locked or missing vault returns null.
    const role = VAULT_ROLES.find((r) => r.env === keyName)?.role;
    if (role) priv = await keyFor(role);
  }
  if (!rpc) return { ok: false, error: `no node for ${chain}: set ${e.rpc} or TATUM_API_KEY` };
  if (!priv) return { ok: false, error: `${keyName} is not set, and the wallet vault has no key for it` };
  try {
    const { createWalletClient, http, defineChain, privateKeyToAccount } = await getViem();
    const account = privateKeyToAccount(priv.startsWith("0x") ? priv : `0x${priv}`);
    const chainDef = defineChain({
      id: e.chainId,
      name: e.name,
      nativeCurrency: { name: e.symbol, symbol: e.symbol, decimals: 18 },
      rpcUrls: { default: { http: [rpc] } },
    });
    const client = createWalletClient({ account, chain: chainDef, transport: http(rpc, httpOptions(rpc)) });
    const hash = await client.sendTransaction({ to, data, value: 0n });
    return { ok: true, tx: hash, from: account.address };
  } catch (err) {
    // viem puts the useful text in shortMessage and the socket error in cause.message
    const detail = [err.shortMessage, err.details, err.cause?.message].filter(Boolean).join(" | ");
    // one line only: this string goes into a table column and a database field
    return { ok: false, error: String(detail || err.message || err).replace(/\s+/g, " ").trim().slice(0, 300) };
  }
}

console.log(`\nblock "${LABEL}"  anchor mint_root ${mintRoot.slice(0, 10)}…  ${SEND ? "SEND" : "DRY RUN"}`);

for (const chain of chains) {
  // 1. every episode coin this block. Episode n mints n coins. All of it goes to the treasury.
  const mintRows = db
    .prepare(
      `select m.id, m.amount
         from mint m join episode e on e.id = m.episode_id
        where e.opened_crawl = ? and m.chain = ? and m.tx_hash is null
        order by m.id`
    )
    .all(crawl.id, chain);

  if (mintRows.length) {
    const group = mintRows;
    const amount = group.reduce((a, r) => a + r.amount, 0);
    const evm = chain === "solana" ? null : EVM[chain];
    const to = evm ? env(evm.treasury) : null;

    let data = null;
    let status = "built";
    let error = null;

    if (chain === "solana") {
      status = "skipped";
      error = "solana sender not built: needs the token program and a funded authority";
    } else if (!to) {
      status = "skipped";
      error = `${evm.treasury} is not set`;
    } else {
      try {
        data = await encodeMint({ to, coins: amount, chain, rosterRoot, mintRoot, prevRoot, rosterCount });
      } catch (err) {
        status = "skipped";
        error = `could not encode: ${String(err.message || err).slice(0, 200)}`;
      }
    }

    const b = upsertBatch({ chain, kind: "mint", destination: "treasury", amount, to, data, status, error });
    let tx = b.tx;
    let outStatus = b.status;

    if (SEND && !b.skip && outStatus === "built") {
      const res = await sendEvm({ chain, data, to, keyName: evm.minterKey });
      if (res.ok) {
        tx = res.tx;
        outStatus = "sent";
        db.prepare("update batch set status='sent', tx_hash=?, sent_at=?, error=null, to_address=? where id=?").run(
          tx, nowIso(), res.from, b.id
        );
        // write the hash onto every mint row in this batch
        const set = db.prepare("update mint set tx_hash = ?, batch_id = ? where id = ?");
        for (const r of group) set.run(tx, b.id, r.id);
        // the first mint tx of the block is the anchor tx
        db.prepare("update anchor set tx_hash = ? where id = ? and tx_hash is null").run(tx, anchor.id);
      } else {
        outStatus = "failed";
        db.prepare("update batch set status='failed', error=? where id=?").run(res.error, b.id);
        error = res.error;
      }
    }

    rows.push({ chain, kind: "mint", dest: "treasury", amount, to, status: outStatus, tx, error, ids: group.map((r) => r.id) });
  }

  // 2. awards: transfers out of the treasury
  const awards = db
    .prepare("select id, wallet, amount from award where chain = ? and status = 'queued' order by id")
    .all(chain);
  if (awards.length) {
    const amount = awards.reduce((a, r) => a + r.amount, 0);
    const evm = chain === "solana" ? null : EVM[chain];
    const token = evm ? env(evm.token) : null;

    let status = "built";
    let error = null;

    if (chain === "solana") {
      status = "skipped";
      error = "solana sender not built: needs the token program and a funded authority";
    } else if (!token) {
      status = "skipped";
      error = `${evm.token} is not set`;
    }

    // one transfer per award: each has its own wallet
    for (const a of awards) {
      let data = null;
      const wallet = a.wallet;
      if (status === "built") {
        try {
          data = await encodeTransfer({ to: wallet, coins: a.amount, chain });
        } catch (err) {
          status = "skipped";
          error = `could not encode: ${String(err.message || err).slice(0, 200)}`;
        }
      }
      const b = upsertBatch({
        chain,
        kind: "award",
        destination: `award-${a.id}`,
        amount: a.amount,
        to: wallet,
        data,
        status,
        error,
      });
      let tx = b.tx;
      let outStatus = b.status;

      if (SEND && !b.skip && outStatus === "built") {
        const res = await sendEvm({ chain, data, to: token, keyName: evm.treasuryKey });
        if (res.ok) {
          tx = res.tx;
          outStatus = "sent";
          db.prepare("update batch set status='sent', tx_hash=?, sent_at=?, to_address=? where id=?").run(
            tx, nowIso(), res.from, b.id
          );
          db.prepare("update award set status='sent', tx_hash=?, batch_id=? where id=?").run(tx, b.id, a.id);
        } else {
          outStatus = "failed";
          db.prepare("update batch set status='failed', error=? where id=?").run(res.error, b.id);
          error = res.error;
        }
      }
      rows.push({
        chain,
        kind: "award",
        dest: `#${a.id}`,
        amount: a.amount,
        to: wallet,
        status: outStatus,
        tx,
        error,
        ids: [a.id],
      });
    }
  }
}

// --- summary -----------------------------------------------------------------
if (!rows.length) {
  console.log("  nothing queued for this block\n");
  process.exit(0);
}

const head = ["chain", "kind", "unit", "coins", "base units", "to", "status"];
const table = rows.map((r) => [
  r.chain,
  r.kind,
  r.dest,
  String(r.amount),
  chainBase(r),
  r.to ? `${r.to.slice(0, 10)}…${r.to.slice(-6)}` : "-",
  r.error ? `${r.status} (${r.error})` : r.status,
]);
const widths = head.map((h, i) => Math.max(h.length, ...table.map((r) => String(r[i]).length)));
const line = (cells) => "  " + cells.map((c, i) => String(c).padEnd(widths[i])).join("  ");
console.log("");
console.log(line(head));
console.log("  " + widths.map((w) => "-".repeat(w)).join("  "));
for (const r of table) console.log(line(r));

for (const r of rows) if (r.tx) console.log(`  tx ${r.chain} ${r.kind} ${r.dest}: ${r.tx}`);

const failed = rows.filter((r) => r.status === "failed").length;
const skipped = rows.filter((r) => r.status === "skipped").length;
console.log(
  `\n  sent ${rows.filter((r) => r.status === "sent").length}  built ${rows.filter((r) => r.status === "built").length}  skipped ${skipped}  failed ${failed}${SEND ? "" : "  (dry run: nothing broadcast)"}`
);
console.log("");

function chainBase(r) {
  const b = toBaseUnits(r.amount, r.chain);
  const dec = DECIMALS[r.chain];
  return `${b.toString()} (=${r.amount}e${dec})`;
}

process.exit(failed ? 1 : 0);
