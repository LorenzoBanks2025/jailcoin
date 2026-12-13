# The treasury multisig

Today the treasury is one key in an env file. That key mints every block and holds every coin that
has not been awarded. One stolen laptop would end the project.

The design document (§9.3) asks for a Safe multisig. This page says how to move to it, and how to
check that the move worked.

## The target

| Chain | Safe owners | Threshold |
|---|---|---|
| Polygon | 3 separate signers, at least 2 on hardware wallets | 2 of 3 |
| Base | the same 3 signers | 2 of 3 |

The same owners on both chains is simpler to run. Do not put a signer key on the server. The server
keeps the minter key for the daily block; the Safe holds the admin, pauser and minter roles for the
treasury.

## The handover

`node ops/safe.mjs plan` prints every call, in order, with calldata. It needs `SAFE_OWNERS`,
`SAFE_THRESHOLD`, `ADMIN_ADDRESS` and `DAILY_MINT_CAP`.

```bash
SAFE_OWNERS=0xaaa…,0xbbb…,0xccc… SAFE_THRESHOLD=2 ADMIN_ADDRESS=0xdeployer… \
  node ops/safe.mjs plan
```

The order matters:

1. `grantRole(MINTER_ROLE, safe)` — the Safe can mint.
2. `grantRole(PAUSER_ROLE, safe)` — the Safe can pause.
3. `setDailyMintCap(cap)` — lower the cap after genesis, while the deployer still holds admin.
4. `renounceRole(MINTER_ROLE, deployer)` — the deployer stops minting.
5. `renounceRole(PAUSER_ROLE, deployer)` — the deployer stops pausing.
6. `revokeRole(DEFAULT_ADMIN_ROLE, deployer)` — last. After this, no role can be granted again by
   the deployer.

Do not run step 6 until steps 1 to 5 have a confirmed receipt. If step 6 is first, the token has no
admin and the cap can never change.

The plan refuses a threshold below 2, a threshold larger than the owner list, and duplicate owners,
because a Safe makes those same checks and it is cheaper to fail here.

## The check

`node ops/safe.mjs check` reads each chain and answers three questions:

| Question | How | Fail means |
|---|---|---|
| Is the treasury a contract? | `eth_getCode` | it is a plain wallet |
| Is it a 2-of-N Safe? | `getThreshold()`, `getOwners()` | threshold is 1, or the contract is not a Safe |
| Can it mint? | `hasRole(MINTER_ROLE, treasury)` on the token | the daily block cannot be sent |

Exit 0 means every checked chain passed. Exit 2 means a check failed. Exit 1 means nothing could be
checked — a missing RPC is `unchecked`, never a pass. Run it in the daily job and in CI.

Solana is reported as `unchecked` on purpose: a Safe is an EVM contract. A Solana multisig (Squads
or a program with several signers) has to be checked by hand.

## What is tested

`node ops/test-safe.mjs` runs the plan and the check against a mock JSON-RPC: a 2-of-3 Safe with the
role passes, a 1-of-3 fails, a plain wallet fails, a Safe without the role fails, a dead RPC is
`unchecked` and never a pass, and a bad threshold is refused. 27 checks.

## What is not tested

No Safe exists here. No chain was read. The selectors are the standard Safe ones
(`getThreshold()` `0xe75235b8`, `getOwners()` `0xa0e67e2b`) and the token call is
`hasRole(bytes32,address)` `0x91d14854`, but no live contract has answered them.

## Order of work

1. Deploy the token from a throwaway key on Amoy and Base Sepolia.
2. Create the Safe on the same networks with the same owners and a 2-of-3 threshold.
3. Run `check` — it should fail, because the Safe does not hold the role yet.
4. Run the six calls from `plan`.
5. Run `check` again — it should pass.
6. Only then repeat on mainnet, and move the treasury coins to the Safe.
