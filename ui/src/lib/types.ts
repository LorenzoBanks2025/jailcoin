// The shapes the API returns. Every field that a route only sometimes sends is optional,
// so the UI shows "—" instead of breaking on an older or newer server.

export type Role = "holder" | "reader" | "operator" | "admin";

export interface Session {
  token: string;
  wallet: string;
  role: Role;
  expires_at: string;
}

export interface ChainInfo {
  chain: string;
  name?: string;
  canonical?: boolean;
  decimals?: number;
  standard?: string;
  contract?: string | null;
}

export interface Anchor {
  label: string;
  roster_root?: string;
  mint_root?: string;
  prev_root?: string;
}

export interface Stats {
  blocks: number;
  people_seen: number;
  episodes: number;
  in_custody: number;
  released: number;
  supply: Record<string, number>;
  awards?: Treasury;
  paused: boolean;
  last_block: { label: string; at: string; incarcerated?: number } | null;
  last_anchor: Anchor | null;
}

export interface Health {
  ok: boolean;
  paused?: boolean;
  last_block?: string | null;
  last_anchor_label?: string | null;
  block_age_hours?: number | null;
}

export interface ChainBalance {
  chain: string;
  minted: number;
  awarded: number;
  remaining: number;
}

export interface Treasury {
  chains?: ChainBalance[];
  total_minted?: number;
  total_awarded?: number;
  total_remaining?: number;
}

export interface Supply {
  chains: ChainBalance[];
  canonical_total: number;
  canonical_chain: string;
}

export interface HistoryPoint {
  label: string;
  at: string;
  coins: number;
  supply: number;
}

export interface SupplyHistory {
  chain: string;
  points: HistoryPoint[];
}

export interface Block {
  id: number;
  label: string;
  at?: string;
  ingested_at?: string;
  rows?: number;
  incarcerated?: number;
  community?: number;
  genesis?: number;
  suspect?: number;
  episodes?: number;
  coins?: number;
  roster_root?: string | null;
  mint_root?: string | null;
  prev_root?: string | null;
}

export interface Award {
  id: number;
  wallet: string;
  chain: string;
  amount: number;
  reason: string;
  game?: string | null;
  status: string;
  tx_hash?: string | null;
  created_at: string;
}

export interface AwardPage {
  transactions: Award[];
  next_before_id: number | null;
}

export interface IssuanceStats {
  blocks: number;
  episodes: number;
  coins: number;
  last_block: { label: string; at: string } | null;
  average_coins_per_block: number;
}

export interface IssuanceBatches {
  chain: string;
  batches: Block[];
}

export interface ChainFeature {
  enabled: boolean;
  reason: string;
}

export interface Staking extends ChainFeature {
  total_staked: number;
  reward_pool: number;
  stakers: number;
  positions?: unknown[];
}

export interface Liquidity extends ChainFeature {
  total_liquidity: number;
  pools?: unknown[];
}

export interface Governance extends ChainFeature {
  proposals?: unknown[];
}

export interface Bridge extends ChainFeature {
  transactions?: unknown[];
  mode?: string;
  provider?: string | null;
  ledger?: unknown;
  note?: string;
}

export interface TokenInfo {
  name: string;
  symbol: string;
  supply_model: string;
  mint_rule: string;
  networks: (ChainInfo & { total_supply: number })[];
}

export interface ChainsResponse {
  chains: ChainInfo[];
  canonical: string;
}

export interface AdminStatus {
  paused: boolean;
  schema_version?: string;
  chains?: string[];
  last_block: { label: string; at: string } | null;
  last_anchor: Anchor | null;
  last_run: { id?: number; started_at?: string; finished_at?: string; exit_code?: number; note?: string } | null;
  unconfirmed_mints: number;
  queued_mints: number;
  pending_changes: number;
}

export interface Reconciliation {
  checked_at: string;
  chain_check: boolean;
  note?: string;
  chains: {
    chain: string;
    ledger_supply: number;
    awarded: number;
    treasury_balance: number;
  }[];
  canonical_supply: number;
  last_confirmed_block: { label: string; at: string } | null;
}

export interface AdminIssuance {
  paused: boolean;
  daily_mint_cap: number;
  queued: { chain: string; episodes: number; coins: number }[];
  last_block: { label: string; at: string; coins: number } | null;
  totals: { blocks: number; episodes: number; coins: number };
}

export interface AuditRow {
  id: number;
  at?: string;
  created_at?: string;
  actor?: string | null;
  wallet?: string | null;
  status?: number;
  action?: string;
  detail?: string;
  ip?: string | null;
}

export interface ReconcileResult {
  exit_code: number;
  tail: string[];
  note?: string;
}

export interface ChallengeResponse {
  wallet: string;
  challenge: string;
  expires_at: string;
  sign?: string;
}

export interface LoginResponse {
  token: string;
  wallet: string;
  role: Role;
  expires_at: string;
}

// --- devnet and mainnet readout (GET /v1/admin/networks) ---------------------

export interface NetworkRow {
  env: "testnet" | "mainnet";
  chain: string;
  label: string;
  chain_id: number | null;
  rpc_host: string | null;
  source: "env" | "tatum" | "alias" | "none";
  ok: boolean;
  block: number | null;
  latency_ms: number | null;
  token: { address: string | null; deployed: boolean | null };
  error: string | null;
}

export interface NetworksResponse {
  checked_at: string;
  tatum: boolean;
  networks: NetworkRow[];
  summary: { ok: number; total: number };
}

// --- long jobs (GET|POST /v1/admin/jobs) -------------------------------------

export type JobState = "running" | "done" | "failed" | "cancelled";

export interface Job {
  id: string;
  task: string;
  label: string;
  kind: "local" | "deploy";
  state: JobState;
  started_at: string;
  ended_at: string | null;
  exit_code: number | null;
  progress: number | null;
  detail?: string | null;
  line_count: number;
  summary: string | null;
  can_cancel: boolean;
}

export interface JobTask {
  task: string;
  label: string;
  kind: "local" | "deploy";
  confirm: string | null;
}

export interface JobList {
  jobs: Job[];
  running: number;
  tasks: JobTask[];
  deploy: { enabled: boolean };
}

export interface JobLine {
  n: number;
  at: string;
  text: string;
  stream?: "out" | "err";
}

export interface JobDetail {
  job: Job;
  lines: JobLine[];
  next: number;
  done: boolean;
}

// --- wallets (GET|POST /v1/admin/wallets) ------------------------------------

export interface WalletRow {
  role: string;
  chain: string;
  index: number;
  label?: string;
  address: string | null;
  path?: string | null;
}

export interface WalletVault {
  path: string;
  exists: boolean;
  locked: boolean;
  passphrase_set: boolean;
  created_at?: string | null;
}

export interface WalletsResponse {
  vault: WalletVault;
  // Where the data disk is mounted, and whether the vault file is on it.
  data_dir?: string;
  on_disk?: boolean;
  wallets: WalletRow[];
  // The public addresses, kept in a second file so a lost vault still names its wallets.
  known?: WalletRow[];
  known_created_at?: string | null;
  missing: string[];
}

export interface WalletExport {
  name: string;
  data: string;
}

// One side of a balance: the gas token, or the JAIL token on the same chain.
export interface WalletBalanceSide {
  symbol: string;
  amount: string;
  raw?: string;
  address?: string | null;
}

export interface WalletBalance {
  role: string;
  chain: string;
  address: string;
  native: WalletBalanceSide;
  token?: WalletBalanceSide | null;
  // "ok", "no_rpc", or the reason the read failed. Never a made-up number.
  state: string;
}

export interface BalancesResponse {
  balances: WalletBalance[];
  note?: string;
}

export interface SendResponse {
  ok: boolean;
  tx: string;
  chain: string;
  from: string;
  to: string;
  amount: string;
  explorer?: string | null;
}

export interface FaucetChain {
  chain: string;
  label: string;
  manual_url: string;
}

export interface FaucetStatus {
  enabled: boolean;
  provider?: string | null;
  chains: FaucetChain[];
}

export interface FaucetResponse {
  ok: boolean;
  chain: string;
  address?: string;
  url?: string | null;
  amount?: string | null;
  note?: string;
}
