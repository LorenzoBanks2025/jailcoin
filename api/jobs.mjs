// Admin jobs: run a scrape, run one block, check supply, or start a deploy workflow.
//
// Why a runner and not one route per action: every one of these is slow (a crawl is minutes, a
// deploy is longer) and a browser must be able to watch it. So the API starts a job, keeps its
// output in memory, and the page reads the log from a new line number each second.
//
// Rules:
//   - one local job at a time, and one deploy job at a time, so two crawls never share a lock;
//   - the last 2000 lines are kept, older lines are dropped, line numbers never go backwards;
//   - a child is killed on cancel and on server shutdown, so Render does not leak processes;
//   - no key, token or full RPC URL ever reaches a log line.

import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { NETWORKS, rpcUrl, rpcSource, jsonRpc, tatumKey } from "../engine/rpc.mjs";

const MAX_LINES = 2000;
const MAX_JOBS = 20;
const LOCAL_TIMEOUT_MS = 45 * 60 * 1000;
const DEPLOY_TIMEOUT_MS = 10 * 60 * 1000;

// The daily cycle prints one "=== name ===" line per step. These are the steps it can reach,
// with the percentage to show while that step runs. A step that is skipped still prints its
// header, so the bar keeps moving on a dry run.
// The crawl gets the widest band (2 to 60) because it is the long one: seven minutes of pages.
const STEP_PROGRESS = { crawl: 2, ingest: 60, anchor: 70, batch: 82, confirm: 90, bridge: 94, safe: 97 };
const CRAWL_FROM = 2;
const CRAWL_TO = 60;

// The crawler prints one line per page:
//   page 12 start=360 rows=30 unique=360 / 8327
// That line is the only progress a seven-minute crawl can give, so the bar follows it.
// Returns null for every other line.
// GITHUB_REPO is typed by hand in a dashboard, so accept the shapes people paste:
// a full URL, a github.com/owner/repo path, or owner/repo with a .git suffix. Anything that is
// not owner/repo falls back to the default: a wrong value must not turn into a 404 at dispatch.
export function normalizeRepo(raw) {
  const fallback = "LorenzoBanks2025/jailcoin";
  let v = String(raw ?? "").trim();
  if (!v) return fallback;
  v = v.replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/^github\.com\//i, "");
  v = v.replace(/\/\.git$/i, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(v) ? v : fallback;
}

export function progressFromLine(line) {
  const m = String(line).match(/^page\s+(\d+)\s+start=(\d+)\s+rows=\d+\s+unique=(\d+)(?:\s*\/\s*(\d+))?/);
  if (!m) return null;
  const page = Number(m[1]);
  const unique = Number(m[3]);
  const total = m[4] ? Number(m[4]) : null;
  if (!total || total <= 0) return null;
  const frac = Math.min(1, unique / total);
  return {
    progress: Math.round(CRAWL_FROM + frac * (CRAWL_TO - CRAWL_FROM)),
    detail: `page ${page + 1} of ~${Math.ceil(total / 30)} · ${unique} of ${total} people`,
  };
}

const env = (k) => String(process.env[k] || "").trim();
const iso = () => new Date().toISOString();

// Anything that looks like a URL becomes its host, so a gateway key cannot leak through an error
// or a printed RPC call. The Tatum key is also scrubbed by value.
function scrub(text, extra = []) {
  let out = String(text ?? "");
  for (const secret of [tatumKey(), env("GITHUB_TOKEN"), ...extra]) {
    if (secret && secret.length >= 8) out = out.split(secret).join("***");
  }
  return out.replace(/https?:\/\/[^\s)"']+/g, (u) => {
    try {
      return new URL(u).host;
    } catch {
      return "***";
    }
  });
}

// --- network status ----------------------------------------------------------
// Six networks, one row each. A row is honest about what it could not read: no RPC URL is a
// normal answer on a machine with no TATUM_API_KEY, not a crash.

const EVM = new Set(["polygon", "amoy", "base", "baseSepolia"]);
const LABELS = {
  polygon: "Polygon PoS",
  amoy: "Polygon Amoy",
  base: "Base",
  baseSepolia: "Base Sepolia",
  solana: "Solana",
  solanaDevnet: "Solana Devnet",
};
const NETWORK_ORDER = ["polygon", "amoy", "base", "baseSepolia", "solana", "solanaDevnet"];

const tokenAddress = (chain) => {
  const v = env(`TOKEN_ADDRESS_${NETWORKS[chain].env}`);
  return v || null;
};

async function checkNetwork(chain) {
  const url = rpcUrl(chain);
  const row = {
    env: NETWORKS[chain].testnet ? "testnet" : "mainnet",
    chain,
    label: LABELS[chain] || chain,
    chain_id: null,
    rpc_host: null,
    source: rpcSource(chain),
    ok: false,
    block: null,
    latency_ms: null,
    token: { address: tokenAddress(chain), deployed: null },
    error: null,
  };
  if (!url) {
    row.error = `no RPC URL: set TATUM_API_KEY or RPC_URL_${NETWORKS[chain].env}`;
    return row;
  }
  row.rpc_host = (() => {
    try {
      return new URL(url).host;
    } catch {
      return null;
    }
  })();

  const started = Date.now();
  try {
    if (EVM.has(chain)) {
      row.chain_id = Number(BigInt(await jsonRpc(url, "eth_chainId", [], 8000)));
      row.block = Number(BigInt(await jsonRpc(url, "eth_blockNumber", [], 8000)));
      if (row.token.address) {
        const code = await jsonRpc(url, "eth_getCode", [row.token.address, "latest"], 8000);
        row.token.deployed = typeof code === "string" && code !== "0x" && code !== "0x0";
      }
    } else {
      // Solana has no block number: the slot is the closest thing, and getHealth is the ping.
      const health = await jsonRpc(url, "getHealth", [], 8000);
      row.block = Number(await jsonRpc(url, "getSlot", [], 8000));
      row.chain_id = null;
      if (health !== "ok") row.error = `health: ${scrub(health)}`;
    }
    row.ok = true;
  } catch (err) {
    row.error = scrub(err && err.message ? err.message : String(err));
  }
  row.latency_ms = Date.now() - started;
  return row;
}

export async function networksStatus() {
  const rows = await Promise.all(NETWORK_ORDER.map((chain) => checkNetwork(chain)));
  return {
    checked_at: iso(),
    tatum: Boolean(tatumKey()),
    networks: rows,
    summary: { ok: rows.filter((r) => r.ok).length, total: rows.length },
  };
}

// --- the runner --------------------------------------------------------------

const TASKS = {
  scrape: { kind: "local", label: "Scrape the roster and build a block" },
  block: { kind: "local", label: "Ingest the newest snapshot" },
  reconcile: { kind: "local", label: "Check ledger against chains (dry run)" },
  "deploy-testnet": { kind: "deploy", label: "Deploy Amoy and Base Sepolia", workflow: "deploy-testnet.yml", confirm: "deploy" },
  "deploy-mainnet": { kind: "deploy", label: "Deploy Polygon and Base", workflow: "deploy-mainnet.yml", confirm: "deploy-mainnet" },
};

export const TASK_NAMES = Object.keys(TASKS);

// Same root the daily crawl writes to: the disk on a server, the repo on a laptop.
const snapshotRoot = (cwd) =>
  env("SNAPSHOT_ROOT") ? path.resolve(cwd, env("SNAPSHOT_ROOT")) : path.join(cwd, "scraper", "data", "snapshots");

const newestSnapshot = (cwd) => {
  const dir = snapshotRoot(cwd);
  if (!existsSync(dir)) return null;
  const rows = readdirSync(dir)
    .filter((d) => existsSync(path.join(dir, d, "rows.jsonl")))
    .map((d) => ({ d, m: statSync(path.join(dir, d)).mtimeMs }))
    .sort((a, b) => b.m - a.m);
  return rows.length ? { dir: path.join(dir, rows[0].d), label: rows[0].d } : null;
};

export function createJobRunner({ cwd = process.cwd(), dbPath = null, audit = () => {} } = {}) {
  const jobs = new Map(); // id -> job (internal, has child and buffer)
  const order = []; // ids, newest last

  const publicJob = (job) => ({
    id: job.id,
    task: job.task,
    label: job.label,
    kind: job.kind,
    state: job.state,
    started_at: job.started_at,
    ended_at: job.ended_at,
    exit_code: job.exit_code,
    progress: job.progress,
    detail: job.detail ?? null,
    line_count: job.line_count,
    summary: job.summary,
    can_cancel: job.state === "running",
  });

  const addLine = (job, text, stream = "out") => {
    const clean = scrub(String(text).replace(/\r$/, ""));
    job.line_count += 1;
    job.lines.push({ n: job.line_count, at: iso(), text: clean, stream });
    if (job.lines.length > MAX_LINES) job.lines.shift();
  };

  const noteAudit = (job, detail) => {
    // A synthetic request keeps the audit table shape the same as every other admin action.
    try {
      audit(job.req, job.key, job.state === "failed" ? 502 : 200, detail);
    } catch {
      /* audit must never break a job */
    }
  };

  const finish = (job, state, exitCode, summary) => {
    job.state = state;
    job.exit_code = exitCode;
    job.ended_at = iso();
    job.summary = scrub(summary);
    job.progress = state === "done" ? 100 : job.progress;
    job.child = null;
    addLine(job, `— ${summary}`);
    noteAudit(job, `job ${job.task} ${state}: ${job.summary}`);
  };

  const runningOfKind = (kind) => [...jobs.values()].find((j) => j.state === "running" && j.kind === kind);

  // One command, one promise. Output goes into the job as it arrives.
  function runStep(job, cmd, args, name = path.basename(cmd)) {
    return new Promise((resolve) => {
      addLine(job, `$ ${path.basename(cmd)} ${args.map((a) => (a.length > 80 ? `${a.slice(0, 77)}…` : a)).join(" ")}`);
      const child = spawn(cmd, args, { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
      job.child = child;
      let buffer = { out: "", err: "" };

      const take = (stream) => (chunk) => {
        buffer[stream] += chunk.toString("utf8");
        const parts = buffer[stream].split("\n");
        buffer[stream] = parts.pop() ?? "";
        for (const line of parts) {
          if (line.trim() === "") continue;
          addLine(job, line, stream);
          const m = line.match(/^===?\s*([a-zA-Z]+)/);
          if (m && STEP_PROGRESS[m[1].toLowerCase()] !== undefined) {
            job.progress = Math.max(job.progress || 0, STEP_PROGRESS[m[1].toLowerCase()]);
            job.detail = null;
          }
          // A page line moves the bar inside the crawl band and names the page.
          const page = progressFromLine(line);
          if (page) {
            job.progress = Math.max(job.progress || 0, page.progress);
            job.detail = page.detail;
          }
        }
      };

      child.stdout.on("data", take("out"));
      child.stderr.on("data", take("err"));

      const timer = setTimeout(() => {
        addLine(job, `— the step took longer than ${Math.round(LOCAL_TIMEOUT_MS / 60000)} minutes: stopping it`, "err");
        child.kill("SIGKILL");
      }, LOCAL_TIMEOUT_MS);

      child.on("error", (err) => {
        clearTimeout(timer);
        addLine(job, `— could not start: ${err.message}`, "err");
        job.child = null;
        resolve(1);
      });

      child.on("close", (code, signal) => {
        clearTimeout(timer);
        for (const stream of ["out", "err"]) {
          if (buffer[stream].trim()) addLine(job, buffer[stream], stream);
        }
        job.child = null;
        resolve(code === null ? (signal ? 1 : 0) : code);
      });
    });
  }

  async function runLocal(job, steps) {
    for (const [cmd, args] of steps) {
      if (job.state !== "running") return; // cancelled while a step was running
      // Name the script, not "node": a failure should say engine/run.mjs.
      const stepName = args[0] && args[0].endsWith(".mjs") ? args[0] : path.basename(cmd);
      const code = await runStep(job, cmd, args, stepName);
      if (job.state !== "running") return;
      if (code !== 0) {
        finish(job, "failed", code, `stopped at ${stepName} with exit ${code}`);
        return;
      }
    }
    const seconds = Math.max(1, Math.round((Date.parse(job.ended_at || iso()) - Date.parse(job.started_at)) / 1000));
    finish(job, "done", 0, `exit 0 after ${seconds} s`);
  }

  // --- deploy: hand it to the workflow that already holds the guards -----------
  // The container has no solc and no forge, and the mainnet workflow waits for a reviewer in the
  // `mainnet` environment. So the panel starts the workflow, and watches it.
  async function runDeploy(job, spec) {
    const token = env("GITHUB_TOKEN");
    const raw = env("GITHUB_REPO");
    const repo = normalizeRepo(raw);
    const api = `https://api.github.com/repos/${repo}`;
    const headers = {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "jailcoin-api",
      "content-type": "application/json",
    };

    if (raw && raw.trim() && raw.trim() !== repo) {
      addLine(job, `GITHUB_REPO "${scrub(raw.trim())}" is not owner/repo: using ${repo}`, "warn");
    }
    addLine(job, `github  ${repo}  ${spec.workflow}`);
    const res = await fetch(`${api}/actions/workflows/${spec.workflow}/dispatches`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ref: "main", inputs: { confirm: spec.confirm, chain: "both" } }),
    });
    if (!res.ok) {
      const body = scrub(await res.text());
      const hint =
        res.status === 404
          ? ` — check GITHUB_REPO (owner/repo, here ${repo}), that ${spec.workflow} is on main, and that the token can see the repo`
          : res.status === 403
            ? " — the token needs Actions: write on this repo"
            : "";
      finish(job, "failed", res.status, `dispatch refused (HTTP ${res.status}): ${body.slice(0, 200)}${hint}`);
      return;
    }
    addLine(job, "dispatch accepted: the run starts in a few seconds");

    const started = Date.now();
    let last = "";
    let runUrl = null;
    while (Date.now() - started < DEPLOY_TIMEOUT_MS) {
      if (job.state !== "running") return;
      await new Promise((r) => setTimeout(r, 5000));
      let run = null;
      try {
        const list = await fetch(`${api}/actions/workflows/${spec.workflow}/runs?branch=main&per_page=5`, { headers });
        if (list.ok) {
          const data = await list.json();
          run = (data.workflow_runs || []).find((r) => Date.parse(r.created_at) >= started - 60_000) || null;
        }
      } catch (err) {
        addLine(job, `— could not read the run list: ${scrub(err.message)}`, "err");
      }
      if (!run) continue;
      runUrl = run.html_url;
      job.progress = run.status === "completed" ? 100 : 50;
      const state = `${run.status}${run.conclusion ? ` / ${run.conclusion}` : ""}`;
      if (state !== last) {
        last = state;
        addLine(job, `run ${state}  ${run.html_url}`);
      }
      if (run.status === "completed") {
        const ok = run.conclusion === "success";
        finish(job, ok ? "done" : "failed", ok ? 0 : 1, ok ? `workflow success  ${run.html_url}` : `workflow ${run.conclusion}`);
        return;
      }
    }
    finish(job, "failed", 1, `gave up after 10 minutes${runUrl ? `  ${runUrl}` : ""}`);
  }

  function start({ task, confirm, key, req }) {
    const spec = TASKS[task];
    if (!spec) {
      return { error: { status: 400, code: "unknown_task", message: `task must be one of ${TASK_NAMES.join(", ")}` } };
    }
    const busy = runningOfKind(spec.kind);
    if (busy) {
      return {
        error: { status: 409, code: "job_running", message: `a ${spec.kind} job is running: ${busy.id} (${busy.task})` },
      };
    }
    if (spec.kind === "deploy") {
      if (!env("GITHUB_TOKEN")) {
        return {
          error: {
            status: 409,
            code: "deploy_disabled",
            message: "set GITHUB_TOKEN (actions: write) and GITHUB_REPO to deploy from this panel",
          },
        };
      }
      if (confirm !== spec.confirm) {
        return {
          error: {
            status: 400,
            code: "confirm_required",
            message: `type ${spec.confirm} in confirm to start ${task}`,
          },
        };
      }
    }

    let steps = [];
    let snapshot = null;
    if (task === "scrape") {
      steps = [[process.execPath, ["engine/daily.mjs", "--no-send", ...(dbPath ? ["--db", dbPath] : [])]]];
    } else if (task === "reconcile") {
      steps = [[process.execPath, ["engine/reconcile.mjs", "--dry-run", ...(dbPath ? ["--db", dbPath] : [])]]];
    } else if (task === "block") {
      const snap = newestSnapshot(cwd);
      if (!snap) {
        return {
          error: {
            status: 409,
            code: "no_snapshot",
            message: "no snapshot with rows.jsonl under scraper/data/snapshots: run a scrape first",
          },
        };
      }
      const dbArgs = dbPath ? ["--db", dbPath] : [];
      snapshot = snap;
      steps = [
        [process.execPath, ["engine/run.mjs", "--snapshot", snap.dir, "--label", snap.label, ...dbArgs]],
        [process.execPath, ["engine/anchor.mjs", "--label", snap.label, ...dbArgs]],
      ];
    }

    const job = {
      id: `job_${Date.now().toString(36)}${randomBytes(3).toString("hex")}`,
      task,
      label: spec.label,
      kind: spec.kind,
      state: "running",
      started_at: iso(),
      ended_at: null,
      exit_code: null,
      progress: spec.kind === "deploy" ? 10 : 2,
      detail: null,
      line_count: 0,
      lines: [],
      summary: null,
      child: null,
      key: key || null,
      req: req || null,
      spec,
    };
    jobs.set(job.id, job);
    order.push(job.id);
    while (order.length > MAX_JOBS) {
      const oldId = order[0];
      const old = jobs.get(oldId);
      if (old && old.state === "running") break;
      order.shift();
      jobs.delete(oldId);
    }
    if (snapshot) addLine(job, `snapshot ${path.basename(snapshot.dir)}  (label ${snapshot.label})`);
    addLine(job, `${spec.label}: started`);
    noteAudit(job, `job ${task} started`);

    const work = spec.kind === "deploy" ? runDeploy(job, spec) : runLocal(job, steps);
    work.catch((err) => {
      if (job.state === "running") finish(job, "failed", 1, `unexpected error: ${scrub(err && err.message)}`);
    });
    return { job: publicJob(job) };
  }

  function list() {
    return order
      .slice()
      .reverse()
      .map((id) => jobs.get(id))
      .filter(Boolean)
      .map(publicJob);
  }

  function get(id, since = 0) {
    const job = jobs.get(String(id));
    if (!job) return null;
    const from = Number(since) || 0;
    const lines = job.lines.filter((l) => l.n > from);
    return {
      job: publicJob(job),
      lines,
      next: job.line_count,
      done: job.state !== "running",
    };
  }

  function cancel(id, key, req) {
    const job = jobs.get(String(id));
    if (!job) return { error: { status: 404, code: "not_found", message: `no job ${id}` } };
    if (job.state !== "running") {
      return { error: { status: 409, code: "not_running", message: `job ${id} is ${job.state}` } };
    }
    addLine(job, "— cancel requested");
    if (job.child) job.child.kill("SIGTERM");
    job.child = null;
    job.state = "running"; // close handler turns it into "cancelled"
    job.cancelled = true;
    finish(job, "cancelled", null, "cancelled by an admin");
    return { job: publicJob(job) };
  }

  function shutdown() {
    for (const job of jobs.values()) {
      if (job.child) {
        try {
          job.child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
      }
    }
  }

  return { start, list, get, cancel, shutdown, tasks: TASKS };
}
