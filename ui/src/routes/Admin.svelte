<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import { fade, fly } from "svelte/transition";
  import {
    api,
    ApiError,
    explain,
    exportWallets,
    generateWallets,
    importWallets,
    getFaucetStatus,
    getWalletBalances,
    getWallets,
    requestFaucet,
    sendFromWallet,
    unlockWallets,
  } from "../lib/api";
  import { auth } from "../lib/auth.svelte";
  import { ago, chainColor, chainName, num, short, when } from "../lib/format";
  import Login from "../lib/components/Login.svelte";
  import type {
    AdminIssuance,
    AdminStatus,
    AuditRow,
    Award,
    AwardPage,
    Job,
    JobDetail,
    JobLine,
    JobList,
    JobTask,
    BalancesResponse,
    FaucetStatus,
    NetworksResponse,
    Reconciliation,
    SendResponse,
    Treasury,
    WalletBalance,
    WalletRow,
    WalletsResponse,
  } from "../lib/types";

  type AdminTreasury = Treasury & {
    queued_mints?: { chain: string; episodes: number; coins: number }[];
    last_confirmed_block?: { label: string; at: string; mint_root?: string } | null;
  };

  // --- data ------------------------------------------------------------------

  let status = $state<AdminStatus | null>(null);
  let networks = $state<NetworksResponse | null>(null);
  let recon = $state<Reconciliation | null>(null);
  let issuance = $state<AdminIssuance | null>(null);
  let treasury = $state<AdminTreasury | null>(null);
  let payouts = $state<Award[]>([]);
  let audit = $state<AuditRow[]>([]);
  let jobs = $state<Job[]>([]);
  let tasks = $state<JobTask[]>([]);
  let deployEnabled = $state(false);
  let walletBook = $state<WalletsResponse | null>(null);
  let balances = $state<BalancesResponse | null>(null);
  let faucet = $state<FaucetStatus | null>(null);
  let balBusy = $state("");
  let lastSend = $state<SendResponse | null>(null);

  let loading = $state(true);
  let failure = $state("");
  let refreshingNetworks = $state(false);
  let netTab = $state<"testnet" | "mainnet">("testnet");

  // --- the running job and its log -------------------------------------------

  let activeJob = $state<Job | null>(null);
  let lines = $state<JobLine[]>([]);
  let nextLine = 0;
  let logBox: HTMLDivElement | undefined = $state();
  let stick = $state(true);
  let busyPoll = false;
  let pollTimer: number | null = null;
  let clockTimer: number | null = null;
  let now = $state(Date.now());

  // --- small state -----------------------------------------------------------

  let working = $state("");
  let mainnetWord = $state("");
  let walletWord = $state("");
  let walletBusy = $state("");
  // The send form. Amount is a string: it is typed, not computed, and it is sent as a string so the
  // server can check it instead of trusting a float.
  let sendFrom = $state("");
  // The chain name is a family (polygon, base, solana). The network decides which one it means:
  // testnet by default, mainnet only when the user says so and the server allows it.
  let sendNet = $state<"testnet" | "mainnet">("testnet");
  let sendChain = $state("polygon");
  let sendTo = $state("");
  let sendAmount = $state("");
  let sendToken = $state<"native" | "jail">("native");
  let sendWord = $state("");
  let sendBusy = $state(false);
  let faucetRole = $state("deployer");
  let faucetBusy = $state("");
  let importWord = $state("");
  let importVaultText = $state("");
  let importFileName = $state("");
  let copiedRole = $state("");
  let toasts = $state<{ id: number; text: string; kind: "ok" | "error" }[]>([]);
  let toastId = 0;

  const wallet = $derived(auth.current?.wallet ?? "");
  const role = $derived(auth.current?.role ?? "holder");
  const paused = $derived(status?.paused ?? false);
  const localJob = $derived(jobs.find((j) => j.state === "running" && j.kind === "local") ?? null);
  const deployJob = $derived(jobs.find((j) => j.state === "running" && j.kind === "deploy") ?? null);
  const netRows = $derived((networks?.networks ?? []).filter((n) => n.env === netTab));
  const walletRows = $derived(walletBook?.wallets ?? []);
  const missingRoles = $derived(walletBook?.missing ?? []);
  const balanceRows = $derived(balances?.balances ?? []);
  const unreadable = $derived(balanceRows.filter((b) => b.state !== "ok"));
  const faucetChains = $derived(faucet?.chains ?? []);
  const sendableRoles = $derived(walletRows.filter((w) => !!w.address));
  const mainnetSend = $derived(sendNet === "mainnet");
  const vaultState = $derived(!walletBook ? "reading…" : !walletBook.vault.exists ? "not created" : walletBook.vault.locked ? "locked" : "ready");
  const netOk = $derived(netRows.filter((n) => n.ok).length);
  const elapsed = $derived(
    activeJob
      ? Math.max(
          0,
          Math.round(((activeJob.ended_at ? Date.parse(activeJob.ended_at) : now) - Date.parse(activeJob.started_at)) / 1000)
        )
      : 0
  );

  function toast(text: string, kind: "ok" | "error" = "ok"): void {
    const id = ++toastId;
    toasts = [...toasts, { id, text, kind }];
    setTimeout(() => {
      toasts = toasts.filter((t) => t.id !== id);
    }, 5600);
  }

  // --- loads -----------------------------------------------------------------

  async function loadCore(): Promise<void> {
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
      failure = explain(firstBad.reason);
      if (firstBad.reason instanceof ApiError && firstBad.reason.status === 401) auth.drop();
    } else {
      failure = "";
    }
  }

  async function loadJobs(): Promise<void> {
    try {
      const out = await api<JobList>("/api/v1/admin/jobs");
      jobs = out.jobs;
      tasks = out.tasks;
      deployEnabled = out.deploy.enabled;
      const running = out.jobs.find((j) => j.state === "running");
      if (running && (!activeJob || activeJob.id !== running.id)) attach(running, 0);
    } catch (error) {
      if (!failure) failure = explain(error);
    }
  }

  async function loadNetworks(): Promise<void> {
    refreshingNetworks = true;
    try {
      networks = await api<NetworksResponse>("/api/v1/admin/networks");
    } catch (error) {
      toast(explain(error), "error");
    } finally {
      refreshingNetworks = false;
    }
  }

  async function loadWallets(): Promise<void> {
    try {
      walletBook = await getWallets();
    } catch (error) {
      if (!failure) failure = explain(error);
    }
  }

  async function loadAll(): Promise<void> {
    if (!auth.signedIn) return;
    loading = true;
    await Promise.all([loadCore(), loadJobs(), loadNetworks(), loadWallets(), loadBalances(), loadFaucet()]);
    loading = false;
  }

  // --- jobs ------------------------------------------------------------------

  function attach(job: Job, since: number): void {
    activeJob = job;
    lines = [];
    nextLine = since;
    stick = true;
    startPoll(job.id);
  }

  function startPoll(id: string): void {
    stopPoll();
    pollTimer = window.setInterval(() => void pollJob(id), 900);
  }

  function stopPoll(): void {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  async function pollJob(id: string): Promise<void> {
    if (busyPoll) return;
    busyPoll = true;
    try {
      const out = await api<JobDetail>(`/api/v1/admin/jobs/${id}?since=${nextLine}`);
      if (out.lines.length) {
        lines = [...lines, ...out.lines].slice(-2000);
        nextLine = out.next;
        scrollLog();
      }
      activeJob = out.job;
      if (out.done) {
        stopPoll();
        jobs = jobs.map((j) => (j.id === out.job.id ? out.job : j));
        await loadCore();
        await loadJobs();
        toast(
          out.job.state === "done"
            ? `${out.job.label}: ${out.job.summary ?? "finished"}`
            : `${out.job.label}: ${out.job.state} — ${out.job.summary ?? "see the log"}`,
          out.job.state === "done" ? "ok" : "error"
        );
      }
    } catch (error) {
      stopPoll();
      toast(explain(error), "error");
    } finally {
      busyPoll = false;
    }
  }

  function scrollLog(): void {
    if (!stick || !logBox) return;
    requestAnimationFrame(() => {
      if (logBox) logBox.scrollTop = logBox.scrollHeight;
    });
  }

  function onScroll(): void {
    if (!logBox) return;
    stick = logBox.scrollHeight - logBox.scrollTop - logBox.clientHeight < 40;
  }

  async function startTask(task: string, confirm?: string): Promise<void> {
    working = task;
    try {
      const out = await api<{ job: Job }>("/api/v1/admin/jobs", {
        method: "POST",
        body: confirm ? { task, confirm } : { task },
      });
      jobs = [out.job, ...jobs];
      attach(out.job, 0);
      toast(`${out.job.label} started.`, "ok");
      window.setTimeout(() => void loadJobs(), 1200);
    } catch (error) {
      const message =
        error instanceof ApiError && error.code === "deploy_disabled"
          ? "Deploys are off: set GITHUB_TOKEN (actions: write) and GITHUB_REPO on the server."
          : error instanceof ApiError && error.code === "confirm_required"
            ? `Type ${task === "deploy-mainnet" ? "deploy-mainnet" : "deploy"} in the confirm box first.`
            : explain(error);
      toast(message, "error");
    } finally {
      working = "";
    }
  }

  async function cancelJob(): Promise<void> {
    if (!activeJob) return;
    try {
      const out = await api<{ job: Job }>(`/api/v1/admin/jobs/${activeJob.id}/cancel`, { method: "POST", body: {} });
      activeJob = out.job;
      toast("Cancel sent. The step stops at the next safe point.", "ok");
    } catch (error) {
      toast(explain(error), "error");
    }
  }

  function openJob(job: Job): void {
    attach(job, 0);
    void pollJob(job.id);
  }

  async function setPaused(action: "pause" | "resume"): Promise<void> {
    const verb = action === "pause" ? "Pause minting and awards?" : "Resume minting and awards?";
    if (!window.confirm(`${verb} This writes an audit row.`)) return;
    working = action;
    try {
      const out = await api<{ paused: boolean }>(`/api/v1/admin/system/${action}`, { method: "POST", body: {} });
      toast(out.paused ? "The minter is paused." : "The minter is running.", "ok");
      await loadCore();
    } catch (error) {
      toast(explain(error), "error");
    } finally {
      working = "";
    }
  }

  // --- wallets ---------------------------------------------------------------

  function roleLabel(role: string): string {
    return role
      .split("-")
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(" ");
  }

  async function copyAddress(row: WalletRow): Promise<void> {
    if (!row.address) return;
    try {
      await navigator.clipboard.writeText(row.address);
      copiedRole = row.role;
      window.setTimeout(() => {
        if (copiedRole === row.role) copiedRole = "";
      }, 1600);
    } catch {
      toast("The browser blocked the clipboard. Select the address and copy it by hand.", "error");
    }
  }

  async function generateWalletSet(): Promise<void> {
    walletBusy = "generate";
    try {
      const out = await generateWallets("generate");
      walletWord = "";
      toast(`${out.wallets.length} wallets created. Copy the vault file before you send anything.`, "ok");
      await loadWallets();
    } catch (error) {
      const message =
        error instanceof ApiError && error.code === "vault_exists"
          ? "A vault already exists. Neither this button nor a new deploy replaces it."
          : error instanceof ApiError && error.code === "passphrase_missing"
            ? "Set WALLET_PASSPHRASE on the server, then press Generate again."
            : error instanceof ApiError && error.code === "confirm_required"
              ? "Type generate in the confirm box first."
              : explain(error);
      toast(message, "error");
    } finally {
      walletBusy = "";
    }
  }

  // Import. The file is the one the Download button saved, and the server checks it against
  // WALLET_PASSPHRASE before it writes anything.
  async function pickVaultFile(event: Event): Promise<void> {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    importFileName = file?.name ?? "";
    if (!file) {
      importVaultText = "";
      return;
    }
    if (file.size > 6000) {
      importVaultText = "";
      toast("That file is too big for a vault. Pick the wallets.vault.json file you downloaded.", "error");
      return;
    }
    importVaultText = await file.text();
  }

  async function importWalletSet(): Promise<void> {
    walletBusy = "import";
    try {
      const out = await importWallets(importVaultText);
      importVaultText = "";
      importFileName = "";
      importWord = "";
      toast(`${out.wallets.length} wallets imported. Download the file once more and keep it safe.`, "ok");
      await loadWallets();
    } catch (error) {
      const message =
        error instanceof ApiError && error.code === "passphrase_mismatch"
          ? "That file was made with another passphrase. Set WALLET_PASSPHRASE to the one it was made with."
          : error instanceof ApiError && error.code === "vault_exists"
            ? "A vault is already here. An import never replaces one: move the file away first."
            : error instanceof ApiError && error.code === "bad_vault"
              ? "That file is not a jailcoin vault."
              : error instanceof ApiError && error.code === "passphrase_missing"
                ? "Set WALLET_PASSPHRASE on the server, then import again."
                : explain(error);
      toast(message, "error");
    } finally {
      walletBusy = "";
    }
  }

  async function checkPassphrase(): Promise<void> {
    walletBusy = "unlock";
    try {
      await unlockWallets();
      toast("The passphrase on the server opens the vault.", "ok");
      await loadWallets();
    } catch (error) {
      const message =
        error instanceof ApiError && error.code === "passphrase_wrong"
          ? "WALLET_PASSPHRASE on the server does not open this vault. Fix it before a mint."
          : error instanceof ApiError && error.code === "vault_missing"
            ? "There is no vault file yet. Generate the wallets first."
            : explain(error);
      toast(message, "error");
    } finally {
      walletBusy = "";
    }
  }

  async function downloadVault(): Promise<void> {
    walletBusy = "export";
    try {
      const out = await exportWallets();
      const bytes = Uint8Array.from(atob(out.data), (c) => c.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = out.name || "wallets.vault.json";
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      toast("Encrypted vault downloaded. Keep it, and keep the passphrase somewhere else.", "ok");
    } catch (error) {
      toast(explain(error), "error");
    } finally {
      walletBusy = "";
    }
  }

  // --- balances --------------------------------------------------------------

  function balRows(role: string): WalletBalance[] {
    return balanceRows.filter((b) => b.role === role);
  }

  // One entry per chain, so a deployer with gas on two chains shows both. A chain that could not
  // be read shows "—": a zero would be a lie, and a wrong zero is worse than a dash.
  function gasText(role: string): string {
    const rows = balRows(role);
    if (!rows.length) return "—";
    return rows.map((b) => (b.state === "ok" ? `${b.native.amount} ${b.native.symbol}` : "—")).join(" · ");
  }

  function jailText(role: string): string {
    const rows = balRows(role);
    if (!rows.length) return "—";
    if (rows.every((b) => !b.token)) return "no token";
    return rows.map((b) => (b.state === "ok" && b.token ? `${b.token.amount} ${b.token.symbol}` : "—")).join(" · ");
  }

  async function loadBalances(quiet = true): Promise<void> {
    balBusy = "balances";
    try {
      balances = await getWalletBalances();
    } catch (error) {
      if (!quiet) toast(explain(error), "error");
    } finally {
      balBusy = "";
    }
  }

  async function loadFaucet(): Promise<void> {
    try {
      faucet = await getFaucetStatus();
    } catch {
      faucet = null;
    }
  }

  // --- send -------------------------------------------------------------------

  // The chain follows the wallet, so the form cannot ask for JAIL on the wrong chain.
  function pickWallet(role: string): void {
    sendFrom = role;
    const known = balRows(role)[0]?.chain;
    if (known) sendChain = known;
    else if (role.startsWith("solana")) sendChain = "solana";
    else if (role.endsWith("base")) sendChain = "base";
    else sendChain = "polygon";
    if (sendChain === "solana") sendToken = "native";
  }

  function sendError(error: unknown): string {
    if (!(error instanceof ApiError)) return explain(error);
    switch (error.code) {
      case "vault_locked":
        return "The vault has no key: set WALLET_PASSPHRASE on the server, then press Check the passphrase.";
      case "mainnet_disabled":
        return "Mainnet sends are off. Set WALLET_MAINNET_SEND=1 on the server if you mean it.";
      case "mainnet_treasury":
        return "On mainnet the treasury is a Safe, so the server holds no treasury key and cannot send from it.";
      case "over_cap":
        return "That is over the per-send cap. Raise WALLET_SEND_CAP on the server, or send less.";
      case "bad_address":
      case "bad_amount":
        return error.message;
      case "solana_token_unsupported":
        return "JAIL on Solana is not built yet. Send gas (SOL) there for now.";
      default:
        return explain(error);
    }
  }

  async function send(): Promise<void> {
    sendBusy = true;
    lastSend = null;
    try {
      const out = await sendFromWallet({
        from: sendFrom,
        chain: sendChain,
        net: sendNet,
        to: sendTo.trim(),
        amount: sendAmount.trim(),
        token: sendToken,
        confirm: "send",
      });
      lastSend = out;
      sendWord = "";
      sendAmount = "";
      toast(`Sent to ${short(out.to)} on ${chainName(out.chain)}.`, "ok");
      await loadBalances();
    } catch (error) {
      toast(sendError(error), "error");
    } finally {
      sendBusy = false;
    }
  }

  // --- test gas ---------------------------------------------------------------

  async function dripFaucet(chain: string): Promise<void> {
    faucetBusy = chain;
    try {
      const out = await requestFaucet(faucetRole, chain);
      if (out.url) window.open(out.url, "_blank", "noopener");
      toast(out.url ? `Faucet sent. A tab opened with the transaction.` : `The faucet answered for ${chain}.`, "ok");
      await loadBalances();
    } catch (error) {
      const message =
        error instanceof ApiError && error.code === "too_soon"
          ? "This wallet asked too recently. Wait for the faucet cooldown."
          : error instanceof ApiError && error.code === "faucet_failed"
            ? `${error.message}. Use the manual faucet link instead.`
            : explain(error);
      toast(message, "error");
    } finally {
      faucetBusy = "";
    }
  }

  // --- lifecycle -------------------------------------------------------------

  onMount(() => {
    if (auth.signedIn) void loadAll();
    clockTimer = window.setInterval(() => {
      now = Date.now();
    }, 1000);
  });

  onDestroy(() => {
    stopPoll();
    if (clockTimer !== null) clearInterval(clockTimer);
  });

  const taskCopy: Record<string, { hint: string; icon: string }> = {
    scrape: { hint: "Crawl the 278 roster pages, then ingest, anchor and build the batch. Sends nothing.", icon: "↓" },
    block: { hint: "Ingest the newest snapshot and anchor it. Use this after a scrape, or to re-run a block.", icon: "◇" },
    reconcile: { hint: "Compare the ledger with the chains, dry run. No keys, no network writes.", icon: "≡" },
    "deploy-testnet": { hint: "Run the deploy-testnet workflow: Amoy and Base Sepolia.", icon: "⇡" },
    "deploy-mainnet": { hint: "Run the deploy-mainnet workflow. It waits for the mainnet environment approval.", icon: "⇈" },
  };
</script>

<div class="shell">
  <header class="header">
    <div class="wrap header-inner">
      <a class="brand" href="/app/"><span class="mark">J</span>JailCoin</a>
      <span class="pill" class:admin={role === "admin"}>{role === "admin" ? "admin" : role}</span>
      {#if status}
        <span class="pill" class:ok={!paused} class:warn={paused}>
          {paused ? "paused" : "running"}
        </span>
      {/if}
      <nav class="nav" aria-label="Sections">
        <a href="#networks">Networks</a>
        <a href="#actions">Actions</a>
        <a href="#wallets">Wallets</a>
        <a href="#log">Log</a>
        <a href="#audit">Audit</a>
        <a href="/app/">Public</a>
      </nav>
    </div>
  </header>

  <main class="wrap">
    {#if !auth.signedIn}
      <div class="login-wrap reveal">
        <Login />
      </div>
    {:else}
      <section class="hero reveal">
        <div>
          <p class="eyebrow">Operator console</p>
          <h1>Control room</h1>
          <p class="lede">
            One ledger, three chains, two networks. Everything here is written to the audit log, and nothing
            here can mint on its own.
          </p>
        </div>
        <div class="session card">
          <div class="session-row">
            <span class="pill admin">{role}</span>
            <code title={wallet}>{short(wallet, 8, 6)}</code>
          </div>
          <p class="meta">session until {when(auth.current?.expires_at)}</p>
          <div class="session-actions">
            <button class="act ghost" onclick={() => loadAll()} disabled={loading}>
              {#if loading}<span class="spinner"></span>{:else}↻{/if} Refresh
            </button>
            <button
              class="act ghost"
              onclick={() => {
                void api("/api/v1/auth/logout", { method: "POST", body: {} }).catch(() => {});
                auth.drop();
                stopPoll();
              }}>Sign out</button
            >
          </div>
          {#if status}
            <p class="meta">
              last block {status.last_block?.label ?? "—"} · {ago(status.last_block?.at)} · schema
              {status.schema_version ?? "—"}
            </p>
          {/if}
        </div>
      </section>

      {#if failure}
        <p class="banner" transition:fade>{failure}</p>
      {/if}

      <!-- KPI row ------------------------------------------------------------->
      <section class="grid kpis">
        {#each [
          { k: "Minter", v: paused ? "Paused" : "Running", s: paused ? "no new awards" : "awards open" },
          { k: "Queued mints", v: status?.queued_mints ?? 0, s: "minted in the ledger, not on a chain" },
          { k: "Unconfirmed", v: status?.unconfirmed_mints ?? 0, s: "sent, waiting for depth" },
          { k: "Pending changes", v: status?.pending_changes ?? 0, s: "roster edits held for review" },
          { k: "Blocks", v: issuance?.totals?.blocks ?? 0, s: "one crawl each" },
          { k: "Coins minted", v: issuance?.totals?.coins ?? 0, s: "treasury holds them" },
        ] as item, i}
          <div class="card stat reveal" style="--delay:{i * 40}ms">
            <p class="card-label">{item.k}</p>
            <p class="stat-value">{typeof item.v === "number" ? num(item.v) : item.v}</p>
            <p class="meta">{item.s}</p>
          </div>
        {/each}
      </section>

      <!-- networks ------------------------------------------------------------>
      <section class="section" id="networks">
        <div class="section-head">
          <span class="eyebrow">01 · networks</span>
          <h2>Devnet and mainnet</h2>
          <div class="head-tools">
            <div class="tabs" role="tablist" aria-label="Network">
              <button role="tab" aria-selected={netTab === "testnet"} onclick={() => (netTab = "testnet")}>
                Devnet {networks ? `· ${(networks.networks ?? []).filter((n) => n.env === "testnet" && n.ok).length}/3` : ""}
              </button>
              <button role="tab" aria-selected={netTab === "mainnet"} onclick={() => (netTab = "mainnet")}>
                Mainnet {networks ? `· ${(networks.networks ?? []).filter((n) => n.env === "mainnet" && n.ok).length}/3` : ""}
              </button>
            </div>
            <button class="act ghost" onclick={() => loadNetworks()} disabled={refreshingNetworks}>
              {#if refreshingNetworks}<span class="spinner"></span>{:else}↻{/if} Check now
            </button>
          </div>
        </div>

        <div class="card pad-lg">
          <div class="card-head">
            <span class="card-label">
              {netTab === "testnet" ? "testnets: amoy, base sepolia, solana devnet" : "mainnets: polygon, base, solana"}
            </span>
            <span class="meta">
              {#if networks}
                {netOk}/{netRows.length} answering · checked {ago(networks.checked_at)} ·
                Tatum {networks.tatum ? "on" : "off"}
              {:else}
                reading…
              {/if}
            </span>
          </div>

          <div class="net" transition:fade={{ duration: 180 }}>
            {#each netRows as row (row.chain)}
              <div class="net-row">
                <div class="who">
                  <span class="dot" class:ok={row.ok} class:bad={!row.ok} class:idle={!row.ok}></span>
                  <b style="color:{chainColor(row.chain === "amoy" ? "polygon" : row.chain === "baseSepolia" ? "base" : row.chain === "solanaDevnet" ? "solana" : row.chain)}">
                    {row.label}
                  </b>
                </div>
                <span class="meta">{row.chain_id !== null ? `chain ${row.chain_id}` : row.env === "testnet" ? "devnet" : "mainnet"}</span>
                <span class="meta">{row.block !== null ? `block ${num(row.block)}` : "—"}</span>
                <span class="meta">{row.latency_ms !== null ? `${row.latency_ms} ms` : row.source === "none" ? "no RPC" : "—"}</span>
                <span class="meta" title={row.token.address ?? "no token address set"}>
                  token {row.token.deployed === true ? "deployed" : row.token.deployed === false ? "missing" : "unset"}
                </span>
                {#if row.error}
                  <span class="err">{row.error}</span>
                {:else if row.rpc_host}
                  <span class="meta">{row.rpc_host} · {row.source}</span>
                {/if}
              </div>
            {/each}
            {#if !networks}
              <p class="state">Reading the six networks…</p>
            {/if}
          </div>
        </div>
      </section>

      <!-- actions ------------------------------------------------------------->
      <section class="section" id="actions">
        <div class="section-head">
          <span class="eyebrow">02 · actions</span>
          <h2>Run the cycle, or ship it</h2>
          <span class="meta">
            {#if localJob}
              a local job is running: {localJob.label}
            {:else if deployJob}
              a deploy is running: {deployJob.label}
            {:else}
              nothing running
            {/if}
          </span>
        </div>

        <div class="actions">
          {#each ["scrape", "block", "reconcile"] as task}
            <div class="card action reveal">
              <div class="action-head">
                <span class="glyph" aria-hidden="true">{taskCopy[task].icon}</span>
                <div>
                  <p class="action-title">{tasks.find((t) => t.task === task)?.label ?? task}</p>
                  <p class="meta">{taskCopy[task].hint}</p>
                </div>
              </div>
              <button
                class="act primary"
                disabled={Boolean(localJob) || working === task}
                onclick={() => startTask(task)}
              >
                {#if working === task}<span class="spinner"></span>{:else}▶{/if}
                Run {task}
              </button>
            </div>
          {/each}
        </div>

        <div class="deploys">
          <div class="card pad-lg deploy reveal">
            <div class="card-head">
              <span class="card-label">devnets</span>
              <span class="pill" class:ok={networks?.networks.some((n) => n.env === "testnet" && n.ok)}>
                {(networks?.networks ?? []).some((n) => n.env === "testnet" && n.ok) ? "reachable" : "unreachable"}
              </span>
            </div>
            <p class="meta">{taskCopy["deploy-testnet"].hint}</p>
            <button
              class="act primary"
              disabled={!deployEnabled || Boolean(deployJob) || working === "deploy-testnet"}
              onclick={() => startTask("deploy-testnet", "deploy")}
            >
              {#if working === "deploy-testnet"}<span class="spinner"></span>{:else}⇡{/if}
              Deploy devnet
            </button>
            {#if !deployEnabled}
              <p class="meta warn-text">Off: set GITHUB_TOKEN and GITHUB_REPO on the server.</p>
            {/if}
          </div>

          <div class="card pad-lg deploy reveal" style="--delay:60ms">
            <div class="card-head">
              <span class="card-label">mainnets</span>
              <span class="pill warn">real funds</span>
            </div>
            <p class="meta">{taskCopy["deploy-mainnet"].hint}</p>
            <label class="field-label" for="confirm-mainnet">Type deploy-mainnet to confirm</label>
            <input id="confirm-mainnet" bind:value={mainnetWord} placeholder="deploy-mainnet" autocomplete="off" spellcheck="false" />
            <button
              class="act danger"
              disabled={!deployEnabled || Boolean(deployJob) || mainnetWord.trim() !== "deploy-mainnet" || working === "deploy-mainnet"}
              onclick={() => startTask("deploy-mainnet", "deploy-mainnet")}
            >
              {#if working === "deploy-mainnet"}<span class="spinner"></span>{:else}⇈{/if}
              Deploy mainnet
            </button>
          </div>

          <div class="card pad-lg deploy reveal" style="--delay:120ms">
            <div class="card-head">
              <span class="card-label">minter</span>
              <span class="pill" class:ok={!paused} class:warn={paused}>{paused ? "paused" : "running"}</span>
            </div>
            <p class="meta">Pause stops new awards and mints at once. Every press writes an audit row.</p>
            <div class="row">
              <button class="act danger" disabled={paused || working === "pause"} onclick={() => setPaused("pause")}>Pause</button>
              <button class="act" disabled={!paused || working === "resume"} onclick={() => setPaused("resume")}>Resume</button>
            </div>
          </div>
        </div>
      </section>

      <!-- wallets -------------------------------------------------------------->
      <section class="section" id="wallets">
        <div class="section-head">
          <span class="eyebrow">03 · wallets</span>
          <h2>The keys the cycle signs with</h2>
          <span class="meta">
            {#if walletBook}
              vault {vaultState} · {walletBook.vault.passphrase_set ? "passphrase set" : "passphrase missing"}
            {:else}
              reading…
            {/if}
          </span>
        </div>

        <div class="card pad-lg">
          <div class="card-head">
            <span class="card-label">generated by the tatum wallet provider</span>
            <span class="pill" class:ok={vaultState === "ready"} class:warn={vaultState === "locked" || vaultState === "not created"}>{vaultState}</span>
            <button
              class="act ghost small"
              disabled={balBusy === "balances" || !walletBook?.vault.exists}
              title="Read the gas and JAIL balance of every wallet again"
              onclick={() => loadBalances(false)}
            >
              {#if balBusy === "balances"}<span class="spinner"></span>{:else}↻{/if}
              Balances
            </button>
          </div>

          <p class="meta">
            {#if walletBook}
              {walletBook.vault.exists ? `vault ${walletBook.vault.path}` : `no vault yet: ${walletBook.vault.path}`}{walletBook.vault.created_at
                ? ` · created ${when(walletBook.vault.created_at)}`
                : ""}{walletBook.on_disk === false ? ` · not on the data disk ${walletBook.data_dir ?? ""}: a deploy will lose it` : ""}
            {:else}
              reading the vault…
            {/if}
          </p>

          {#if walletBook && !walletBook.vault.exists && (walletBook.known ?? []).length > 0}
            <p class="meta warn-text">
              The vault file is missing. These addresses are the wallets this server made, listed from a
              separate public record. The keys are only in the vault file or one of its backups, so restore
              the file. Do not generate again: a new vault would lose these wallets for good.
            </p>
            <div class="table-wrap">
              <table class="data">
                <thead>
                  <tr>
                    <th scope="col">Wallet</th>
                    <th scope="col">Chain</th>
                    <th scope="col">Address</th>
                  </tr>
                </thead>
                <tbody>
                  {#each walletBook.known ?? [] as w (w.role)}
                    <tr>
                      <td>{w.label ?? roleLabel(w.role)}</td>
                      <td class="meta">{w.chain === "evm" ? "evm" : chainName(w.chain)}</td>
                      <td><code>{w.address ?? "—"}</code></td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          {/if}

          <div class="table-wrap">
            <table class="data">
              <thead>
                <tr>
                  <th scope="col">Wallet</th>
                  <th scope="col">Chain</th>
                  <th scope="col">Address</th>
                  <th scope="col" class="num">Gas</th>
                  <th scope="col" class="num">JAIL</th>
                  <th scope="col" class="num">Index</th>
                  <th scope="col"></th>
                </tr>
              </thead>
              <tbody>
                {#each walletRows as row (row.role)}
                  <tr>
                    <td>{row.label ?? roleLabel(row.role)}</td>
                    <td class="meta">{row.chain === "evm" ? "evm" : chainName(row.chain)}</td>
                    <td><code title={row.address ?? ""}>{row.address ?? "—"}</code></td>
                    <td class="num bal" title={balRows(row.role).map((b) => `${chainName(b.chain)}: ${b.state}`).join("\n")}>{gasText(row.role)}</td>
                    <td class="num bal">{jailText(row.role)}</td>
                    <td class="num">{row.index}</td>
                    <td class="cell-act">
                      <button class="act ghost small" onclick={() => copyAddress(row)}>
                        {copiedRole === row.role ? "Copied" : "Copy"}
                      </button>
                    </td>
                  </tr>
                {/each}
                {#each missingRoles as role (role)}
                  <tr class="is-missing">
                    <td>{roleLabel(role)}</td>
                    <td class="meta">{role.startsWith("solana") ? "solana" : "evm"}</td>
                    <td><code>—</code></td>
                    <td class="num bal">—</td>
                    <td class="num bal">—</td>
                    <td class="num">—</td>
                    <td class="cell-act"><span class="pill warn">missing</span></td>
                  </tr>
                {/each}
                {#if walletRows.length === 0 && missingRoles.length === 0}
                  <tr><td colspan="7" class="empty">No wallet in the vault yet.</td></tr>
                {/if}
              </tbody>
            </table>
          </div>

          {#if unreadable.length}
            <p class="meta warn-text wallet-warn">
              No balance for {unreadable.map((b) => `${roleLabel(b.role)} (${b.state})`).join(", ")}. Set a node for that
              chain, then press Balances.
            </p>
          {/if}

          <div class="wallet-tools">
            {#if walletBook && !walletBook.vault.exists}
              <div class="wallet-gen">
                <label class="field-label" for="confirm-wallets">Type generate to confirm</label>
                <input id="confirm-wallets" bind:value={walletWord} placeholder="generate" autocomplete="off" spellcheck="false" />
                <button
                  class="act primary"
                  disabled={walletWord.trim() !== "generate" || !walletBook.vault.passphrase_set || walletBusy === "generate" || (walletBook.known ?? []).length > 0}
                  onclick={() => generateWalletSet()}
                >
                  {#if walletBusy === "generate"}<span class="spinner"></span>{:else}✚{/if}
                  Generate all wallets
                </button>
              </div>
              {#if !walletBook.vault.passphrase_set}
                <p class="meta warn-text">
                  Set WALLET_PASSPHRASE on the server before you generate. The file is encrypted with it, and nothing
                  can open the file without it.
                </p>
              {/if}
              <div class="wallet-gen import-vault">
                <label class="field-label" for="vault-file">Or put back a vault you downloaded</label>
                <input id="vault-file" type="file" accept=".json,application/json" onchange={pickVaultFile} />
                <input bind:value={importWord} placeholder="import" autocomplete="off" spellcheck="false" />
                <button
                  class="act ghost"
                  disabled={importWord.trim() !== "import" || !importVaultText || !walletBook.vault.passphrase_set || walletBusy === "import"}
                  onclick={() => importWalletSet()}
                >
                  {#if walletBusy === "import"}<span class="spinner"></span>{:else}↑{/if}
                  {importFileName ? `Import ${importFileName}` : "Import a vault"}
                </button>
              </div>
            {:else}
              <button class="act" disabled={!walletBook?.vault.exists || walletBusy === "unlock"} onclick={() => checkPassphrase()}>
                {#if walletBusy === "unlock"}<span class="spinner"></span>{:else}✓{/if}
                Check the passphrase
              </button>
              <button class="act ghost" disabled={!walletBook?.vault.exists || walletBusy === "export"} onclick={() => downloadVault()}>
                {#if walletBusy === "export"}<span class="spinner"></span>{:else}↓{/if}
                Download encrypted vault
              </button>
              <span class="meta">
                Keep that file. The Import button on a server with no vault uses it, and the passphrase on that
                server must be the same one.
              </span>
            {/if}
          </div>

          {#if walletBook?.vault.exists && !walletBook.vault.locked}
            <div class="wallet-split">
              <div class="wallet-block">
                <span class="card-label">send from a wallet</span>
                <div class="send-grid">
                  <label class="field-label" for="send-from">Wallet</label>
                  <select id="send-from" value={sendFrom} onchange={(event) => pickWallet(event.currentTarget.value)}>
                    <option value="">Pick a wallet</option>
                    {#each sendableRoles as w (w.role)}
                      <option value={w.role}>{w.label ?? roleLabel(w.role)}</option>
                    {/each}
                  </select>

                  <label class="field-label" for="send-net">Network</label>
                  <select id="send-net" bind:value={sendNet}>
                    <option value="testnet">devnet</option>
                    <option value="mainnet">mainnet</option>
                  </select>

                  <label class="field-label" for="send-chain">Chain</label>
                  <select id="send-chain" bind:value={sendChain}>
                    <option value="polygon">{sendNet === "mainnet" ? "Polygon" : "Polygon Amoy"}</option>
                    <option value="base">{sendNet === "mainnet" ? "Base" : "Base Sepolia"}</option>
                    <option value="solana">{sendNet === "mainnet" ? "Solana" : "Solana devnet"}</option>
                  </select>

                  <label class="field-label" for="send-token">Asset</label>
                  <select id="send-token" bind:value={sendToken}>
                    <option value="native">gas</option>
                    <option value="jail">JAIL</option>
                  </select>

                  <label class="field-label" for="send-to">To</label>
                  <input id="send-to" bind:value={sendTo} placeholder="0x…" autocomplete="off" spellcheck="false" />

                  <label class="field-label" for="send-amount">Amount</label>
                  <input id="send-amount" bind:value={sendAmount} placeholder="0.01" inputmode="decimal" autocomplete="off" />
                </div>

                {#if mainnetSend}
                  <p class="meta warn-text">
                    Mainnet spends real money, and the treasury role cannot send there: the Safe holds it. Check the
                    chain and the address before you press Send.
                  </p>
                {/if}

                <div class="wallet-gen">
                  <label class="field-label" for="confirm-send">Type send to confirm</label>
                  <input id="confirm-send" bind:value={sendWord} placeholder="send" autocomplete="off" spellcheck="false" />
                  <button
                    class="act primary"
                    disabled={!sendFrom || !sendTo.trim() || !sendAmount.trim() || sendWord.trim() !== "send" || sendBusy}
                    onclick={() => send()}
                  >
                    {#if sendBusy}<span class="spinner"></span>{:else}→{/if}
                    Send
                  </button>
                </div>

                {#if lastSend}
                  <p class="meta">
                    Sent {lastSend.amount} on {chainName(lastSend.chain)} to {short(lastSend.to)}.
                    {#if lastSend.explorer}
                      <a href={lastSend.explorer} target="_blank" rel="noreferrer">See the transaction</a>
                    {/if}
                  </p>
                {/if}
              </div>

              <div class="wallet-block">
                <span class="card-label">fund these wallets with test gas</span>
                <div class="wallet-gen">
                  <label class="field-label" for="faucet-role">Wallet to fund</label>
                  <select id="faucet-role" bind:value={faucetRole}>
                    {#each sendableRoles as w (w.role)}
                      <option value={w.role}>{w.label ?? roleLabel(w.role)}</option>
                    {/each}
                  </select>
                </div>

                {#if faucet?.enabled}
                  <div class="row">
                    {#each faucetChains as c (c.chain)}
                      <button class="act" disabled={faucetBusy === c.chain} onclick={() => dripFaucet(c.chain)}>
                        {#if faucetBusy === c.chain}<span class="spinner"></span>{:else}⛽{/if}
                        {c.label}
                      </button>
                    {/each}
                  </div>
                {:else}
                  <div class="row">
                    {#each faucetChains as c (c.chain)}
                      <a class="act ghost" href={c.manual_url} target="_blank" rel="noreferrer">{c.label} faucet</a>
                    {/each}
                  </div>
                  <p class="meta">
                    Set FAUCET_API_KEY on the server to drip from here. Until then these buttons open the faucet page.
                  </p>
                {/if}
              </div>
            </div>
          {/if}

          <p class="meta wallet-note">
            The keys stay on the server and never reach this page. The file is encrypted with WALLET_PASSPHRASE, so
            keep a copy of the file and keep the passphrase somewhere else. A new deploy does not replace the file: it
            sits on the data disk next to the ledger.
          </p>
        </div>
      </section>

      <!-- live log ------------------------------------------------------------>
      <section class="section" id="log">
        <div class="section-head">
          <span class="eyebrow">04 · live log</span>
          <h2>Watch a job</h2>
          {#if activeJob}
            <span class="meta">
              {activeJob.id} · {elapsed}s · {activeJob.line_count} lines
            </span>
          {/if}
        </div>

        {#if activeJob}
          <div class="card pad-lg logcard" transition:fade={{ duration: 200 }}>
            <div class="log-head">
              <div class="log-title">
                {#if activeJob.state === "running"}
                  <span class="spinner"></span>
                {:else}
                  <span class="dot" class:ok={activeJob.state === "done"} class:bad={activeJob.state !== "done"}></span>
                {/if}
                <b>{activeJob.label}</b>
                <span class="pill" class:ok={activeJob.state === "done"} class:warn={activeJob.state === "failed" || activeJob.state === "cancelled"}>
                  {activeJob.state}
                </span>
                <span class="meta">{activeJob.detail ?? activeJob.summary ?? "running"}</span>
              </div>
              {#if activeJob.can_cancel}
                <button class="act ghost" onclick={() => cancelJob()}>Stop</button>
              {/if}
            </div>

            <div class="progress" class:working={activeJob.state === "running"}>
              <div
                class="bar"
                style="width:{activeJob.state === 'done' ? 100 : (activeJob.progress ?? 8)}%"
              ></div>
            </div>

            <div class="log" bind:this={logBox} onscroll={onScroll} role="log" aria-live="polite">
              {#each lines as line (line.n)}
                <div
                  class="line"
                  class:err={line.stream === "err"}
                  class:step={line.text.startsWith("===")}
                  transition:fade={{ duration: 120 }}
                >
                  <span class="n">{line.n}</span>
                  <span class="t">{line.at.slice(11, 19)}</span>
                  <span class="text">{line.text}</span>
                </div>
              {/each}
            </div>
            {#if !stick}
              <button class="act ghost jump" onclick={() => { stick = true; scrollLog(); }}>Jump to the newest line ↓</button>
            {/if}
          </div>
        {:else}
          <div class="card pad-lg">
            <p class="state">No job open. Press a button above, or pick a run from the history.</p>
          </div>
        {/if}

        <div class="card pad-lg history">
          <div class="card-head">
            <span class="card-label">recent runs</span>
            <span class="meta">{jobs.length} kept in memory</span>
          </div>
          {#if jobs.length === 0}
            <p class="state">No run yet in this session.</p>
          {:else}
            <div class="table-wrap">
              <table class="data">
                <thead>
                  <tr>
                    <th scope="col">Task</th>
                    <th scope="col">State</th>
                    <th scope="col">Started</th>
                    <th scope="col" class="num">Lines</th>
                    <th scope="col">Summary</th>
                    <th scope="col"></th>
                  </tr>
                </thead>
                <tbody>
                  {#each jobs as job (job.id)}
                    <tr>
                      <td><code>{job.task}</code></td>
                      <td>
                        <span class="pill" class:ok={job.state === "done"} class:warn={job.state === "failed" || job.state === "cancelled"}>
                          {job.state}
                        </span>
                      </td>
                      <td>{when(job.started_at)}</td>
                      <td class="num">{num(job.line_count)}</td>
                      <td>{job.summary ?? "—"}</td>
                      <td><button class="act ghost small" onclick={() => openJob(job)}>Open</button></td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          {/if}
        </div>
      </section>

      <!-- reconciliation, issuance, treasury ---------------------------------->
      <section class="section">
        <div class="section-head">
          <span class="eyebrow">05 · ledger</span>
          <h2>Ledger and treasury, per chain</h2>
          <span class="meta">{recon ? `checked ${ago(recon.checked_at)}` : "reading…"}</span>
        </div>
        <div class="grid two">
          <div class="card pad-lg">
            <div class="card-head">
              <span class="card-label">reconciliation</span>
              <span class="pill" class:ok={recon?.chain_check}>{recon?.chain_check ? "chain read" : "ledger only"}</span>
            </div>
            <div class="table-wrap">
              <table class="data">
                <thead>
                  <tr>
                    <th scope="col">Chain</th>
                    <th scope="col" class="num">Ledger</th>
                    <th scope="col" class="num">Awarded</th>
                    <th scope="col" class="num">Treasury</th>
                  </tr>
                </thead>
                <tbody>
                  {#each recon?.chains ?? [] as c (c.chain)}
                    <tr>
                      <td><span class="dot" style="background:{chainColor(c.chain)}"></span> {chainName(c.chain)}</td>
                      <td class="num">{num(c.ledger_supply)}</td>
                      <td class="num">{num(c.awarded)}</td>
                      <td class="num">{num(c.treasury_balance)}</td>
                    </tr>
                  {:else}
                    <tr><td colspan="4" class="empty">No reconciliation row yet.</td></tr>
                  {/each}
                </tbody>
              </table>
            </div>
            {#if recon?.note}<p class="meta">{recon.note}</p>{/if}
          </div>

          <div class="card pad-lg">
            <div class="card-head">
              <span class="card-label">next batch</span>
              <span class="meta">cap {num(issuance?.daily_mint_cap)}/day</span>
            </div>
            <div class="table-wrap">
              <table class="data">
                <thead>
                  <tr>
                    <th scope="col">Chain</th>
                    <th scope="col" class="num">Episodes</th>
                    <th scope="col" class="num">Coins</th>
                  </tr>
                </thead>
                <tbody>
                  {#each issuance?.queued ?? [] as q (q.chain)}
                    <tr>
                      <td><span class="dot" style="background:{chainColor(q.chain)}"></span> {chainName(q.chain)}</td>
                      <td class="num">{num(q.episodes)}</td>
                      <td class="num">{num(q.coins)}</td>
                    </tr>
                  {:else}
                    <tr><td colspan="3" class="empty">Nothing queued.</td></tr>
                  {/each}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </section>

      <section class="section">
        <div class="section-head">
          <span class="eyebrow">06 · treasury</span>
          <h2>Recent outflows</h2>
          <span class="meta">newest 20 awards · every one is a transfer, never a mint</span>
        </div>
        <div class="card pad-lg">
          <div class="card-head">
            <span class="card-label">outflows</span>
            <span class="meta">
              minted {num(treasury?.total_minted)} · awarded {num(treasury?.total_awarded)} · left
              {num(treasury?.total_remaining)}
            </span>
          </div>
          {#if payouts.length === 0}
            <p class="state">No award has been made. Every coin is still in the treasury.</p>
          {:else}
            <div class="table-wrap">
              <table class="data">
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
                  {#each payouts as a (a.id)}
                    <tr>
                      <td>{when(a.created_at)}</td>
                      <td>{chainName(a.chain)}</td>
                      <td class="num">{num(a.amount)}</td>
                      <td><code title={a.wallet}>{short(a.wallet)}</code></td>
                      <td>{a.reason}</td>
                      <td><span class="pill" class:ok={a.status === "sent"}>{a.status}</span></td>
                      <td><code title={a.tx_hash ?? ""}>{short(a.tx_hash)}</code></td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          {/if}
        </div>
      </section>

      <section class="section" id="audit">
        <div class="section-head">
          <span class="eyebrow">07 · audit</span>
          <h2>The last 50 actions</h2>
          <span class="meta">sign-ins, jobs, pauses and awards</span>
        </div>
        <div class="card pad-lg">
          {#if audit.length === 0}
            <p class="state">No audit rows yet.</p>
          {:else}
            <div class="table-wrap">
              <table class="data">
                <thead>
                  <tr>
                    <th scope="col">When</th>
                    <th scope="col">Actor</th>
                    <th scope="col">IP</th>
                    <th scope="col" class="num">Status</th>
                    <th scope="col">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {#each audit as row (row.id)}
                    <tr>
                      <td>{when(row.at ?? row.created_at)}</td>
                      <td><code title={row.wallet ?? row.actor ?? ""}>{short(row.wallet ?? row.actor ?? "—", 8, 6)}</code></td>
                      <td><code>{row.ip ?? "—"}</code></td>
                      <td class="num">{row.status ?? "—"}</td>
                      <td>{row.action ?? row.detail ?? "—"}</td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          {/if}
        </div>
      </section>
    {/if}
  </main>

  <footer class="wrap footer">
    <span>JailCoin admin · sessions last 12 hours · every action is audited</span>
    <span><a href="/app/">Public dashboard</a> · <a href="/v1/health">Health</a></span>
  </footer>
</div>

<div class="toasts">
  {#each toasts as t (t.id)}
    <div class="toast" class:error={t.kind === "error"} transition:fly={{ y: 12, duration: 200 }}>{t.text}</div>
  {/each}
</div>

<style>
  .shell {
    min-height: 100vh;
    display: flex;
    flex-direction: column;
  }

  main {
    flex: 1;
    padding-bottom: 3rem;
  }

  .login-wrap {
    display: grid;
    place-items: center;
    min-height: 60vh;
    padding: 2rem 0;
  }

  .hero {
    display: grid;
    grid-template-columns: minmax(0, 1.5fr) minmax(0, 1fr);
    gap: clamp(1.4rem, 4vw, 3rem);
    align-items: end;
    padding: clamp(2.2rem, 5vw, 3.6rem) 0 1.6rem;
  }

  .hero h1 {
    margin: 0.35rem 0 0.7rem;
  }

  .hero .lede {
    max-width: 54ch;
  }

  .session {
    padding: 1rem 1.1rem;
    display: grid;
    gap: 0.5rem;
  }

  .session-row {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    flex-wrap: wrap;
  }

  .session-actions {
    display: flex;
    gap: 0.5rem;
    flex-wrap: wrap;
    margin-top: 0.2rem;
  }

  .banner {
    border: 1px solid rgba(255, 122, 107, 0.35);
    background: rgba(255, 122, 107, 0.08);
    color: #ffcdc5;
    border-radius: 12px;
    padding: 0.7rem 0.9rem;
    margin-bottom: 1rem;
    font-size: 0.9rem;
  }

  .kpis {
    grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    margin-bottom: 0.4rem;
  }

  .stat {
    padding: 0.95rem 1.05rem;
    transition: transform 0.25s cubic-bezier(0.2, 0.7, 0.2, 1), border-color 0.25s;
  }

  .stat:hover {
    transform: translateY(-3px);
    border-color: rgba(242, 179, 68, 0.35);
  }

  .stat .stat-value {
    font-size: clamp(1.5rem, 2.4vw, 1.95rem);
    margin: 0.15rem 0 0.25rem;
  }

  .meta {
    color: var(--faint);
    font-size: 0.78rem;
    font-family: var(--mono);
    overflow-wrap: anywhere;
  }

  .head-tools {
    display: flex;
    gap: 0.6rem;
    align-items: center;
    margin-left: auto;
    flex-wrap: wrap;
  }

  .actions {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(250px, 1fr));
    gap: 1rem;
    margin-bottom: 1rem;
  }

  .action {
    display: grid;
    gap: 0.9rem;
    align-content: space-between;
  }

  .action-head {
    display: flex;
    gap: 0.75rem;
    align-items: flex-start;
  }

  .glyph {
    display: grid;
    place-items: center;
    width: 34px;
    height: 34px;
    flex: none;
    border-radius: 10px;
    border: 1px solid var(--line);
    background: var(--amber-soft);
    color: var(--amber);
    font-family: var(--mono);
  }

  .action-title {
    font-family: var(--serif);
    font-size: 1.02rem;
    margin-bottom: 0.2rem;
  }

  .deploys {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
    gap: 1rem;
  }

  .deploy {
    display: grid;
    gap: 0.7rem;
    align-content: start;
  }

  input {
    width: 100%;
    padding: 0.5rem 0.7rem;
    border-radius: 9px;
    border: 1px solid var(--line);
    background: #0a0e11;
    color: var(--text);
    font-family: var(--mono);
    font-size: 0.85rem;
  }

  input:focus {
    border-color: var(--amber);
    outline: none;
  }

  .field-label {
    font-family: var(--mono);
    font-size: 0.7rem;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--faint);
  }

  .warn-text {
    color: #ffb3a8;
  }

  .cell-act {
    width: 1%;
    white-space: nowrap;
  }

  .is-missing td {
    color: var(--dim);
  }

  .wallet-tools {
    display: flex;
    gap: 0.8rem;
    flex-wrap: wrap;
    align-items: flex-end;
    margin-top: 0.9rem;
  }

  .wallet-gen {
    display: grid;
    gap: 0.4rem;
    width: min(320px, 100%);
  }

  .wallet-note {
    margin-top: 1rem;
    max-width: 88ch;
  }

  .wallet-warn {
    margin-top: 0.7rem;
  }

  .wallet-split {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 1rem 1.4rem;
    margin-top: 1.2rem;
  }

  .wallet-block {
    display: grid;
    align-content: start;
    gap: 0.6rem;
    padding-top: 1rem;
    border-top: 1px solid var(--line-soft);
  }

  .send-grid {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: 0.45rem 0.7rem;
    align-items: center;
  }

  .send-grid input,
  .send-grid select,
  .wallet-gen select {
    border-radius: 8px;
    border: 1px solid var(--line);
    background: #0a0e11;
    color: var(--text);
    font-family: var(--mono);
    font-size: 0.85rem;
    padding: 0.5rem 0.6rem;
    width: 100%;
  }

  .send-grid input:focus,
  .send-grid select:focus,
  .wallet-gen select:focus {
    border-color: var(--amber);
    outline: none;
  }

  .bal {
    font-family: var(--mono);
    font-size: 0.8rem;
    white-space: nowrap;
  }

  a.act {
    text-decoration: none;
  }

  .row {
    display: flex;
    gap: 0.5rem;
    flex-wrap: wrap;
  }

  .act {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    border-radius: 9px;
    border: 1px solid var(--line);
    background: rgba(255, 255, 255, 0.03);
    color: var(--text);
    font-family: var(--mono);
    font-size: 0.76rem;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    padding: 0.48rem 0.85rem;
    cursor: pointer;
    transition: transform 0.16s, border-color 0.2s, background 0.2s, color 0.2s;
  }

  .act:hover:not(:disabled) {
    border-color: rgba(242, 179, 68, 0.5);
    background: var(--amber-soft);
    color: var(--amber);
    transform: translateY(-1px);
  }

  .act:active:not(:disabled) {
    transform: translateY(0);
  }

  .act:disabled {
    opacity: 0.42;
    cursor: not-allowed;
  }

  .act.primary {
    border-color: rgba(242, 179, 68, 0.45);
    background: var(--amber);
    color: var(--amber-ink);
    font-weight: 600;
  }

  .act.primary:hover:not(:disabled) {
    background: #ffc862;
    color: var(--amber-ink);
  }

  .act.danger {
    border-color: rgba(255, 122, 107, 0.4);
    color: #ffb3a8;
  }

  .act.danger:hover:not(:disabled) {
    background: rgba(255, 122, 107, 0.12);
    border-color: var(--red);
    color: #ffd0c8;
  }

  .act.ghost {
    background: transparent;
  }

  .act.small {
    padding: 0.28rem 0.55rem;
    font-size: 0.68rem;
  }

  .logcard {
    display: grid;
    gap: 0.75rem;
  }

  .log-head {
    display: flex;
    align-items: center;
    gap: 0.7rem;
    flex-wrap: wrap;
  }

  .log-title {
    display: flex;
    align-items: center;
    gap: 0.55rem;
    flex-wrap: wrap;
    min-width: 0;
  }

  .jump {
    justify-self: start;
  }

  .history {
    margin-top: 1rem;
  }

  .empty {
    color: var(--dim);
    font-size: 0.88rem;
    padding: 1rem;
  }

  .footer {
    display: flex;
    justify-content: space-between;
    gap: 1rem;
    flex-wrap: wrap;
    padding: 1.6rem 0 2rem;
    border-top: 1px solid var(--line-soft);
    color: var(--faint);
    font-size: 0.82rem;
  }

  @media (max-width: 900px) {
    .hero {
      grid-template-columns: 1fr;
      align-items: start;
    }

    .wallet-split {
      grid-template-columns: 1fr;
    }
  }

  @media (max-width: 620px) {
    .head-tools {
      width: 100%;
      margin-left: 0;
    }
  }
</style>
