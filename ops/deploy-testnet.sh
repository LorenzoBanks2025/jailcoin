#!/usr/bin/env bash
# Deploy JailCoin to the two EVM testnets, in order: Amoy, then Base Sepolia.
#
#   bash ops/deploy-testnet.sh              # check only, prints the commands, needs no keys
#   bash ops/deploy-testnet.sh --send       # compile, preflight, then really deploy
#
# Keys and RPCs come from the environment (project secrets), never from a file.
# Nothing prints a private key. A failed preflight stops the whole run.
set -u

SEND=0
for a in "$@"; do [ "$a" = "--send" ] && SEND=1; done

CHAIN_ARGS=()
[ "$SEND" = "0" ] && CHAIN_ARGS+=(--dry-run)

run() { echo "+ $*"; "$@"; }

step() { printf '\n=== %s ===\n' "$1"; }

fails=0

for pair in "amoy:AMOY" "baseSepolia:BASE_SEPOLIA"; do
  chain=${pair%%:*}
  envname=${pair##*:}
  step "preflight $chain"
  if ! node ops/preflight.mjs --chain "$chain"; then
    echo "preflight failed for $chain — stopping. Nothing was deployed."
    fails=$((fails + 1))
    break
  fi
done

if [ "$fails" -gt 0 ]; then
  echo
  echo "Run the checks above first: node ops/keys.mjs check"
  exit 2
fi

step "compile"
run node contracts/compile.mjs || { echo "compile failed"; exit 1; }

for pair in "amoy:AMOY" "baseSepolia:BASE_SEPOLIA"; do
  chain=${pair%%:*}
  envname=${pair##*:}
  step "deploy $chain"
  rpc_var="RPC_URL_${envname}"
  rpc=${!rpc_var:-}
  if [ -z "$rpc" ] && [ -z "${TATUM_API_KEY:-}" ]; then
    echo "no node: set $rpc_var or TATUM_API_KEY in Settings -> Project settings -> Secrets."
    fails=$((fails + 1))
    continue
  fi
  node_label=$([ -n "$rpc" ] && echo "$rpc_var" || echo "TATUM_API_KEY")
  if [ "$SEND" = "0" ]; then
    echo "node $node_label · DEPLOYER_KEY: $([ -n "${DEPLOYER_KEY:-}" ] && echo set || echo missing)"
    echo "+ node contracts/deploy.mjs --chain $chain"
    continue
  fi
  if [ -n "$rpc" ]; then
    RPC_URL="$rpc" node contracts/deploy.mjs --chain "$chain"
  else
    # no override: let deploy.mjs pick the Tatum gateway for this chain
    env -u RPC_URL node contracts/deploy.mjs --chain "$chain"
  fi || { echo "deploy failed on $chain"; fails=$((fails + 1)); }
done

if [ "$SEND" = "0" ]; then
  cat <<'EOF'

This was a check only. To deploy:
  bash ops/deploy-testnet.sh --send

After each deploy, save the printed address as a secret:
  Amoy          TOKEN_ADDRESS_POLYGON
  Base Sepolia  TOKEN_ADDRESS_BASE
Then run: node ops/safe.mjs plan

Mainnet is a separate script on purpose: bash ops/deploy-mainnet.sh
EOF
  exit 0
fi

cat <<'EOF'

Next
  1. Save the two contract addresses as TOKEN_ADDRESS_POLYGON and TOKEN_ADDRESS_BASE.
  2. node ops/safe.mjs check             # should still fail: the Safe has no role yet
  3. node ops/safe.mjs plan              # the six handover calls
  4. node engine/daily.mjs --dry-run --no-send
EOF
exit "$fails"
