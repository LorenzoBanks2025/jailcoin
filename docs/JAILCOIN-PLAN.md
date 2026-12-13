# JailCoin — Development Plan

Status: draft v0.1 — 2026-12-13
Scope: token on Ethereum, Polygon, Solana + a scraper/diff service that mints on roster changes.

---

## 0. Read this first (blocking issues)

These are not style notes. Each one can stop the project.

1. **The data is real people.** The roster has names, photos, ages, home facility and earliest release date.
   Publishing "inmate X gets out on date Y, and his coin did Z" is a harassment and defamation surface.
   It can identify victims and families. Recommendation: **do not publish names, photos, MDOC numbers or
   release dates**. Store a salted hash of the MDOC number, publish aggregate counts and the person's
   coin only as an opaque ID. The mint mechanics do not change.
2. **Commercial reuse of state records.** The search page is free and public, and `robots.txt` does not
   block it, but it has no bulk-download licence and no API. Maine's public-records rules and the site's
   own terms may not cover commercial reuse. Ask MDOC (corrections.webdesk@maine.gov) in writing before
   launch. Keep the request rate low (see §3.5).
3. **Securities law (US).** Selling a token whose value is described as growing from a supply mechanic is
   very likely an investment contract under *Howey*. That means registration or an exemption, a lawyer,
   and no "price will rise" marketing. Also check money-transmission rules if you hold user funds or run
   the pool yourself, plus OFAC screening.
4. **The economics are thin (measured, see §2).** The whole float is about 8,300 tokens and grows by
   roughly 10 a day. There is no demand driver except speculation. A DEX pool at that size has heavy
   slippage and is easy to manipulate. Decide now that this is a toy/art project with a small budget,
   not a product with revenue.
5. **"Mint to the liquidity pool" is not a reward.** Adding tokens to one side of a pool gives value away
   to arbitrage traders and dilutes the LPs. If the goal is "supply grows", mint to a treasury or to the
   pool *together with* paired quote asset. Pick one in §7.

---

## 1. What the source actually is (verified 2026-12-13)

Measured on a complete snapshot of 8,327 records. See [DATA-SHAPE.md](DATA-SHAPE.md) for the field
profile and the canonical record type.

| Item | Finding |
|---|---|
| Entry | `https://apps1.web.maine.gov/cgi-bin/online/correctionssearch/search.pl` |
| Backend | Perl CGI, HTML tables, no API, no JSON, no bulk file |
| Search form | POST to `results.pl`. A plain POST is rejected (302 back to the form). |
| **Working read path** | **GET** `results.pl?start_limit=<n>&order_by=last_name` returns rows without any name filter |
| Page size | 30 rows; `Next 30 results` link = `results.pl?start_limit=30&order_by=last_name` |
| Total today | **8,327** active records: 2,532 `Incarcerated` + 5,795 in the community |
| Pages per full crawl | 278 |
| Row fields | MDOC number, name, photo URL, status, DOB, race, gender, earliest possible release date, location |
| Detail page | `detail.pl?mdoc_number1=<mdoc>` — adds convictions, sentence dates, docket numbers |
| Status values seen | `Incarcerated`, `In Community`, `Warrant Absconded` |
| Update cadence | State says daily |
| robots.txt | Does not disallow this path |
| Stability | The site shows a live banner that release dates may be wrong after a system update — expect bad data days |

Two consequences:

- **`start_limit` paging is the whole scraper.** No browser is needed. `fetch` + a parser is enough.
  Keep Playwright only as a fallback for the day the CGI changes.
- **Released ≠ missing.** A released person usually stays in the list as `In Community`. So the release
  signal is `status != Incarcerated`, not "row disappeared". This is much safer, and it is why the
  status column must be the primary key of the diff, not row presence.
- The 8,327 figure covers residents **and** community-supervision clients. Only the `Incarcerated`
  subset counts for minting. Record both counts every crawl.

---

## 2. Token model

### 2.1 Emission rule (from the request)

| Event | Mint |
|---|---|
| Bootstrap: first full snapshot | 1 per inmate currently `Incarcerated` (**2,532 measured 2026-12-13**) |
| New inmate appears (new episode) | 1 |
| Inmate released (`Incarcerated` → `In Community`/`Warrant Absconded`/absent, confirmed) | 0 |
| Same person returns (new episode, episode no. ≥ 2) | 1 |

Tokens per person = number of episodes. No burn. Supply is monotonically increasing,
with a fixed daily trickle.

Optional knob (decide in §7): escalating returns — 1, 1, 2, 3, 5 per episode. Good for narrative,
harder to explain. Default in this plan: flat 1.

### 2.2 Supply math (from the real number)

- Genesis float: **2,532 per chain** (the `Incarcerated` rows only; the other 5,795 rows are community supervision and mint nothing).
- Maine intake: assume 8–15 new incarceration episodes per day (verify against the first 30 crawls).
- Year 1 supply: 2,532 + ~3,000–5,500 ≈ **5,500–8,000 per chain**.
- Inflation: **120–215 % in year 1**. That is not a store-of-value design. It is a small float with a fast trickle, and the trickle is most of the supply. Say so in the docs, because buyers will assume the opposite.

Decide the smallest unit at deploy time. `decimals = 18` on EVM and `decimals = 9` on Solana are
standard; do not make one coin an indivisible integer if you ever want fractional pricing in the pool.

### 2.3 Three chains

Recommended: **three independent ledgers, no bridge, identical emission log.**

- One canonical event log in the database.
- The same event applies to all three mints, so supply parity is *synthetic*, not transferred.
- Total across chains is 3 × per-chain supply. Say so on the site; do not pretend it is one supply.
- No bridge means no wrapped-asset risk, no bridge hack, no custody of user funds.

Rejected alternative: lock-and-mint bridge (one canonical chain). More risk, more code, and it needs a
relayer. Only revisit if a single supply is a hard requirement.

Chain order of work: **Polygon → Solana → Ethereum**. Polygon is cheapest to iterate, so bugs cost
cents. Ethereum mainnet mints at ~50k gas are ~$3 each; the bootstrap batch is the only one you can
afford to get wrong once.

---

## 3. Architecture

```
cron (every 6h) ──► crawl job ──► parse 278 pages ──► snapshot (raw rows)
                                      │
                                      ▼
                              normalise + hash key
                                      │
                                      ▼
                            diff engine (state machine)
                                      │  emission events (idempotent)
                                      ▼
                              ledger (Postgres) ──► reconciliation vs on-chain totalSupply
                                      │
                                      ▼
                       batcher ──► 1 tx per chain per cycle ──► pool / treasury
                                      │
                                      ▼
                          public API + site (aggregates only)
```

One process, one job queue, one advisory lock. A crawl must never run twice at the same time.

### 3.1 Components

1. **`crawler`** — `fetch` loop over 278 pages, 1 request / 1.5 s, exponential backoff on 5xx/429,
   `If-Modified-Since`-free, no concurrency. ~7 minutes per crawl. Saves the raw HTML per page to
   object storage for 30 days so you can replay a bad parse instead of re-crawling.
2. **`parser`** — cheerio. One function per table shape. Fail loudly on an unknown status string;
   never default to `Incarcerated`.
3. **`store`** — Postgres. Schema in §4.
4. **`differ`** — pure functions over (previous snapshot, current snapshot) → events. Unit-testable
   with fixtures, no network, no chain.
5. **`minter`** — chain adapters behind one interface: `mintBatch(to, amount, idempotencyKey)`.
   - EVM: `viem` + `walletClient.writeContract`, nonce managed per chain.
   - Solana: `@solana/web3.js` + SPL Token `mintTo`, authority as a keypair.
6. **`batcher`** — drains pending events once per cycle, one transaction per chain. Never one tx per
   inmate: 2,532 Ethereum mints ≈ $7,700 at 20 gwei / ETH $3,000. One batch tx ≈ $3.
7. **`reconciler`** — every cycle, compare DB ledger sum to `totalSupply()` (EVM) and
   `getMint().supply` (Solana). Mismatch = page, pause minter, do not "fix" by minting more.
8. **`api` + `site`** — read-only stats: total inmates, per-facility counts, coins minted, last crawl.
   Aggregates only (see §0.1). Built: see [API.md](API.md). It also handles game awards and
   admin work (keys, treasury allowance, pause, audit).

### 3.2 Release confirmation (the part that protects you)

An inmate can vanish from `Incarcerated` for reasons that are not release: facility transfer, being
housed out of state, a data error, the "system update" banner day.

Rule: **act on the second consecutive agreeing crawl, not the first** (≈12 h lag at a 6 h cadence).
Open an episode on 2 consecutive `Incarcerated` reads. Close it on 2 consecutive non-`Incarcerated`
reads. Anything that flips back and forth stays pending and mints nothing.

Add a kill switch: if the total row count changes by more than 15 % in one cycle, or a crawl returns
fewer than 250 pages, treat the crawl as suspect → no emissions, alert the operator.

Special case found in the data: 76 rows read `Incarcerated SCCP` and sit at a community office. They
are in custody but living in the community. Decide once, count them as `incarcerated`, and write the
rule down — otherwise every crawl will show 76 fake releases and 76 fake returns.

### 3.3 Idempotency

Every emission is a DB row with `unique (episode_id, chain)`. The chain write is the last step and
records `tx_hash`. If the process dies between broadcast and record, the reconciler finds the gap by
comparing sums, and the operator resolves it by hand. Never retry a mint blindly.

### 3.4 Keys

- Minter keys on a KMS/HSM (AWS KMS sign, or a hot wallet with a hard balance cap). Not in `.env`.
- EVM: `MINTER_ROLE` on the token, capped by an on-chain `dailyMintCap` and a `guardian` that can pause.
- Solana: the SPL mint authority has no on-chain cap by default. Enforce the cap off-chain and keep the
  authority key offline between cycles, or write a 40-line Anchor program that enforces the cap. Choose
  the program if the budget allows.
- Revoke `MINTER_ROLE`/authority to a multisig before any public launch, not after.

### 3.5 Politeness

1 req / 1.5 s, single worker, identifiable `User-Agent` with a contact URL, night-time off in US/Eastern,
no detail pages in the normal cycle (the list has everything the mint rule needs), stop on 429 for the
whole cycle. 278 requests every 6 hours is ~0.01 req/s average — trivial load. Keep it that way.

---

## 4. Data model (Postgres)

```sql
create table crawl (
  id            bigserial primary key,
  started_at    timestamptz not null,
  finished_at   timestamptz,
  page_count    int,
  row_count     int,
  incarcerated_count int,
  suspect       boolean not null default false,
  error         text
);

-- no names, no MDOC numbers in clear text
create table person (
  person_key    text primary key,          -- sha256(pepper || mdoc_number)
  first_seen_at timestamptz not null,
  last_seen_at  timestamptz not null
);

create table observation (
  crawl_id      bigint not null references crawl(id),
  person_key    text   not null references person(person_key),
  custody       text   not null,           -- incarcerated | community | absent
  flag          text,                      -- probation | warrant_absconded | pending_violation | ...
  facility      text,
  release_date  date,                      -- in DB, not published
  primary key (crawl_id, person_key)
);

create table episode (
  id            bigserial primary key,
  person_key    text not null,
  episode_no    int  not null,
  opened_crawl  bigint not null,
  closed_crawl  bigint,
  confirmed     boolean not null default false,
  unique (person_key, episode_no)
);

create table mint (
  id            bigserial primary key,
  episode_id    bigint not null references episode(id),
  chain         text not null,             -- ethereum | polygon | solana
  amount        numeric(38,0) not null,
  tx_hash       text,
  minted_at     timestamptz,
  unique (episode_id, chain)
);

create table cycle (
  id serial primary key, started_at timestamptz, finished_at timestamptz,
  events int, minted_eth numeric(38,0), minted_pol numeric(38,0), minted_sol numeric(38,0)
);
```

State machine per `person_key`:
`absent → incarcerated (episode_no 1) → community/absconded/absent → incarcerated (episode_no 2) → …`

---

## 5. Contracts

How the scrape record reaches the chain: see [CHAIN.md](CHAIN.md). One anchor per block, hashes only,
no inmate data and no encryption of it on chain.

### 5.1 EVM (Ethereum + Polygon, one codebase)

OpenZeppelin ERC-20 + `AccessControl` + `Pausable`. No transfer tax, no rebase, no blacklist.
Every extra hook is a legal and security liability for a token this simple.

```solidity
// sketch
function mintBatch(address to, uint256 amount) external onlyRole(MINTER_ROLE) whenNotPaused {
    require(mintedToday + amount <= dailyMintCap, "cap");
    _mint(to, amount);
}
```

- `dailyMintCap`: start at 100 coins, raise only by multisig.
- `guardian` can pause; cannot mint.
- No owner-mint backdoor after launch: renounce `DEFAULT_ADMIN_ROLE` to a 3-of-5 multisig.

### 5.2 Solana

- SPL Token mint, `decimals = 9`, mint authority = program PDA (preferred) or offline keypair.
- Token-2022 extensions: skip for v1 (transfer hooks and fees complicate pool support).

### 5.3 Pools

| Chain | Venue | Note |
|---|---|---|
| Polygon | Uniswap v3 or QuickSwap | cheapest to seed and test |
| Ethereum | Uniswap v3 | needs real ETH for the pair; high gas for pool creation |
| Solana | Raydium CPMM or Meteora | needs SOL for pool rent and ATA |

Pool seeding is a separate, funded task. Do it only after the minter has run correctly for 30 days on
Polygon. Pool creation with a wrong reserve ratio is unrecoverable.

---

## 6. Phases

| Phase | Work | Exit test | Est. |
|---|---|---|---|
| 0 | Legal review; MDOC written request; anonymisation decision | written answer from MDOC, lawyer sign-off on "no security offering" path | 1–2 weeks (parallel) |
| 1 | Crawler + parser + raw storage | 3 clean full crawls, 278/278 pages, row count stable within 2 % | 2–3 days |
| 2 | Store + differ + fixtures | replay 30 days of saved snapshots, expect exactly the hand-counted episodes | 3 days |
| 3 | Polygon token + batcher + reconciler | testnet: genesis batch, then a scripted fake intake, supply parity holds | 3 days |
| 4 | Solana adapter | same scripted test on devnet | 3 days |
| 5 | Ethereum adapter | same scripted test on Sepolia | 2 days |
| 6 | Public API + stats site (aggregates only) | page loads from live DB | 2 days |
| 7 | 30-day shadow run (mint on testnet only) | no unexplained diffs, no double mints, alerts fire | 30 days |
| 8 | Launch: Polygon pool first, then Solana, then Ethereum | — | — |

Nothing touches mainnet before phase 7 passes. The failure mode you are avoiding is a wrong diff
minting thousands of coins that cannot be un-minted.

---

## 7. Decisions I need from you

1. **Anonymise or publish names?** Plan assumes anonymised (salted hash + aggregate stats). This is the
   single biggest risk decision.
2. **Mint destination:** treasury address (clean, controllable) or the pool (as you described, but it
   subsidises traders). Plan assumes: 100 % to a treasury, and a manual, funded pool seeding.
3. **Flat 1 coin per episode, or escalating on returns?**
4. **Three separate supplies or one bridged supply?** Plan assumes three separate, no bridge.
5. **Cadence:** 6 h crawl / 12 h confirmation lag is the plan. Daily is also fine and cheaper.
6. **Database hosting:** Postgres (Neon/Supabase) unless you prefer MongoDB Atlas.

---

## 8. Cost sketch

| Item | Monthly |
|---|---|
| One small worker (crawler + differ) | $5–10 |
| Postgres | $0–15 |
| Raw HTML storage (278 pages × 4/day, 30 days) | ~$1 |
| Polygon mints (1 batch/day) | < $1 |
| Solana mints (1 batch/day) + rent | ~$1 |
| Ethereum mints (1 batch/day at 20 gwei, ETH $3,000) | ~$90 |
| RPC (Alchemy/QuickNode free tier first) | $0–50 |
| **Total** | **~$100–170** |

Plus one-off: pool seeding liquidity (your choice), audit of ~150 lines of Solidity ($2k–5k if you use
a small firm), legal review.
