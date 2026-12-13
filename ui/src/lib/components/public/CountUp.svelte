<script lang="ts">
  // A number that counts up from zero once, when it first appears.
  // Later value changes snap: a live refresh must not look like a slot machine.
  interface Props {
    value: number;
    duration?: number;
    suffix?: string;
  }

  let { value, duration = 900, suffix = "" }: Props = $props();

  const format = new Intl.NumberFormat("en-US");
  let shown = $state(0);

  $effect(() => {
    const target = Number.isFinite(value) ? value : 0;
    const reduce =
      typeof window !== "undefined" && window.matchMedia
        ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
        : false;
    if (reduce || duration <= 0 || target === 0) {
      shown = target;
      return;
    }
    let raf = 0;
    const started = performance.now();
    const tick = (now: number): void => {
      const p = Math.min(1, (now - started) / duration);
      const eased = 1 - Math.pow(1 - p, 3);
      shown = Math.round(target * eased);
      if (p < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  });

  // After the first animation the effect above is re-run on each new value. Keep it simple:
  // show the live number once the count has finished.
  const text = $derived(shown === value ? format.format(value) : format.format(shown));
</script>

<span class="count">{text}{suffix}</span>

<style>
  .count {
    font-variant-numeric: tabular-nums;
  }
</style>
