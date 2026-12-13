#!/usr/bin/env node
// Tests for ops/preflight.mjs. No network, no chain: a mock JSON-RPC answers the calls.
//
//   node ops/test-preflight.mjs
//
// Covers: a good chain passes, a wrong chain id fails (exit 2), a wallet used as the token fails
// (exit 2), a thin balance warns but still passes (exit 0), a dead RPC exits 1 and is never a
// pass, and no configuration at all exits 1 with a message instead of a crash.

import { createServer } from "node:http";
import { spawn } from "node:child_process";
import path from "node:path";

const ROOT = path.dirname(new URL(import.meta.url).pathname) + "/..";
const SCRIPT = path.join(ROOT, "ops", "preflight.mjs");

// A well-known test key. It controls no money on any chain.
const TEST_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const TEST_ADDRESS = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const TOKEN = "0x1111111111111111111111111111111111111111";

let pass = 0;
let fail = 0;
const eq = (name, got, want) => {
  const ok = String(got) === String(want);
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : ` — got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
};
const ok = (name, cond, detail = "") => {
  cond ? pass++ : fail++;
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : ` — ${detail}`}`);
};

// --- mock JSON-RPC ------------------------------------------------------------
function mockRpc(state) {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      let msg = {};
      try {
        msg = JSON.parse(body);
      } catch {
        res.writeHead(400).end("{}");
        return;
      }
      const result = (() => {
        switch (msg.method) {
          case "eth_chainId":
            return "0x" + BigInt(state.chainId).toString(16);
          case "eth_getBalance":
            return "0x" + state.balance.toString(16);
          case "eth_getCode":
            return state.codeEmpty ? "0x" : "0x6080604052";
          case "eth_blockNumber":
            return "0x10";
          default:
            return null;
        }
      })();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? 1, result }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

// Async spawn on purpose: the mock RPC runs in this process, so a blocking spawnSync would
// stop the event loop and the child would time out.
function runPreflight(env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, "--chain", "amoy", "--json"], {
      cwd: ROOT,
      env: { PATH: process.env.PATH, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => {
      let json = null;
      try {
        json = JSON.parse(stdout);
      } catch {
        // left null; the assertions below will say so
      }
      resolve({ code, stdout, stderr, json });
    });
  });
}

const check = (json, name) => (json?.checks || []).find((c) => c.name === name);
const baseEnv = (port) => ({
  RPC_URL_AMOY: `http://127.0.0.1:${port}`,
  DEPLOYER_KEY: TEST_KEY,
  TOKEN_ADDRESS_POLYGON: TOKEN,
});

// --- 1. a good chain ----------------------------------------------------------
{
  const { server, port } = await mockRpc({ chainId: 80002, balance: 500_000_000_000_000_000n });
  const r = await runPreflight(baseEnv(port));
  server.close();
  eq("good chain exits 0", r.code, 0);
  ok("output is JSON", r.json !== null, r.stderr);
  eq("deployer address", check(r.json, "deployer")?.detail.split(" ")[0], TEST_ADDRESS);
  ok("chain id passes", check(r.json, "chain id")?.ok === true);
  ok("balance passes", check(r.json, "balance")?.ok === true);
  ok("token code passes", check(r.json, "token")?.ok === true);
  ok("latest block passes", check(r.json, "latest block")?.ok === true);
  eq("summary has no fail", r.json?.summary.fail, 0);
}

// --- 2. wrong chain id --------------------------------------------------------
{
  const { server, port } = await mockRpc({ chainId: 1, balance: 500_000_000_000_000_000n });
  const r = await runPreflight(baseEnv(port));
  server.close();
  eq("wrong chain id exits 2", r.code, 2);
  ok("chain id is reported failed", check(r.json, "chain id")?.ok === false);
  ok("the message names the chain", /answers chain 1/.test(check(r.json, "chain id")?.detail || ""));
}

// --- 3. a wallet where the token should be ------------------------------------
{
  const { server, port } = await mockRpc({ chainId: 80002, balance: 500_000_000_000_000_000n, codeEmpty: true });
  const r = await runPreflight(baseEnv(port));
  server.close();
  eq("empty token code exits 2", r.code, 2);
  ok("token is reported failed", check(r.json, "token")?.ok === false);
  ok("the message says no code", /has no code/.test(check(r.json, "token")?.detail || ""));
}

// --- 4. a thin balance warns, and still passes -------------------------------
{
  const { server, port } = await mockRpc({ chainId: 80002, balance: 10_000_000_000_000_000n }); // 0.01
  const r = await runPreflight(baseEnv(port));
  server.close();
  eq("thin balance exits 0", r.code, 0);
  ok("balance passes with a warning", check(r.json, "balance")?.ok === true);
  eq("summary counts one warning", r.json?.summary.warn, 1);
}

// --- 5. almost no gas --------------------------------------------------------
{
  const { server, port } = await mockRpc({ chainId: 80002, balance: 1_000_000_000_000n }); // 0.001
  const r = await runPreflight(baseEnv(port));
  server.close();
  eq("almost no gas exits 2", r.code, 2);
  ok("balance is reported failed", check(r.json, "balance")?.ok === false);
}

// --- 6. a dead RPC -----------------------------------------------------------
{
  const { server, port } = await mockRpc({ chainId: 80002, balance: 500_000_000_000_000_000n });
  await new Promise((done) => server.close(done));
  const r = await runPreflight(baseEnv(port));
  eq("dead RPC exits 1", r.code, 1);
  ok("dead RPC is not a pass", check(r.json, "rpc")?.ok === false);
  ok("the JSON says not ok", r.json?.ok === false);
}

// --- 7. no configuration -----------------------------------------------------
{
  const r = await runPreflight({});
  eq("no config exits 1", r.code, 1);
  ok("no config says what is missing", /RPC|key|chain/i.test(r.stderr), r.stderr);
  ok("no config prints no JSON", r.json === null);
}

// --- 8. a bad key ------------------------------------------------------------
{
  const { server, port } = await mockRpc({ chainId: 80002, balance: 500_000_000_000_000_000n });
  const r = await runPreflight({ ...baseEnv(port), DEPLOYER_KEY: "0xnotakey" });
  server.close();
  eq("bad key exits 1", r.code, 1);
  ok("bad key is named", /DEPLOYER_KEY/.test(r.stderr), r.stderr);
}

console.log(`\npass ${pass}  fail ${fail}`);
process.exit(fail ? 1 : 0);
