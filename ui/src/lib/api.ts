import type {
  BalancesResponse,
  FaucetResponse,
  FaucetStatus,
  SendResponse,
  Session,
  WalletsResponse,
  WalletRow,
  WalletExport,
} from "./types";

const TOKEN_KEY = "jailcoin.session";

// Same origin in production: the API serves this build at /app/. Two other cases need a second
// origin: the Vite dev server, and a static host such as Vercel, where the API is on Render.
const buildEnv = (import.meta as unknown as { env?: Record<string, string> }).env || {};

export const API_BASE: string = (() => {
  const explicit = (window as unknown as { JAILCOIN_API?: string }).JAILCOIN_API;
  if (explicit) return explicit.replace(/\/+$/, "");
  const built = buildEnv.VITE_API_BASE;
  if (built) return built.replace(/\/+$/, "");
  return location.port === "5173" ? "http://localhost:3000" : "";
})();

export class ApiError extends Error {
  status: number;
  code: string;

  constructor(message: string, status: number, code = "") {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

function isSession(value: unknown): value is Session {
  const v = value as Session | null;
  return !!v && typeof v.token === "string" && typeof v.wallet === "string" && typeof v.role === "string";
}

export function readSession(): Session | null {
  try {
    const raw = sessionStorage.getItem(TOKEN_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isSession(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function writeSession(session: Session): void {
  sessionStorage.setItem(TOKEN_KEY, JSON.stringify(session));
}

export function clearSession(): void {
  sessionStorage.removeItem(TOKEN_KEY);
}

interface RequestOptions {
  method?: "GET" | "POST";
  body?: unknown;
  auth?: boolean;
}

export async function api<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = {};
  const token = readSession()?.token;
  if (token && opts.auth !== false) headers.authorization = `Bearer ${token}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";

  let res: Response;
  try {
    res = await fetch(API_BASE + path, {
      method: opts.method ?? "GET",
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
  } catch {
    throw new ApiError("The API did not answer. Check your connection, then try again.", 0, "offline");
  }

  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }

  if (!res.ok) {
    const shape = body as { error?: { message?: string; code?: string } } | null;
    const message = shape?.error?.message || `Request failed (HTTP ${res.status}).`;
    throw new ApiError(message, res.status, shape?.error?.code ?? "");
  }
  return body as T;
}

// A message for a failed call, in plain words. Keys: 0 (offline), 401, 403, 500s.
export function explain(error: unknown): string {
  if (!(error instanceof ApiError)) {
    return error instanceof Error ? error.message : "Something went wrong.";
  }
  if (error.status === 0) return error.message;
  if (error.status === 401) return "Not signed in, or the session expired.";
  if (error.status === 403) return "This wallet is not an admin. Add it to ADMIN_WALLETS on the server.";
  if (/SQLITE_|readonly|unable to open database/i.test(error.message)) {
    return "The server cannot write its database. Give the service a disk: Starter plan, disk at /app/data, LEDGER_DB=/app/data/ledger.db.";
  }
  if (error.status === 429) return "Slow down. The API is rate limiting this wallet.";
  return `${error.message} (HTTP ${error.status})`;
}

// --- wallets ----------------------------------------------------------------
// The mnemonic and the private keys never leave the server. These calls read the public
// addresses, create the vault once, and hand back the encrypted file for a backup.

export function getWallets(): Promise<WalletsResponse> {
  return api<WalletsResponse>("/api/v1/admin/wallets");
}

export function generateWallets(confirm: string): Promise<{ ok: boolean; wallets: WalletRow[] }> {
  return api<{ ok: boolean; wallets: WalletRow[] }>("/api/v1/admin/wallets/generate", {
    method: "POST",
    body: { confirm },
  });
}

// Put an exported file back. The server checks it against its own passphrase, so a wrong file
// cannot leave a vault the panel lists but never opens.
export function importWallets(vault: string): Promise<{ ok: boolean; wallets: WalletRow[] }> {
  return api<{ ok: boolean; wallets: WalletRow[] }>("/api/v1/admin/wallets/import", {
    method: "POST",
    body: { confirm: "import", vault },
  });
}

export function unlockWallets(): Promise<{ ok: boolean }> {
  return api<{ ok: boolean }>("/api/v1/admin/wallets/unlock", { method: "POST", body: {} });
}

export function exportWallets(): Promise<WalletExport> {
  return api<WalletExport>("/api/v1/admin/wallets/export");
}

// Gas and JAIL per wallet. A chain with no node comes back as state "no_rpc", not as zero.
export function getWalletBalances(): Promise<BalancesResponse> {
  return api<BalancesResponse>("/api/v1/admin/wallets/balances");
}

// The server signs with a key from the vault and broadcasts. Nothing secret comes back.
export function sendFromWallet(input: {
  from: string;
  chain: string;
  net: "testnet" | "mainnet";
  to: string;
  amount: string;
  token: "native" | "jail";
  confirm: string;
}): Promise<SendResponse> {
  return api<SendResponse>("/api/v1/admin/wallets/send", { method: "POST", body: input });
}

// Test gas. "enabled" is false when the server has no FAUCET_API_KEY, and the panel shows the
// manual faucet links instead.
export function getFaucetStatus(): Promise<FaucetStatus> {
  return api<FaucetStatus>("/api/v1/admin/wallets/faucet");
}

export function requestFaucet(role: string, chain: string): Promise<FaucetResponse> {
  return api<FaucetResponse>("/api/v1/admin/wallets/faucet", { method: "POST", body: { role, chain } });
}

interface EthereumProvider {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

export function wallet(): EthereumProvider | null {
  const eth = (window as unknown as { ethereum?: EthereumProvider }).ethereum;
  return eth && typeof eth.request === "function" ? eth : null;
}

// MetaMask says "Unauthorized to perform action" (4100) when a site signs before it asks for
// accounts. The flow always calls eth_requestAccounts first, but the message still helps.
export function explainWalletError(error: unknown): string {
  const err = error as { code?: number; message?: string; reason?: string } | null;
  const code = err?.code;
  const text = String(err?.message || err?.reason || "").toLowerCase();
  if (code === 4001 || text.includes("denied") || text.includes("rejected")) {
    return "You rejected the request in your wallet. Press Sign with wallet again if that was a mistake.";
  }
  if (code === 4100 || text.includes("authorized") || text.includes("permission")) {
    return "The wallet refused account access. Press Sign with wallet again and approve the request.";
  }
  if (text.includes("rpc") || text.includes("network") || text.includes("chain") || text.includes("fetch")) {
    return "The wallet cannot reach its own network. Switch the wallet to Ethereum Mainnet, then try again.";
  }
  if (code === -32603 || text.includes("internal") || text.includes("ledger") || text.includes("device")) {
    return "The wallet could not sign. Unlock the wallet or the hardware device, then try again.";
  }
  return "The wallet did not sign. Open the wallet, check that it shows this address, then try again.";
}
