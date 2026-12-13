# Changelog

Every release changes the version here, in `package.json`, and in the git tag.
The tag is `v` plus the version, for example `v0.1.0-alpha`.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the
project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0-alpha] — 2026-12-13

First tagged build. Nothing is deployed and no chain transaction has been sent.

### Added

- Roster scraper for the Maine DOC site: 278 pages, 8,327 unique MDOC numbers, no personal
  data kept. A person is `sha256(pepper ‖ mdoc_number)`, cut to 32 hex.
- Mint engine: genesis block, episode n mints n coins, a release mints nothing, a change needs
  two agreeing crawls, and a suspect crawl writes nothing.
- Two Merkle roots per block (roster and mints), a chained anchor, and proofs.
- Batcher: one `mintAndAnchor` transaction per chain per block, dry run by default, confirmation
  at 12 blocks.
- Contracts: `JailCoin` (ERC-20 with a daily cap, roles, pause and burn), `JAILStaking`,
  `JAILGovernance`, `JAILTokenLock`, and OpenZeppelin's timelock. 52 Foundry tests.
- Supply reconciliation, bridge backing accounting, and Safe multisig plan and check tooling.
- HTTP API with API keys and wallet sign-in: public, operator and admin routes under `/api/v1`
  and `/v1`.
- Public dashboard at `/app/` and admin dashboard at `/app/admin.html`.
- Daily job with a lock, `run_log` rows, and bridge and Safe guard steps.
- Backup script, systemd unit, timer and cron entry.
- Dockerfile, compose file, and CI with Node and Foundry jobs.
- Deploy preflight, testnet runbook, and a manual testnet deploy workflow.

### Known limits

- No contract is deployed, no mint has been sent, and no RPC has been read on a live chain.
- The Solana sender is not built.
- There is no bridge, tax hook, or Postgres support yet.
- The 30-day testnet run has not started.

[0.1.0-alpha]: https://github.com/LorenzoBanks2025/jailcoin/releases/tag/v0.1.0-alpha
