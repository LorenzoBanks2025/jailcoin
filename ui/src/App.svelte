<script lang="ts">
  import { fade } from "svelte/transition";
  import Public from "./routes/Public.svelte";
  import Admin from "./routes/Admin.svelte";

  // Two pages, one build. /app/ is public; /app/admin and the old /app/admin.html are admin.
  const path = location.pathname.replace(/\/+$/, "");
  const isAdmin = /\/admin(\.html)?$/.test(path);
</script>

<div class="page" in:fade={{ duration: 220 }}>
  {#if isAdmin}
    <Admin />
  {:else}
    <Public />
  {/if}
</div>

<style>
  .page {
    min-height: 100vh;
  }
</style>
