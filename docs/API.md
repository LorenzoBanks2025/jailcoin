# JailCoin API

One small Node service. No framework, no extra dependency. It reads the same ledger the
scraper writes, and it serves the two dashboards at `/app`.

Every route works under `/api/v1` and under `/v1`. `/api/v1` is the canonical path.

```bash
node api/cli.mjs create-key --name admin --role admin    # first key, prints once
node api/server.mjs                                      # http://localhost:3000/app
bash api/smoke.sh                                        # 102 checks against a copy of the ledger
```

## Who can call what

| Caller | Proves it with | Role |
|---|---|---|
| game server, script | `Authorization: Bearer jc_xxxxxx_<secret>` | `reader`, `operator` or `admin` |
| admin dashboard | `Authorization: Bearer sess_<hex>` after a wallet signature | `admin` if the wallet is in `ADMIN_WALLETS`, else `holder` |
| anyone | nothing | public routes only |

A key is shown once, at creation. The server stores only a SHA-256 hash, so a lost key cannot be
recovered — revoke it and make a new one. A session lasts 12 hours. A challenge lasts 5 minutes
and works once.

Keys are rate limited per key: 120 writes a minute, 600 reads.

## Chains

| Chain | Role | Address form |
|---|---|---|
| `polygon` | canonical | `0x` + 40 hex |
| `base` | second representation | `0x` + 40 hex |
| `solana` | second representation | base58 |

Any other chain name is rejected with 400. An award stays on one chain.

## Wallet sign-in

```bash
curl -X POST localhost:3000/api/v1/auth/challenge \
  -H "content-type: application/json" -d '{"wallet":"0x1111…"}'
# -> { "wallet":"0x1111…", "challenge":"0x…", "expires_at":"…", "sign":"personal_sign this text" }

# the wallet signs `challenge`, then:
curl -X POST localhost:3000/api/v1/auth/verify \
  -H "content-type: application/json" \
  -d '{"wallet":"0x1111…","signature":"0x…"}'
# -> { "token":"sess_…", "wallet":"0x1111…", "role":"admin", "expires_at":"…" }

curl -X POST localhost:3000/api/v1/auth/logout -H "authorization: Bearer sess_…"
```

The signature is checked with `viem` `verifyMessage` against the exact challenge string. A bad
signature, an expired challenge or a used challenge returns 401. Only `0x` addresses can sign in.

## Public routes, no key

| Method | Path | Returns |
|---|---|---|
| GET | `/` | short HTML page listing routes |
| GET | `/stats` | public numbers as HTML |
| GET | `/app/`, `/app/admin.html` | the two dashboards |
| GET | `/health`, `/v1/health` | `{ok, paused, last_block, last_anchor_label, block_age_hours}` |
| GET | `/v1/stats` | supply per chain, episodes, awards, paused, last block, last anchor |
| GET | `/chains` | `{chains:[{chain,name,canonical,decimals,standard,contract}], canonical}` |
| GET | `/token` | name, symbol, supply model, mint rule, per-chain supply |
| GET | `/supply` | `{chains:[{chain,minted,awarded,remaining}], canonical_total, canonical_chain}` |
| GET | `/supply/history` | `{chain, points:[{label, at, coins, supply}]}`, oldest first |
| GET | `/treasury` | minted, awarded, left and the treasury address per chain |
| GET | `/treasury/transactions` | awards that left the treasury, paged |
| GET | `/issuance/batches` | `{chain, batches:[{label, at, rows, incarcerated, episodes, coins, roster_root, mint_root}]}` |
| GET | `/issuance/statistics` | `{blocks, episodes, coins, last_block, average_coins_per_block}` |
| GET | `/staking/statistics` | `{enabled:false, reason, …}` until a staking contract is live |
| GET | `/liquidity` | `{enabled:false, reason}` until a pool is funded |
| GET | `/governance/proposals` | `{enabled:false, reason, proposals:[]}` |
| GET | `/bridge/transactions` | `{enabled, mode, provider, reason, ledger, transactions:[]}`; `mode` is `native` until a bridge is configured |
| GET | `/v1/blocks` | every block with its crawl counts and anchor roots |
| GET | `/v1/blocks/:label/anchor` | the public anchor for one block |

An `enabled:false` body is honest: the subsystem does not exist yet. The routes do not invent
numbers.

## Key or session required

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/wallet/:address` | holder | every award for one wallet, and the total |
| GET | `/awards` | reader | list awards; `?status=queued&chain=solana&limit=50&before_id=120` |
| GET | `/awards/:id` | reader | one award, for polling a payout |
| POST | `/awards` | operator | award coins to a wallet |
| POST | `/awards/:id/void` | admin | cancel an award that is not on chain yet |

## Admin

| Method | Path | Purpose |
|---|---|---|
| GET | `/admin/status` | paused, chains, last block, last anchor, last run, unconfirmed mints, pending changes |
| GET | `/admin/reconciliation` | ledger supply, treasury and awards, per chain |
| POST | `/admin/issuance/reconcile` | run `engine/reconcile.mjs` and return its exit code and output |
| GET | `/admin/issuance` | totals and the queued mints |
| GET | `/admin/issuance/batches` | blocks with their mints |
| GET | `/admin/treasury` | minted, awarded, left, queued mints, last confirmed block |
| GET | `/admin/treasury/transactions` | treasury outflows, paged |
| POST | `/admin/treasury/proposals` | queue an award as a proposal; sends no transaction |
| POST | `/admin/system/pause` · `/resume` | stop or start awards |
| GET | `/admin/keys` | list keys (prefix only, never the secret) |
| POST | `/admin/keys` | create a key, returns the secret once |
| POST | `/admin/keys/:id/revoke` | kill a key |
| POST | `/admin/caps` | set `{wallet_daily, key_daily}` |
| GET | `/admin/audit` | last 500 authenticated actions |

`POST /admin/issuance/reconcile` returns 502 when the reconciler exits non-zero. With no RPC set it
exits 2 and reports every chain `unchecked` — that is not a pass.

## Admin: networks and long jobs

Read-only status of all six networks. Nothing secret comes back: a node is shown by host, never by
full URL, and the Tatum key is never included. A network with no node answers `ok:false` with the
reason, which is normal on a machine without `TATUM_API_KEY`.

```bash
curl localhost:3000/api/v1/admin/networks -H "authorization: Bearer sess_…"
```

```json
{ "checked_at": "2026-12-13T22:50:00.000Z", "tatum": true,
  "networks": [
    { "env": "testnet", "chain": "amoy", "label": "Polygon Amoy", "chain_id": 80002,
      "rpc_host": "polygon-amoy.gateway.tatum.io", "source": "tatum", "ok": true,
      "block": 55373656, "latency_ms": 412,
      "token": { "address": "0x…", "deployed": true }, "error": null } ],
  "summary": { "ok": 6, "total": 6 } }
```

A crawl takes minutes and a deploy longer, so those actions are **jobs**: start one, then read its
log by line number. The log lives in memory (last 2000 lines) and is lost on restart.

| Method | Path | Purpose |
|---|---|---|
| GET | `/admin/jobs` | the last 20 jobs, plus the task list and whether deploys are enabled |
| POST | `/admin/jobs` | start a job: `{"task":"scrape"}` |
| GET | `/admin/jobs/:id?since=<n>` | job state and the lines numbered above `n` |
| GET | `/admin/wallets` | the vault state and the public address of every wallet |
| POST | `/admin/wallets/generate` | create the whole set: `{"confirm":"generate"}`, once only |
| POST | `/admin/wallets/unlock` | does the server passphrase open the vault: `{ok:true}` or 409 |
| GET | `/admin/wallets/export` | the encrypted vault file as base64, for a backup |
| POST | `/admin/wallets/import` | put an exported file back: `{"confirm":"import","vault":<file text>}`. Refuses an existing vault, and a file this passphrase cannot open |
| GET | `/admin/wallets/balances?net=testnet` | native and JAIL balance per wallet, read from the chains |
| POST | `/admin/wallets/send` | move coins out: `{from,chain,to,amount,token,confirm:"send"}` |
| GET | `/admin/wallets/faucet` | is a faucet key set, and what the chains are |
| POST | `/admin/wallets/faucet` | drip test gas: `{role,chain}`, one per chain per minute |
| POST | `/admin/jobs/:id/cancel` | SIGTERM the child, or stop watching a deploy |

| Task | Runs | Notes |
|---|---|---|
| `scrape` | `node engine/daily.mjs --no-send` | a real crawl, then ingest, anchor and a dry batch |
| `block` | `engine/run.mjs` then `engine/anchor.mjs` | uses the newest snapshot under `scraper/data/snapshots`; 409 `no_snapshot` if there is none |
| `reconcile` | `node engine/reconcile.mjs --dry-run` | ledger only, no keys and no network |
| `deploy-testnet` | the `deploy-testnet` GitHub workflow | needs `GITHUB_TOKEN` with `actions: write` |
| `deploy-mainnet` | the `deploy-mainnet` GitHub workflow | needs `confirm: "deploy-mainnet"` and the `JAILCOIN` environment reviewer |

```bash
curl -X POST localhost:3000/api/v1/admin/jobs \
  -H "authorization: Bearer sess_…" -H "content-type: application/json" \
  -d '{"task":"reconcile"}'
# -> 202 { "job": { "id":"job_…", "task":"reconcile", "state":"running", "progress":2, … } }

curl "localhost:3000/api/v1/admin/jobs/job_…?since=0" -H "authorization: Bearer sess_…"
# -> { "job": {…, "state":"done", "exit_code":0, "progress":100},
#      "lines": [ {"n":1,"at":"…","text":"$ node engine/reconcile.mjs --dry-run"} ],
#      "next": 9, "done": true }
```

Rules the runner keeps: one local job at a time and one deploy at a time (409 `job_running` says
which one), children are killed on cancel and on server shutdown, and every start, end, failure and
cancel writes an `audit` row. A deploy is refused with 409 `deploy_disabled` when `GITHUB_TOKEN` is
missing, and 400 `confirm_required` when the word does not match. This API never holds a deploy key:
the workflow does, and the workflow can wait for a human.

## Awarding coins

```bash
curl -X POST http://localhost:3000/api/v1/awards \
  -H "authorization: Bearer $GAME_KEY" \
  -H "content-type: application/json" \
  -H "idempotency-key: level4-user881-daily" \
  -d '{"wallet":"0x1111111111111111111111111111111111111111",
       "chain":"polygon",
       "amount":3,
       "reason":"beat level 4",
       "game":"cellblock"}'
```

```json
{ "award": { "id": 1, "wallet": "0x1111…", "chain": "polygon", "amount": 3,
             "reason": "beat level 4", "game": "cellblock",
             "status": "queued", "tx_hash": null },
  "treasury": { "chains": [ … ], "total_minted": 2536, "total_awarded": 6 } }
```

Rules the server enforces:

- **`Idempotency-Key` is required.** Send the same key twice and you get the first award back
  with `idempotent-replay: true` and status 200. This stops a double tap or a retried request.
- **The wallet must match the chain.** `0x` + 40 hex for Polygon and Base, base58 for Solana.
  EVM addresses are lowercased before storing.
- **`amount` is a whole number from 1 to 1000.** No fractions at the API.
- **`reason` is 3–120 characters.** It is the public receipt line, and it goes in the audit trail.
- **The treasury must cover it.** Otherwise 409 `treasury_empty`.

## The treasury

All new coins go to the treasury. An award is a transfer out of it. The supply never moves when a
player is paid.

```json
{ "chains": [
    { "chain": "polygon", "minted": 2536, "awarded": 3, "remaining": 2533,
      "treasury_address": "0x…" } ],
  "total_minted": 2536,
  "total_awarded": 3 }
```

All three chains hold the same coins, so `total_minted` is the canonical (Polygon) supply. An award
is counted on its own chain only. `treasury_address` comes from `TREASURY_ADDRESS_<CHAIN>` and is
`null` when that variable is not set. A key is never returned.

## Caps, pages and the allowlist

| Control | Default | What it stops |
|---|---|---|
| `cap_award_wallet_daily` | 10 | one player, or one script, draining the treasury |
| `cap_award_key_daily` | 40 | one leaked game key spending the whole budget |
| `ALLOW_IPS` env | unset | a key used from anywhere except your game servers |

A cap is counted per UTC day, per wallet and chain, and per key. Over the cap is 409
`wallet_cap` or `key_cap`.

Lists are paged: send `before_id` and read `next_before_id`. `null` means the last page. The
default is 50 rows, max 200.

## What the API will not do

- **It never sends a chain transaction.** `tx_hash` stays null until the batcher runs. Awards and
  episode coins are instructions, not tokens. No key that can mint is reachable over HTTP.
- **It never edits or deletes an episode.** The ledger is append-only. A wrong scrape is fixed by
  re-ingesting a corrected snapshot under a new label.
- **It does not serve inmate data.** No names, no MDOC numbers, no release dates. The only person
  level thing it exposes is a pseudonym inside an anchor, if you publish the private file.

## Notes for the game side

1. **Never put an API key in a browser or a mobile app.** Any player could read it. The game client
   calls *your* game server, and your game server calls this API.
2. **Award on a server-side event only** — level completion verified by your server.
3. **Cap one player yourself too.** The API limits the treasury, not one player's share.
4. **Use one key per game** and revoke it if it leaks.

## Known gaps before production

1. **No TLS here.** Terminate it at the proxy. Do not expose port 3000.
2. **The allowlist compares exact strings.** Set `ALLOW_IPS` behind a proxy with `TRUST_PROXY=1`, or
   leave it unset and rely on the proxy.
3. **SQLite is fine for one process.** Move to Postgres before a second API instance.
4. **Awards stay `queued` until the batcher runs.**
5. **The anchor signer is still a decision** ([CHAIN.md](CHAIN.md) §10).
6. **Wallet sign-in is verified by the server** but no real signature has been tested here: there is
   no browser wallet in this environment.
