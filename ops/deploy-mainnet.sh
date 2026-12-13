#!/usr/bin/env bash
# Deploy JailCoin to mainnet: Polygon first, then Base.
#
#   bash ops/deploy-mainnet.sh                       # check only: preflight, print the plan
#   bash ops/deploy-mainnet.sh --chain polygon       # check one chain
#   CONFIRM_MAINNET=deploy bash ops/deploy-mainnet.sh --send   # really deploy
#
# Mainnet costs real money and cannot be undone. The run refuses to send unless
#   CONFIRM_MAINNET=deploy, a treasury address and SAFE_OWNERS are set, and
#   preflight passes on every chain it will touch.
#
# Keys and RPCs come from the environment (project secrets). Nothing prints a key.
# An RPC URL is optional: with TATUM_API_KEY set, the gateway answers for the chain.
set -u

SEND=0
ONLY=""
while [ $# -gt 0 ]; do
  case "$1" in
    --send) SEND=1 ;;
    --chain) ONLY="${2:-}"; shift ;;
    --chain=*) ONLY="${1#*=}" ;;
    -h|--help)
      sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "unknown argument: $1"
      exit 1
      ;;
  esac
  shift
done

case "$ONLY" in
  ""|both) CHAINS=("polygon:POLYGON" "base:BASE") ;;
  polygon) CHAINS=("polygon:POLYGON") ;;
  base) CHAINS=("base:BASE") ;;
  *)
    echo "usage: bash ops/deploy-mainnet.sh [--chain polygon|base] [--send]"
    exit 1
    ;;
esac

step() { printf '\n=== %s ===\n' "$1"; }
said() { [ -n "${!1:-}" ] && echo "set" || echo "missing"; }

fails=0

step "mainnet guard"
if [ "$SEND" = "1" ] && [ "${CONFIRM_MAINNET:-}" != "deploy" ]; then
  echo "refusing to send on mainnet: set CONFIRM_MAINNET=deploy to say you mean it."
  echo "This deploys a token that cannot be deleted. Run without --send first."
  exit 2
fi
if [ -z "${SAFE_OWNERS:-}" ]; then
  echo "SAFE_OWNERS is not set. The treasury must be a 2-of-3 Safe before the mint starts."
  fails=$((fails + 1))
fi
for pair in "${CHAINS[@]}"; do
  envname=${pair##*:}
  treasury_var="TREASURY_ADDRESS_${envname}"
  if [ -z "${!treasury_var:-}" ]; then
    echo "$treasury_var is not set. Every minted coin goes there; it must exist first."
    fails=$((fails + 1))
  fi
done
if [ "$fails" -gt 0 ]; then
  echo
  echo "Nothing was deployed. node ops/keys.mjs plan lists what to create."
  exit 2
fi
echo "deployer key  DEPLOYER_KEY: $(said DEPLOYER_KEY)"
echo "rpc           TATUM_API_KEY: $(said TATUM_API_KEY)"
echo "safe owners   ${SAFE_OWNERS%%,*}… (threshold ${SAFE_THRESHOLD:-2})"

for pair in "${CHAINS[@]}"; do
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
  echo "Fix the checks above, then run this script again."
  exit 2
fi

step "compile"
node contracts/compile.mjs || { echo "compile failed"; exit 1; }

# The batcher and the deploy both read RPC_URL for the chain they work on. Use the
# chain's own variable when it exists; otherwise unset it and let TATUM_API_KEY answer,
# so a leftover testnet RPC_URL cannot send this run to the wrong network.
deploy() {
  local chain=$1 envname=$2
  local var="RPC_URL_${envname}"
  local rpc="${!var:-}"
  if [ -n "$rpc" ]; then
    RPC_URL="$rpc" node contracts/deploy.mjs --chain "$chain"
  else
    env -u RPC_URL node contracts/deploy.mjs --chain "$chain"
  fi
}

for pair in "${CHAINS[@]}"; do
  chain=${pair%%:*}
  envname=${pair##*:}
  step "deploy $chain"
  if [ "$SEND" = "0" ]; then
    echo "node for $chain   RPC_URL_${envname}: $(said "RPC_URL_${envname}") · TATUM_API_KEY: $(said TATUM_API_KEY)"
    echo "+ node contracts/deploy.mjs --chain $chain"
    continue
  fi
  if ! deploy "$chain" "$envname"; then
    echo "deploy failed on $chain. The script stops before the next chain."
    fails=$((fails + 1))
    break
  fi
done

if [ "$SEND" = "0" ]; then
  cat <<'EOF'

This was a check only. Nothing was signed. To deploy:
  CONFIRM_MAINNET=deploy bash ops/deploy-mainnet.sh --send

Before that
  node ops/keys.mjs check              # keys and the two treasuries
  node ops/preflight.mjs --chain polygon
  node ops/preflight.mjs --chain base
EOF
  exit 0
fi

cat <<'EOF'

Mainnet next steps, in this order
  1. Verify the source on Polygonscan and Basescan (name, symbol, cap, admin).
     Save the addresses: TOKEN_ADDRESS_POLYGON, TOKEN_ADDRESS_BASE.
  2. node ops/safe.mjs check            # should fail: the Safe has no role yet
  3. node ops/safe.mjs plan             # the handover calls, one by one
  4. Revoke DEFAULT_ADMIN_ROLE from the deployer last, then let the deployer key go.
  5. Do not give MINTER_ROLE to the API. The batcher holds it, nothing else.
EOF
if [ "$fails" -gt 0 ]; then
  echo
  echo "One chain did not deploy. See the output above before you retry."
  exit 1
fi
exit 0
