# The bridge

The design document (§7.4, §7.5) says Polygon is canonical, Base and Solana hold representations
backed by locked canonical coins, and the bridge must be an established product, not something we
write.

This page says what the code does today, what a bridge would change, and how to check the backing.

## Today: no bridge

Each chain mints its own copy from the same ledger, in the same block. Three supplies, kept equal by
the ledger. No escrow, no wrapped token, no relayer, no bridge to hack.

What that means:

- The number of coins in the world is the Polygon supply. Base and Solana are copies.
- A holder on Base cannot send coins to Solana. Each chain is its own pool.
- If one chain pauses, the other two keep working.

`node engine/bridge.mjs` reports this as `mode: native`, `enabled: false`, and reads nothing.

## With a bridge: lock and mint

```
polygon:  canonical JAIL  ──lock──▶  escrow address
                                        │
                          bridge message│
                                        ▼
base:     representation  ◀──mint────  adapter (holds MINTER_ROLE)
solana:   representation  ◀──mint────  adapter
```

The document's formula for the public number:

```
effective circulating = polygon totalSupply
                      - polygon escrow
                      + base representation supply
                      + solana representation supply
```

The invariant that keeps it honest: **representations must never be larger than the escrow.** If
they are, the bridge has minted coins that nothing backs. That is the failure every bridge hack
looks like.

## Provider choice

The document says use an established bridge. Three candidates fit an ERC-20 with a mint role:

| Provider | Model | What you deploy | Watch out for |
|---|---|---|---|
| LayerZero OFT | lock on the source, mint on the destination | an OFT adapter per chain | the adapter needs the mint role; a misconfigured peer can mint |
| Chainlink CCIP | lock and mint with a rate limiter | a token pool per chain | fees in LINK; the rate limiter must be set |
| Wormhole NTT | lock and mint with a manager | an NTT manager per chain | a manager upgrade is a trust point |

All three need a security review and a fee budget. None of them is a drop-in: each has its own
adapter contract, and each adapter must hold `MINTER_ROLE` on Base and be able to mint the Solana
supply.

Do not write a custom bridge. A custom bridge is a contract that holds other people's money and has
never been attacked.

## What the code checks

`node engine/bridge.mjs` reads the balances and does the arithmetic:

```bash
node engine/bridge.mjs --dry-run   # ledger only, no network
node engine/bridge.mjs             # read polygon, base and solana
node engine/bridge.mjs --json      # one object for a dashboard or a cron job
```

| State | Exit | Meaning |
|---|---|---|
| `ok` | 0 | representations are backed by the escrow |
| `unbacked` | 2 | representations are larger than the escrow; stop and investigate |
| `unchecked` | 1 | a chain or the escrow could not be read; never a pass |
| `native` | 0 | no bridge is configured, so there is nothing to back |

Env:

```
BRIDGE_PROVIDER          layerzero | ccip | wormhole, empty for native
BRIDGE_ESCROW_POLYGON    the address that holds the locked canonical coins
RPC_URL_POLYGON, RPC_URL_BASE, RPC_URL_SOLANA
TOKEN_ADDRESS_POLYGON, TOKEN_ADDRESS_BASE, SOLANA_MINT
```

## What the code does not do

- It does not move coins. The provider's adapter does that.
- It does not verify a bridge message or watch for events. That is the provider's job, and their
  security review's job.
- It does not prove that every representation was minted by a real lock. It proves the totals are
  backed, which catches the common failure, not a targeted one.

## What a bridge changes for users

1. One supply, not three. The dashboard number becomes one number.
2. Coins can move between chains, with a fee and a wait.
3. The bridge becomes the largest risk in the project. If it is exploited, the representation supply
   is worthless.
4. The token on Base needs the adapter as a minter. That is a new role holder, and a new thing to
   monitor.

## Recommendation

Stay on native mode until the 30-day testnet run is finished. Then decide:

- If holders never ask to move coins between chains, keep native mode. It is the cheapest and the
  safest.
- If they do, use one established provider, start on testnet, cap the rate, and run
  `engine/bridge.mjs` in the daily job so an unbacked supply pages you the same day.
