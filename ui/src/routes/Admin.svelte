<script lang="ts">
  import { onMount } from "svelte";
  import { api, ApiError, explain } from "../lib/api";
  import { auth } from "../lib/auth.svelte";
  import { ago, chainColor, chainName, num, short, when } from "../lib/format";
  import Login from "../lib/components/Login.svelte";
  import type {
    AdminIssuance,
    AdminStatus,
    AuditRow,
    Award,
    AwardPage,
    ReconcileResult,
    Reconciliation,
    Treasury,
  } from "../lib/types";

  type AdminTreasury = Treasury & {
    queued_mints?: { chain: string; episodes: number; coins: number }[];
    last_confirmed_block?: { label: string; at: string; mint_root?: string } | null;
  };

  let status = $state<AdminStatus | null>(null);
  let recon = $state<Reconciliation | null>(null);
  let issuance = $state<AdminIssuance | null>(null);
  let treasury = $state<AdminTreasury | null>(null);
  let payouts = $state<Award[]>([]);
  let audit = $state<AuditRow[]>([]);

  let loading = $state(true);
  let failure = $state("");
  let actionMessage = $state("");
  let actionTone = $state<"ok" | "error" | "">("");
  let working = $state<"" | "pause" | "resume" | "reconcile">("");
  let reconcileOutput = $state<ReconcileResult | null>(null);

  const walletAddress = $derived(auth.current?.wallet ?? "");
  const role = $derived(auth.current?.role ?? "holder");
  const canAdmin = $derived(role === "admin");
  const paused = $derived(status?.paused ?? false);

  async function load(): Promise<void> {
    if (!auth.signedIn) return;
    loading = true;
    failure = "";
    const results = await Promise.allSettled([
      api<AdminStatus>("/api/v1/admin/status"),
      api<Reconciliation>("/api/v1/admin/reconciliation"),
      api<AdminIssuance>("/api/v1/admin/issuance"),
      api<AdminTreasury>("/api/v1/admin/treasury"),
      api<AwardPage>("/api/v1/admin/treasury/transactions?limit=20"),
      api<{ audit: AuditRow[] }>("/api/v1/admin/audit?limit=50"),
    ]);
    const value = <T,>(i: number): T | null => {
      const r = results[i];
      return r.status === "fulfilled" ? (r.value as T) : null;
    };
    status = value<AdminStatus>(0);
    recon = value<Reconciliation>(1);
    issuance = value<AdminIssuance>(2);
    treasury = value<AdminTreasury>(3);
    payouts = value<AwardPage>(4)?.transactions ?? [];
    audit = value<{ audit: AuditRow[] }>(5)?.audit ?? [];

    const firstBad = results.find((r) => r.status === "rejected");
    if (firstBad && firstBad.status === "rejected") {
      const error = firstBad.reason;
      failure = explain(error);
      if (error instanceof ApiError && error.status === 401) auth.drop();
    }
    loading = false;
  }

  async function setPaused(action: "pause" | "resume"): Promise<void> {
    const verb = action === "pause" ? "Pause minting and awards?" : "Resume minting and awards?";
    if (!window.confirm(`${verb} This is written to the audit log.`)) return;
    working = action;
    actionMessage = "";
    try {
      const out = await api<{ paused: boolean }>(`/api/v1/admin/system/${action}`, { method: "POST", body: {} });
      actionMessage = out.paused ? "The minter is paused." : "The minter is running.";
      actionTone = "ok";
      await load();
    } catch (error) {
      actionMessage = explain(error);
      actionTone = "error";
    } finally {
      working = "";
    }
  }

  async function reconcile(): Promise<void> {
    working = "reconcile";
    actionMessage = "";
    reconcileOutput = null;
    try {
      const out = await api<ReconcileResult>("/api/v1/admin/issuance/reconcile", { method: "POST", body: {} });
      reconcileOutput = out;
      actionMessage = out.exit_code === 0 ? "Every chain agrees with the ledger." : "The chains do not agree. Read the output below.";
      actionTone = out.exit_code === 0 ? "ok" : "error";
    } catch (error) {
      actionMessage = explain(error);
      actionTone = "error";
    } finally {
      working = "";
      await load();
    }
  }

  async function signOut(): Promise<void> {
    try {
      await api("/api/v1/auth/logout", { method: "POST", body: {} });
    } catch {
      // The token is dropped on this device either way.
    }
    auth.drop();
  }

  onMount(() => {
    void load();
  });
</script>

<svelte:head>
  <title>JailCoin · admin</title>
  <meta name="robots" content="noindex" />
</svelte:head>

<header class="header">
  <div class="wrap header-inner">
    <a class="brand" href="/app/"><span class="mark">J</span> JailCoin</a>
    <span class="pill">admin</span>
    {#if auth.signedIn}
      <span class="pill" class:ok={paused === false} class:warn={paused}>{paused ? "paused" : "running"}</span>
    {/if}
    <nav class="nav" aria-label="Admin">
      {#if auth.signedIn}
        <a class="nav-hide" href="#status">Status</a>
        <a class="nav-hide" href="#actions">Actions</a>
        <a class="nav-hide" href="#audit">Audit</a>
      {/if}
      <a href="/app/">Public</a>
    </nav>
  </div>
</header>

<main>
  {#if !auth.signedIn}
    <div class="wrap">
      <Login />
      {#if failure}
        <p class="state error wrap" aria-live="polite">{failure}</p>
      {/if}
    </div>
  {:else}
    <section class="wrap section">
      <div class="section-head">
        <div>
          <p class="eyebrow">Operator console</p>
          <h1 style="font-size:clamp(1.8rem,4vw,2.6rem)">Ledger control</h1>
        </div>
        <div class="who">
          <span class="pill" class:admin={canAdmin}>{role}</span>
          <code title={walletAddress}>{short(walletAddress, 8, 6)}</code>
          <span class="until">until {when(auth.current?.expires_at)}</span>
          <button class="btn" type="button" onclick={() => void load()} disabled={loading}>
            {loading ? "Reading…" : "Refresh"}
          </button>
          <button class="btn" type="button" onclick={() => void signOut()}>Sign out</button>
        </div>
      </div>

      {#if !canAdmin}
        <div class="banner" role="alert">
          <strong>Holder session.</strong>
          <span>This wallet is not in <code>ADMIN_WALLETS</code>. Admin routes answer 403. Add the address on the server, then sign in again.</span>
        </div>
      {/if}

      {#if failure}
        <div class="banner" role="alert">
          <strong>Load failed.</strong>
          <span>{failure}</span>
          <button class="btn" type="button" onclick={() => void load()}>Retry</button>
        </div>
      {/if}
    </section>

    <section class="wrap section" id="status">
      <div class="section-head">
        <span class="eyebrow">01 · state</span>
        <h2>How the ledger stands</h2>
        <p class="lede" style="margin-left:auto">
          {#if status?.last_block}Last block {status.last_block.label} · {ago(status.last_block.at)}{:else}No block yet{/if}
        </p>
      </div>
      <div class="grid">
        <div class="card">
          <p class="card-label">Minter</p>
          <p class="stat-value" class:warn={paused}>{paused ? "Paused" : "Running"}</p>
          <p class="stat-note">Pause stops new awards. Mints wait in the queue.</p>
        </div>
        <div class="card">
          <p class="card-label">Queued mints</p>
          <p class="stat-value">{num(status?.queued_mints)}</p>
          <p class="stat-note">Episodes minted in the ledger, not yet on a chain.</p>
        </div>
        <div class="card">
          <p class="card-label">Unconfirmed</p>
          <p class="stat-value">{num(status?.unconfirmed_mints)}</p>
          <p class="stat-note">Sent, waiting for the confirmation depth.</p>
        </div>
        <div class="card">
          <p class="card-label">Pending changes</p>
          <p class="stat-value">{num(status?.pending_changes)}</p>
          <p class="stat-note">Roster edits held back for review.</p>
        </div>
        <div class="card">
          <p class="card-label">Schema</p>
          <p class="stat-value" style="font-size:1.4rem">{status?.schema_version ?? "—"}</p>
          <p class="stat-note">Ledger format version.</p>
        </div>
        <div class="card">
          <p class="card-label">Last daily run</p>
          <p class="stat-value" style="font-size:1.4rem">
            {status?.last_run?.exit_code === 0 ? "ok" : status?.last_run ? `exit ${status.last_run.exit_code ?? "?"}` : "—"}
          </p>
          <p class="stat-note">{when(status?.last_run?.finished_at ?? status?.last_run?.started_at)}</p>
        </div>
      </div>
    </section>

    <section class="wrap section" id="actions">
      <div class="section-head">
        <span class="eyebrow">02 · actions</span>
        <h2>Two buttons that change state</h2>
      </div>
      <div class="split">
        <div class="card pad-lg">
          <div class="card-head">
            <span class="card-label">Minter</span>
            <span class="pill" class:warn={paused} class:ok={!paused}>{paused ? "paused" : "running"}</span>
          </div>
          <p class="lede">
            Pausing stops new awards and mints at once. It writes an audit row. Resume puts the minter back to work.
          </p>
          <div class="row" style="margin-top:1rem">
            <button class="btn danger" type="button" onclick={() => void setPaused("pause")}
                    disabled={!canAdmin || working !== "" || paused}>
              {working === "pause" ? "Pausing…" : "Pause"}
            </button>
            <button class="btn primary" type="button" onclick={() => void setPaused("resume")}
                    disabled={!canAdmin || working !== "" || !paused}>
              {working === "resume" ? "Resuming…" : "Resume"}
            </button>
          </div>
        </div>

        <div class="card pad-lg">
          <div class="card-head">
            <span class="card-label">Supply check</span>
            <span class="pill">chain read</span>
          </div>
          <p class="lede">
            Reads <code>totalSupply()</code> on every chain and compares it with the ledger. Slow: it waits for the RPCs.
          </p>
          <div class="row" style="margin-top:1rem">
            <button class="btn" type="button" onclick={() => void reconcile()} disabled={!canAdmin || working !== ""}>
              {working === "reconcile" ? "Reading the chains…" : "Run reconciliation"}
            </button>
          </div>
          {#if reconcileOutput}
            <pre class="pre" style="margin-top:0.9rem">{reconcileOutput.tail.join("\n") || "(no output)"}</pre>
          {/if}
        </div>
      </div>
      <p class="state {actionTone}" aria-live="polite">{actionMessage}</p>
    </section>

    <section class="wrap section">
      <div class="section-head">
        <span class="eyebrow">03 · reconciliation</span>
        <h2>Ledger and treasury, per chain</h2>
        <p class="lede" style="margin-left:auto">{recon ? `Checked ${when(recon.checked_at)}` : ""}</p>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">Chain</th>
              <th scope="col" class="num">Ledger supply</th>
              <th scope="col" class="num">Awarded</th>
              <th scope="col" class="num">In treasury</th>
            </tr>
          </thead>
          <tbody>
            {#each recon?.chains ?? [] as row (row.chain)}
              <tr>
                <td><span class="chip"><span class="dot" style="--chain: {chainColor(row.chain)}"></span>{chainName(row.chain)}</span></td>
                <td class="num">{num(row.ledger_supply)}</td>
                <td class="num">{num(row.awarded)}</td>
                <td class="num">{num(row.treasury_balance)}</td>
              </tr>
            {:else}
              <tr><td colspan="4" class="empty">{loading ? "Reading…" : "No reconciliation data."}</td></tr>
            {/each}
          </tbody>
        </table>
      </div>
      {#if recon?.note}<p class="hint">{recon.note}</p>{/if}
    </section>

    <section class="wrap section">
      <div class="section-head">
        <span class="eyebrow">04 · issuance</span>
        <h2>What the next batch pays</h2>
      </div>
      <div class="split">
        <div class="card pad-lg">
          <dl class="kv">
            <dt>Blocks</dt><dd>{num(issuance?.totals.blocks)}</dd>
            <dt>Episodes</dt><dd>{num(issuance?.totals.episodes)}</dd>
            <dt>Coins minted</dt><dd>{num(issuance?.totals.coins)}</dd>
            <dt>Daily cap</dt><dd>{num(issuance?.daily_mint_cap)}</dd>
            <dt>Last block</dt><dd>{issuance?.last_block?.label ?? "—"}</dd>
            <dt>Its coins</dt><dd>{num(issuance?.last_block?.coins)}</dd>
            <dt>Last settled</dt>
            <dd>{treasury?.last_confirmed_block?.label ?? "—"}</dd>
          </dl>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th scope="col">Chain</th><th scope="col" class="num">Episodes</th><th scope="col" class="num">Coins</th></tr>
            </thead>
            <tbody>
              {#each issuance?.queued ?? [] as q (q.chain)}
                <tr>
                  <td><span class="chip"><span class="dot" style="--chain: {chainColor(q.chain)}"></span>{chainName(q.chain)}</span></td>
                  <td class="num">{num(q.episodes)}</td>
                  <td class="num">{num(q.coins)}</td>
                </tr>
              {:else}
                <tr><td colspan="3" class="empty">{loading ? "Reading…" : "Nothing queued. Every mint is on a chain."}</td></tr>
              {/each}
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <section class="wrap section">
      <div class="section-head">
        <span class="eyebrow">05 · treasury</span>
        <h2>Recent outflows</h2>
        <p class="lede" style="margin-left:auto">Newest 20 awards. A void award is not paid.</p>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">When</th>
              <th scope="col">Chain</th>
              <th scope="col" class="num">Coins</th>
              <th scope="col">Wallet</th>
              <th scope="col">Reason</th>
              <th scope="col">Status</th>
              <th scope="col">Tx</th>
            </tr>
          </thead>
          <tbody>
            {#each payouts as award (award.id)}
              <tr>
                <td>{when(award.created_at)}</td>
                <td><span class="chip"><span class="dot" style="--chain: {chainColor(award.chain)}"></span>{chainName(award.chain)}</span></td>
                <td class="num">{num(award.amount)}</td>
                <td><code title={award.wallet}>{short(award.wallet, 6, 4)}</code></td>
                <td>{award.reason}</td>
                <td><span class="pill" class:ok={award.status === "sent"} class:warn={award.status === "void"}>{award.status}</span></td>
                <td><code title={award.tx_hash ?? ""}>{short(award.tx_hash, 8, 6)}</code></td>
              </tr>
            {:else}
              <tr><td colspan="7" class="empty">{loading ? "Reading…" : "No award has been made."}</td></tr>
            {/each}
          </tbody>
        </table>
      </div>
    </section>

    <section class="wrap section" id="audit">
      <div class="section-head">
        <span class="eyebrow">06 · audit</span>
        <h2>The last 50 actions</h2>
        <p class="lede" style="margin-left:auto">Every sign-in, pause and award writes a row here.</p>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">When</th>
              <th scope="col">Actor</th>
              <th scope="col" class="num">Status</th>
              <th scope="col">Action</th>
            </tr>
          </thead>
          <tbody>
            {#each audit as row (row.id)}
              <tr>
                <td>{when(row.created_at ?? row.at)}</td>
                <td><code>{short(row.wallet ?? row.actor ?? row.ip ?? "—", 8, 4)}</code></td>
                <td class="num">{row.status ?? "—"}</td>
                <td>{row.action ?? row.detail ?? "—"}</td>
              </tr>
            {:else}
              <tr><td colspan="4" class="empty">{loading ? "Reading…" : "No audit rows."}</td></tr>
            {/each}
          </tbody>
        </table>
      </div>
    </section>
  {/if}
</main>

<footer class="footer">
  <div class="wrap footer-grid">
    <p>JailCoin admin · this page sets <code>noindex</code>. Sessions last 12 hours.</p>
    <p><a href="/app/">Public dashboard</a> · <a href="/v1/health">Health</a></p>
  </div>
</footer>

<style>
  .who {
    display: flex;
    align-items: center;
    gap: 0.7rem;
    flex-wrap: wrap;
    margin-left: auto;
  }

  .until {
    font-family: var(--mono);
    font-size: 0.72rem;
    color: var(--faint);
  }

  .stat-value.warn {
    color: var(--red);
  }
</style>
