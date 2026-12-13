#!/usr/bin/env node
// Tests for engine/bridge.mjs. No chain: a mock JSON-RPC answers the calls.
//
//   node engine/test-bridge.mjs
//
// The child process is spawned asynchronously on purpose. The mock server runs in
// this process, so a blocking spawnSync would stop it from answering.

import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

let pass = 0;
let fail = 0;
const ok = (name, cond, detail = "") => {
  if (cond) {
    pass++;
    console.log(`PASS  ${name}`);
  } else {
    fail++;
    console.log(`FAIL  ${name}${detail ? `  (${detail})` : ""}`);
  }
};

const word = (n) => "0x" + BigInt(n).toString(16).padStart(64, "0");
const tempDb = () => path.join(mkdtempSync(path.join(tmpdir(), "jailcoin-bridge-")), "ledger.db");

// One mock for every chain. `cfg` gives the numbers in whole coins.
function mockChain(cfg) {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        let msg = {};
        try {
          msg = JSON.parse(body);
        } catch {}
        const reply = (result) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? 1, result }));
        };
        if (msg.method === "eth_call") {
          const data = String(msg.params?.[0]?.data || "");
          const to = String(msg.params?.[0]?.to || "").toLowerCase();
          // The token answers in base units, 18 decimals on both EVM chains.
          const unit = 10n ** 18n;
          const supply = to === TOKEN_B ? cfg.baseSupply : cfg.polygonSupply;
          if (data.startsWith("0x18160ddd")) return reply(word(BigInt(supply) * unit));
          if (data.startsWith("0x70a08231")) return reply(word(BigInt(cfg.balance) * unit));
          return reply(word(0));
        }
        if (msg.method === "getTokenSupply") {
          return reply({ value: { amount: String(cfg.solanaAmount), decimals: 9 } });
        }
        reply("0x");
      });
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

function run(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["engine/bridge.mjs", ...args], {
      env: { ...process.env, ...env },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

const TOKEN_A = "0x1111111111111111111111111111111111111111";
const TOKEN_B = "0x2222222222222222222222222222222222222222";
const ESCROW = "0x3333333333333333333333333333333333333333";
const DB = tempDb();

const chainEnv = (port) => ({
  RPC_URL_POLYGON: `http://127.0.0.1:${port}`,
  RPC_URL_BASE: `http://127.0.0.1:${port}`,
  RPC_URL_SOLANA: `http://127.0.0.1:${port}`,
  TOKEN_ADDRESS_POLYGON: TOKEN_A,
  TOKEN_ADDRESS_BASE: TOKEN_B,
  SOLANA_MINT: "So11111111111111111111111111111111111111112",
});

// --- native mode -------------------------------------------------------------
{
  const r = await run(["--dry-run", "--json", "--db", DB], { BRIDGE_PROVIDER: "" });
  const j = JSON.parse(r.out || "{}");
  ok("no provider means native mode", j.mode === "native" && j.enabled === false, j.mode);
  ok("native mode is not a failure", r.code === 0, `exit ${r.code}`);
  ok("native mode reads no chain", Object.values(j.chains).every((c) => c.supply === null));
}

// --- lock and mint, fully backed --------------------------------------------
{
  const { server, port } = await mockChain({ polygonSupply: 1000, baseSupply: 300, balance: 400, solanaAmount: 100 * 1e9 });
  const r = await run(["--json", "--db", DB], {
    BRIDGE_PROVIDER: "layerzero",
    BRIDGE_ESCROW_POLYGON: ESCROW,
    ...chainEnv(port),
  });
  const j = JSON.parse(r.out || "{}");
  ok("a configured bridge is lock-mint", j.mode === "lock-mint" && j.enabled === true, j.mode);
  ok("backed supply passes", r.code === 0, `exit ${r.code} ${j.reason || ""}`);
  ok("prices are normalised: base 300 + solana 100 = 400", j.representations === 400, String(j.representations));
  ok("the escrow is read", j.escrow_locked === 400, String(j.escrow_locked));
  ok("effective supply follows the document formula", j.effective_circulating === 1000, String(j.effective_circulating));
  ok("backed is true", j.backed === true);
  server.close();
}

// --- unbacked ---------------------------------------------------------------
{
  const { server, port } = await mockChain({ polygonSupply: 1000, baseSupply: 300, balance: 100, solanaAmount: 100 * 1e9 });
  const r = await run(["--json", "--db", DB], {
    BRIDGE_PROVIDER: "ccip",
    BRIDGE_ESCROW_POLYGON: ESCROW,
    ...chainEnv(port),
  });
  const j = JSON.parse(r.out || "{}");
  ok("unbacked supply exits 2", r.code === 2, `exit ${r.code}`);
  ok("the gap is reported", j.gap === 300, String(j.gap));
  ok("backed is false", j.backed === false);
  server.close();
}

// --- missing RPC ------------------------------------------------------------
{
  const r = await run(["--json", "--db", DB], {
    BRIDGE_PROVIDER: "wormhole",
    BRIDGE_ESCROW_POLYGON: ESCROW,
  });
  const j = JSON.parse(r.out || "{}");
  ok("a missing RPC is unchecked, not a pass", j.state === "unchecked", j.state);
  ok("a missing RPC exits 1, not 2", r.code === 1, `exit ${r.code}`);
}

// --- bad provider -----------------------------------------------------------
{
  const r = await run(["--json", "--db", DB], { BRIDGE_PROVIDER: "my-custom-bridge", BRIDGE_ESCROW_POLYGON: ESCROW });
  const j = JSON.parse(r.out || "{}");
  ok("an unknown provider fails", j.state === "fail" && r.code === 1, `${j.state} exit ${r.code}`);
}

console.log(`\npass ${pass}  fail ${fail}\n`);
process.exitCode = fail === 0 ? 0 : 1;
