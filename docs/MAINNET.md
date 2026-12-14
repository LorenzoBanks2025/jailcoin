# Mainnet runbook

Read [TESTNET.md](TESTNET.md) first. This page is only what changes when real money is involved.

**Nothing here has run.** No mainnet contract exists, no mainnet transaction has been sent, and no
mainnet key has been created. The scripts are ready; the money and the signing are not.

## 0. What must exist before the first mainnet transaction

| Thing | Why | Who |
|---|---|---|
| 30 days of testnet run | the design asks for it (§19.2, Phase 9) | you |
| a Safe, 2-of-3, on Polygon and on Base | it holds the treasury and `MINTER_ROLE` | three signers |
| real POL on the deployer | one deploy plus a few role grants | you |
| real ETH on the deployer | the same on Base | you |
| a paid Tatum plan, or your own nodes | the free plan limits calls per key | you |
| a go/no-go on the awards pool | coins are minted before they are earned | you |

## 1. The node

```bash
TATUM_API_KEY=... node ops/preflight.mjs --chain polygon
TATUM_API_KEY=... node ops/preflight.mjs --chain base
```

Without an `RPC_URL_POLYGON` or `RPC_URL_BASE`, the code reads `polygon-mainnet.gateway.tatum.io`
and `base-mainnet.gateway.tatum.io`. The preflight is the same code as on testnet: chain id, gas,
and code at any address you named. A mainnet preflight is never run by default; you ask for it by
chain name.

## 2. The deploy

```bash
bash ops/deploy-mainnet.sh                 # check only: guard, preflight, compile, print the plan
CONFIRM_MAINNET=deploy bash ops/deploy-mainnet.sh --send
```

The check stops unless `DEPLOYER_KEY`, `SAFE_OWNERS` and the two `TREASURY_ADDRESS_*` are set. The
send also needs `CONFIRM_MAINNET=deploy`, and `contracts/deploy.mjs` refuses a mainnet chain
without the same value. Two separate guards, on purpose.

`ops/deploy-mainnet.sh` sends `RPC_URL` to `deploy.mjs` only when that chain has its own RPC URL.
Otherwise it runs with `env -u RPC_URL`, so a testnet URL left in the shell cannot reach mainnet.

The deploy prints the token address. Save it:

```
TOKEN_ADDRESS_POLYGON=0x...
TOKEN_ADDRESS_BASE=0x...
```

Put mainnet values in the GitHub **`JAILCOIN`** environment, not in the `testnet` environment or the
repository secrets. The names are the same in both sets, and one set will overwrite the other.

`deploy-mainnet.yml` runs in `JAILCOIN` and `deploy-testnet.yml` runs in `testnet`, so a run can only
read its own set. An environment that does not exist yet is created by GitHub on the first run, with
no protection rules; open Settings → Environments and add the reviewer to `JAILCOIN` before the first
mainnet deploy.

## 3. Hand the roles to the Safe, in this order

```bash
node ops/preflight.mjs --chain polygon --json    # read it, do not skim
node ops/safe.mjs plan                           # the exact calls and their calldata
node ops/safe.mjs check                          # fails until the handover is done
```

1. `MINTER_ROLE` to the Safe.
2. `PAUSER_ROLE` to the Safe.
3. `DEFAULT_ADMIN_ROLE` to the Safe.
4. Revoke `DEFAULT_ADMIN_ROLE` from the deployer. Last, never first: without it you cannot finish.
5. Set `DAILY_MINT_CAP` to the launch number, not the genesis number.

`ops/safe.mjs` refuses a 1-of-N threshold. Mainnet is 2-of-3.

## 4. Before the batcher sends anything

- `node engine/reconcile.mjs --dry-run` must exit 0.
- `node engine/bridge.mjs --dry-run` must exit 0.
- `node engine/daily.mjs --dry-run --no-send` must exit 0.
- Then one real block: `node engine/batch.mjs --label <date> --send`, watch the receipt, and
  `node engine/reconcile.mjs`.
- Only then turn on the timer.

A mismatch pauses the minter. Do not mint more to fix a mismatch.

## 5. What is still missing for mainnet

- No Solana mainnet mint. The batcher writes a `skipped` row and says why.
- No bridge. Each chain mints its own copy. Pick a provider before listing coins anywhere
  ([BRIDGE.md](BRIDGE.md)).
- No KMS. `MINTER_KEY_*` and `TREASURY_KEY_*` are environment values today. Mainnet wants them in a
  signer you cannot copy out of a file.
- No verification step in the script. Verify the source on Polygonscan and Basescan by hand: name,
  symbol, cap, and the admin in the constructor.

## 6. Stop rules

- A failed preflight stops the run. It does not warn and continue.
- A chain id that does not match the chain you named stops the run.
- A missing Safe owner list stops the run.
- A deploy without `CONFIRM_MAINNET=deploy` stops before signing.
- If the deploy succeeds and the roles are not moved within a day, pause the token.
