# JailCoin

One coin for the first incarceration, two for the second, three for the third. A scrape of the
Maine DOC roster drives it. The coins live on Polygon (canonical), Base and Solana, and one hash
per block proves the scrape was not edited.

Read [docs/RULES.md](docs/RULES.md) for the mint rules, [docs/CHAIN.md](docs/CHAIN.md) for what goes
on chain, [docs/API.md](docs/API.md) for the HTTP service, and [docs/GAPS.md](docs/GAPS.md) for what
is still open. [docs/CONFORMANCE.md](docs/CONFORMANCE.md) checks the code against the v1.0.0 design
document, section by section.

Version **0.1.0-alpha**. See [CHANGELOG.md](CHANGELOG.md).

## Quick start

```bash
npm install                     # viem, and the contracts toolchain is separate (see contracts/)
node scraper/crawl.mjs --out data/snapshots/full       # 278 pages, about 7 minutes
node engine/run.mjs --snapshot data/snapshots/full --label 2026-12-13
node engine/anchor.mjs --label 2026-12-13
node api/cli.mjs create-key --name admin --role admin
node api/server.mjs             # http://localhost:3000 and http://localhost:3000/app
```

That is the whole system on one machine. The daily job is one command:

```bash
node engine/daily.mjs --no-send    # crawl, ingest, anchor, build batches, confirm, check supply
node engine/daily.mjs              # the same, and send the transactions
```

## The four numbers you should be able to say

| Number | Meaning | Where |
|---|---|---|
| 8,327 | people on the roster, incarcerated and community | `/api/v1/stats` `people_seen` |
| 2,532 | in custody at the genesis block, one coin each | `docs/CHAIN.md` §3 |
| 2,536 | coins minted after three simulated blocks | `/api/v1/supply` `canonical_total` |
| 2,536 | coins in the treasury, all of them | `/app` overview |

Every new coin goes to the treasury. An award is a transfer out of the treasury, never a mint.

## Two dashboards

| Page | Who | What |
|---|---|---|
| `/app/` | anyone, no account | supply, history, issuance, treasury, staking, governance, blocks and roots |
| `/app/admin` (also `/app/admin.html`) | a wallet in `ADMIN_WALLETS` | devnet and mainnet status, scrape / block / reconcile jobs with a live log, deploys, pause, treasury, audit |

Sign-in is a signed message: the page asks the server for a challenge, the wallet signs it, and the
server returns a 12-hour session. No password, no seed phrase, no key in the browser.

Both pages are one Svelte 5 app in `ui/`, built by Vite. The Docker image and CI build it; the API
serves `ui/dist` at `/app/`. The old hand-written pages in `web/` remain only as a fallback for a
checkout that has not run the build.

## Commands

| Command | Does |
|---|---|
| `node engine/run.mjs --snapshot <dir> --label <name>` | ingest one block and apply the mint rule |
| `node engine/anchor.mjs --label <name>` | build the two Merkle roots and write the anchor |
| `node engine/batch.mjs --label <name>` | build the chain transactions (dry run) |
| `node engine/batch.mjs --label <name> --send` | build and broadcast them |
| `node engine/batch.mjs --confirm` | mark sent transactions confirmed at 12 blocks |
| `node engine/batch.mjs --status` | queued coins, treasury left, last batch |
| `node engine/reconcile.mjs` | compare the ledger with `totalSupply()` on chain |
| `node engine/daily.mjs [--dry-run] [--no-send]` | the whole cycle, with a lock |
| `node engine/test.mjs` | 84 tests of the mint rules, the bridge maths and the daily guards, no network |
| `node ops/keys.mjs plan` | which testnet keys and settings to create, and where to put them |
| `node ops/keys.mjs check` | derives the addresses from the keys in the environment, never prints a key |
| `node ops/preflight.mjs --chain amoy` | chain id, deployer address, gas and contract code before a deploy |
| `bash ops/deploy-testnet.sh` | check the two testnets and print the deploy commands |
| `bash ops/deploy-testnet.sh --send` | preflight, compile, then deploy Amoy and Base Sepolia |
| `bash ops/deploy-mainnet.sh` | mainnet check: preflight both chains, print the deploy commands |
| `bash ops/deploy-mainnet.sh --send` | deploy to Polygon and Base. Needs `CONFIRM_MAINNET=deploy` |
| `node engine/test-rpc.mjs` | 30 tests of the node choice and the key header, no network |
| `node ops/test-preflight.mjs` | 27 preflight tests against a mock RPC |
| `bash api/smoke.sh` | 102 tests of the API, against a copy of the ledger |
| `npm run ui:check` | typecheck the dashboard with `svelte-check` |
| `npm run ui:build` | build the dashboard into `ui/dist` |
| `npm run ui:dev` | Vite dev server on :5173, calling the API on :3000 |
| `node api/cli.mjs <cmd>` | keys, treasury, caps, pause, audit |
| `cd contracts && forge test` | 52 contract tests, offline |
| `node engine/bridge.mjs` | cross-chain backing check; `--dry-run` needs no network |
| `node ops/safe.mjs plan` | the exact calls to hand the roles to a Safe multisig |
| `node ops/safe.mjs check` | is the treasury a 2-of-N Safe with `MINTER_ROLE`? |
| `node engine/test-bridge.mjs` | 15 bridge accounting tests, no network |
| `node ops/test-safe.mjs` | 27 multisig plan and check tests, no network |
| `cd contracts && node compile.mjs` | compile all four contracts to `build/` |
| `ops/backup.sh /some/dir` | checkpoint the WAL, copy the ledger and the pepper |
| `docker compose up api` | the API in a container, port 3000 |
| Render blueprint | `render.yaml`: one container runs the API and the daily timer on a disk. See [docs/RENDER.md](docs/RENDER.md) |

## Environment variables

Never put a key in a file that git sees. Copy [.env.example](.env.example) and fill it in.

Nodes are Tatum gateways by default. One key covers all six networks, and the code picks the
right gateway from the chain name. An `RPC_URL_<CHAIN>` you set wins over Tatum. The key goes
only to a `*.gateway.tatum.io` host, so a node you name never sees it.

```
TATUM_API_KEY    # one key for polygon, amoy, base, baseSepolia, solana, solanaDevnet
RPC_URL_POLYGON, RPC_URL_AMOY, RPC_URL_BASE, RPC_URL_BASE_SEPOLIA, RPC_URL_SOLANA   # optional overrides
MINTER_KEY_POLYGON, MINTER_KEY_BASE             # the minter, for mintAndAnchor
TREASURY_KEY_POLYGON, TREASURY_KEY_BASE         # the treasury, for award transfers
TOKEN_ADDRESS_POLYGON, TOKEN_ADDRESS_BASE, TOKEN_ADDRESS_SOLANA
TREASURY_ADDRESS_POLYGON, TREASURY_ADDRESS_BASE, TREASURY_ADDRESS_SOLANA
ADMIN_WALLETS    # comma list of 0x addresses that may sign in to the admin page
ALLOW_IPS        # optional comma list for the API
BRIDGE_PROVIDER  # empty for native mode; layerzero, ccip or wormhole once a bridge exists
BRIDGE_ESCROW_POLYGON   # the address that holds locked canonical coins
SAFE_OWNERS, SAFE_THRESHOLD, ADMIN_ADDRESS, DAILY_MINT_CAP   # only for ops/safe.mjs
TRUST_PROXY=1    # only behind your own proxy
CORS_ORIGIN      # only if the dashboard runs on another origin
```

## Rules the system will not break

- A change counts only after it is seen on 2 crawls in a row.
- A crawl that looks broken writes nothing and exits non-zero.
- Episode n mints n coins. A release mints nothing.
- Every coin goes to the treasury. An award moves coins out of the treasury. It never mints.
- The sum of the ledger must equal `totalSupply()`. A mismatch pauses the minter.
- A mint is confirmed only at 12 blocks. A sent transaction is not a confirmed one.
- One transaction per chain per block. Never one per inmate.
- No name, photo, MDOC number or release date leaves the machine.

## Layout

```
scraper/    crawl.mjs (the site), profile.mjs, reparse.mjs
engine/     db.mjs, run.mjs, anchor.mjs, batch.mjs, reconcile.mjs, daily.mjs, bridge.mjs,
            test.mjs, test-bridge.mjs, mutate.mjs
api/        server.mjs, auth.mjs, cli.mjs, smoke.sh
web/        index.html, admin.html, app.js, style.css (served at /app)
contracts/  JailCoin, JAILStaking, JAILGovernance, JAILTokenLock, test/, foundry.toml,
            compile.mjs, deploy.mjs, solana-setup.mjs
ops/        backup.sh, safe.mjs, test-safe.mjs, jailcoin.service, jailcoin.timer, jailcoin.cron,
            docker/entrypoint.sh
docs/       RULES, CHAIN, API, BRIDGE, MULTISIG, TESTNET, DATA-SHAPE, CONFORMANCE,
            JAILCOIN-PLAN, GAPS
Dockerfile, docker-compose.yml, .github/workflows/ci.yml
```
