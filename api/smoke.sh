#!/usr/bin/env bash
# End-to-end check of the API against a copy of the ledger.
#   bash api/smoke.sh
set -u

export PORT=${PORT:-3100}
pkill -f "node api/server.mjs" 2>/dev/null; sleep 0.3   # never talk to a stale server
DB=/tmp/jailcoin-api-test-$$.db
rm -f "$DB" "$DB-wal" "$DB-shm"

# Use the real ledger when it has blocks. Otherwise build a throwaway one, so this
# script also runs on a fresh clone and in CI, where data/ is not committed.
blocks() { node -e 'const {DatabaseSync}=require("node:sqlite");try{const d=new DatabaseSync(process.argv[1]);console.log(d.prepare("select count(*) c from crawl").get().c)}catch{console.log(0)}' "$1" 2>/dev/null || echo 0; }
SRC=data/ledger.db
if [ "$(blocks "$SRC")" = "0" ]; then
  SRC=$(node api/fixture.mjs) || { echo "could not build a fixture ledger"; exit 1; }
  echo "no seeded ledger: using a fixture at $SRC"
fi
cp "$SRC" "$DB"
export LEDGER_DB="$DB"

SUFFIX=$(date +%s)
ADMIN=$(node api/cli.mjs create-key --name "smoke-admin-$SUFFIX" --role admin | grep -o 'jc_[a-z0-9]*_[A-Za-z0-9_-]*' | head -1)
OP=$(node api/cli.mjs create-key --name "smoke-op-$SUFFIX" --role operator | grep -o 'jc_[a-z0-9]*_[A-Za-z0-9_-]*' | head -1)
READER=$(node api/cli.mjs create-key --name "smoke-reader-$SUFFIX" --role reader | grep -o 'jc_[a-z0-9]*_[A-Za-z0-9_-]*' | head -1)
if [ -z "$ADMIN" ] || [ -z "$OP" ]; then echo "could not create keys"; exit 1; fi

# GITHUB_TOKEN is cleared so the deploy tests are deterministic: no job may be dispatched here.
GITHUB_TOKEN= node api/server.mjs >/tmp/api-server.log 2>&1 &
SRV=$!
trap 'kill $SRV 2>/dev/null' EXIT
for i in $(seq 1 30); do curl -sf "http://127.0.0.1:$PORT/health" >/dev/null && break; sleep 0.2; done
if ! curl -sf "http://127.0.0.1:$PORT/health" >/dev/null; then echo "server did not start"; cat /tmp/api-server.log; exit 1; fi

PASS=0; FAIL=0
BODY=/tmp/api-body.json
req() { local m=$1; shift; curl -s -o "$BODY" -w '%{http_code}' -X "$m" "http://127.0.0.1:$PORT$1" "${@:2}"; }
t() {
  local label=$1 want=$2; shift 2
  local got; got=$(req "$@")
  if [ "$got" = "$want" ]; then printf 'PASS  %-3s %s\n' "$got" "$label"; PASS=$((PASS+1))
  else printf 'FAIL  want %s got %s  %s\n' "$want" "$got" "$label"; head -c 300 "$BODY"; echo; FAIL=$((FAIL+1)); fi
}
eq() { local label=$1 a=$2 b=$3; if [ "$a" = "$b" ]; then printf 'PASS  %-3s %s\n' "=" "$label"; PASS=$((PASS+1)); else printf 'FAIL  %s: %s vs %s\n' "$label" "$a" "$b"; FAIL=$((FAIL+1)); fi; }
supply() { curl -s "http://127.0.0.1:$PORT/v1/stats" | python3 -c "import json,sys;print(json.load(sys.stdin)['supply']['polygon'])"; }

A=(-H "authorization: Bearer $ADMIN")
O=(-H "authorization: Bearer $OP")
R=(-H "authorization: Bearer $READER")
J=(-H "content-type: application/json")
WALLET=0x1111111111111111111111111111111111111111

echo "--- public ---"
t "health"                 200 GET /health
t "index page"             200 GET /
t "stats"                  200 GET /v1/stats
t "blocks"                 200 GET /v1/blocks
t "anchor by label"        200 GET /v1/blocks/2026-12-13/anchor
t "anchor missing"         404 GET /v1/blocks/nope/anchor
SUPPLY0=$(supply)

echo "--- auth ---"
t "award without key"      401 POST /v1/awards "${J[@]}" -d '{"wallet":"'"$WALLET"'","chain":"polygon","amount":1,"reason":"no key"}'
t "award with junk key"    401 POST /v1/awards "${J[@]}" -H "authorization: Bearer jc_aaaaaa_notarealsecret" -d '{}'
t "reader cannot award"    403 POST /v1/awards "${R[@]}" "${J[@]}" -d '{"wallet":"'"$WALLET"'","chain":"polygon","amount":1,"reason":"reader try"}'
t "reader can read"        200 GET /v1/awards "${R[@]}"

echo "--- awards ---"
t "award 3 coins"          201 POST /v1/awards "${O[@]}" "${J[@]}" -H "idempotency-key: smoke-award-1-$SUFFIX" -d '{"wallet":"'"$WALLET"'","chain":"polygon","amount":3,"reason":"beat level 4","game":"cellblock"}'
cp "$BODY" /tmp/award1.json
t "same idempotency key"   200 POST /v1/awards "${O[@]}" "${J[@]}" -H "idempotency-key: smoke-award-1-$SUFFIX" -d '{"wallet":"'"$WALLET"'","chain":"polygon","amount":3,"reason":"beat level 4","game":"cellblock"}'
t "missing idempotency"    400 POST /v1/awards "${O[@]}" "${J[@]}" -d '{"wallet":"'"$WALLET"'","chain":"polygon","amount":1,"reason":"no idem header"}'
t "bad evm wallet"         400 POST /v1/awards "${O[@]}" "${J[@]}" -H "idempotency-key: smoke-bad-$SUFFIX" -d '{"wallet":"0xnope","chain":"polygon","amount":1,"reason":"bad wallet"}'
t "solana wallet on evm"   400 POST /v1/awards "${O[@]}" "${J[@]}" -H "idempotency-key: smoke-bad2-$SUFFIX" -d '{"wallet":"7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU","chain":"polygon","amount":1,"reason":"wrong chain"}'
t "amount too big"         400 POST /v1/awards "${O[@]}" "${J[@]}" -H "idempotency-key: smoke-big-$SUFFIX" -d '{"wallet":"'"$WALLET"'","chain":"polygon","amount":5000,"reason":"too many"}'
t "solana award ok"        201 POST /v1/awards "${O[@]}" "${J[@]}" -H "idempotency-key: smoke-sol-$SUFFIX" -d '{"wallet":"7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU","chain":"solana","amount":2,"reason":"daily quest"}'
t "over treasury"          409 POST /v1/awards "${O[@]}" "${J[@]}" -H "idempotency-key: smoke-over-$SUFFIX" -d '{"wallet":"'"$WALLET"'","chain":"polygon","amount":400,"reason":"empty the pool"}'
t "wallet history"         200 GET "/v1/wallet/$WALLET" "${R[@]}"
t "award filter"           200 GET "/v1/awards?chain=solana" "${R[@]}"
eq "awards did not change supply" "$SUPPLY0" "$(supply)"

echo "--- caps ---"
W2=0x2222222222222222222222222222222222222222
W3=0x3333333333333333333333333333333333333333
W4=0x4444444444444444444444444444444444444444
t "set caps 5/12"         200 POST /v1/admin/caps "${A[@]}" "${J[@]}" -d '{"wallet_daily":5,"key_daily":12}'
t "bad cap"               400 POST /v1/admin/caps "${A[@]}" "${J[@]}" -d '{"wallet_daily":-1}'
t "empty caps"            400 POST /v1/admin/caps "${A[@]}" "${J[@]}" -d '{}'
t "award 5 to w2"         201 POST /v1/awards "${O[@]}" "${J[@]}" -H "idempotency-key: smoke-cap-1-$SUFFIX" -d '{"wallet":"'"$W2"'","chain":"polygon","amount":5,"reason":"cap test"}'
t "wallet cap hit"        409 POST /v1/awards "${O[@]}" "${J[@]}" -H "idempotency-key: smoke-cap-2-$SUFFIX" -d '{"wallet":"'"$W2"'","chain":"polygon","amount":1,"reason":"over wallet cap"}'
t "award 2 to w3"         201 POST /v1/awards "${O[@]}" "${J[@]}" -H "idempotency-key: smoke-cap-3-$SUFFIX" -d '{"wallet":"'"$W3"'","chain":"polygon","amount":2,"reason":"cap test"}'
t "key cap hit"           409 POST /v1/awards "${O[@]}" "${J[@]}" -H "idempotency-key: smoke-cap-4-$SUFFIX" -d '{"wallet":"'"$W4"'","chain":"polygon","amount":1,"reason":"over key cap"}'
t "caps reset 10/40"      200 POST /v1/admin/caps "${A[@]}" "${J[@]}" -d '{"wallet_daily":10,"key_daily":40}'

echo "--- reads ---"
t "award by id"            200 GET /v1/awards/1 "${R[@]}"
t "award id missing"       404 GET /v1/awards/999999 "${R[@]}"
t "awards page 1"          200 GET "/v1/awards?limit=2" "${R[@]}"
eq "page size is 2" "$(python3 -c "import json;print(len(json.load(open('/tmp/api-body.json'))['awards']))")" "2"
NEXT=$(python3 -c "import json;print(json.load(open('/tmp/api-body.json')).get('next_before_id') or '')")
t "awards page 2"          200 GET "/v1/awards?limit=2&before_id=$NEXT" "${R[@]}"
t "stats page"             200 GET /stats
eq "stats page title" "$(grep -q JailCoin /tmp/api-body.json && echo yes || echo no)" "yes"
t "v1 health"              200 GET /v1/health

echo "--- treasury ---"
t "public treasury"        200 GET /v1/treasury
TOTAL_MINTED=$(python3 -c "import json;print(json.load(open('/tmp/api-body.json'))['total_minted'])")
TOTAL_AWARDED=$(python3 -c "import json;print(json.load(open('/tmp/api-body.json'))['total_awarded'])")
eq "treasury total_minted = supply" "$SUPPLY0" "$TOTAL_MINTED"
eq "three chains reported" "$(python3 -c "import json;print(','.join(sorted(c['chain'] for c in json.load(open('/tmp/api-body.json'))['chains'])))")" "base,polygon,solana"
eq "awards are counted as given away" "$(python3 -c "import json;print('yes' if json.load(open('/tmp/api-body.json'))['total_awarded'] >= 1 else 'no')")" "yes"
t "award on the dropped ethereum chain" 400 POST /v1/awards "${O[@]}" "${J[@]}" -H "idempotency-key: smoke-chain-$SUFFIX" -d '{"wallet":"'"$WALLET"'","chain":"ethereum","amount":1,"reason":"wrong chain"}'

echo "--- admin ---"
t "operator sees batches"  403 GET /v1/batches "${O[@]}"
t "admin sees batches"     200 GET /v1/batches "${A[@]}"
t "treasury read"          200 GET /v1/stats
t "admin treasury no key"  401 GET /v1/admin/treasury
t "admin treasury as reader" 403 GET /v1/admin/treasury "${R[@]}"
t "admin treasury"         200 GET /v1/admin/treasury "${A[@]}"
eq "admin treasury has queued_mints" "$(python3 -c "import json;print('yes' if 'queued_mints' in json.load(open('/tmp/api-body.json')) else 'no')")" "yes"
t "treasury tx no key"     401 GET /v1/admin/treasury/transactions
t "treasury tx"            200 GET /v1/admin/treasury/transactions "${A[@]}"
eq "treasury tx lists awards" "$(python3 -c "import json;print('yes' if len(json.load(open('/tmp/api-body.json'))['transactions']) >= 1 else 'no')")" "yes"
t "treasury tx page size 1" 200 GET "/v1/admin/treasury/transactions?limit=1" "${A[@]}"
eq "treasury tx page is 1" "$(python3 -c "import json;print(len(json.load(open('/tmp/api-body.json'))['transactions']))")" "1"
t "create key"             201 POST /v1/admin/keys "${A[@]}" "${J[@]}" -d '{"name":"smoke-made-'"$SUFFIX"'","role":"operator"}'
OPID=$(NAME="smoke-op-$SUFFIX" node -e "const{DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.env.LEDGER_DB);console.log(d.prepare('select id from api_key where name=?').get(process.env.NAME).id)")
NAME="smoke-made-$SUFFIX"
KID=$(NAME="$NAME" node -e "const{DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.env.LEDGER_DB);console.log(d.prepare('select id from api_key where name=?').get(process.env.NAME).id)")
t "revoke key $KID"          200 POST "/v1/admin/keys/$KID/revoke" "${A[@]}" "${J[@]}" -d '{}'

t "pause"                  200 POST /v1/admin/pause "${A[@]}" "${J[@]}" -d '{}'
t "award while paused"     409 POST /v1/awards "${O[@]}" "${J[@]}" -H "idempotency-key: smoke-paused-$SUFFIX" -d '{"wallet":"'"$WALLET"'","chain":"polygon","amount":1,"reason":"paused test"}'
t "resume"                 200 POST /v1/admin/resume "${A[@]}" "${J[@]}" -d '{}'
t "audit"                  200 GET /v1/admin/audit "${A[@]}"
t "unknown route"          404 GET /v1/nothing

# last: a revoked key must stop working
t "revoke operator"        200 POST "/v1/admin/keys/$OPID/revoke" "${A[@]}" "${J[@]}" -d '{}'
t "revoked operator dies"  401 POST /v1/awards "${O[@]}" "${J[@]}" -H "idempotency-key: smoke-dead-$SUFFIX" -d '{"wallet":"'"$WALLET"'","chain":"polygon","amount":1,"reason":"should fail"}'

echo
echo "--- /api/v1 alias and the rest of the public routes ---"
t "alias stats"            200 GET /api/v1/stats
t "alias health"           200 GET /api/v1/health
eq "/api/v1 supply equals /v1 supply" \
  "$(curl -s "http://127.0.0.1:$PORT/api/v1/supply" | python3 -c 'import json,sys;print(json.dumps(json.load(sys.stdin),sort_keys=True))')" \
  "$(curl -s "http://127.0.0.1:$PORT/v1/supply" | python3 -c 'import json,sys;print(json.dumps(json.load(sys.stdin),sort_keys=True))')"
for p in /v1/chains /v1/token /v1/supply /v1/supply/history /v1/treasury/transactions \
         /v1/issuance/batches /v1/issuance/statistics /v1/staking/statistics \
         /v1/liquidity /v1/governance/proposals /v1/bridge/transactions; do
  t "public $p" 200 GET "$p"
done
eq "staking is not live yet" \
  "$(curl -s "http://127.0.0.1:$PORT/v1/staking/statistics" | python3 -c 'import json,sys;print(json.load(sys.stdin)["enabled"])')" "False"
eq "supply total equals stats" \
  "$(curl -s "http://127.0.0.1:$PORT/v1/supply" | python3 -c 'import json,sys;print(json.load(sys.stdin)["canonical_total"])')" "$(supply)"
t "supply history has points" 200 GET /v1/supply/history
eq "history is not empty" \
  "$(python3 -c 'import json;print("yes" if len(json.load(open("/tmp/api-body.json"))["points"])>0 else "no")')" "yes"

echo "--- wallet sign-in ---"
t "challenge"             200 POST /v1/auth/challenge "${J[@]}" -d "{\"wallet\":\"$WALLET\"}"
eq "challenge is a long text" \
  "$(python3 -c 'import json;print("yes" if len(json.load(open("/tmp/api-body.json"))["challenge"])>100 else "no")')" "yes"
t "challenge for a bad wallet" 400 POST /v1/auth/challenge "${J[@]}" -d '{"wallet":"not-an-address"}'
BADSIG=$(python3 -c "print('0x' + '11' * 65)")
t "verify with a bad signature" 401 POST /v1/auth/verify "${J[@]}" \
  -d "{\"wallet\":\"$WALLET\",\"signature\":\"$BADSIG\"}"
t "admin route without auth" 401 GET /v1/admin/status

# a session row is seeded directly, because signing needs a real wallet key
STOKEN="sess_$(python3 -c "print('a'*64)")"
HTOKEN="sess_$(python3 -c "print('b'*64)")"
LEDGER_DB="$DB" node api/test-seed-session.mjs "$WALLET" admin "$STOKEN" >/dev/null
LEDGER_DB="$DB" node api/test-seed-session.mjs "$WALLET" holder "$HTOKEN" >/dev/null
S=(-H "authorization: Bearer $STOKEN")
H=(-H "authorization: Bearer $HTOKEN")
t "admin status with admin session" 200 GET /v1/admin/status "${S[@]}"
t "holder session cannot admin" 403 GET /v1/admin/status "${H[@]}"
t "junk session token"    401 GET /v1/admin/status -H "authorization: Bearer sess_$(python3 -c "print('c'*64)")"
t "admin reconciliation"  200 GET /v1/admin/reconciliation "${S[@]}"
t "admin issuance"        200 GET /v1/admin/issuance "${S[@]}"
t "admin issuance batches" 200 GET /v1/admin/issuance/batches "${S[@]}"
t "admin treasury"        200 GET /v1/admin/treasury "${S[@]}"
t "admin networks"        200 GET /v1/admin/networks "${S[@]}"
t "networks need a key"   401 GET /v1/admin/networks
t "admin jobs list"       200 GET /v1/admin/jobs "${S[@]}"
eq "the job list offers five tasks" \
  "$(curl -s "http://127.0.0.1:$PORT/v1/admin/jobs" "${S[@]}" | python3 -c 'import json,sys;print(len(json.load(sys.stdin)["tasks"]))')" "5"
eq "six networks are reported" \
  "$(curl -s "http://127.0.0.1:$PORT/v1/admin/networks" "${S[@]}" | python3 -c 'import json,sys;print(json.load(sys.stdin)["summary"]["total"])')" "6"
t "unknown job task"      400 POST /v1/admin/jobs "${S[@]}" "${J[@]}" -d '{"task":"nope"}'
t "deploy needs a github token" 409 POST /v1/admin/jobs "${S[@]}" "${J[@]}" \
  -d '{"task":"deploy-testnet","confirm":"deploy"}'
t "mainnet deploy needs a token too" 409 POST /v1/admin/jobs "${S[@]}" "${J[@]}" \
  -d '{"task":"deploy-mainnet","confirm":"deploy-mainnet"}'
t "unknown job id"        404 GET /v1/admin/jobs/job_nope "${S[@]}"
t "cancel unknown job"    404 POST /v1/admin/jobs/job_nope/cancel "${S[@]}" "${J[@]}" -d '{}'
# --- the wallet vault. This run has no WALLET_PASSPHRASE, so generation must refuse. ---
t "wallet list"           200 GET /v1/admin/wallets "${S[@]}"
eq "six wallet roles are still missing" \
  "$(curl -s "http://127.0.0.1:$PORT/v1/admin/wallets" "${S[@]}" | python3 -c 'import json,sys;print(len(json.load(sys.stdin)["missing"]))')" "6"
eq "the wallet list holds no key" \
  "$(curl -s "http://127.0.0.1:$PORT/v1/admin/wallets" "${S[@]}" | grep -c 'privateKey\|mnemonic\|\\"secret\\"')" "0"
t "generate needs the confirm word" 400 POST /v1/admin/wallets/generate "${S[@]}" "${J[@]}" -d '{"confirm":"no"}'
t "generate needs a passphrase" 409 POST /v1/admin/wallets/generate "${S[@]}" "${J[@]}" -d '{"confirm":"generate"}'
t "export needs a vault"  409 GET /v1/admin/wallets/export "${S[@]}"
t "import needs the confirm word" 400 POST /v1/admin/wallets/import "${S[@]}" "${J[@]}" -d '{"vault":"x"}'
t "import needs a passphrase"  409 POST /v1/admin/wallets/import "${S[@]}" "${J[@]}" -d '{"confirm":"import","vault":"x"}'
t "an import is never for a reader" 403 POST /v1/admin/wallets/import "${R[@]}" "${J[@]}" -d '{"confirm":"import","vault":"x"}'
t "wallet balances"       200 GET /v1/admin/wallets/balances "${S[@]}"
t "faucet status"         200 GET /v1/admin/wallets/faucet "${S[@]}"
t "send needs the confirm word" 400 POST /v1/admin/wallets/send "${S[@]}" "${J[@]}" \
  -d '{"from":"deployer","chain":"amoy","to":"0x1111111111111111111111111111111111111111","amount":"1"}'
t "a reader cannot see the wallets" 403 GET /v1/admin/wallets "${R[@]}"

t "proposal"              201 POST /v1/admin/treasury/proposals "${S[@]}" "${J[@]}" \
  -d '{"wallet":"'"$WALLET"'","chain":"polygon","amount":1,"reason":"smoke proposal"}'
t "proposal shows as a treasury transaction" 200 GET /v1/admin/treasury/transactions "${S[@]}"
t "system pause"          200 POST /v1/admin/system/pause "${S[@]}" "${J[@]}" -d '{}'
eq "pause is visible in admin status" \
  "$(curl -s "http://127.0.0.1:$PORT/v1/admin/status" "${S[@]}" | python3 -c 'import json,sys;print(json.load(sys.stdin)["paused"])')" "True"
t "system resume"         200 POST /v1/admin/system/resume "${S[@]}" "${J[@]}" -d '{}'
t "logout"               200 POST /v1/auth/logout "${H[@]}" "${J[@]}" -d '{}'
t "a dead session is refused" 401 GET /v1/admin/status "${H[@]}"
APPCODE=$(curl -sL -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/app")
SLASHCODE=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/app/")
if [ -f web/index.html ]; then
  eq "app serves the dashboard" "$SLASHCODE" "200"
  eq "app redirects /app to /app/" "$APPCODE" "200"
else
  eq "app is 404 without web/" "$SLASHCODE" "404"
fi

# GITHUB_REPO is typed by hand in a dashboard. A wrong value must not become a 404 at dispatch.
eq "GITHUB_REPO is normalised" \
  "$(node -e 'import("./api/jobs.mjs").then(({normalizeRepo})=>console.log([normalizeRepo("github.com"),normalizeRepo("https://github.com/LorenzoBanks2025/jailcoin.git"),normalizeRepo("me/other")].join(" ")))')" \
  "LorenzoBanks2025/jailcoin LorenzoBanks2025/jailcoin me/other"

echo "pass $PASS  fail $FAIL"
echo "award id: $(python3 -c "import json;print(json.load(open('/tmp/award1.json'))['award']['id'])")"
echo "stats:"
curl -s "http://127.0.0.1:$PORT/v1/stats" | python3 -c "import json,sys;d=json.load(sys.stdin);print(' supply',d['supply']);print(' awards',d['awards']);print(' paused',d['paused'])"
[ "$FAIL" -eq 0 ]
