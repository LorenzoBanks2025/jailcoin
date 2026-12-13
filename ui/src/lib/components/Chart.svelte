<script lang="ts">
  // A single SVG area chart. No library: one path, one baseline, one highlight point.
  interface Props {
    points: { label: string; value: number }[];
    height?: number;
    color?: string;
    unit?: string;
  }

  let { points, height = 210, color = "var(--amber)", unit = "coins" }: Props = $props();

  const W = 1000;
  const H = 320;
  const pad = 6;

  const clean = $derived(points.filter((p) => Number.isFinite(p.value)));
  const max = $derived(clean.reduce((m, p) => Math.max(m, p.value), 0));
  const min = $derived(clean.reduce((m, p) => Math.min(m, p.value), Infinity));

  const xy = $derived.by(() => {
    if (clean.length === 0) return [] as { x: number; y: number }[];
    const hi = max <= 0 ? 1 : max;
    const lo = Number.isFinite(min) ? Math.min(min, 0) : 0;
    const span = hi - lo || 1;
    const step = clean.length > 1 ? (W - pad * 2) / (clean.length - 1) : 0;
    return clean.map((p, i) => ({
      x: pad + i * step,
      y: H - pad - ((p.value - lo) / span) * (H - pad * 2),
    }));
  });

  const line = $derived(xy.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" "));
  const area = $derived(
    xy.length > 1
      ? `${line} L${xy[xy.length - 1].x.toFixed(1)} ${H - pad} L${xy[0].x.toFixed(1)} ${H - pad} Z`
      : ""
  );
  const last = $derived(clean.length ? clean[clean.length - 1] : null);
  const first = $derived(clean.length ? clean[0] : null);
  const peak = $derived(clean.length ? clean.reduce((a, b) => (b.value > a.value ? b : a)) : null);
</script>

{#if clean.length < 2}
  <p class="state empty">Not enough blocks yet to draw a curve. One point appears after the first crawl.</p>
{:else}
  <figure class="chart" style="--chart-h:{height}px; --chart-color:{color}">
    <svg viewBox="0 0 {W} {H}" preserveAspectRatio="none" role="img"
         aria-label="Supply over {clean.length} blocks, from {first?.value ?? 0} to {last?.value ?? 0} {unit}">
      <defs>
        <linearGradient id="jc-area" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color={color} stop-opacity="0.34" />
          <stop offset="100%" stop-color={color} stop-opacity="0" />
        </linearGradient>
      </defs>
      <line x1="0" y1={H - pad} x2={W} y2={H - pad} stroke="var(--line)" stroke-width="1" vector-effect="non-scaling-stroke" />
      <path d={area} fill="url(#jc-area)" />
      <path d={line} fill="none" stroke={color} stroke-width="2" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke" />
      {#if xy.length}
        <circle cx={xy[xy.length - 1].x} cy={xy[xy.length - 1].y} r="7" fill={color} vector-effect="non-scaling-stroke" />
      {/if}
    </svg>
    <figcaption>
      <span>Block {first?.label}</span>
      <span class="peak">{peak ? `peak ${peak.value.toLocaleString("en-US")}` : ""}</span>
      <span>Block {last?.label}</span>
    </figcaption>
  </figure>
{/if}

<style>
  .chart {
    margin: 0;
  }

  svg {
    display: block;
    width: 100%;
    height: var(--chart-h);
    overflow: visible;
  }

  figcaption {
    display: flex;
    justify-content: space-between;
    gap: 1rem;
    margin-top: 0.55rem;
    font-family: var(--mono);
    font-size: 0.72rem;
    letter-spacing: 0.06em;
    color: var(--faint);
  }

  .peak {
    color: var(--dim);
  }
</style>
