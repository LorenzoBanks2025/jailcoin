<script lang="ts">
  import { api, ApiError, explain, explainWalletError, wallet } from "../api";
  import { auth } from "../auth.svelte";
  import type { ChallengeResponse, LoginResponse } from "../types";

  let address = $state(localStorage.getItem("jailcoin.wallet") ?? "");
  let challenge = $state<ChallengeResponse | null>(null);
  let signature = $state("");
  let busy = $state<"" | "challenge" | "sign" | "verify">("");
  let message = $state("");
  let tone = $state<"ok" | "error" | "">("");
  let hasWallet = $state(false);

  const validAddress = $derived(/^0x[0-9a-fA-F]{40}$/.test(address.trim()));

  function say(text: string, kind: "ok" | "error" | ""): void {
    message = text;
    tone = kind;
  }

  function onMountWallet(): void {
    hasWallet = wallet() !== null;
  }

  async function getChallenge(): Promise<void> {
    if (!validAddress) return say("Enter a 0x address of 40 hex characters.", "error");
    busy = "challenge";
    challenge = null;
    signature = "";
    try {
      const out = await api<ChallengeResponse>("/api/v1/auth/challenge", {
        method: "POST",
        body: { wallet: address.trim() },
        auth: false,
      });
      challenge = out;
      // Check again: an extension that ran after this page loaded still counts.
      hasWallet = wallet() !== null;
      localStorage.setItem("jailcoin.wallet", address.trim());
      say("Challenge ready. Sign the text in your wallet, or paste a signature.", "ok");
    } catch (error) {
      say(explain(error), "error");
    } finally {
      busy = "";
    }
  }

  async function signWithWallet(): Promise<void> {
    if (!challenge) return say("Get a challenge first.", "error");
    const eth = wallet();
    if (!eth) return say("No wallet extension found. Paste a signature instead.", "error");
    busy = "sign";
    try {
      // Ask for account access before signing: MetaMask refuses a signature from a site that
      // never asked, with error 4100 "Unauthorized to perform action".
      const accounts = (await eth.request({ method: "eth_requestAccounts" })) as string[];
      const active = String(accounts?.[0] ?? "").toLowerCase();
      const wanted = address.trim().toLowerCase();
      if (active && active !== wanted) {
        say(`The wallet is on ${active}, but the field says ${wanted}. Pick that account in the wallet, or change the address.`, "error");
        return;
      }
      const sig = await eth.request({ method: "personal_sign", params: [challenge.challenge, wanted] });
      signature = String(sig);
      say("Signature ready. Press Sign in.", "ok");
    } catch (error) {
      say(explainWalletError(error), "error");
    } finally {
      busy = "";
    }
  }

  async function signIn(): Promise<void> {
    if (!signature.trim()) return say("Paste the signature first.", "error");
    busy = "verify";
    try {
      const out = await api<LoginResponse>("/api/v1/auth/verify", {
        method: "POST",
        body: { wallet: address.trim(), signature: signature.trim() },
        auth: false,
      });
      auth.save(out);
      challenge = null;
      signature = "";
      say("", "");
    } catch (error) {
      if (error instanceof ApiError && error.status === 400) {
        say("That signature is not 65 bytes of hex. Copy it again, without spaces.", "error");
      } else {
        say(explain(error), "error");
      }
    } finally {
      busy = "";
    }
  }

  onMountWallet();
</script>

<section class="card pad-lg login">
  <p class="eyebrow">Admin · wallet sign-in</p>
  <h2>Prove you hold the key</h2>
  <p class="lede" style="margin:0.6rem 0 1.3rem">
    The wallet signs a short text. The signature proves the key. No coins move and no gas is spent.
  </p>

  <div class="field">
    <label class="field-label" for="wallet">Wallet address</label>
    <input id="wallet" type="text" autocomplete="off" spellcheck="false" placeholder="0x…"
           bind:value={address} onkeydown={(e) => { if (e.key === "Enter") void getChallenge(); }} />
    <p class="hint">A wallet in <code>ADMIN_WALLETS</code> gets the admin role. Others sign in as holders.</p>
  </div>

  <div class="row">
    <button class="btn primary" type="button" onclick={() => void getChallenge()} disabled={busy !== "" || !validAddress}>
      {busy === "challenge" ? "Asking…" : "Get challenge"}
    </button>
    {#if challenge && hasWallet}
      <button class="btn" type="button" onclick={() => void signWithWallet()} disabled={busy !== ""}>
        {busy === "sign" ? "Waiting for the wallet…" : "Sign with wallet"}
      </button>
    {/if}
  </div>

  {#if challenge}
    <div class="challenge">
      <p class="field-label">Text to sign, byte for byte</p>
      <pre class="pre">{challenge.challenge}</pre>
      <div class="field" style="margin-top:0.9rem">
        <label class="field-label" for="signature">Signature</label>
        <textarea id="signature" spellcheck="false" bind:value={signature} placeholder="0x… 65 bytes of hex"></textarea>
        <p class="hint">No extension? Sign the text elsewhere and paste the signature here.</p>
      </div>
      <button class="btn primary" type="button" onclick={() => void signIn()} disabled={busy !== "" || !signature.trim()}>
        {busy === "verify" ? "Checking the signature…" : "Sign in"}
      </button>
    </div>
  {/if}

  <p class="state {tone}" aria-live="polite">{message}</p>
</section>

<style>
  .login {
    max-width: 640px;
    margin: clamp(2rem, 6vw, 4rem) auto;
  }

  .challenge {
    margin-top: 1.2rem;
    border-top: 1px solid var(--line-soft);
    padding-top: 1.1rem;
  }

  .pre {
    margin: 0.35rem 0 0;
  }
</style>
