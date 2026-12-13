<script lang="ts">
  // Copy a short string. On failure the button says so: the value is still visible to select by hand.
  interface Props {
    text: string;
    label?: string;
  }

  let { text, label = "Copy" }: Props = $props();

  let status = $state<"idle" | "ok" | "fail">("idle");
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function copy(): Promise<void> {
    try {
      if (!navigator.clipboard) throw new Error("no clipboard");
      await navigator.clipboard.writeText(text);
      status = "ok";
    } catch {
      status = "fail";
    }
    clearTimeout(timer);
    timer = setTimeout(() => {
      status = "idle";
    }, 1800);
  }
</script>

<button
  type="button"
  class="copy"
  class:ok={status === "ok"}
  class:fail={status === "fail"}
  aria-label="Copy the token address"
  onclick={() => void copy()}
>
  {status === "ok" ? "copied" : status === "fail" ? "select it by hand" : label}
</button>

<style>
  .copy {
    appearance: none;
    border: 1px solid var(--line);
    background: rgba(255, 255, 255, 0.03);
    color: var(--faint);
    font-family: var(--mono);
    font-size: 0.66rem;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    padding: 0.22rem 0.5rem;
    border-radius: 999px;
    cursor: pointer;
    transition: color 160ms ease, border-color 160ms ease, background 160ms ease;
  }

  .copy:hover {
    color: var(--text);
    border-color: #2b353d;
  }

  .copy.ok {
    color: var(--green);
    border-color: rgba(87, 217, 163, 0.45);
    background: rgba(87, 217, 163, 0.1);
  }

  .copy.fail {
    color: var(--red);
    border-color: rgba(255, 122, 107, 0.4);
    background: rgba(255, 122, 107, 0.08);
    text-transform: none;
    letter-spacing: 0.02em;
  }
</style>
