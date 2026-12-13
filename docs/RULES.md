# Mint rules

The rule you gave, written as a state machine. `engine/run.mjs` implements it.

## Blocks

| Block | What it does | Coins |
|---|---|---|
| 1 (genesis) | every row that reads `Incarcerated` opens episode 1 | 1 each — **2,532** measured 2026-12-13 |
| 2..N | new inmate appears in custody | 1 (episode 1) |
| 2..N | same MDOC number in custody again after a release | **2** (episode 2: n coins for episode n) |
| 2..N | inmate releases | 0 — episode closes, the record is kept |

A person with n episodes has been given 1 + 2 + … + n coins. For three episodes that is 6.

Supply only goes up from minting. A release is a ledger entry, not a burn and not a mint.

## Where each coin goes

Every coin goes to the treasury. There is one destination, one address per chain.

| Destination | Share | Use |
|---|---|---|
| treasury | 100 % | game awards, liquidity, everything the owner decides |

An award is a transfer out of the treasury. It is not a mint. The supply does not change when a
player is paid. The treasury address is `TREASURY_ADDRESS_<CHAIN>` and the batcher sends the mint
there.

Measured on the real snapshot: 2,532 coins to the treasury at genesis, and 4 more at block 3.
The treasury holds 2,536, and nothing has been awarded.

## Per person, per block

| Was | Now | Action |
|---|---|---|
| never seen | incarcerated | open episode 1, mint 1 |
| community | incarcerated | open the next episode, mint its number |
| incarcerated | incarcerated | nothing |
| incarcerated | community | close the open episode, mint 0 |
| incarcerated | absent from the list | close the open episode, mint 0 |
| community | community | nothing |

"Absent" means the MDOC number is not on the page at all. This is rare — released people
stay listed as `In Community` — so absence is treated the same as a release.

## What the ledger holds

- `episode`: one row per incarceration, with `opened_crawl` and `closed_crawl`. A person with
  episode numbers 1, 2, 3 has been locked up three times and has 6 coins.
- `mint`: one row per episode per chain, with `amount = episode_no` and
  `unique (episode_id, chain)`. The database refuses a second mint for the same episode. That is
  the guard against a double mint if a run is repeated.
- `tx_hash` stays null until the batcher sends it. `confirmed_at` stays null until the receipt has
  12 blocks behind it. A sent transaction is not a confirmed one.
- The ledger and the chain are reconciled by comparing the sum of `mint.amount` with
  `totalSupply()`, and the treasury balance with supply minus awards paid.
- `person_key` = `sha256(pepper || mdoc_number)`. The raw number is never stored, and the pepper
  file is local only.

## Idempotency

A crawl has a `label` (the snapshot date) and the ingester refuses a label it already holds.
Re-running a cycle cannot mint twice, and re-parsing a bad snapshot cannot mint at all.

## A change must be seen twice

One crawl is not enough. A facility transfer, a housing move, a bad page and the site's "system
update" banner all look like a release for one day. So:

- open an episode on the **second** crawl in a row that says `Incarcerated`
- close it on the **second** crawl in a row that says anything else
- if it flips back before the second look, the pending change is deleted and nothing happens
- a crawl that is not the next one starts the count again

The `pending` table holds the changes that are waiting, with a `streak` and the crawl it was last
seen on. `confirm_crawls` sets the count (default 2; 1 turns the rule off, which you should not do
in production). Genesis is the exception: block 1 has no previous crawl to agree with, so it
applies at once.

## A broken crawl changes nothing

Before any write, `engine/run.mjs` checks the crawl:

| Check | Default | Why |
|---|---|---|
| pages fetched | at least 250 | a short crawl means the pager broke |
| roster change | at most 15 % in one block | 1,200 people do not arrive in a day |
| status strings | all known | a new status is a parser change, not a release |

A crawl that fails any check is stored with `suspect = 1` and a reason, ingests no person, mints no
coin and exits 1. The batcher also refuses a suspect block, so there are two locks. The known
statuses are `Incarcerated…`, `In Community…` and `Warrant Absconded`; anything else stops the day
until a human looks at it.

## Verified run

Genesis, then a block with 7 changes, then the same roster again:

```
crawl #1 "2026-12-13"  <-- GENESIS BLOCK
  unique 8328  incarcerated 2532  community 5795
  episodes opened 2532  open 2532  closed 0
  needs 2 agreeing crawls: pending opens 0, pending closes 0
  coins this block: 2532
  mints queued 2532 episodes  |  7596 mint rows (2532 x 3 chains)

crawl #2 "2026-12-14"   (4 new, 3 released — seen once)
  unique 8329  incarcerated 2533  community 5796
  needs 2 agreeing crawls: pending opens 4, pending closes 3
  coins this block: 0
  mints queued 0

crawl #3 "2026-12-15"   (the same roster again — now it counts)
  unique 8329  incarcerated 2533  community 5796
  episodes opened 2536  open 2533  closed 3
  this crawl: new 4  returned 0  released 3  absent 0
  coins this block: 4
  mints queued 4 episode(s)  |  7608 mint rows
```

Block 2 minted nothing: 7 changes were waiting. Block 3 confirmed them: 4 mints, 3 closed episodes,
and the 3 releases still minted nothing. No real block has held a second episode yet, so the
escalation is proven by the tests, not by the snapshot: `node engine/test.mjs` checks episode 2
minting 2 coins (supply 5 → 7) and episode 3 minting 3 (7 → 10), a person who flips back before the
second look (1 coin, not 2), and 48 checks in total. Running a label twice is refused, so no path
can mint twice.

## Open case

76 rows read `Incarcerated SCCP` and sit at a community office. `engine/db.mjs` counts any
status starting with `Incarcerated` as in custody, so they are minted. Change one function
(`custodyOf`) if you decide otherwise — but decide once, before the genesis block, and never
change it after, or every SCCP row becomes a fake release and then a fake return.
