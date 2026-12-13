# Status: what is built, what is verified, what is left

Last updated 2026-12-13, after adding the rest of the API, wallet sign-in, the two dashboards, four
contracts and the deployment files. Legal and MDOC permission are handled by the owner and are not
on this list. [CONFORMANCE.md](CONFORMANCE.md) maps the code to the design document.

## Built and verified on this machine

| Piece | File | Evidence |
|---|---|---|
| Scrape of the real site | `scraper/crawl.mjs` | 278 pages, 8,327 unique MDOC numbers, matches the site's own total |
| Data profile | `scraper/profile.mjs` → `docs/DATA-SHAPE.md` | field list, canonical record |
| Mint formula | `engine/run.mjs` | episode n mints n; tests prove 5 → 7 → 10 coins for episodes 1, 2, 3 |
| Confirmation rule | `engine/run.mjs` | block 2 with 7 changes minted 0; block 3, same roster, minted 4 and closed 3 |
| Suspect-crawl lock | `engine/run.mjs` | unknown status → exit 1, 0 mints; 40 pages → exit 1; 300× jump → exit 1 |
| Treasury-only minting | `engine/db.mjs` | 2,536 coins, all `destination = treasury`, one address per chain |
| Two Merkle roots | `engine/anchor.mjs` | 3 blocks, proofs 3/3, empty block chains past its zero root |
| Batcher | `engine/batch.mjs` | dry run: 2,532 coins per chain at genesis, one tx each |
| Confirmation at 12 blocks | `engine/batch.mjs --confirm` | mock RPC: 13 blocks deep confirms, 3 blocks deep does not |
| Token and burn | `contracts/JailCoin.sol` | solc 0.8.30, 4,235 bytes, 0 warnings |
| Staking | `contracts/JAILStaking.sol` | funded rewards, no unbacked payout, 11 tests |
| Governance | `contracts/JAILGovernance.sol` | propose, vote, quorum, queue, execute, 14 tests |
| Token locks | `contracts/JAILTokenLock.sol` | owner, amount, start, unlock, id, 7 tests |
| Timelock | OZ `TimelockController` | 6 tests, no wrapper needed |
| Contract tests | `contracts/test/` | `forge test`: 52 passed, 0 failed |
| Supply check | `engine/reconcile.mjs` | dry run: 2,536 ledger and 2,536 treasury per chain |
| Bridge accounting | `engine/bridge.mjs` | 15 tests: backed, unbacked, unreadable, bad provider, native mode |
| Multisig plan and check | `ops/safe.mjs` | 27 tests: 2-of-3 passes, 1-of-3 fails, EOA fails, dead RPC is unchecked |
| Deploy preflight | `ops/preflight.mjs` | 27 tests against a mock RPC; no env gives exit 1 with the missing name |
| Daily guard steps | `engine/daily-steps.mjs` | bridge gap and failed Safe pause the job; dry run writes nothing and exits 0 |
| Testnet runbook | `docs/TESTNET.md` | order of work, exit criteria, failure table |
| Daily cycle | `engine/daily.mjs` | lock, run_log, confirm step, `--dry-run --no-send` exits 0 |
| API, all §12 routes | `api/server.mjs` | 102 smoke checks, 0 fail, `/api/v1` and `/v1` |
| Wallet sign-in | `api/auth.mjs` | challenge, signature check, session, admin wallet list |
| Public dashboard | `web/index.html` | loaded in a browser: 2,536 coins, 3 blocks, live data, no console errors |
| Admin dashboard | `web/admin.html` | loaded in a browser: sign-in form and empty sections before login |
| Deployment files | `Dockerfile`, `docker-compose.yml`, `.github/workflows/ci.yml` | YAML parses, entrypoint passes `sh -n`; never built or run |
| Mint rules | `engine/test.mjs` | 66 tests, 0 fail, no network |
| Backups, cron, systemd | `ops/` | backup wrote ledger + pepper + SHA256SUMS; refused a target inside `data/` |

## P0 — needs a chain, cannot be done here

1. **One real broadcast.** `--send` derives the address, gets the nonce, and handles an RPC error,
   but no transaction has ever been sent. The node is now real (Tatum answers on all six networks,
   and the preflight read both testnets), but it needs a funded key and the token deployed.
2. **No contract is deployed.** Five contracts have tests; none exists on a network. Do Amoy and
   Base Sepolia first.
3. **The Solana sender is not built.** The batcher writes a `skipped` row and says why. An SPL mint
   has no on-chain cap: build the program, or keep the authority offline.
4. **Reconcile against a live chain.** Only `--dry-run` has run. The admin reconcile button returns
   502 here because every chain is `unchecked` without an RPC.
5. **The 30-day shadow run on testnet.** Nothing touches mainnet before this.
6. **A second real crawl.** The intake rate (8–15 a day) is an assumption.
7. **A real return.** No block so far holds a second episode, so M(2) = 2 has only run in tests.
8. **A real wallet signature.** Sign-in is tested with a stored session, not with a browser wallet.
9. **No Safe exists.** `ops/safe.mjs` plans and checks one, but no Safe has been created on any
   network, and the treasury is still a single key.
10. **No bridge provider is chosen.** The accounting and the invariant are built; no adapter is
    deployed, so the three supplies are still independent.

## P0b — mainnet, before any real money

- The mainnet deploy refuses to run without `CONFIRM_MAINNET=deploy`, a treasury address and
  `SAFE_OWNERS`. Nothing has run past the check.
- Mainnet needs a funded deployer with real POL and ETH, and a Safe that exists first.
- The mainnet Tatum plan matters: the free tier limits calls per key, and a daily batcher will
  need a paid plan or your own nodes.

## P1 — before public launch

11. **TLS, proxy and deploy.** The API binds `0.0.0.0:3000` with no TLS. Put nginx or Caddy in front,
    set `ALLOW_IPS` and `TRUST_PROXY=1`.
12. **Key policy.** Minter and treasury keys belong in KMS or a multisig, not an env file. Move
    `MINTER_ROLE` to the multisig, then lower `dailyMintCap` (config default 3,000; genesis 2,532).
13. **Postgres** when a second process writes at the same time.
14. **A CI fixture ledger.** `data/` is gitignored and the smoke run needs a ledger, so the CI smoke
    step skips itself until a fixture is committed.
15. **Build the image once.** Docker is not installed here, so no image has ever been built.
16. **The anchor signer decision** ([CHAIN.md](CHAIN.md) §10): the minter key or a 2-of-3 multisig.
17. **Publish the private anchor file?** Default is no.
18. **A webhook when an award lands on chain**, if the game server should not poll.

## P2 — after launch

19. **Pool seeding.** Separate, funded task. A wrong reserve ratio is unrecoverable.
20. **A second crawler host or a proxy pool.** Not needed at 278 requests a day.
21. **The bridge itself** if one supply over three chains is required: the accounting and the
    invariant exist, the provider does not ([BRIDGE.md](BRIDGE.md)).

## Decisions still open (yours)

- **One supply or three.** The code mints the same coins on Polygon, Base and Solana with no bridge.
  If you want one supply, pick LayerZero OFT, Chainlink CCIP or Wormhole NTT and read `docs/BRIDGE.md`.
- **Safe owners and threshold.** Three signers, 2 of 3 is the recommendation. The plan refuses 1-of-N.
- **One award, one chain.** `award.chain` picks where the player is paid.
- **The SCCP rows.** 76 people read `Incarcerated SCCP` and sit at a community office. They are
  minted today. Decide once, before genesis.
- **Staking numbers.** The contract is written; the reward rate, the unstaking wait and the funded
  pool are policy, not code.

## Rules this system will not break

A change needs 2 agreeing crawls. A suspect crawl changes nothing. Episode n mints n coins. An
award never mints. The ledger must equal `totalSupply()` or the minter pauses. A sent transaction is
not a confirmed one. One transaction per chain per block. No name, photo, MDOC number or release
date leaves the machine.
