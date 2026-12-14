<script lang="ts">
  import { onMount } from "svelte";
  import { API_BASE, api, explain } from "../lib/api";
  import { ago, chainColor, chainName, num, short, when } from "../lib/format";
  import Chart from "../lib/components/Chart.svelte";
  import CountUp from "../lib/components/public/CountUp.svelte";
  import CopyButton from "../lib/components/public/CopyButton.svelte";
  import Skeleton from "../lib/components/public/Skeleton.svelte";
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

  // Where this build lives: /app/ on the server, / on Vercel. The links follow it, so the admin
  // page and the API links work on both.
  const base = ((import.meta as unknown as { env?: Record<string, string> }).env?.BASE_URL || "/app/").replace(/\/$/, "");
  const adminHref = `${base}/admin`;
  const apiHref = (p: string) => `${API_BASE}${p}`;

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
  let loadedAt = $state("");

  const canonicalChain = $derived(chains?.canonical ?? supply?.canonical_chain ?? "polygon");
  const canonicalSupply = $derived(stats?.supply?.[canonicalChain] ?? supply?.canonical_total ?? 0);
  const canonicalToken = $derived(token?.networks?.find((n) => n.chain === canonicalChain) ?? null);
  const balances = $derived(supply?.chains ?? []);
  // One chain's balance, not the sum of three: the totals above it are canonical too.
  const inTreasury = $derived(
    balances.find((b) => b.chain === canonicalChain)?.remaining ?? treasury?.total_remaining ?? 0
  );
  const chartPoints = $derived(
    (history?.points ?? []).map((p) => ({ label: String(p.label), value: p.supply }))
  );
  const recentBlocks = $derived([...batches].sort((a, b) => b.id - a.id).slice(0, 8));
  const anchoredCount = $derived(recentBlocks.filter((b) => !!b.roster_root).length);
  const contractFor = $derived.by(() => {
    const map = new Map<string, string | null>();
    for (const c of chains?.chains ?? []) map.set(c.chain, c.contract ?? null);
    return map;
  });

  const kpis = $derived([
    {
      label: "Incarceration episodes",
      value: stats?.episodes,
      note: "Each episode mints its own number of coins.",
    },
    {
      label: "In custody now",
      value: stats?.in_custody,
      note: "Open episodes on the newest block.",
    },
    {
      label: "Released",
      value: stats?.released,
      note: "Closed episodes. A release mints 0.",
    },
    {
      label: "People seen",
      value: stats?.people_seen,
      note: "Hashed keys only. The ledger holds no names.",
    },
    {
      label: "Blocks committed",
      value: stats?.blocks,
      note: "One block per accepted crawl.",
    },
    {
      label: "Average per block",
      value: issuance?.average_coins_per_block,
      note: "Coins minted, divided by blocks.",
    },
  ]);

  const subsystems = $derived([
    {
      name: "Staking",
      chip: "off",
      reason: staking?.reason ?? "The staking contract is not deployed and no reward pool is funded.",
      facts: [
        ["Staked", num(staking?.total_staked ?? 0)],
        ["Stakers", num(staking?.stakers ?? 0)],
      ] as [string, string][],
    },
    {
      name: "Liquidity",
      chip: "off",
      reason: liquidity?.reason ?? "No liquidity pool is funded or listed.",
      facts: [["Liquidity", num(liquidity?.total_liquidity ?? 0)]] as [string, string][],
    },
    {
      name: "Governance",
      chip: "off",
      reason: governance?.reason ?? "The governance contract is not deployed.",
      facts: [] as [string, string][],
    },
    {
      name: "Bridge",
      chip: "native",
      reason: bridge?.reason ?? "No bridge exists: each chain mints its own copy from the same ledger.",
      facts: [["Mode", bridge?.mode ?? "native"]] as [string, string][],
    },
  ]);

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
    loadedAt = new Date().toISOString();
    loading = false;
  }

  onMount(() => {
    void load();
  });
</script>

<svelte:head>
  <title>JailCoin · one coin per incarceration episode</title>
  <meta
    name="description"
    content="JailCoin mints n coins for incarceration episode n from the public Maine DOC roster. Supply, blocks, treasury and chains, live."
  />
</svelte:head>

<a class="skip" href="#main">Skip to the ledger</a>

<header class="header">
  <div class="wrap header-inner">
    <a class="brand" href="/app/"><span class="mark">J</span> JailCoin</a>
    {#if health?.paused}
      <span class="pill warn"><span class="dot" style="--chain: var(--red)"></span>Minter paused</span>
    {:else if stats}
      <span class="pill ok"><span class="dot live" style="--chain: var(--green)"></span>Live</span>
    {/if}
    <nav class="nav" aria-label="Sections">
      <a href="#ledger">Ledger</a>
      <a href="#supply">Supply</a>
      <a href="#blocks">Blocks</a>
      <a href="#treasury">Treasury</a>
      <a href="#chains">Chains</a>
              <a class="nav-hide" href={adminHref}>Admin</a>
    </nav>
  </div>
</header>

<main id="main">
  <section class="wrap hero">
    <div class="hero-grid">
      <div class="hero-copy">
        <p class="eyebrow">Maine DOC roster · episode n mints n</p>
        <h1>One coin for every<br />episode inside.</h1>
        <p class="lede">
          JailCoin reads the public roster and mints <strong>n coins for incarceration episode n</strong>.
          A release mints nothing. Every coin goes to the treasury first; an award is a transfer out, never a
          new coin.
        </p>
        <ul class="rules">
          <li><span class="rule-k">Rule</span> Episode <em>n</em> mints <em>n</em> coins.</li>
          <li><span class="rule-k">Treasury</span> 100% of every mint, at genesis.</li>
          <li><span class="rule-k">Privacy</span> Numbers only. No names, no MDOC numbers.</li>
        </ul>
        <div class="hero-actions">
          <a class="btn primary" href="#supply">See the supply</a>
          <a class="btn" href="#blocks">Read the blocks</a>
          <a class="quiet-link" href={adminHref}>Operator console →</a>
        </div>
      </div>

      <div class="hero-panel">
        <div class="panel-glow" aria-hidden="true"></div>
        <div class="panel-head">
          <span class="card-label">Canonical supply</span>
          {#if loading}
            <span class="pill">reading</span>
          {:else if health?.paused}
            <span class="pill warn">paused</span>
          {:else}
            <span class="pill ok">minting</span>
          {/if}
        </div>

        {#if loading}
          <div class="hero-number placeholder"><Skeleton bars={1} height="3.4rem" /></div>
        {:else}
          <div class="hero-number"><CountUp value={canonicalSupply} /></div>
        {/if}

        <p class="hero-caption">
          coins on {chainName(canonicalChain)} · {token?.supply_model ?? "event-driven, no maximum"}
        </p>

        <div class="hero-facts">
          <div class="fact">
            <span class="fact-k">Last block</span>
            <span class="fact-v">{stats?.last_block?.label ?? "—"}</span>
            <span class="fact-s">{stats?.last_block ? ago(stats.last_block.at) : "no crawl yet"}</span>
          </div>
          <div class="fact">
            <span class="fact-k">Blocks</span>
            <span class="fact-v">{num(stats?.blocks)}</span>
            <span class="fact-s">one per accepted crawl</span>
          </div>
          <div class="fact">
            <span class="fact-k">In treasury</span>
            <span class="fact-v">{num(inTreasury)}</span>
            <span class="fact-s">on {chainName(canonicalChain)}</span>
          </div>
        </div>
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
      <p class="lede head-note">
        One row per person in custody, hashed. The mint rule turns each new episode into coins.
      </p>
    </div>

    <div class="kpi-grid">
      {#each kpis as kpi, i (kpi.label)}
        <article class="card kpi" style="--i:{i}">
          <p class="card-label">{kpi.label}</p>
          {#if loading}
            <div class="kpi-load"><Skeleton bars={1} height="1.9rem" /></div>
          {:else}
            <p class="stat-value">{num(kpi.value)}</p>
          {/if}
          <p class="stat-note">{kpi.note}</p>
        </article>
      {/each}
    </div>
  </section>

  <section class="wrap section" id="supply">
    <div class="section-head">
      <span class="eyebrow">02 · supply</span>
      <h2>Supply since genesis</h2>
      <p class="lede head-note">
        {token?.mint_rule ?? "Episode n mints n coins; a release mints 0."}
      </p>
    </div>

    <div class="split">
      <div class="card pad-lg chart-card">
        <div class="card-head">
          <span class="card-label">Cumulative coins</span>
          <span class="pill">{chainName(canonicalChain)}</span>
        </div>
        {#if loading}
          <div class="chart-load"><Skeleton bars={4} height="1.1rem" /></div>
        {:else}
          <Chart points={chartPoints} unit="coins" height={230} />
        {/if}
        <p class="hint">
          The history route follows the canonical chain. {chainName(canonicalChain)} carries the coin every
          other chain copies.
        </p>
      </div>

      <div class="card pad-lg">
        <div class="card-head">
          <span class="card-label">Where it stands</span>
        </div>
        {#if loading}
          <Skeleton bars={6} />
        {:else}
          <dl class="kv">
            <dt>Total minted</dt>
            <dd>{num(treasury?.total_minted ?? canonicalSupply)}</dd>
            <dt>Awarded</dt>
            <dd>{num(treasury?.total_awarded)}</dd>
            <dt>In treasury</dt>
            <dd>{num(inTreasury)}</dd>
            <dt>Decimals</dt>
            <dd>{canonicalToken?.decimals ?? 18}</dd>
            <dt>Standard</dt>
            <dd>{canonicalToken?.standard ?? "ERC-20"}</dd>
            <dt>Supply model</dt>
            <dd>{token?.supply_model ?? "event-driven, no maximum"}</dd>
          </dl>
        {/if}
        <p class="hint stack">
          The treasury holds every coin until an award is paid. Minting is the only source of new coins.
        </p>
      </div>
    </div>
  </section>

  <section class="wrap section" id="blocks">
    <div class="section-head">
      <span class="eyebrow">03 · blocks</span>
      <h2>The newest commits</h2>
      <p class="lede head-note">
        A block is one crawl of the roster: a roster root, a mint root, and the coins it opened.
      </p>
    </div>

    <div class="blocks-bar">
      <span class="pill">{loading ? "reading" : `${anchoredCount} of ${recentBlocks.length} anchored`}</span>
      <span class="hint">An anchored block has its roots fixed in the ledger.</span>
    </div>

    {#if loading}
      <div class="card pad-lg"><Skeleton bars={5} /></div>
    {:else if recentBlocks.length === 0}
      <div class="card pad-lg empty-panel">
        <p class="empty-title">No block yet.</p>
        <p class="empty-note">The first crawl writes the genesis block, with one coin per person in custody.</p>
      </div>
    {:else}
      <ol class="timeline">
        {#each recentBlocks as block, i (block.id)}
          <li class="tl-item" style="--i:{i}">
            <span class="tl-node" class:is-genesis={!!block.genesis} aria-hidden="true"></span>
            <div class="tl-body">
              <div class="tl-head">
                <code class="tl-label">{block.label}</code>
                {#if block.genesis}<span class="pill admin">genesis</span>{/if}
                {#if block.suspect}<span class="pill warn">check</span>{/if}
                {#if block.roster_root}
                  <span class="pill ok">anchored</span>
                {:else}
                  <span class="pill">no anchor</span>
                {/if}
              </div>
              <p class="tl-meta">
                <span>{when(block.at ?? block.ingested_at)}</span>
                <span>{num(block.incarcerated)} incarcerated</span>
                <span>{num(block.episodes)} episodes</span>
                <span class="tl-coins">{num(block.coins)} coins</span>
              </p>
              {#if block.roster_root}
                <p class="tl-root">
                  roster root
                  <code title={block.roster_root}>{short(block.roster_root, 12, 8)}</code>
                  {#if block.mint_root}
                    · mint root <code title={block.mint_root}>{short(block.mint_root, 12, 8)}</code>
                  {/if}
                </p>
              {/if}
            </div>
          </li>
        {/each}
      </ol>
    {/if}
  </section>

  <section class="wrap section" id="treasury">
    <div class="section-head">
      <span class="eyebrow">04 · treasury</span>
      <h2>Coins leaving the treasury</h2>
      <p class="lede head-note">Awards, newest first. Each one is a transfer, not a mint.</p>
    </div>

    {#if loading}
      <div class="card pad-lg"><Skeleton bars={4} /></div>
    {:else if payouts.length === 0}
      <div class="card pad-lg empty-panel">
        <span class="empty-mark" aria-hidden="true">0</span>
        <div>
          <p class="empty-title">No award has been made.</p>
          <p class="empty-note">
            Every coin sits in the treasury, untouched. An award moves coins out of it; nothing is minted
            for a player.
          </p>
        </div>
      </div>
    {:else}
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
                <td>
                  <span class="chip"
                    ><span class="dot" style="--chain: {chainColor(award.chain)}"></span
                    >{chainName(award.chain)}</span
                  >
                </td>
                <td class="num">{num(award.amount)}</td>
                <td><code title={award.wallet}>{short(award.wallet, 6, 4)}</code></td>
                <td>{award.reason}</td>
                <td><span class="pill" class:ok={award.status === "sent"}>{award.status}</span></td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  </section>

  <section class="wrap section" id="chains">
    <div class="section-head">
      <span class="eyebrow">05 · chains</span>
      <h2>Three ledgers, one rule</h2>
      <p class="lede head-note">
        {chainName(canonicalChain)} is canonical. Base and Solana mint the same coins in the same block.
      </p>
    </div>

    <div class="chain-grid">
      {#each balances as balance, i (balance.chain)}
        {@const address = contractFor.get(balance.chain) ?? null}
        <article class="card chain-card" style="--chain: {chainColor(balance.chain)}; --i: {i}">
          <div class="card-head">
            <span class="chain-title"><span class="dot"></span>{chainName(balance.chain)}</span>
            {#if balance.chain === canonicalChain}<span class="pill admin">canonical</span>{/if}
          </div>
          <p class="card-label">Minted</p>
          <p class="stat-value">{num(balance.minted)}</p>
          <dl class="kv chain-kv">
            <dt>Awarded</dt>
            <dd>{num(balance.awarded)}</dd>
            <dt>Treasury</dt>
            <dd>{num(balance.remaining)}</dd>
          </dl>
          <div class="token-row">
            <span class="card-label">Token</span>
            {#if address}
              <code class="token-address" title={address}>{short(address, 8, 6)}</code>
              <CopyButton text={address} label="copy" />
            {:else}
              <span class="pill">not deployed</span>
            {/if}
          </div>
        </article>
      {:else}
        <div class="card pad-lg"><Skeleton bars={3} /></div>
      {/each}
    </div>
  </section>

  <section class="wrap section">
    <div class="section-head">
      <span class="eyebrow">06 · not live</span>
      <h2>Four subsystems, still empty</h2>
      <p class="lede head-note">
        These routes answer honestly. They return zeros with the reason, so nobody reads a fake number.
      </p>
    </div>

    <div class="subs">
      {#each subsystems as sub, i (sub.name)}
        <div class="sub" style="--i:{i}">
          <div class="sub-head">
            <h3>{sub.name}</h3>
            <span class="pill" class:admin={sub.chip === "native"}>{sub.chip}</span>
          </div>
          <p class="sub-reason">{sub.reason}</p>
          {#if sub.facts.length}
            <dl class="kv sub-kv">
              {#each sub.facts as [k, v] (k)}
                <dt>{k}</dt>
                <dd>{v}</dd>
              {/each}
            </dl>
          {/if}
        </div>
      {/each}
    </div>
  </section>
</main>

<footer class="footer">
  <div class="wrap footer-grid">
    <div>
      <p class="foot-brand">
        <strong>JailCoin</strong> · {token?.symbol ?? "JAIL"} · {token?.name ?? "JAILCOIN"}
      </p>
      <p>Built from public records. Numbers only. No person is identified on this site.</p>
      <p class="foot-stamp">
        Read at {when(loadedAt)} · block {stats?.last_block?.label ?? "—"}
      </p>
    </div>
    <div class="foot-links">
      <a href={apiHref("/v1/stats")}>/v1/stats</a>
      <a href={apiHref("/v1/supply")}>/v1/supply</a>
      <a href={apiHref("/v1/health")}>/v1/health</a>
      <a href={adminHref}>Admin dashboard</a>
    </div>
  </div>
</footer>

<style>
  /* --- hero ----------------------------------------------------------------- */
  .hero {
    /* Block padding only: the .wrap class owns the left and right padding. */
    padding-block: clamp(2.4rem, 6vw, 4.6rem) clamp(1.6rem, 3vw, 2.4rem);
  }

  .hero-grid {
    display: grid;
    grid-template-columns: minmax(0, 1.08fr) minmax(0, 0.92fr);
    gap: clamp(1.6rem, 4vw, 3.4rem);
    align-items: center;
  }

  .hero-copy > .eyebrow {
    display: block;
    margin-bottom: 0.9rem;
  }

  .hero-copy h1 {
    background: linear-gradient(180deg, #fffaf0 0%, #e8dfcf 62%, #b9ae9b 100%);
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
  }

  .hero-copy .lede {
    margin-top: 1.1rem;
    font-size: 1.04rem;
  }

  .rules {
    list-style: none;
    margin: 1.4rem 0 0;
    padding: 0;
    display: grid;
    gap: 0.5rem;
  }

  .rules li {
    display: flex;
    align-items: baseline;
    gap: 0.7rem;
    font-size: 0.92rem;
    color: var(--dim);
  }

  .rules em {
    color: var(--text);
    font-style: normal;
    font-family: var(--mono);
  }

  .rule-k {
    flex: 0 0 auto;
    min-width: 4.6rem;
    font-family: var(--mono);
    font-size: 0.66rem;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: var(--amber);
  }

  .hero-actions {
    display: flex;
    align-items: center;
    gap: 0.7rem;
    flex-wrap: wrap;
    margin-top: 1.7rem;
  }

  .quiet-link {
    color: var(--dim);
    font-size: 0.9rem;
    text-decoration: none;
    margin-left: 0.2rem;
    transition: color 160ms ease, transform 160ms ease;
  }

  .quiet-link:hover {
    color: var(--amber);
    transform: translateX(2px);
  }

  .hero-panel {
    position: relative;
    overflow: hidden;
    border: 1px solid var(--line);
    border-radius: calc(var(--radius) + 6px);
    background: linear-gradient(165deg, #141a1f 0%, #0c1013 60%, #090c0f 100%);
    padding: clamp(1.3rem, 3vw, 1.9rem);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.05), 0 24px 60px -32px rgba(0, 0, 0, 0.9);
    animation: rise 700ms cubic-bezier(0.16, 1, 0.3, 1) both;
    animation-delay: 120ms;
  }

  .panel-glow {
    position: absolute;
    inset: -55% 5% auto -10%;
    height: 80%;
    border-radius: 50%;
    background: radial-gradient(circle at 35% 40%, rgba(242, 179, 68, 0.24), transparent 68%);
    filter: blur(28px);
    opacity: 0.85;
    pointer-events: none;
  }

  .panel-head {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.8rem;
  }

  .hero-number {
    position: relative;
    margin: 0.55rem 0 0.2rem;
    font-family: var(--serif);
    font-size: clamp(3.6rem, 9vw, 6.4rem);
    line-height: 0.94;
    letter-spacing: -0.045em;
    font-variant-numeric: tabular-nums;
    background: linear-gradient(180deg, #fff8e8 0%, var(--amber) 76%, #a9741f 100%);
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
  }

  .hero-number.placeholder {
    padding: 0.4rem 0;
  }

  .hero-caption {
    font-family: var(--mono);
    font-size: 0.74rem;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--faint);
  }

  .hero-facts {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 0.8rem;
    margin-top: 1.4rem;
    padding-top: 1.1rem;
    border-top: 1px solid var(--line-soft);
  }

  .fact {
    display: grid;
    gap: 0.1rem;
    min-width: 0;
  }

  .fact-k {
    font-family: var(--mono);
    font-size: 0.63rem;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--faint);
  }

  .fact-v {
    font-family: var(--mono);
    font-size: 0.9rem;
    color: var(--text);
    overflow-wrap: anywhere;
  }

  .fact-s {
    font-size: 0.72rem;
    color: var(--faint);
    overflow-wrap: anywhere;
  }

  .dot.live {
    animation: pulse 2s ease-in-out infinite;
  }

  .head-note {
    margin-left: auto;
    max-width: 44ch;
    text-align: right;
  }

  /* --- kpis ------------------------------------------------------------------ */
  .kpi-grid {
    display: grid;
    gap: 1rem;
    /* Three across on a wide screen: two clean rows of three, never one orphan card. */
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }

  .kpi {
    animation: rise 620ms cubic-bezier(0.16, 1, 0.3, 1) both;
    animation-delay: calc(var(--i) * 55ms);
    transition: border-color 180ms ease, transform 180ms ease, box-shadow 180ms ease;
  }

  .kpi:hover {
    border-color: #2b353d;
    transform: translateY(-2px);
    box-shadow: 0 18px 40px -28px rgba(0, 0, 0, 0.9);
  }

  .kpi-load {
    padding: 0.35rem 0 0.3rem;
  }

  .chart-card {
    display: flex;
    flex-direction: column;
  }

  .chart-load {
    padding: 1rem 0 0.4rem;
  }

  .hint.stack {
    margin-top: 1rem;
  }

  /* --- blocks ---------------------------------------------------------------- */
  .blocks-bar {
    display: flex;
    align-items: center;
    gap: 0.8rem;
    flex-wrap: wrap;
    margin-bottom: 1rem;
  }

  .timeline {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 0.55rem;
  }

  .tl-item {
    position: relative;
    display: grid;
    grid-template-columns: 22px minmax(0, 1fr);
    gap: 0.85rem;
    animation: rise 520ms cubic-bezier(0.16, 1, 0.3, 1) both;
    animation-delay: calc(var(--i) * 45ms);
  }

  .tl-item::before {
    content: "";
    position: absolute;
    left: 10px;
    top: 1.6rem;
    bottom: -0.6rem;
    width: 1px;
    background: var(--line);
  }

  .tl-item:last-child::before {
    display: none;
  }

  .tl-node {
    width: 11px;
    height: 11px;
    margin: 0.55rem 0 0 5px;
    border-radius: 50%;
    background: var(--panel);
    border: 1px solid var(--line);
    box-shadow: 0 0 0 4px rgba(7, 8, 10, 0.9);
  }

  .tl-node.is-genesis {
    background: var(--amber);
    border-color: var(--amber);
    box-shadow: 0 0 0 4px rgba(7, 8, 10, 0.9), 0 0 16px rgba(242, 179, 68, 0.5);
  }

  .tl-body {
    border: 1px solid var(--line);
    border-radius: 14px;
    background: linear-gradient(180deg, var(--panel-2) 0%, var(--panel) 100%);
    padding: 0.85rem 1rem;
    min-width: 0;
    transition: border-color 180ms ease, transform 180ms ease;
  }

  .tl-item:hover .tl-body {
    border-color: #2b353d;
    transform: translateX(2px);
  }

  .tl-head {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    flex-wrap: wrap;
  }

  .tl-label {
    font-size: 0.95rem;
    color: var(--text);
  }

  .tl-meta {
    display: flex;
    gap: 0.55rem 1.1rem;
    flex-wrap: wrap;
    margin-top: 0.35rem;
    font-size: 0.8rem;
    color: var(--dim);
  }

  .tl-coins {
    color: var(--amber);
    font-family: var(--mono);
  }

  .tl-root {
    margin-top: 0.4rem;
    font-size: 0.74rem;
    color: var(--faint);
    overflow-wrap: anywhere;
  }

  .tl-root code {
    color: var(--dim);
  }

  /* --- empty panels ---------------------------------------------------------- */
  .empty-panel {
    display: flex;
    align-items: center;
    gap: 1.2rem;
  }

  .empty-mark {
    display: grid;
    place-items: center;
    flex: 0 0 auto;
    width: 54px;
    height: 54px;
    border-radius: 50%;
    border: 1px dashed var(--line);
    font-family: var(--serif);
    font-size: 1.4rem;
    color: var(--faint);
  }

  .empty-title {
    font-family: var(--serif);
    font-size: 1.1rem;
    color: var(--text);
  }

  .empty-note {
    margin-top: 0.3rem;
    font-size: 0.86rem;
    color: var(--dim);
    max-width: 60ch;
  }

  /* --- chains ---------------------------------------------------------------- */
  .chain-grid {
    display: grid;
    gap: 1rem;
    grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  }

  .chain-card {
    display: flex;
    flex-direction: column;
    animation: rise 620ms cubic-bezier(0.16, 1, 0.3, 1) both;
    animation-delay: calc(var(--i) * 70ms);
    transition: transform 200ms ease, border-color 200ms ease, box-shadow 200ms ease;
  }

  .chain-card:hover {
    transform: translateY(-3px);
    border-color: color-mix(in srgb, var(--chain) 40%, var(--line));
    box-shadow: 0 24px 50px -34px var(--chain);
  }

  .chain-kv {
    margin-top: 0.7rem;
  }

  .token-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
    margin-top: auto;
    padding-top: 0.9rem;
    border-top: 1px solid var(--line-soft);
  }

  .token-address {
    font-size: 0.78rem;
    color: var(--dim);
    overflow-wrap: anywhere;
  }

  /* --- subsystems ------------------------------------------------------------ */
  .subs {
    display: grid;
    gap: 0.6rem;
  }

  .sub {
    display: grid;
    grid-template-columns: minmax(0, 0.9fr) minmax(0, 1.6fr) auto;
    align-items: center;
    gap: 0.4rem 1.2rem;
    border: 1px solid var(--line-soft);
    border-radius: 12px;
    padding: 0.75rem 1rem;
    background: rgba(255, 255, 255, 0.012);
    animation: rise 560ms cubic-bezier(0.16, 1, 0.3, 1) both;
    animation-delay: calc(var(--i) * 55ms);
    transition: border-color 180ms ease, background 180ms ease;
  }

  .sub:hover {
    border-color: var(--line);
    background: rgba(255, 255, 255, 0.025);
  }

  .sub-head {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .sub-head h3 {
    font-size: 1rem;
    white-space: nowrap;
  }

  .sub-reason {
    font-size: 0.84rem;
    color: var(--dim);
  }

  .sub-kv {
    grid-template-columns: auto auto;
    gap: 0.2rem 0.6rem;
    justify-self: end;
  }

  .sub-kv dd {
    text-align: right;
  }

  /* --- footer ---------------------------------------------------------------- */
  .foot-brand {
    color: var(--dim);
  }

  .foot-stamp {
    margin-top: 0.5rem;
    font-family: var(--mono);
    font-size: 0.76rem;
  }

  .foot-links {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    align-items: flex-end;
  }

  .foot-links a {
    font-family: var(--mono);
    font-size: 0.8rem;
    text-decoration: none;
  }

  .foot-links a:hover {
    color: var(--amber);
  }

  /* --- motion ---------------------------------------------------------------- */
  @keyframes rise {
    from {
      opacity: 0;
      transform: translateY(12px);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  @keyframes pulse {
    0%,
    100% {
      opacity: 0.5;
      box-shadow: 0 0 0 3px color-mix(in srgb, var(--green) 16%, transparent);
    }
    50% {
      opacity: 1;
      box-shadow: 0 0 0 5px color-mix(in srgb, var(--green) 26%, transparent);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .hero-panel,
    .kpi,
    .chain-card,
    .tl-item,
    .sub {
      animation: none;
    }
    .dot.live {
      animation: none;
    }
    .kpi:hover,
    .chain-card:hover,
    .tl-item:hover .tl-body,
    .quiet-link:hover {
      transform: none;
    }
  }

  /* --- narrow screens -------------------------------------------------------- */
  @media (max-width: 940px) {
    .hero-grid {
      grid-template-columns: minmax(0, 1fr);
    }
    .kpi-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    .head-note {
      margin-left: 0;
      text-align: left;
      max-width: none;
    }
    .sub {
      grid-template-columns: minmax(0, 1fr);
      align-items: start;
    }
    .sub-kv {
      justify-self: start;
      grid-template-columns: auto 1fr;
    }
    .sub-kv dd {
      text-align: left;
    }
    .foot-links {
      align-items: flex-start;
      flex-direction: row;
      flex-wrap: wrap;
      gap: 0.8rem;
    }
  }

  @media (max-width: 620px) {
    .hero {
      padding-top: 1.8rem;
    }
    .hero-facts {
      grid-template-columns: minmax(0, 1fr);
    }
    .kpi-grid {
      grid-template-columns: minmax(0, 1fr);
    }
    .hero-actions .btn {
      flex: 1 1 auto;
      text-align: center;
    }
    .empty-panel {
      align-items: flex-start;
    }
    .chain-grid {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
