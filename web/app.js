// JailCoin dashboards. Plain JavaScript, no build step, no dependencies.
// Every value is written with textContent: no innerHTML, so no scraped or user string can inject markup.
(() => {
  "use strict";

  const TOKEN_KEY = "jailcoin.session";
  // Same origin by default. On the development server (port 3200) point at the API on 3000.
  const BASE = window.JAILCOIN_API || (location.port === "3200" ? "http://localhost:3000" : "");
  const nf = new Intl.NumberFormat("en-US");

  // --- DOM helpers ----------------------------------------------------------

  const $ = (id) => document.getElementById(id);

  function el(tag, attrs, kids) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === "class") node.className = v;
        else if (k === "text") node.textContent = String(v);
        else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
        else node.setAttribute(k, String(v));
      }
    }
    for (const kid of [].concat(kids || [])) {
      if (kid === null || kid === undefined || kid === false) continue;
      node.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return node;
  }

  const clear = (id) => {
    const box = $(id);
    if (box) box.replaceChildren();
  };

  function setState(id, text, kind) {
    const box = $(id);
    if (!box) return;
    box.textContent = text || "";
    box.className = "state" + (kind ? " " + kind : "");
  }

  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? nf.format(v) : v === null || v === undefined ? "—" : String(v));

  function when(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toISOString().replace("T", " ").slice(0, 16) + " UTC";
  }

  const short = (h, head = 10, tail = 6) =>
    typeof h === "string" && h.length > head + tail + 1 ? `${h.slice(0, head)}…${h.slice(-tail)}` : h || "—";

  const mono = (text, title) => el("code", { text, title: title || text });

  function table(headers, rows, caption) {
    const thead = el("thead", null, [
      el("tr", null, headers.map((h) => {
        const spec = typeof h === "string" ? { label: h } : h;
        return el("th", { class: spec.num ? "num" : null, scope: "col", text: spec.label });
      })),
    ]);
    const tbody = el("tbody", null, rows.map((cells) =>
      el("tr", { class: cells.className || null }, cells.map((cell, i) => {
        const spec = typeof headers[i] === "string" ? {} : headers[i];
        return el("td", { class: spec.num ? "num" : null }, cell);
      }))
    ));
    const t = el("table", { class: "data" }, [thead, tbody]);
    if (caption) t.prepend(el("caption", { text: caption }));
    return el("div", { class: "table-scroll" }, [t]);
  }

  function kv(pairs) {
    const dl = el("dl", { class: "kv" });
    for (const [k, v] of pairs) {
      dl.append(el("dt", { text: k }), el("dd", null, v instanceof Node ? v : String(v)));
    }
    return dl;
  }

  function statCard(s) {
    return el("div", { class: "stat" }, [
      el("span", { class: "k", text: s.k }),
      el("span", { class: "v", text: typeof s.v === "number" ? num(s.v) : String(s.v ?? "—") }),
      s.s ? el("span", { class: "s", text: s.s }) : null,
    ]);
  }

  function stats(items) {
    const grid = el("div", { class: "stats" });
    for (const s of items) grid.append(statCard(s));
    return grid;
  }

  function emptyState(id, message) {
    clear(id);
    setState(id.replace(/-body$/, "-state"), message, "empty");
  }

  // --- HTTP -----------------------------------------------------------------

  // The session is a small JSON record: {token, wallet, role, expires_at}.
  function readSession() {
    try {
      const raw = sessionStorage.getItem(TOKEN_KEY);
      if (!raw) return null;
      if (raw.startsWith("{")) return JSON.parse(raw);
      return { token: raw };
    } catch {
      return null;
    }
  }

  const sessionToken = () => (readSession() || {}).token || null;

  async function api(path, opts = {}) {
    const headers = Object.assign({}, opts.headers);
    const token = sessionToken();
    if (token && opts.auth !== false) headers.authorization = `Bearer ${token}`;
    if (opts.body !== undefined) headers["content-type"] = "application/json";

    let res;
    try {
      res = await fetch(BASE + path, {
        method: opts.method || "GET",
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      });
    } catch (err) {
      const e = new Error("The API did not answer. Is the server running?");
      e.offline = true;
      throw e;
    }

    const text = await res.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = null; }

    if (!res.ok) {
      const message = (body && body.error && body.error.message) || `HTTP ${res.status}`;
      const e = new Error(message);
      e.status = res.status;
      e.body = body;
      throw e;
    }
    return body;
  }

  const explain = (err) => {
    if (err.offline) return "Cannot reach the API. Start it with: node api/server.mjs";
    if (err.status === 401) return "Not signed in, or the session expired.";
    if (err.status === 403) return "This wallet is not an admin. Add it to ADMIN_WALLETS on the server.";
    // A database write that fails usually names a file path. Say what to do about it.
    if (err.status && /SQLITE_|readonly|unable to open database/i.test(err.message || "")) {
      return "The server cannot write its database. Give the service a disk: Starter plan, disk at /app/data, LEDGER_DB=/app/data/ledger.db.";
    }
    if (err.status) return `${err.message} (HTTP ${err.status})`;
    return err.message || "Something went wrong.";
  };

  // A wallet error is long and often quotes an RPC link. Name the cause, and keep the raw text in the tooltip.
  function explainWalletError(err) {
    const code = err && (err.code ?? (err.data && err.data.code));
    const text = String((err && (err.message || err.reason)) || err || "");
    const low = text.toLowerCase();
    if (code === 4001 || low.includes("denied") || low.includes("rejected")) {
      return "You rejected the signature in your wallet. Press Sign with wallet again if that was a mistake.";
    }
    if (code === 4100 || low.includes("authorized") || low.includes("permission")) {
      return "The wallet refused account access. Press Sign with wallet again and approve the request in the wallet.";
    }
    if (low.includes("rpc") || low.includes("network") || low.includes("chain") || low.includes("fetch")) {
      return "The wallet cannot reach its own network. Switch the wallet to Ethereum Mainnet, then try again.";
    }
    if (code === -32603 || low.includes("internal") || low.includes("ledger") || low.includes("device")) {
      return "The wallet could not sign. Unlock the wallet or the hardware device, then try again.";
    }
    return text ? "The wallet did not sign. Open the wallet, check that it shows this address, then try again." : "The wallet did not sign.";
  }

  // ==========================================================================
  // Public dashboard (§14.2)
  // ==========================================================================

  async function loadPublic() {
    setState("page-state", "Loading the public numbers…");

    const jobs = [
      ["supply", loadSupply],
      ["history", loadHistory],
      ["issuance", loadIssuance],
      ["treasury", loadTreasury],
      ["staking", loadStaking],
      ["liquidity", loadLiquidity],
      ["governance", loadGovernance],
      ["bridge", loadBridge],
      ["blocks", loadBlocks],
    ];

    let overviewOk = false;
    try {
      const [s, t] = await Promise.all([api("/api/v1/stats"), api("/api/v1/treasury")]);
      renderOverview(s, t);
      overviewOk = true;
    } catch (err) {
      setState("overview-state", explain(err), "error");
      setState("page-state", "The API did not answer. Sections below will show the same error.", "error");
    }

    for (const [name, fn] of jobs) {
      fn().catch((err) => setState(`${name}-state`, explain(err), "error"));
    }

    if (overviewOk) setState("page-state", "");
  }

  function renderOverview(s, t) {
    const supply = s.supply || {};
    const canonical = supply.polygon ?? 0;
    const awarded = t.total_awarded ?? 0;
    const minted = t.total_minted ?? canonical;
    const last = s.last_block || null;
    const anchor = s.last_anchor || null;

    clear("overview-stats");
    for (const item of [
      { k: "Coins per chain", v: canonical, s: "Polygon canonical" },
      { k: "Awarded", v: awarded, s: "paid out of the treasury" },
      { k: "Treasury left", v: minted - awarded, s: "minted minus awarded" },
      { k: "Episodes", v: s.episodes, s: `${num(s.in_custody)} open · ${num(s.released)} closed` },
      { k: "Last block", v: last ? last.label : "—", s: last ? `${num(last.incarcerated)} in custody` : "no block yet" },
      { k: "Last anchor", v: anchor ? short(anchor.mint_root) : "—", s: anchor ? `roster ${short(anchor.roster_root)}` : "no anchor yet" },
    ]) {
      $("overview-stats").append(statCard(item));
    }
    setState("overview-state", s.paused ? "The minter is paused." : "", s.paused ? "empty" : "");
  }

  async function loadSupply() {
    const t = await api("/api/v1/treasury");
    const chains = t.chains || [];
    if (!chains.length) return emptyState("supply-body", "No chains reported.");

    const rows = chains.map((c) => [
      el("span", null, [
        el("strong", { text: c.chain }),
        c.chain === "polygon"
          ? el("span", { class: "pill admin", text: "canonical", style: "margin-left:.4rem" })
          : null,
      ]),
      num(c.minted),
      num(c.awarded),
      num(c.remaining),
      c.treasury_address
        ? mono(short(c.treasury_address), c.treasury_address)
        : el("span", { class: "state", text: "not set" }),
    ]);

    clear("supply-body");
    $("supply-body").append(
      table([{ label: "Chain" }, { label: "Minted", num: true }, { label: "Awarded", num: true }, { label: "Left", num: true }, { label: "Treasury address" }], rows)
    );
    setState("supply-state", "");
  }

  async function loadHistory() {
    const data = await api("/api/v1/supply/history");
    const points = data.points || [];
    if (!points.length) return emptyState("history-body", "No blocks yet.");

    const max = Math.max(...points.map((p) => p.supply || 0), 1);
    const rows = points.map((p) => [
      p.label,
      when(p.at),
      num(p.coins),
      num(p.supply),
      el("span", { class: "bar", title: `${num(p.supply)} coins` }, [
        el("span", { style: `width:${Math.max(1, Math.round(((p.supply || 0) / max) * 100))}%` }),
      ]),
    ]);

    clear("history-body");
    $("history-body").append(
      table([{ label: "Block" }, { label: "Ingested" }, { label: "Coins added", num: true }, { label: "Supply", num: true }, { label: "Share of top" }], rows, `Chain: ${data.chain || "polygon"}`)
    );
    setState("history-state", "");
  }

  async function loadIssuance() {
    const data = await api("/api/v1/issuance/batches");
    const batches = data.batches || [];
    if (!batches.length) return emptyState("issuance-body", "No blocks yet.");

    const rows = batches.map((b) => [
      el("span", null, [
        b.label,
        b.genesis ? el("span", { class: "pill admin", text: "genesis", style: "margin-left:.4rem" }) : null,
      ]),
      when(b.at),
      num(b.rows),
      num(b.incarcerated),
      num(b.episodes),
      num(b.coins),
      b.roster_root ? mono(short(b.roster_root), b.roster_root) : "—",
      b.mint_root ? mono(short(b.mint_root), b.mint_root) : "—",
    ]);

    clear("issuance-body");
    $("issuance-body").append(
      table(
        [{ label: "Block" }, { label: "Ingested" }, { label: "Rows", num: true }, { label: "In custody", num: true }, { label: "Episodes", num: true }, { label: "Coins", num: true }, { label: "Roster root" }, { label: "Mint root" }],
        rows
      )
    );
    setState("issuance-state", "");
  }

  async function loadTreasury() {
    const [t, tx] = await Promise.all([api("/api/v1/treasury"), api("/api/v1/treasury/transactions?limit=20")]);
    const chains = t.chains || [];
    const rows = chains.map((c) => [c.chain, num(c.minted), num(c.awarded), num(c.remaining)]);

    clear("treasury-body");
    $("treasury-body").append(
      stats([
        { k: "Minted", v: t.total_minted, s: "one supply, three chains" },
        { k: "Awarded", v: t.total_awarded, s: "transfers out, never mints" },
        { k: "Left", v: (t.total_minted || 0) - (t.total_awarded || 0), s: "to award, sell or fund" },
      ]),
      table([{ label: "Chain" }, { label: "Minted", num: true }, { label: "Awarded", num: true }, { label: "Left", num: true }], rows)
    );

    const list = tx.transactions || [];
    clear("treasury-tx-body");
    if (!list.length) {
      $("treasury-tx-body").append(el("p", { class: "state empty", text: "No awards yet. The treasury holds every coin." }));
    } else {
      $("treasury-tx-body").append(
        table(
          [{ label: "Id", num: true }, { label: "Wallet" }, { label: "Chain" }, { label: "Coins", num: true }, { label: "Reason" }, { label: "Status" }, { label: "When" }],
          list.map((a) => [
            num(a.id),
            mono(short(a.wallet, 8, 4), a.wallet),
            a.chain,
            num(a.amount),
            a.reason || "—",
            el("span", { class: "pill" + (a.status === "sent" ? " good" : ""), text: a.status || "queued" }),
            when(a.created_at),
          ])
        )
      );
    }
    setState("treasury-state", "");
  }

  // Every "not live yet" subsystem says why. No invented numbers (§12.1, §8).
  async function loadStaking() {
    const d = await api("/api/v1/staking/statistics");
    clear("staking-body");
    if (d.enabled === false) {
      $("staking-body").append(
        el("p", { class: "state empty", text: `Not enabled yet. ${d.reason || ""}` }),
        stats([
          { k: "Total staked", v: d.total_staked ?? 0 },
          { k: "Reward pool", v: d.reward_pool ?? 0 },
          { k: "Stakers", v: d.stakers ?? 0 },
        ])
      );
      setState("staking-state", "");
      return;
    }
    const positions = d.positions || [];
    $("staking-body").append(
      stats([
        { k: "Total staked", v: d.total_staked ?? 0 },
        { k: "Reward pool", v: d.reward_pool ?? 0 },
        { k: "Stakers", v: d.stakers ?? 0 },
      ]),
      positions.length
        ? table([{ label: "Wallet" }, { label: "Amount", num: true }, { label: "Unlocks" }], positions.map((p) => [mono(short(p.wallet, 8, 4), p.wallet), num(p.amount), when(p.unlock_at)]))
        : el("p", { class: "state empty", text: "No positions yet." })
    );
    setState("staking-state", "");
  }

  async function loadLiquidity() {
    const d = await api("/api/v1/liquidity");
    clear("liquidity-body");
    if (d.enabled === false) {
      $("liquidity-body").append(el("p", { class: "state empty", text: `Not enabled yet. ${d.reason || ""}` }));
      setState("liquidity-state", "");
      return;
    }
    const pools = d.pools || [];
    $("liquidity-body").append(
      pools.length
        ? table([{ label: "Pool" }, { label: "Chain" }, { label: "JAIL", num: true }, { label: "Quote", num: true }], pools.map((p) => [p.name || p.address || "—", p.chain || "—", num(p.jail ?? 0), num(p.quote ?? 0)]))
        : el("p", { class: "state empty", text: "No pools yet." })
    );
    setState("liquidity-state", "");
  }

  async function loadGovernance() {
    const d = await api("/api/v1/governance/proposals");
    clear("governance-body");
    if (d.enabled === false) {
      $("governance-body").append(el("p", { class: "state empty", text: `Not enabled yet. ${d.reason || ""}` }));
      setState("governance-state", "");
      return;
    }
    const proposals = d.proposals || [];
    $("governance-body").append(
      proposals.length
        ? table([{ label: "Id", num: true }, { label: "Title" }, { label: "Votes", num: true }, { label: "State" }], proposals.map((p) => [num(p.id), p.title || "—", num(p.votes ?? 0), p.state || "—"]))
        : el("p", { class: "state empty", text: "No proposals yet." })
    );
    setState("governance-state", "");
  }

  async function loadBridge() {
    const d = await api("/api/v1/bridge/transactions");
    clear("bridge-body");
    $("bridge-body").append(
      d.enabled === false
        ? el("p", { class: "state empty", text: `Not enabled yet. ${d.reason || ""}` })
        : el("p", { class: "state", text: "Bridge transactions are shown here." })
    );
    if (d.note) $("bridge-body").append(el("p", { class: "note", text: d.note }));
    setState("bridge-state", "");
  }

  async function loadBlocks() {
    const d = await api("/api/v1/blocks");
    const blocks = d.blocks || [];
    if (!blocks.length) return emptyState("blocks-body", "No blocks yet.");

    const rows = blocks.map((b) => [
      el("span", null, [
        b.label,
        b.genesis ? el("span", { class: "pill admin", text: "genesis", style: "margin-left:.4rem" }) : null,
      ]),
      when(b.ingested_at),
      num(b.rows),
      num(b.incarcerated),
      b.roster_root ? mono(short(b.roster_root), b.roster_root) : "—",
      b.mint_root ? mono(short(b.mint_root), b.mint_root) : "—",
      b.prev_root ? mono(short(b.prev_root), b.prev_root) : "—",
    ]);

    clear("blocks-body");
    $("blocks-body").append(
      table([{ label: "Block" }, { label: "Ingested" }, { label: "Rows", num: true }, { label: "In custody", num: true }, { label: "Roster root" }, { label: "Mint root" }, { label: "Previous root" }], rows)
    );
    setState("blocks-state", "");
  }

  // ==========================================================================
  // Admin dashboard (§14.3, §15.1)
  // ==========================================================================

  let challengeText = "";

  function showSignedIn(info) {
    $("signin").classList.add("hidden");
    $("session").classList.remove("hidden");
    $("session-wallet").textContent = info.wallet || "—";
    const role = $("session-role");
    role.textContent = info.role || "holder";
    role.className = "pill" + (info.role === "admin" ? " admin" : "");
    $("session-expires").textContent = when(info.expires_at);
  }

  function showSignedOut(message, kind) {
    $("session").classList.add("hidden");
    $("signin").classList.remove("hidden");
    setState("signin-state", message || "", kind);
  }

  async function getChallenge() {
    const wallet = $("wallet").value.trim();
    setState("signin-state", "");
    if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) {
      return setState("signin-state", "Enter a 0x wallet address (40 hex characters).", "error");
    }
    try {
      const d = await api("/api/v1/auth/challenge", { method: "POST", body: { wallet }, auth: false });
      challengeText = d.challenge;
      $("challenge").textContent = d.challenge;
      $("signature").value = "";
      $("challenge-box").classList.remove("hidden");
      $("btn-wallet-sign").classList.toggle("hidden", !(window.ethereum && window.ethereum.request));
      setState("signin-state", "Challenge ready. Sign it in your wallet, or paste a signature.", "ok");
    } catch (err) {
      setState("signin-state", explain(err), "error");
    }
  }

  async function signWithWallet() {
    const wallet = $("wallet").value.trim();
    if (!challengeText) return setState("signin-state", "Get a challenge first.", "error");
    if (!(window.ethereum && window.ethereum.request)) {
      return setState("signin-state", "No wallet extension found. Paste a signature instead.", "error");
    }
    try {
      // Ask for account access before signing. MetaMask refuses to sign for a site that never asked
      // (error 4100: "Unauthorized to perform action").
      const accounts = await window.ethereum.request({ method: "eth_requestAccounts" });
      const active = String((accounts && accounts[0]) || "").toLowerCase();
      if (active && active !== wallet.toLowerCase()) {
        return setState(
          "signin-state",
          `The wallet is on ${active}, but the field has ${wallet.toLowerCase()}. Pick that account in the wallet, or change the address in the field.`,
          "error"
        );
      }
      const signature = await window.ethereum.request({ method: "personal_sign", params: [challengeText, wallet] });
      $("signature").value = signature;
      setState("signin-state", "Signature ready. Press Sign in.", "ok");
    } catch (err) {
      setState("signin-state", explainWalletError(err), "error");
      const box = $("signin-state");
      if (box) box.title = String((err && (err.message || err.reason)) || err || "");
      console.warn("wallet sign error:", err);
    }
  }

  async function verify() {
    const wallet = $("wallet").value.trim();
    const signature = $("signature").value.trim();
    if (!signature) return setState("signin-state", "Paste the signature first.", "error");
    try {
      const d = await api("/api/v1/auth/verify", { method: "POST", body: { wallet, signature }, auth: false });
      sessionStorage.setItem(
        TOKEN_KEY,
        JSON.stringify({ token: d.token, wallet: d.wallet, role: d.role, expires_at: d.expires_at })
      );
      $("challenge-box").classList.add("hidden");
      challengeText = "";
      showSignedIn(d);
      setState("signin-state", "");
      await loadAdmin();
    } catch (err) {
      setState("signin-state", explain(err), "error");
    }
  }

  async function logout() {
    try { await api("/api/v1/auth/logout", { method: "POST" }); } catch { /* the token is cleared anyway */ }
    sessionStorage.removeItem(TOKEN_KEY);
    showSignedOut("Signed out.", "ok");
  }

  function authFailed(err) {
    if (err && err.status === 401) {
      sessionStorage.removeItem(TOKEN_KEY);
      showSignedOut("Session expired. Sign in again.", "error");
      return true;
    }
    if (err && err.status === 403) {
      setState("status-state", explain(err), "error");
      return true;
    }
    return false;
  }

  async function adminSection(name, path, render) {
    const stateId = `${name}-state`;
    try {
      const data = await api(path);
      render(data);
      setState(stateId, "");
    } catch (err) {
      if (!authFailed(err)) setState(stateId, explain(err), "error");
    }
  }

  function renderStatus(d) {
    clear("status-body");
    $("status-body").append(
      kv([
        ["Paused", el("span", { class: "pill" + (d.paused ? " bad" : " good"), text: d.paused ? "yes" : "no" })],
        ["Schema version", num(d.schema_version ?? "—")],
        ["Chains", (d.chains || []).join(", ") || "—"],
        ["Last block", d.last_block ? `${d.last_block.label} · ${when(d.last_block.at)}` : "—"],
        ["Last anchor", d.last_anchor ? el("span", null, [mono(short(d.last_anchor.mint_root), d.last_anchor.mint_root)]) : "—"],
        ["Last run", d.last_run ? `${d.last_run.kind || "run"} · ${d.last_run.status || ""} · ${when(d.last_run.at || d.last_run.created_at)}` : "—"],
        ["Queued mints", num(d.queued_mints ?? 0)],
        ["Unconfirmed mints", num(d.unconfirmed_mints ?? 0)],
        ["Pending changes", num(d.pending_changes ?? 0)],
      ])
    );
  }

  function renderReconciliation(d) {
    clear("reconciliation-body");
    const rows = (d.chains || []).map((c) => [c.chain, num(c.ledger_supply), num(c.awarded), num(c.treasury_balance)]);
    $("reconciliation-body").append(
      el("p", { class: "note", text: d.note || "" }),
      table([{ label: "Chain" }, { label: "Ledger supply", num: true }, { label: "Awarded", num: true }, { label: "Treasury left", num: true }], rows),
      kv([
        ["Canonical supply", num(d.canonical_supply ?? 0)],
        ["Checked at", when(d.checked_at)],
        ["Last confirmed block", d.last_confirmed_block ? d.last_confirmed_block.label : "none"],
      ])
    );
  }

  function renderIssuanceAdmin(d) {
    clear("issuance-admin-body");
    const queued = d.queued || [];
    $("issuance-admin-body").append(
      stats([
        { k: "Daily mint cap", v: num(d.daily_mint_cap ?? 0), s: "on chain and in the ledger" },
        { k: "Total coins", v: num(d.totals ? d.totals.coins : 0), s: d.totals ? `${num(d.totals.blocks)} blocks · ${num(d.totals.episodes)} episodes` : "" },
        { k: "Last block", v: d.last_block ? d.last_block.label : "—", s: d.last_block ? `${num(d.last_block.coins)} coins` : "" },
      ]),
      queued.length
        ? table([{ label: "Chain" }, { label: "Episodes", num: true }, { label: "Coins", num: true }], queued.map((q) => [q.chain, num(q.episodes), num(q.coins)]), "Waiting for a chain")
        : el("p", { class: "state empty", text: "Nothing waiting to be minted." })
    );
  }

  function renderTreasuryAdmin(d) {
    clear("treasury-admin-body");
    const chains = d.chains || [];
    $("treasury-admin-body").append(
      stats([
        { k: "Minted", v: num(d.total_minted ?? 0), s: "canonical supply" },
        { k: "Awarded", v: num(d.total_awarded ?? 0), s: "out of the treasury" },
        { k: "Left", v: num((d.total_minted || 0) - (d.total_awarded || 0)), s: "still in the treasury" },
      ]),
      table([{ label: "Chain" }, { label: "Minted", num: true }, { label: "Awarded", num: true }, { label: "Left", num: true }, { label: "Address" }], chains.map((c) => [
        c.chain,
        num(c.minted),
        num(c.awarded),
        num(c.remaining),
        c.treasury_address ? mono(short(c.treasury_address, 8, 4), c.treasury_address) : el("span", { class: "state", text: "not set" }),
      ])),
      kv([
        ["Queued mints", (d.queued_mints || []).map((q) => `${q.chain}: ${num(q.coins)}`).join(" · ") || "none"],
        ["Last confirmed block", d.last_confirmed_block ? `${d.last_confirmed_block.label} · ${when(d.last_confirmed_block.at)}` : "none"],
      ])
    );

    clear("treasury-admin-tx");
    const tx = d._transactions || [];
    if (!tx.length) {
      $("treasury-admin-tx").append(el("p", { class: "state empty", text: "No awards yet." }));
    } else {
      $("treasury-admin-tx").append(
        table([{ label: "Id", num: true }, { label: "Wallet" }, { label: "Chain" }, { label: "Coins", num: true }, { label: "Reason" }, { label: "Status" }, { label: "Tx" }], tx.map((a) => [
          num(a.id),
          mono(short(a.wallet, 8, 4), a.wallet),
          a.chain,
          num(a.amount),
          a.reason || "—",
          el("span", { class: "pill" + (a.status === "sent" ? " good" : ""), text: a.status || "queued" }),
          a.tx_hash ? mono(short(a.tx_hash), a.tx_hash) : "—",
        ]))
      );
    }
  }

  function renderAudit(d) {
    clear("audit-body");
    const rows = d.audit || [];
    if (!rows.length) {
      $("audit-body").append(el("p", { class: "state empty", text: "No actions logged yet." }));
      return;
    }
    $("audit-body").append(
      table([{ label: "When" }, { label: "Role" }, { label: "Method" }, { label: "Path" }, { label: "Status", num: true }, { label: "Detail" }], rows.map((a) => [
        when(a.at),
        a.role || "—",
        a.method || "—",
        mono(a.path || "—"),
        num(a.status ?? "—"),
        a.detail || "—",
      ]), "Newest first")
    );
  }

  async function loadAdmin() {
    await adminSection("status", "/api/v1/admin/status", renderStatus);
    await adminSection("reconciliation", "/api/v1/admin/reconciliation", renderReconciliation);
    await adminSection("issuance-admin", "/api/v1/admin/issuance", renderIssuanceAdmin);
    await adminSection("treasury-admin", "/api/v1/admin/treasury", async (d) => {
      try {
        const t = await api("/api/v1/admin/treasury/transactions?limit=20");
        d._transactions = t.transactions || [];
      } catch (err) {
        d._transactions = [];
        setState("treasury-admin-state", explain(err), "error");
      }
      renderTreasuryAdmin(d);
    });
    await adminSection("audit", "/api/v1/admin/audit?limit=50", renderAudit);
  }

  async function runReconcile() {
    const out = $("reconcile-output");
    out.classList.remove("hidden");
    out.textContent = "Running the reconciler… this reads every chain, so it can take a while.";
    setState("reconciliation-state", "");
    try {
      const d = await api("/api/v1/admin/issuance/reconcile", { method: "POST", body: {} });
      out.textContent = `Exit code ${d.exit_code}\n\n${(d.tail || []).join("\n")}`;
      setState("reconciliation-state", d.exit_code === 0 ? "Every chain agrees." : "Not in agreement. Read the output above.", d.exit_code === 0 ? "ok" : "error");
    } catch (err) {
      if (err.status === 502 && err.body) {
        out.textContent = `Exit code ${err.body.exit_code}\n\n${(err.body.tail || []).join("\n")}`;
      } else {
        out.textContent = explain(err);
      }
      setState("reconciliation-state", "The reconciler did not pass. Read the output above.", "error");
    }
  }

  async function setPaused(action) {
    const verb = action === "pause" ? "Pause" : "Resume";
    const message =
      action === "pause"
        ? "Pause every new mint and every new award? Existing coins do not move. This is logged."
        : "Resume minting and awards? This is logged.";
    if (!window.confirm(message)) return;
    try {
      const d = await api(`/api/v1/admin/system/${action}`, { method: "POST", body: {} });
      setState("danger-state", `${verb}d. The minter is now ${d.paused ? "paused" : "running"}.`, "ok");
      await adminSection("status", "/api/v1/admin/status", renderStatus);
    } catch (err) {
      setState("danger-state", explain(err), "error");
    }
  }

  function initAdmin() {
    $("btn-challenge").addEventListener("click", getChallenge);
    $("btn-wallet-sign").addEventListener("click", signWithWallet);
    $("btn-verify").addEventListener("click", verify);
    $("btn-logout").addEventListener("click", logout);
    $("btn-refresh").addEventListener("click", loadAdmin);
    $("btn-reconcile").addEventListener("click", runReconcile);
    $("btn-pause").addEventListener("click", () => setPaused("pause"));
    $("btn-resume").addEventListener("click", () => setPaused("resume"));
    $("wallet").addEventListener("keydown", (e) => { if (e.key === "Enter") getChallenge(); });

    const saved = readSession();
    if (!saved || !saved.token) return showSignedOut("");
    // A stored session: prove it still works with one admin read, then load the rest.
    api("/api/v1/admin/status")
      .then((d) => {
        showSignedIn(saved);
        renderStatus(d);
        return loadAdmin();
      })
      .catch((err) => {
        if (err.status === 401) sessionStorage.removeItem(TOKEN_KEY);
        showSignedOut(explain(err), err.status === 401 ? "empty" : "error");
      });
  }

  // --- start ---------------------------------------------------------------

  const page = document.body.dataset.page;
  if (page === "public") loadPublic();
  else if (page === "admin") initAdmin();
})();
