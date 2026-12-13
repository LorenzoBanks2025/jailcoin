<script lang="ts">
  import { onMount } from "svelte";
  import { api, explain } from "../lib/api";
  import { ago, chainColor, chainName, num, short, when } from "../lib/format";
  import Chart from "../lib/components/Chart.svelte";
  import type {
    Award,
    AwardPage,
    Block,
    Bridge,
    ChainsResponse,
    Governance,
    Health,
    IssuanceBatches,
    IssuanceStats,
    Liquidity,
    Staking,
    Stats,
    Supply,
    SupplyHistory,
    TokenInfo,
    Treasury,
  } from "../lib/types";

  let health = $state<Health | null>(null);
  let stats = $state<Stats | null>(null);
  let supply = $state<Supply | null>(null);
  let history = $state<SupplyHistory | null>(null);
  let issuance = $state<IssuanceStats | null>(null);
  let batches = $state<Block[]>([]);
  let treasury = $state<Treasury | null>(null);
  let payouts = $state<Award[]>([]);
  let chains = $state<ChainsResponse | null>(null);
  let token = $state<TokenInfo | null>(null);
  let staking = $state<Staking | null>(null);
  let liquidity = $state<Liquidity | null>(null);
  let governance = $state<Governance | null>(null);
  let bridge = $state<Bridge | null>(null);

  let loading = $state(true);
  let failure = $state("");

  const canonicalChain = $derived(chains?.canonical ?? supply?.canonical_chain ?? "polygon");
  const canonicalSupply = $derived(stats?.supply?.[canonicalChain] ?? supply?.canonical_total ?? 0);
  const balances = $derived(supply?.chains ?? []);
  // One chain's balance, not the sum of three: the totals above it are canonical too.
  const inTreasury = $derived(
    balances.find((b) => b.chain === canonicalChain)?.remaining ?? treasury?.total_remaining ?? 0
  );
  const chartPoints = $derived(
    (history?.points ?? []).map((p) => ({ label: String(p.label), value: p.supply }))
  );
  const recentBlocks = $derived([...batches].sort((a, b) => b.id - a.id).slice(0, 8));
  const contractFor = $derived.by(() => {
    const map = new Map<string, string | null>();
    for (const c of chains?.chains ?? []) map.set(c.chain, c.contract ?? null);
    return map;
  });

  async function load(): Promise<void> {
    loading = true;
    failure = "";
    const results = await Promise.allSettled([
      api<Stats>("/api/v1/stats", { auth: false }),
      api<Supply>("/api/v1/supply", { auth: false }),
      api<SupplyHistory>("/api/v1/supply/history", { auth: false }),
      api<IssuanceStats>("/api/v1/issuance/statistics", { auth: false }),
      api<IssuanceBatches>("/api/v1/issuance/batches", { auth: false }),
      api<Treasury>("/api/v1/treasury", { auth: false }),
      api<AwardPage>("/api/v1/treasury/transactions?limit=12", { auth: false }),
      api<ChainsResponse>("/api/v1/chains", { auth: false }),
      api<TokenInfo>("/api/v1/token", { auth: false }),
      api<Staking>("/api/v1/staking/statistics", { auth: false }),
      api<Liquidity>("/api/v1/liquidity", { auth: false }),
      api<Governance>("/api/v1/governance/proposals", { auth: false }),
      api<Bridge>("/api/v1/bridge/transactions", { auth: false }),
      api<Health>("/api/v1/health", { auth: false }),
    ]);

    const value = <T,>(i: number): T | null => {
      const r = results[i];
      return r.status === "fulfilled" ? (r.value as T) : null;
    };

    stats = value<Stats>(0);
    supply = value<Supply>(1);
    history = value<SupplyHistory>(2);
    issuance = value<IssuanceStats>(3);
    batches = value<IssuanceBatches>(4)?.batches ?? [];
    treasury = value<Treasury>(5);
    payouts = value<AwardPage>(6)?.transactions ?? [];
    chains = value<ChainsResponse>(7);
    token = value<TokenInfo>(8);
    staking = value<Staking>(9);
    liquidity = value<Liquidity>(10);
    governance = value<Governance>(11);
    bridge = value<Bridge>(12);
    health = value<Health>(13);

    const firstBad = results.find((r) => r.status === "rejected");
    if (firstBad && firstBad.status === "rejected") failure = explain(firstBad.reason);
    loading = false;
  }

  onMount(() => {
    void load();
  });
</script>

<svelte:head>
  <title>JailCoin · one coin per incarceration episode</title>
</svelte:head>

<a class="skip" href="#main">Skip to the ledger</a>

<header class="header">
  <div class="wrap header-inner">
    <a class="brand" href="/app/"><span class="mark">J</span> JailCoin</a>
    {#if health?.paused}
      <span class="pill warn">Minter paused</span>
    {:else if stats}
      <span class="pill ok"><span class="dot" style="--chain: var(--green)"></span>Live</span>
    {/if}
    <nav class="nav" aria-label="Sections">
      <a href="#ledger">Ledger</a>
      <a href="#blocks">Blocks</a>
      <a href="#treasury">Treasury</a>
      <a href="#chains">Chains</a>
      <a class="nav-hide" href="/app/admin">Admin</a>
    </nav>
  </div>
</header>

<main id="main">
  <section class="wrap hero">
    <div class="hero-grid">
      <div>
        <p class="eyebrow">Maine DOC roster · episode n mints n</p>
        <h1>One coin for every<br />episode inside.</h1>
        <p class="lede">
          JailCoin reads the public roster and mints <strong>n coins for incarceration episode n</strong>.
          A release mints nothing. Every coin goes to the treasury first; awards are transfers out, never new coins.
        </p>
        <p class="lede" style="margin-top:0.9rem">
          The list holds numbers only. No names, no MDOC numbers, no release dates.
        </p>
      </div>
      <div class="hero-figure">
        <span class="hero-number">{num(canonicalSupply)}</span>
        <span class="hero-caption">
          coins on {chainName(canonicalChain)} · canonical
          {#if stats?.last_block}
            <br />block {stats.last_block.label} · {ago(stats.last_block.at)}
          {/if}
        </span>
      </div>
    </div>
  </section>

  {#if failure}
    <div class="wrap">
      <div class="banner" role="alert">
        <strong>Partly offline.</strong>
        <span>{failure}</span>
        <button class="btn" type="button" onclick={() => void load()}>Retry</button>
      </div>
    </div>
  {/if}

  <section class="wrap section" id="ledger">
    <div class="section-head">
      <span class="eyebrow">01 · the ledger</span>
      <h2>What the roster produces</h2>
    </div>
    <div class="grid">
      <div class="card">
        <p class="card-label">Incarceration episodes</p>
        <p class="stat-value">{num(stats?.episodes)}</p>
        <p class="stat-note">Each one mints its own number of coins.</p>
      </div>
      <div class="card">
        <p class="card-label">In custody now</p>
        <p class="stat-value">{num(stats?.in_custody)}</p>
        <p class="stat-note">Open episodes on the newest block.</p>
      </div>
      <div class="card">
        <p class="card-label">Released</p>
        <p class="stat-value">{num(stats?.released)}</p>
        <p class="stat-note">Closed episodes. They mint 0.</p>
      </div>
      <div class="card">
        <p class="card-label">People seen</p>
        <p class="stat-value">{num(stats?.people_seen)}</p>
        <p class="stat-note">Hashed keys only, held by the ledger.</p>
      </div>
      <div class="card">
        <p class="card-label">Blocks committed</p>
        <p class="stat-value">{num(stats?.blocks)}</p>
        <p class="stat-note">One block per accepted crawl.</p>
      </div>
      <div class="card">
        <p class="card-label">Average per block</p>
        <p class="stat-value">{num(issuance?.average_coins_per_block)}</p>
        <p class="stat-note">Coins minted, divided by blocks.</p>
      </div>
    </div>
  </section>

  <section class="wrap section" id="supply">
    <div class="section-head">
      <span class="eyebrow">02 · supply</span>
      <h2>Supply since genesis</h2>
      <p class="lede" style="margin-left:auto">{token?.mint_rule ?? "Episode n mints n coins; a release mints 0."}</p>
    </div>
    <div class="split">
      <div class="card pad-lg">
        <div class="card-head">
          <span class="card-label">Cumulative coins</span>
          <span class="pill">{chainName(canonicalChain)}</span>
        </div>
        <Chart points={chartPoints} unit="coins" />
      </div>
      <div class="card pad-lg">
        <div class="card-head">
          <span class="card-label">Where it stands</span>
        </div>
        <dl class="kv">
          <dt>Total minted</dt>
          <dd>{num(treasury?.total_minted ?? canonicalSupply)}</dd>
          <dt>Awarded</dt>
          <dd>{num(treasury?.total_awarded)}</dd>
          <dt>In treasury</dt>
          <dd>{num(inTreasury)}</dd>
          <dt>Decimals</dt>
          <dd>{token?.networks?.find((n) => n.chain === canonicalChain)?.decimals ?? 18}</dd>
          <dt>Standard</dt>
          <dd>{token?.networks?.find((n) => n.chain === canonicalChain)?.standard ?? "ERC-20"}</dd>
          <dt>Supply model</dt>
          <dd>{token?.supply_model ?? "event-driven, no maximum"}</dd>
        </dl>
        <p class="hint" style="margin-top:1rem">
          The treasury holds every coin until an award is paid. Minting is the only source of new coins.
        </p>
      </div>
    </div>
  </section>

  <section class="wrap section" id="blocks">
    <div class="section-head">
      <span class="eyebrow">03 · blocks</span>
      <h2>The newest commits</h2>
      <p class="lede" style="margin-left:auto">A block is one crawl of the roster, with a roster root and a mint root.</p>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th scope="col">Block</th>
            <th scope="col">Committed</th>
            <th scope="col" class="num">Incarcerated</th>
            <th scope="col" class="num">Episodes</th>
            <th scope="col" class="num">Coins</th>
            <th scope="col">Roster root</th>
          </tr>
        </thead>
        <tbody>
          {#each recentBlocks as block (block.id)}
            <tr>
              <td>
                <code>{block.label}</code>
                {#if block.genesis}<span class="pill" style="margin-left:0.4rem">genesis</span>{/if}
                {#if block.suspect}<span class="pill warn" style="margin-left:0.4rem">check</span>{/if}
              </td>
              <td>{when(block.at ?? block.ingested_at)}</td>
              <td class="num">{num(block.incarcerated)}</td>
              <td class="num">{num(block.episodes)}</td>
              <td class="num">{num(block.coins)}</td>
              <td><code title={block.roster_root ?? ""}>{short(block.roster_root, 10, 6)}</code></td>
            </tr>
          {:else}
            <tr><td colspan="6" class="empty">{loading ? "Reading the ledger…" : "No block yet. The first crawl writes the genesis block."}</td></tr>
          {/each}
        </tbody>
      </table>
    </div>
  </section>

  <section class="wrap section" id="treasury">
    <div class="section-head">
      <span class="eyebrow">04 · treasury</span>
      <h2>Coins leaving the treasury</h2>
      <p class="lede" style="margin-left:auto">Awards, newest first. Each one is a transfer, not a mint.</p>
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
              <td><span class="pill" class:ok={award.status === "sent"}>{award.status}</span></td>
            </tr>
          {:else}
            <tr><td colspan="6" class="empty">{loading ? "Reading awards…" : "No awards yet. The treasury holds every coin."}</td></tr>
          {/each}
        </tbody>
      </table>
    </div>
  </section>

  <section class="wrap section" id="chains">
    <div class="section-head">
      <span class="eyebrow">05 · chains</span>
      <h2>Three ledgers, one rule</h2>
      <p class="lede" style="margin-left:auto">
        {chainName(canonicalChain)} is canonical. Base and Solana mint the same coins in the same block.
      </p>
    </div>
    <div class="grid">
      {#each balances as balance (balance.chain)}
        <div class="card chain-card" style="--chain: {chainColor(balance.chain)}">
          <div class="card-head">
            <span class="chain-title"><span class="dot"></span>{chainName(balance.chain)}</span>
            {#if balance.chain === canonicalChain}<span class="pill admin">canonical</span>{/if}
          </div>
          <p class="card-label">Minted</p>
          <p class="stat-value">{num(balance.minted)}</p>
          <dl class="kv" style="margin-top:0.8rem">
            <dt>Awarded</dt><dd>{num(balance.awarded)}</dd>
            <dt>Treasury</dt><dd>{num(balance.remaining)}</dd>
            <dt>Token</dt><dd>{contractFor.get(balance.chain) ? short(contractFor.get(balance.chain), 8, 6) : "not deployed"}</dd>
          </dl>
        </div>
      {:else}
        <div class="card"><p class="empty">{loading ? "Reading chains…" : "No chain data for this ledger."}</p></div>
      {/each}
    </div>
  </section>

  <section class="wrap section">
    <div class="section-head">
      <span class="eyebrow">06 · not live</span>
      <h2>Four subsystems, still empty</h2>
      <p class="lede" style="margin-left:auto">
        These routes answer honestly. They return zeros with the reason, so nobody reads a fake number.
      </p>
    </div>
    <div class="grid">
      <div class="feature">
        <h3>Staking <span class="pill">off</span></h3>
        <p>{staking?.reason ?? "No staking contract is deployed."}</p>
        <dl class="kv" style="margin-top:0.7rem">
          <dt>Staked</dt><dd>{num(staking?.total_staked ?? 0)}</dd>
          <dt>Stakers</dt><dd>{num(staking?.stakers ?? 0)}</dd>
        </dl>
      </div>
      <div class="feature">
        <h3>Liquidity <span class="pill">off</span></h3>
        <p>{liquidity?.reason ?? "No pool is funded."}</p>
        <dl class="kv" style="margin-top:0.7rem">
          <dt>Pools</dt><dd>{num(liquidity?.total_liquidity ?? 0)}</dd>
        </dl>
      </div>
      <div class="feature">
        <h3>Governance <span class="pill">off</span></h3>
        <p>{governance?.reason ?? "No governance contract is deployed."}</p>
      </div>
      <div class="feature">
        <h3>Bridge <span class="pill">native</span></h3>
        <p>{bridge?.reason ?? "Each chain mints its own copy from the same ledger."}</p>
        <p class="hint" style="margin-top:0.5rem">Mode: {bridge?.mode ?? "native"}</p>
      </div>
    </div>
  </section>
</main>

<footer class="footer">
  <div class="wrap footer-grid">
    <div>
      <p><strong style="color:var(--text)">JailCoin</strong> · {token?.symbol ?? "JAIL"} · {token?.name ?? "JAILCOIN"}</p>
      <p>Built from public records. Numbers only. No persons are identified on this site.</p>
      <p style="margin-top:0.5rem">Page read at {when(new Date().toISOString())} · block {stats?.last_block?.label ?? "—"}</p>
    </div>
    <div>
      <p><a href="/v1/stats">/v1/stats</a> · <a href="/v1/supply">/v1/supply</a> · <a href="/v1/health">/v1/health</a></p>
      <p style="margin-top:0.4rem"><a href="/app/admin">Admin dashboard</a></p>
    </div>
  </div>
</footer>
