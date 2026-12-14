// One place that answers: which node does this chain read, and with which headers.
//
// Order for a chain:
//   1. RPC_URL_<CHAIN>       your own node, wins over everything
//   2. the old shared name   RPC_URL_POLYGON / RPC_URL_BASE / RPC_URL_SOLANA for the testnets
//   3. the free public node  Solana only. The free Tatum plan gates getBalance, so a Solana
//                            read through Tatum answers 403 and the panel shows no balance
//   4. the Tatum gateway     used when TATUM_API_KEY is set
//   5. nothing               the caller reports the chain as unconfigured
//
// Tatum URLs look like https://base-sepolia.gateway.tatum.io and need the key in an
// x-api-key header. The key goes only to a *.gateway.tatum.io host, never to a node
// you named yourself.

export const NETWORKS = {
  polygon: { env: "POLYGON", tatum: "polygon-mainnet", testnet: false, alias: null },
  amoy: { env: "AMOY", tatum: "polygon-amoy", testnet: true, alias: "POLYGON" },
  base: { env: "BASE", tatum: "base-mainnet", testnet: false, alias: null },
  baseSepolia: { env: "BASE_SEPOLIA", tatum: "base-sepolia", testnet: true, alias: "BASE" },
  solana: {
    env: "SOLANA",
    tatum: "solana-mainnet",
    testnet: false,
    alias: null,
    free: "https://api.mainnet-beta.solana.com",
  },
  solanaDevnet: {
    env: "SOLANA_DEVNET",
    tatum: "solana-devnet",
    testnet: true,
    alias: "SOLANA",
    free: "https://api.devnet.solana.com",
  },
};

export const CHAINS = Object.keys(NETWORKS);

const env = (k) => String(process.env[k] || "").trim();

export const tatumKey = () => env("TATUM_API_KEY");

const network = (chain) => {
  const n = NETWORKS[chain];
  if (!n) throw new Error(`unknown chain: ${chain} (have ${CHAINS.join(", ")})`);
  return n;
};

export const isTatum = (url) => /^https:\/\/[a-z0-9-]+\.gateway\.tatum\.io\/?$/i.test(String(url || ""));

// Returns the URL, or null when this chain has no node.
export function rpcUrl(chain) {
  const n = network(chain);
  const own = env(`RPC_URL_${n.env}`);
  if (own) return own;
  if (n.alias && env(`RPC_URL_${n.alias}`)) return env(`RPC_URL_${n.alias}`);
  // Solana before Tatum: the free plan refuses the account methods, so Tatum would answer
  // "paid plans only" where a public node answers the same question for nothing.
  if (n.free) return n.free;
  if (tatumKey()) return `https://${n.tatum}.gateway.tatum.io`;
  return null;
}

// Where the URL came from: "env", "tatum", or "none". Used in error text and logs.
export function rpcSource(chain) {
  const n = network(chain);
  if (env(`RPC_URL_${n.env}`)) return "env";
  if (n.alias && env(`RPC_URL_${n.alias}`)) return "alias";
  if (n.free) return "public";
  if (tatumKey()) return "tatum";
  return "none";
}

// The env name a person should set to override this chain. For error messages only.
export const rpcEnvName = (chain) => `RPC_URL_${network(chain).env}`;

// Tatum endpoints also accept ?apiKey=, but a query string lands in logs and referrers.
// The header keeps the key out of every URL we print.
export function headers(url) {
  const h = { "content-type": "application/json", accept: "application/json" };
  if (isTatum(url) && tatumKey()) h["x-api-key"] = tatumKey();
  return h;
}

// For viem: createPublicClient({ chain, transport: http(url, httpOptions(url)) }).
export const httpOptions = (url) => ({ fetchOptions: { headers: headers(url) } });

// A free plan allows a few calls per second. A preflight makes four calls per chain,
// so it must pace them, or it reads its own burst as a broken node.
// RPC_MIN_GAP_MS sets the gap; only Tatum hosts are paced.
let tail = Promise.resolve();
const lastCall = new Map();
export function pace(url) {
  if (!isTatum(url)) return Promise.resolve();
  const gap = Math.max(0, Number(env("RPC_MIN_GAP_MS") || 400));
  // The limit belongs to the API key, not to one gateway host: two chains share it.
  const bucket = tatumKey();
  const run = tail.then(async () => {
    const wait = gap - (Date.now() - (lastCall.get(bucket) || 0));
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastCall.set(bucket, Date.now());
  });
  tail = run.catch(() => {});
  return run;
}

export async function jsonRpc(url, method, params = [], timeout = 20_000) {
  if (!url) throw new Error("no RPC URL");
  await pace(url);
  const res = await fetch(url, {
    method: "POST",
    headers: headers(url),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(timeout),
  });
  if (res.status === 429) {
    throw new Error(`rate limited by ${new URL(url).host} (HTTP 429): wait a moment, or raise the plan`);
  }
  if (!res.ok) throw new Error(`RPC HTTP ${res.status} from ${new URL(url).host}`);
  const body = await res.json();
  if (body.error) throw new Error(body.error.message || JSON.stringify(body.error));
  return body.result;
}

// One line for a log or a report. Never contains the key.
export function describe(chain) {
  const url = rpcUrl(chain);
  if (!url) return `${chain}: no node`;
  const host = new URL(url).host;
  return `${chain}: ${host} (${rpcSource(chain)})`;
}
