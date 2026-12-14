# Testnet runbook

Nothing goes to mainnet until this run is finished. The design document asks for 30 days of
sepolia-level activity (§19.2, Phase 9). This page is the order of work, the checks, and the exit
criteria.

Chains: **Polygon Amoy (80002)**, **Base Sepolia (84532)**, **Solana devnet**. Mainnet comes later,
Polygon first.

## 0. Keys and files

| Key | Use | Where it lives |
|---|---|---|
| deployer | deploys the token, grants roles once | a throwaway testnet key |
| minter | sends one mint per block | server env, testnet only |
| treasury | pays awards and proposals | server env, testnet only |

Never commit a key.

```bash
node ops/keys.mjs plan     # what to create, and where each name goes
node ops/keys.mjs check    # are the secrets there, and which addresses do they own
```

In GitHub these go in the **`testnet` environment** (Settings → Environments → `testnet`), because
`deploy-testnet.yml` runs in that environment. A name with no value there falls back to the
repository secret. The mainnet set lives in the `JAILCOIN` environment and no testnet run can read it.

One key per job, each with testnet gas only. Put them in Freebuff → Settings → Project settings →
Secrets. Never in a file, never in a message. On mainnet these become a Safe (see
[MULTISIG.md](MULTISIG.md)).

## 1. Preflight

No RPC URL is needed. With `TATUM_API_KEY` set, the preflight and the deploy read
`polygon-amoy.gateway.tatum.io` and `base-sepolia.gateway.tatum.io`. The Tatum free plan answers
slowly and limits calls per key, so the code spaces its requests; a busy run or a production run
should set `RPC_URL_AMOY` and `RPC_URL_BASE_SEPOLIA` to your own nodes.

```bash
node ops/preflight.mjs --chain amoy
node ops/preflight.mjs --chain baseSepolia
```

Each run checks five things: the chain id is the one you expect, the deployer address derives from
the key, the deployer has gas (warn under 0.05, fail under 0.005), any address you set has code, and
the RPC answers a second call. Exit 0 all good, 2 a failure, 1 nothing could be checked.

Do not deploy on a warning you do not understand.

## 2. Deploy the token

```bash
node contracts/deploy.mjs --chain amoy --dry-run
node contracts/deploy.mjs --chain amoy
```

The script prints the token address. Put it in `TOKEN_ADDRESS_POLYGON` — the repo uses one name per
chain family, so Amoy shares the Polygon name and Base Sepolia shares the Base name. Same for
`TREASURY_ADDRESS_*`.

Repeat for `--chain baseSepolia`.

## 3. Cap, then hand the roles to the Safe

The deployer starts with every role. Do this in order:

1. `node ops/safe.mjs plan` with `SAFE_OWNERS`, `SAFE_THRESHOLD`, `ADMIN_ADDRESS`, `DAILY_MINT_CAP`.
2. Create the Safe on Amoy and Base Sepolia with the same owners.
3. Send the six calls from the plan, in order. The admin role goes last.
4. `node ops/safe.mjs check` — it should now pass on both chains.
5. `node engine/daily.mjs --dry-run --no-send` — the safe step must say pass, not unchecked.

A 1-of-N Safe fails the check on purpose. The point is that one person cannot move the treasury.

## 4. One small test block, not genesis

Do not send 2,532 coins first. Use a small block:

```bash
node engine/run.mjs --snapshot <a snapshot with a few changes> --label testnet-1
node engine/anchor.mjs --label testnet-1
node engine/batch.mjs --label testnet-1
node engine/batch.mjs --label testnet-1 --send
node engine/batch.mjs --confirm
```

Expect: one transaction per chain, a `tx_hash` per chain, and `confirmed_at` filled only after 12
blocks. A sent transaction is not a confirmed one.

## 5. Reconcile against the live chain

```bash
node engine/reconcile.mjs
```

Expect agreement on all three chains: ledger supply equals `totalSupply()`, and the treasury balance
equals supply minus awards. A mismatch pauses the minter, writes a `run_log` row and exits 2. Do not
fix a mismatch by minting more.

## 6. Solana devnet

```bash
node contracts/solana-setup.mjs
```

This creates the mint and metadata on devnet. There is no sender yet: the batcher writes a `skipped`
row with the right base units. Either build the program with a cap, or keep the mint authority
offline until then.

## 7. The 30-day shadow run

Install the timer or the cron entry from `ops/` and let the daily job run:

```
crawl -> ingest -> anchor -> build -> send -> confirm -> reconcile -> bridge -> safe
```

Every step writes a `run_log` row. Watch these:

| Signal | Where | Bad sign |
|---|---|---|
| last block age | `/v1/health` | more than 36 hours |
| paused flag | `/api/v1/stats` | `true` without a known reason |
| reconciliation | `/api/v1/admin/reconciliation` | any diff |
| unconfirmed mints | `/api/v1/admin/status` | older than an hour |
| bridge | daily output | `unbacked` |
| safe | daily output | `fail` |

Never leave a suspect crawl unexplained. The job already refuses it and exits 1; read the reason and
fix the parser or the source.

## 8. Exit criteria before mainnet

- 30 days of daily blocks with no unexplained diff.
- Every mint confirmed at 12 blocks.
- `reconcile` and `bridge` pass on a live chain, not a mock.
- `ops/safe.mjs check` passes on both EVM chains.
- A real wallet has signed into the admin page and read `/admin/status`.
- The anchor signer decision is made ([CHAIN.md](CHAIN.md) §10).
- A second real crawl has measured the intake rate.
- Someone other than the author has read `JailCoin.sol`.

Then: Polygon mainnet, one small block, the same checks, then the genesis batch, then Base.

## 9. If something goes wrong

| Problem | Do | Do not |
|---|---|---|
| supply mismatch | pause, read `run_log`, compare `totalSupply()` | mint more to close the gap |
| wrong roster block | re-ingest a corrected snapshot under a new label | edit an existing block |
| suspect crawl | fix the parser or the source, then re-run | force the label |
| leaked key | revoke the role from the Safe, make a new key | reuse the key |
| bridge gap | pause, stop the adapter, investigate | mint to the escrow |

## 10. Rough cost

Testnet gas is free apart from faucet limits. For scale: one mint per chain per day, plus awards on
whichever chain the player uses. Mainnet Polygon costs a fraction of a cent per block; Base is
similar.
