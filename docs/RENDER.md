# Render deploy

Render hosts the API and both dashboards. The same container runs the daily cycle on a timer,
because a Render disk can be attached to only one service.

Target: `https://<service>.onrender.com` serves the API at `/api/v1` and `/v1`, the public
dashboard at `/app/`, and the admin page at `/app/admin.html`.

## 1. What you need first

- A Render account, connected to the GitHub account that holds this repo.
- The **Starter** plan or higher. The free plan has no disk and sleeps when idle, so the ledger
  would be lost and the timer would not run.
- Your `TATUM_API_KEY`. Optional: a funded minter key, later, if you want real sends.

## 2. Create the service

1. Render dashboard → **New** → **Blueprint**.
2. Pick the `jailcoin` repo. Render reads `render.yaml` and shows one web service.
3. Apply. The first build takes a few minutes: two `npm ci` runs and no compile step.
4. When Render asks for the values marked `sync: false`, paste:
   - `TATUM_API_KEY`
   - `ADMIN_WALLETS` (the wallets that may open the admin page)
   - `ALLOW_IPS` (leave empty for now)
5. Wait for the health check on `/v1/health` to pass.

## 3. What Render sets up from the blueprint

| Setting | Value | Why |
|---|---|---|
| runtime | Docker | uses the repo `Dockerfile` |
| command | `/app/ops/render/start.sh` | API plus the daily timer in one container |
| health check | `/v1/health` | reads the ledger, so a broken database fails the deploy |
| disk | `jailcoin-data`, 1 GB, at `/app/data` | ledger, WAL files, pepper |
| `LEDGER_DB` | `/app/data/ledger.db` | on the disk, not in the image |
| `SNAPSHOT_ROOT` | `/app/data/snapshots` | the crawl writes here; the container user cannot write inside `/app/scraper` |
| `TRUST_PROXY` | `1` | Render is the proxy; the API reads `x-forwarded-for` |
| `DAILY_AT` | `03:15` | UTC; 22:15 in Maine |
| `DAILY_FLAGS` | `--no-send` | builds and checks, broadcasts nothing |

`PORT` is not in the blueprint. Render injects it, and `api/server.mjs` reads it.

The image also builds the Svelte dashboard in `ui/` in its own stage, and the API serves it at
`/app/` and `/app/admin`. There is nothing to run on Render for the dashboard.

## 3.1 Deploys from the admin page

The control room has five job buttons: scrape, block, reconcile, deploy devnet and deploy mainnet.
The first three run inside the container. The two deploys start the GitHub workflows
(`deploy-testnet.yml`, `deploy-mainnet.yml`) through the GitHub API, because the image has no
`solc` and the mainnet workflow needs its environment approval.

Set these two variables in the dashboard:

| Variable | Value |
|---|---|
| `GITHUB_TOKEN` | a fine-grained token for this repo with **Actions: write** |
| `GITHUB_REPO` | `LorenzoBanks2025/jailcoin` (already in the blueprint) |

With no token the deploy buttons stay disabled and say why. The token is never printed: job log
lines are scrubbed before they are stored.

The scrape job needs the roster site to answer from Render. It writes to the same ledger the API
reads, so the public page shows the new block as soon as the job ends.

## 3.2 A deploy never replaces the ledger

The database is on the disk at `/app/data/ledger.db`. The image ships no data, `data/` is
gitignored, and the start scripts never copy or delete a ledger. So a new commit changes only the
code: the ledger is the same file before and after the deploy, and schema changes only add tables
and columns.

One thing can still lose it: a start that finds no ledger at `LEDGER_DB`, for example after the
mount path or the service is recreated. `ops/docker/ledger-guard.sh` runs on every start, before
the API opens the database:

| At start | What the guard does |
|---|---|
| the ledger is there | copies it to `/app/data/backups/ledger-<time>.db`, keeps the newest 10 |
| the ledger is missing, a copy exists | puts the newest copy back, with its `-wal` file |
| the ledger is missing, no copy | says so and lets the app create an empty one |
| `LEDGER_DB` is outside `/app/data` | warns: that path is lost at the next deploy |

It runs twice in the image, once from the entrypoint and once from `ops/render/start.sh`, so a
plain code deploy that only restarts the start script still copies the ledger. The second run in
the same start makes no second copy. Render keeps stdout, so the Render log shows these lines at
the top of every deploy:

```
[guard] ledger /app/data/ledger.db (6287360 bytes)
[guard] copied to /app/data/backups/ledger-<time>.db before this start
[start] data /app/data ledger /app/data/ledger.db
```

Two variables control it:

| Variable | Default | Meaning |
|---|---|---|
| `LEDGER_RESTORE` | `1` | `0` turns the restore off, for a deliberate reset |
| `LEDGER_BACKUPS_KEEP` | `10` | how many copies to keep |

The copies sit on the same disk, so they survive a deploy but not the loss of the disk. For that,
keep a copy outside Render with `ops/backup.sh`.

## 3.3 The wallet vault

The control room (`/app/admin`, section **Wallets**) can create every wallet this project needs:
deployer, two minters, two treasuries and the Solana deployer. They come from one 24-word mnemonic
that the Tatum SDK makes (`@tatumio/evm-wallet-provider`), with one fixed derivation index per role,
so the same words always rebuild the same addresses.

Only the mnemonic is encrypted (scrypt and AES-256-GCM). The addresses stay readable, so the panel
lists them while the vault is locked. Nothing in the API returns a private key or the mnemonic.

| Setting | Meaning |
|---|---|
| `WALLET_PASSPHRASE` | 12 characters or more. The only thing that opens the vault. Set it in the dashboard, keep a copy somewhere else |
| `WALLET_VAULT` | defaults to `wallets.vault.json` beside the ledger, on the disk |
| `WALLET_MAINNET_SEND` | `0`. `1` allows mainnet sends; the treasury role is still refused |
| `WALLET_SEND_CAP` | whole coins per send from the panel, default 1000 |
| `FAUCET_API_KEY` | Chainstack key for the test-gas buttons. Unset shows manual faucet links |

The vault file is on the data disk, so a deploy never replaces it. The ledger guard copies it, with
`pepper.txt`, on every start, and puts the newest copy back if the file is missing. `/app/data/backups`
therefore holds `wallets.vault.json-<time>` files too.

The path follows the ledger when `WALLET_VAULT` is unset: `path.dirname(LEDGER_DB)` first, then
`DATA_DIR`, then `data/`. A path relative to the working directory is not good enough, because a
container that starts in another directory writes the vault outside the disk and the next deploy
takes it.

`createVault` also writes `wallets.known.json` beside the vault: the role names and public addresses,
no secret, `0644`. The guard copies that file too. So when the vault is gone the panel still names
the wallets it made, shows a warning, and blocks **Generate**: a new vault cannot bring the old keys
back, and the warning is there to stop someone trying.

**Download and Import** are the two halves of one backup. Download saves the encrypted vault, so a
server that loses its disk can be given the file back with Import, and the six addresses stay the
same. Import refuses a vault that is already there, and it refuses a file the server's
`WALLET_PASSPHRASE` cannot open, so it cannot leave a vault the panel lists but never unlocks. A
new server needs the same passphrase, or the file cannot be used.

Wallet creation needs no account and no network. `engine/wallets.mjs` uses `EvmWalletProvider`
directly — 24 words from bip39, keys from ethers — and never calls `TatumSDK.init`, because that
call opens an API client and an account without Tatum's wallet product answers *"Smart Wallets are
not activated for this account yet"*. A `TATUM_API_KEY` is for reads at `*.gateway.tatum.io` only.

**Solana reads use a public node.** The free Tatum plan answers Solana account calls (`getBalance`,
`getTokenAccountsByOwner`) with "paid plans only". So `engine/rpc.mjs` asks the public node first for
Solana (`api.devnet.solana.com`, `api.mainnet-beta.solana.com`) and reads through `@solana/web3.js`,
which is a normal dependency of the API. EVM chains still use Tatum. For volume, set
`RPC_URL_SOLANA_DEVNET` or `RPC_URL_SOLANA` to your own node: your URL always wins.

**Balances and sends.** The card reads each wallet's gas balance and its JAIL balance from the chains
(`WALLET` column pair, refresh button). "Send from" moves gas or JAIL out of one wallet: it signs on
the server with a vault key and returns the transaction link. Every send writes an audit row, and a
send over `WALLET_SEND_CAP` whole coins is refused.

**Test gas.** With `FAUCET_API_KEY` set (Chainstack), the card can drip test gas to a wallet on Amoy,
Base Sepolia or Solana devnet in one press. Without the key, the same buttons open the manual
faucets: https://faucet.polygon.technology, https://www.alchemy.com/faucets/base-sepolia,
https://faucet.solana.com. Faucets rate limit; the API allows one drip per chain per minute.

### What "safe on mainnet" means here

A key on a server is a key the host can read. That cannot be fixed with code, and this panel does not
pretend otherwise. What the code does:

- **testnet is the default.** Balances and sends read the testnet RPCs unless you ask for
  `net=mainnet`, and a mainnet send is refused with `mainnet_disabled` unless
  `WALLET_MAINNET_SEND=1`.
- **the treasury role never signs on mainnet.** `treasury-polygon` and `treasury-base` are refused
  with `mainnet_treasury`: on mainnet the coins sit in the Safe, so the vault must not hold a key
  that can move them. Use the vault for the minters and the deployer, and the Safe for the treasury.
- **a cap per send** (`WALLET_SEND_CAP`, default 1000 whole coins) and an audit row per attempt.
- **the file is encrypted and never served.** The API returns addresses only; the export route
  hands back the encrypted file, which is useless without the passphrase.

For real money the answer is the Safe in [MULTISIG.md](MULTISIG.md), not a better password.

**Losing the file loses the wallets.** That is not a warning about Render: it is how a self-held key
works. Press **Download encrypted vault** in the panel and keep the file. Keep the passphrase apart
from it, or the file is either useless or a loaded gun.

The batcher reads a key from the vault when the matching environment variable is empty. `MINTER_KEY_*`
in the environment still wins, so a key you set by hand keeps working. A key made on a server is a key
the host can read: the panel makes this convenient, but a funded treasury key belongs in a Safe on
mainnet, and the docs say so in [MULTISIG.md](MULTISIG.md).

## 4. The first day

The disk starts empty. `openLedger` creates the schema, so the API answers at once, but the
dashboard shows an empty ledger until the first scrape:

- The daily timer runs at `DAILY_AT` and scrapes the live site. The first good scrape writes the
  genesis block and 1 coin per person in custody.
- That first run needs the state site to be reachable from Render, and it needs 250 pages or more.
  A short crawl writes nothing and logs why.
- With `DAILY_FLAGS=--no-send`, the batch is built and the supply check runs, but nothing is sent.

To seed sooner, open the Render **Shell** and run:

```bash
node engine/daily.mjs --no-send
```

Then reload `/app/`. The health route `/v1/health` gives `{ok, paused, last_block, last_anchor_label, block_age_hours}`.

## 5. Secrets and keys

- Set every secret in the Render dashboard, never in `render.yaml`. The blueprint marks them
  `sync: false` so a push cannot overwrite them.
- The ledger and the pepper are on the disk. A ledger without its pepper cannot match any person
  again, so copy the disk before you change anything: `ops/backup.sh` works in the Render Shell.
- When you want real sends, add `MINTER_KEY_POLYGON`, `MINTER_KEY_BASE`, `TREASURY_KEY_*`,
  `TOKEN_ADDRESS_*` and `TREASURY_ADDRESS_*` as secrets, set `DAILY_FLAGS=--send`, and restart.
  Do this only after the keys are funded and the token is deployed.

## 6. Limits to know

- One container, one disk. The daily timer runs inside the web container. There is no separate
  cron service, because a Render cron job cannot share the web service's disk.
- A deploy stops the container. The timer misses its slot if the deploy is at `DAILY_AT`. The next
  day it runs again; nothing is lost, because a block is written only when a scrape succeeds.
- The disk is not a backup. Copy it on a schedule you control.
- Render restarts a container that crashes. If the API exits, the container exits, and Render
  restarts the whole thing.
- Free plan: no disk, sleep after 15 minutes idle. Do not use it for this service.

## 7. Checks after the first deploy

```bash
curl -s https://<service>.onrender.com/v1/health
curl -s https://<service>.onrender.com/api/v1/supply
open  https://<service>.onrender.com/app/
```

Logs: Render dashboard → the service → **Logs**. Lines from the timer start with `[daily]`.

If the health check fails, the cause is almost always the disk: the container user must be able to
write `/app/data`. The image already sets that up; a custom mount path is the usual mistake.
