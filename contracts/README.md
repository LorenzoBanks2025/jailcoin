# Contracts

One small ERC-20 for Polygon and Base, the Solana mint setup, and three small contracts for
staking, governance and holder locks. Ethereum is not supported.

```bash
node contracts/compile.mjs              # writes contracts/build/JailCoin.json
node contracts/deploy.mjs --chain amoy  # testnet first, always
node contracts/deploy.mjs --chain baseSepolia
node contracts/solana-setup.mjs         # dry run; add --send to create the mint
PATH="$HOME/.foundry/bin:$PATH" forge test    # run in contracts/, no network
```

`npm install` runs in `contracts/` (own `package.json`). Dependencies: OpenZeppelin 5.6,
solc 0.8.30, viem 2, `@solana/web3.js` 1.98, `@solana/spl-token` 0.4.

## What the token does

`JailCoin.sol` is 4,235 bytes of runtime code. It is an ERC-20 with one extra function:

```solidity
mintAndAnchor(address to, uint256 amount, bytes32 rosterRoot, bytes32 mintRoot,
              bytes32 prevRoot, uint32 rosterCount)
```

It mints the batch and writes the block fingerprint in the same transaction, then emits
`BlockAnchored`. That is the only way to create coins. There is no owner mint, no transfer tax,
no blacklist, no rebase, and no upgrade proxy.

A holder can burn their own coins with `burn(uint256)`, or let another address burn with
`burnFrom(address, uint256)` and an allowance. Burns go through `_update`, so a paused token
cannot be burned. There is no admin burn and no owner burn.

Two limits sit on the mint:

| Limit | Where | Why |
|---|---|---|
| `dailyMintCap` | on chain, per UTC day | a stolen minter key still cannot print the float in one hour |
| episode rule | in the ledger | the human-facing rule: episode n mints n coins |

`dailyMintCap` resets when `block.timestamp / 1 days` changes. It is a backstop, not the
emission rule. Set it above the real daily intake (about 10 today) and below anything that
would look like a rug. 500 is the default in the deploy script.

## The other contracts

| Contract | File | Runtime | What it does |
|---|---|---|---|
| `JAILStaking` | `JAILStaking.sol` | 5,234 B | Stake JAIL, request unstake, withdraw after the period, reward from a funded pool |
| `JAILGovernance` | `JAILGovernance.sol` | 4,777 B | Proposals, token-weighted votes, quorum, queue, delayed execution |
| `JAILTokenLock` | `JAILTokenLock.sol` | 2,041 B | Holder locks with an id, an unlock date, and a release by the owner only |
| `JailCoin` | `JailCoin.sol` | 4,235 B | The token: mint and anchor, daily cap, pause, burn |

The timelock is **OpenZeppelin's `TimelockController`, used directly**. A wrapper would add
nothing, so there is no `JAILTimelock.sol`. Deploy it with `minDelay` set to your public notice
period and give the governor the proposer role.

### JAILStaking (§10.4)

- `stake(amount)` pulls JAIL and opens a position: owner, amount, start, unlockAt, id.
- `requestUnstake(id)` starts the wait; `withdraw(id)` pays after it. Default wait: 7 days.
- `fundRewards(amount)` fills the reward pool. The pool is `balance - totalPrincipal`, so a payout
  can never touch a staker's principal, and the last coin of the pool is the last coin paid.
- Rewards accrue at `rewardRate` per second through `rewardPerToken()`, scaled by 1e18. The reward
  is fixed when `withdraw` runs, and capped by the pool. If the pool runs dry, the staker is paid
  what is left and a `RewardPaidShort` event records the shortfall.
- Staking never mints. There is no path from staking to new supply.

### JAILGovernance (§10.5)

- `propose(descriptionHash, target, value, data)` needs `proposalThreshold` tokens.
- `vote(id, support)` is one vote per address, weight = the balance at the proposal snapshot.
  When the token implements ERC-20 Votes (`getPastVotes`), the snapshot is exact. With a plain
  ERC-20 the weight is read at vote time. `JailCoin` is a plain ERC-20, so this fallback applies
  today: move the token to `ERC20Votes` before governance controls anything of value.
- `state(id)` is Active, Defeated, Succeeded, Queued or Executed. Quorum is `quorumBps` of supply.
- `queue(id)` sets `eta`; `execute(id)` runs the call after `executionDelay`. A failed call reverts.
- Governance may change configurable parameters. It cannot change the issuance formula, the supply
  accounting, past records, or the cross-chain backing rules. Those are code, not settings.

### JAILTokenLock (§10.6)

- `lock(amount, unlockAt)` pulls the coins and returns an id.
- `release(id)` is owner-only and works only after `unlockAt`. A lock is not transferable, and there
  is no admin release.

## Roles

| Role | Holder | Can |
|---|---|---|
| `DEFAULT_ADMIN_ROLE` | 3-of-5 multisig, **after** deploy | set the cap, grant roles |
| `MINTER_ROLE` | the batcher hot wallet | mint and anchor |
| `PAUSER_ROLE` | you, and the guardian | pause everything |

The API never holds `MINTER_ROLE`. Only the batcher does, and the batcher is not reachable over
HTTP. Move `DEFAULT_ADMIN_ROLE` to the multisig right after the deploy, then let the deployer
key go dormant.

## Environment

Never write these into a file in the repo.

| Name | Used by | Meaning |
|---|---|---|
| `RPC_URL` | deploy | HTTPS endpoint for the chosen chain |
| `DEPLOYER_KEY` | deploy | key that pays the gas |
| `NAME`, `SYMBOL` | deploy | defaults `JailCoin` / `JAIL` |
| `DAILY_MINT_CAP` | deploy | whole coins per day, default 500 |
| `ADMIN_ADDRESS` | deploy | keeps `DEFAULT_ADMIN_ROLE` |
| `MINTER_ADDRESS` | deploy | gets `MINTER_ROLE` |
| `PAUSER_ADDRESS` | deploy | gets `PAUSER_ROLE` |
| `SOLANA_RPC` | solana-setup | default devnet |
| `SOLANA_AUTHORITY_SECRET` | solana-setup | JSON array from `solana-keygen` |
| `SOLANA_DECIMALS` | solana-setup | default 9 |

## Chains

| `--chain` | id | Notes |
|---|---|---|
| `amoy` | 80002 | Polygon testnet. Start here; a deploy costs cents. |
| `baseSepolia` | 84532 | Base testnet. |
| `polygon` | 137 | Canonical chain. |
| `base` | 8453 | Secondary representation. |

A testnet deploy still writes its env name after the chain: `TOKEN_ADDRESS_POLYGON` or
`TOKEN_ADDRESS_BASE`, with the RPC pointed at the testnet.

## Decimals and the ledger

The ledger counts whole coins. The token has 18 decimals on EVM and 9 on Solana. The batcher
multiplies: `amount * 10n ** 18n`. This must be done in **one** place. Getting it wrong mints a
billion times too much and cannot be undone. The deploy and the compile do not touch it; the
batcher does, and its tests must cover it.

## What is tested

Five suites run under Foundry with no extra install. They need no forge-std: each one declares the
cheatcodes it uses. **52 tests, all passing.**

| Suite | Tests | Covers |
|---|---|---|
| `JailCoin.t.sol` | 14 | mint role, cap, pause, burn, cap reset, anchor event |
| `Staking.t.sol` | 11 | stake records, principal returns, early withdraw reverts, reward from the pool, pool cap, pause |
| `Governance.t.sol` | 14 | threshold, snapshot, one vote each, closed vote, quorum, queue, delay, execute, double execute |
| `TokenLock.t.sol` | 7 | lock record, pulled coins, early release, outsider, exact return, double release |
| `Timelock.t.sol` | 6 | early execute reverts, execute after delay, minimum delay, roles, replay |

Contract tests that matter most:

- only `MINTER_ROLE` can mint; a zero amount and the zero address revert
- a mint above `dailyMintCap` reverts `CapExceeded`, and the cap resets on the next UTC day
- pause blocks mint, transfer and burn; unpause restores them; only the pauser can pause
- a holder can burn, `totalSupply` drops, and a stranger cannot burn another wallet
- a reward can never be paid out of principal, even when the rate promises more than the pool holds
- a vote after the end reverts, a second vote reverts, and a below-quorum proposal is defeated
- a timelocked action cannot run before its delay and runs after it

## What is not tested

- No deploy has run. There is no funded key and no RPC in this environment. `--send` was never
  passed.
- The contract compiles with solc 0.8.30, zero warnings, 4,235 bytes runtime against the 24,576
  limit. Selector for `mintAndAnchor` matches `0x7785efc3`, calldata is 196 bytes.
- No gas report on a real chain, and no test of the batcher's 18-decimal scaling.
- No audit. For a token that will hold real money, a 4-5 KB contract is still cheap to review
  properly. Staking and governance hold funds and have had no audit.
- **No transaction tax (§10.2).** A tax needs a transfer hook that runs on every transfer by every
  holder. That changes the token for wallets, exchanges and DEX pools. The document sets the tax to
  0 % today; adding the hook later is a new token, not a setting.
- **No bridge (§7.5).** A bridge needs a provider, an audit and a large amount of real money at
  risk. The batcher mints the same coins on each chain instead. See `docs/CHAIN.md` §8.
- **No fuzz or invariant tests.** The suites are example-based.
- Solana has **no on-chain cap**. A bare SPL mint lets the authority mint without limit. Either
  accept that and keep the authority offline, or write a small program with a PDA authority that
  enforces the cap. The ledger cap alone is not a limit on the chain.
