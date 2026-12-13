# Spec check: the design document against the code

The design document (v1.0.0, "Proposed Design") is the target. This page says, section by section,
what the code already does, what it does differently, and what does not exist. Legal and MDOC
permission are the owner's job and are not listed.

## The four differences that used to change the money

The owner settled all four on 2026-12-13. The code follows the document on three of them.

| # | Document says | State now |
|---|---|---|
| 1 | Episode n mints **n** coins (§4.2) | Met. Tests prove 5 → 7 → 10 coins for episodes 1, 2, 3 |
| 2 | All new coins go to the **treasury** (§3.1, §9.1) | Met. No pool, no skim, one treasury address per chain |
| 3 | **Polygon is canonical.** Base and Solana hold representations (§7.4) | Not met. Each chain mints its own copy; there is no bridge ([CHAIN.md](CHAIN.md) §8) |
| 4 | Chains are **Polygon, Base, Solana** (§1) | Met. Ethereum is gone from code, env names and tests |

## Section by section

| § | Requirement | State | Where |
|---|---|---|---|
| 3.1 | Name JAILCOIN, symbol JAIL | Met (deploy args) | `contracts/deploy.mjs` |
| 3.1 | Dynamic supply, no maximum | Met | `contracts/JailCoin.sol` |
| 3.2 | ERC-20, OpenZeppelin | Met | `JailCoin.sol` |
| 3.2 | Solana SPL mint | Partial: mint and metadata only, no sender | `contracts/solana-setup.mjs` |
| 3.2 | 18 / 18 / 9 decimals | Met | `engine/batch.mjs` `DECIMALS` |
| 4.1 | Genesis from a snapshot | Met: 2,532 rows | `engine/run.mjs` |
| 4.2 | M(n) = n | Met, and tested | `engine/run.mjs`, `engine/test.mjs` |
| 4.3 | Release mints nothing | Met | `engine/run.mjs` |
| 4.4 | No arbitrary mint | Met: one function, one role, daily cap | `JailCoin.sol` |
| 4.5 | Corrections are audited, never silent | Partial: a voided award is audited; a mint cannot be reversed | `api/server.mjs`, `engine/reconcile.mjs` |
| 5.1 | Authorized data access | Owner's job | — |
| 5.2 | No permanent identifiable data | Met: `sha256(pepper ‖ mdoc_number)`, 32 hex, no raw number | `engine/db.mjs` `personKey` |
| 5.3 | 24 h cycle, configurable | Met: timer and cron | `ops/` |
| 5.4 | Reconcile, validate, dedupe | Met, plus a suspect-crawl lock the document does not ask for | `engine/run.mjs` |
| 5.5 | No duplicate or out-of-order processing | Met: unique `(episode, chain)`, one crawl per label, lock file | `engine/db.mjs`, `engine/daily.mjs` |
| 5.5 | Confirm only after finality | Met: `mint.confirmed_at` at 12 blocks, `--confirm` | `engine/batch.mjs` |
| 7.1 | Issuance registry on chain | Met: `BlockAnchored` event, two roots, prev root | `JailCoin.sol` |
| 7.4 | One supply over three chains | Partial: the document's formula and the backing invariant are built and tested; the bridge itself is not | `engine/bridge.mjs` |
| 7.5 | Established bridge, no custom bridge | Tooling only: backing check, escrow read, provider allowlist. No provider chosen, no adapter deployed | `engine/bridge.mjs`, `docs/BRIDGE.md` |
| 8.1 | Token, staking, governance, timelock | Met in code: `JailCoin`, `JAILStaking`, `JAILGovernance`, OZ `TimelockController`, 52 tests | `contracts/` |
| 8.1 | Separate treasury contract, bridge adapter | **Missing**: the treasury is an address plus the ledger | — |
| 8.4 | Split roles: minter, treasury, pauser, admin | Met in the contract; one env key per job | `JailCoin.sol`, `engine/batch.mjs` |
| 9.3 | Multisig treasury | Tooling met: plan with the six calls, check of code, threshold, owners and role, 27 tests. No Safe exists yet | `ops/safe.mjs`, `docs/MULTISIG.md` |
| 10.1 | Holder burning | Met: `ERC20Burnable`, tested, blocked by pause | `JailCoin.sol` |
| 10.2 | Tax at 0 %, switchable later | **Missing**, on purpose: a tax needs a hook on every transfer | — |
| 10.4 | Staking funded by treasury | Met in code: funded pool, no unbacked reward, pause, 11 tests | `JAILStaking.sol` |
| 10.5 | Governance | Met in code: propose, vote, quorum, queue, execute, 14 tests | `JAILGovernance.sol` |
| 10.6 | Token locking | Met in code: owner, amount, start, unlock, id, 7 tests | `JAILTokenLock.sol` |
| 10.7 | Emergency pause, no per-wallet freeze | Met | `JailCoin.sol`, `POST /admin/system/pause` |
| 11 | Bun, TypeScript, Hono | **Differs**: Node 24, plain JS, `node:http` | `package.json`, `api/server.mjs` |
| 11.5 | Persistent worker state, Redis if needed | Met with SQLite and a lock file; Redis not needed at this size | `engine/daily.mjs` |
| 12 | Base path `/api/v1` | Met. `/v1` still works as an alias | `api/server.mjs` |
| 12.1 | Thirteen public endpoints | Met: chains, token, supply, supply history, treasury, treasury transactions, issuance batches, issuance statistics, staking statistics, liquidity, governance proposals, bridge transactions, health | `api/server.mjs` |
| 12.2 | Wallet sign-in | Met: challenge, verify, logout, 12-hour session | `api/auth.mjs` |
| 12.3 | Admin endpoints | Met: status, reconciliation, issuance, treasury, pause, resume, audit, keys, caps | `api/server.mjs` |
| 13 | PostgreSQL, ACID, keys, indexes | **Differs**: SQLite, WAL, foreign keys on, indexes on hash and batch | `engine/db.mjs` |
| 13.3 | Backups, restore test | Backup and verify met; restore test not run | `ops/backup.sh` |
| 14 | Public and admin dashboards | Met: `/app/` and `/app/admin.html`, static, no build step | `web/` |
| 15 | Signed-message admin auth | Met: challenge, signature check, session, admin wallet list | `api/auth.mjs` |
| 16 | Docker and GitHub Actions | Written: multi-stage image, compose, CI with Node and Foundry jobs. Never built or run | `Dockerfile`, `.github/workflows/ci.yml` |
| 16 | Monorepo, pnpm, Biome | **Differs**: one folder, npm, no linter | — |
| 17 | Audit, timelock, KMS | Timelock met in code. Audit and KMS missing | `contracts/`, `docs/GAPS.md` |
| 18 | Automated tests | Met for the core: 66 engine, 15 bridge, 27 multisig, 102 API, 52 contract. No fuzz or invariant tests | `engine/test.mjs`, `engine/test-bridge.mjs`, `ops/test-safe.mjs`, `api/smoke.sh`, `contracts/test/` |
| 19 | Testnet, then production | Prepared: preflight script, runbook, daily bridge and Safe guards. Not started: no deploy, no broadcast | `ops/preflight.mjs`, `docs/TESTNET.md` |
| 23 | Definition of done | 8 of 18 | — |

## Size of the remaining work

| Group | Rough effort | Needs |
|---|---|---|
| Bridge, backed representations | Weeks | a provider, a security review, real money risk |
| Treasury contract and multisig | 1 week | a Safe on Polygon and Base, role handover |
| Tax hook | 2 days | a token rewrite, and a decision on who pays |
| Bun / TypeScript / Postgres / Biome | 1 week rewrite | nothing new, but a rewrite of working code |
| Solana program with a cap | 1 week | an Anchor program and a devnet |
| Bitmap of the testnet run | 30 days | funded testnet keys |

## What changed in the last two passes

1. Episode n mints n coins, in code and in tests.
2. All coins go to the treasury. The pool and the skim are gone.
3. Chains are Polygon, Base and Solana. Ethereum is gone.
4. Holders can burn. 14 Foundry tests cover the token.
5. A sent transaction is confirmed only at 12 blocks, and the daily cycle runs that check.
6. Every route in §12 exists, under `/api/v1` and `/v1`.
7. Wallet sign-in with challenge, signature and session (§15).
8. Public and admin dashboards at `/app` (§14).
9. Staking, governance, token locks and a timelock, with 38 more contract tests (§8.1, §10).
10. Dockerfile, compose and a CI workflow (§16).
11. Bridge supply accounting with the document's formula and a backing check (§7.4).
12. Safe multisig plan and check tooling (§9.3).
13. The daily job runs the bridge and Safe checks, pauses on a real failure, and a dry run no
    longer writes a block.
14. Deploy preflight and a testnet runbook with exit criteria (§19).

## What I recommend next

1. Deploy the token to Amoy and Base Sepolia, then run one small `--send`. Nothing else can be
   trusted until a real transaction works.
2. Put `MINTER_ROLE` on a multisig before any public mint, and lower `dailyMintCap` after genesis.
3. Decide one supply or three before any liquidity goes in.
4. Skip the bridge, tax and the stack rewrite until the 30-day testnet run is done.
