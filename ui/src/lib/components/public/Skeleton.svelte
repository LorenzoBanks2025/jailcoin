<script lang="ts">
  // A shimmering placeholder. One block for a card, or a stack of bars for a block of text.
  interface Props {
    bars?: number;
    height?: string;
  }

  let { bars = 3, height = "0.85rem" }: Props = $props();

  const widths = [100, 72, 88, 60, 94];
  const rows = $derived(Array.from({ length: bars }, (_, i) => i));
</script>

<div class="skeleton" aria-hidden="true">
  {#each rows as i (i)}
    <span class="bar" style="--w:{widths[i % widths.length]}%; --h:{height}"></span>
  {/each}
</div>

<style>
  .skeleton {
    display: grid;
    gap: 0.55rem;
    width: 100%;
  }

  .bar {
    display: block;
    height: var(--h);
    width: var(--w);
    border-radius: 6px;
    background: linear-gradient(
      90deg,
      rgba(255, 255, 255, 0.045) 0%,
      rgba(255, 255, 255, 0.09) 40%,
      rgba(255, 255, 255, 0.045) 80%
    );
    background-size: 240% 100%;
    animation: shimmer 1.5s linear infinite;
  }

  @keyframes shimmer {
    from {
      background-position: 120% 0;
    }
    to {
      background-position: -120% 0;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .bar {
      animation: none;
    }
  }
</style>
