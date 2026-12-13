# From the scrape to the chain

Short version: **the inmate data never goes on chain.** A fingerprint of each block does.
The chains stay as they are — you do not need to build a consensus or a proof of stake.

Chains: **Polygon is canonical. Base and Solana carry the same coins.** The code mints the same
amount on all three, one transaction each per block. There is no bridge yet: the three supplies are
kept equal by the ledger, not by a lock-and-mint contract. See §8.

---

## 1. What "put it on the chain" can mean

A public chain is a list of transactions that anyone can read forever. It is not a place to
store records. Three separate things are easy to mix up:

| Want | How you actually do it | Cost |
|---|---|---|
| Prove a block of scrape data existed and was not edited | store a hash (a fingerprint) of the block in a transaction | one small tx per block |
| Store the data itself | not possible at a sane price, and it can never be deleted | 1 KB on a public chain is roughly $0.01–50 |
| Publish who was locked up | do not do this | — |

## 2. Why not encrypt the inmate block and post it

This is the part that worries me, so here it is plainly:

1. **Ciphertext on a public chain is public and permanent.** Anyone can download it and keep
   trying to break it for as long as they like.
2. **The key will leak.** It lives in a server, a backup or a laptop. When it leaks, every
   block you ever posted becomes readable — names, birthdays, release dates, offense text.
   You cannot take it back. There is no delete function on Polygon, Base or Solana.
3. **A hash does the job you want.** You want proof the data was not changed. A hash proves
   that. Encryption proves nothing extra and adds a permanent liability.

So: encrypt the local database at rest (that is normal hygiene). On chain, post **hashes only**.

## 3. What we actually post: an anchor

`engine/anchor.mjs` builds one anchor per scrape block. An anchor is about 300 bytes:

```json
{
  "schema": "jailcoin.anchor.v1",
  "label": "2026-12-14",
  "genesis": false,
  "prev_anchor": { "label": "2026-12-13", "mint_root": "0x…" },
  "counts": { "roster": 8329, "incarcerated": 2533, "community": 5796, "mints": 0,
              "to_treasury": 0, "coins": 0, "supply": 2532 },
  "roster_root": "0x…",   // Merkle root over (person_key, custody) for every row seen
  "mint_root": "0x…"      // Merkle root over (person_key, episode_no, amount) for every coin
}
```

Two Merkle roots. A Merkle root is one hash that stands for a whole list. Any single entry can
later be proven to be part of that list by showing a short "proof" — about 14 hashes for 8,329
rows. The proof check is in `engine/anchor.mjs` and it runs before the anchor is written.

Why this is the right shape:

- **It cannot be denied.** The root is in a block with a timestamp, on three chains.
- **It cannot be edited.** Change one row and the root changes.
- **It proves where every coin went.** The mint leaf includes the amount and the treasury
  destination, so the coins are checked, not trusted.
- **It leaks almost nothing.** A hash of `(pseudonym, custody)` does not give up a name.
  The counts do show how many people are in custody, but that is already public.
- **It chains.** Each anchor names the previous one, so a missing or reordered block is visible.
  That is the "every block" you asked for, done with one transaction per block instead of one
  per twelve seconds.

### Measured, on the real snapshot

```
anchor "2026-12-13"  <-- GENESIS
  roster_root 0xe4d84c8fc5695403bf2f3d197b0d1363ffad1f37e491d7afd0a54632bfe26568
  mint_root   0x9d5093466d7d51d6619fb160771085006d65ef7a942ccc2edf0c3e287b66d091
  prev        (none)
  counts      roster 8327, incarcerated 2532, mints 2532,
              to_treasury 2532, coins 2532, supply 2532

anchor "2026-12-14"   (7 changes seen once, so no coin was minted)
  roster_root 0xf6823a042ddf1ba163e353ea97ad23c1d453a0da2b54e8463a7d14379a7176ec
  prev        0x9d5093466d7d51d6619fb160771085006d65ef7a942ccc2edf0c3e287b66d091
  mint_root   0x0000…0000   (an empty mint list)
  counts      roster 8329, incarcerated 2533, mints 0, supply 2532

anchor "2026-12-15"
  prev        0x9d5093466d7d51d6619fb160771085006d65ef7a942ccc2edf0c3e287b66d091
  mint_root   0xa20017a94d33e17b3b838a34b97f23ec1a8867384a4ee3f9b1d97988329a9bce
  counts      roster 8329, incarcerated 2533, mints 4,
              to_treasury 4, coins 4, supply 2536
```

A block with no mints has the zero mint root. The next anchor chains to the last **real** mint root,
not to the zero, so a quiet day cannot hide a block. That is why block 3 points back to block 1.

Tamper check: flip one row from `community` to `incarcerated` and rebuild.

```
published   0xe4d84c8fc5695403bf2f3d197b0d1363ffad1f37e491d7afd0a54632bfe26568
tampered    (a different root)
same        false
```

One changed row changes the root. That is the whole proof.

## 4. One transaction does both jobs

Do not send two transactions. The daily mint transaction carries the root in its calldata and
emits an event:

```solidity
event BlockAnchored(
    bytes32 indexed rosterRoot,
    bytes32 indexed mintRoot,
    bytes32 prevRoot,
    uint32  rosterCount,
    uint256 mintedNow,
    uint256 supplyAfter
);

function mintAndAnchor(
    address to,
    uint256 amount,
    bytes32 rosterRoot,
    bytes32 mintRoot,
    bytes32 prevRoot,
    uint32  rosterCount
) external onlyRole(MINTER_ROLE) whenNotPaused {
    // daily cap, zero checks, then _mint and the event
}
```

It mints, it anchors, and the event is your permanent record. The contract is 4,235 bytes of
runtime code and its tests run offline with `forge test` (14 passing).

On Polygon this costs a fraction of a cent. Base is cheap too. On Solana you write the same fields
into an account in a small program, or as a memo instruction, for less than a cent.

## 5. "Every block" and what it costs

A public chain makes a block every few seconds. Writing that often is thousands of transactions a
day. Nobody does this for a daily scrape.

Our block is not the chain's block. Our block is one scrape cycle. One anchor per cycle, one
transaction per chain per cycle. If the scrape is daily, that is three transactions a day total.

If you want the anchor to be that frequent, make the scrape match it. Do not make the chain
transaction match a twelve-second clock.

## 6. Transaction records

You do not need to build a transaction log. The chain is the log.

The link between your ledger and the chain is `mint.tx_hash`, plus `mint.confirmed_at`. Fill
`tx_hash` when the batcher sends the transaction. Fill `confirmed_at` only when the receipt has 12
blocks behind it (`node engine/batch.mjs --confirm`). A sent transaction is not a confirmed one.

- **off chain:** episode 1 for person 8f3a… earned 1 coin on block 2026-12-13 (intent, history)
- **on chain:** tx 0x91c… minted 2,532 coins and anchored root 0x9d5… (fact, timestamp, amount)

`engine/reconcile.mjs` compares the sum of `mint.amount` with `totalSupply()` and the treasury
balance with supply minus awards paid, every cycle. A missing RPC is reported as `unchecked`, never
as a pass. A mismatch sets `paused = 1`, writes a `run_log` row and exits 2. Do not "fix" a
mismatch by minting more.

## 7. Proof of stake

Polygon, Base and Solana already run proof of stake. You do not implement it; you use it.
Running your own proof-of-stake chain is a separate project: validators, a staking token, a
bridge, and real security risk. It does not make this idea better.

There are two things people usually mean by "we will have proof of stake", and both are extra
features, not consensus:

1. **Staking rewards** — users lock $JAIL and get more $JAIL. This needs a contract, a funded
   reward pool (real money out of your pocket), and a lock schedule. It also makes the token look
   much more like a security, because the return comes from your effort.
2. **Validator-like roles** — holders vote on which anchor to accept. That is a governance
   contract. It does not add safety: the chain already orders and timestamps your anchor.

My advice: skip both in v1. Add them only if there is a reason that is not "tokens usually
have staking".

## 8. One supply or three

The design document says Polygon is canonical and Base and Solana hold backed representations.
That needs a bridge, and a bridge is the largest risk in the project.

The code does something simpler: it mints the same amount on each of the three chains, in the same
block, from the same ledger. The supplies stay equal because the ledger says so, and `reconcile`
checks each one. No bridge, no escrow, no wrapped token.

What that means:

- A holder on Base cannot send coins to Solana. Each chain is its own pool of the same coin.
- The number of coins in the world is the Polygons supply. Base and Solana are copies.
- If one chain is paused or broken, the other two keep working.
- A bridge can be added later. It would have to lock the canonical coins first. The accounting for
  that is already built: `node engine/bridge.mjs` applies the formula in §7.4 of the design document
  and fails when the Base and Solana supplies are bigger than the locked escrow. See
  [BRIDGE.md](BRIDGE.md) for the provider choice and the invariant.

Pick this or a bridge before any liquidity goes in. Moving later means migrating holders.

## 9. The order of work

| Step | File | State |
|---|---|---|
| build roots, self-check proofs, write the anchor | `engine/anchor.mjs` | done, 3 blocks measured |
| token with `mintAndAnchor` and `burn` | `contracts/JailCoin.sol` | written, 14 Foundry tests pass, never deployed |
| batcher: queued rows to one tx per chain | `engine/batch.mjs` | done, dry run verified, no real broadcast yet |
| confirmation at 12 blocks | `engine/batch.mjs --confirm` | done, tested against a mock RPC only |
| supply parity check | `engine/reconcile.mjs` | done, dry run verified, no live RPC yet |
| one cycle, locked | `engine/daily.mjs` | done, dry run verified |
| pools and anything public | — | not started, on purpose |

## 10. What still needs a decision

1. **Publisher of the anchor.** The minter key signs the anchor. If that key is stolen, someone
   can post a fake root. Use a 2-of-3 multisig for the anchor role, or let the anchor be
   permissionless and sign nothing — it then proves "somebody posted this", not "the operator
   posted this". Pick one.
2. **Do you publish the private anchor file?** It holds every leaf and proof. Publishing it lets
   anyone check any single entry, but it also publishes the full pseudonym list. Default: keep
   it private, publish a single proof only on request.
3. **Anchor cadence.** Daily matches the state site's own update rate. Faster adds cost and
   proves nothing new.
4. **One supply or three** (§8).
