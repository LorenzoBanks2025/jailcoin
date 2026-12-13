#!/usr/bin/env node
// Tests for ops/safe.mjs. No chain: a mock JSON-RPC answers the calls.
//
//   node ops/test-safe.mjs
//
// The child process is spawned asynchronously on purpose. The mock server runs in
// this process, so a blocking spawnSync would stop it from answering and every
// read would time out.

import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { encodeAbiParameters } from "viem";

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

const TOKEN = "0x1111111111111111111111111111111111111111";
const SAFE = "0x2222222222222222222222222222222222222222";
const OWNERS = [
  "0x3333333333333333333333333333333333333333",
  "0x4444444444444444444444444444444444444444",
  "0x5555555555555555555555555555555555555555",
];

const word = (n) => "0x" + BigInt(n).toString(16).padStart(64, "0");
const bool = (b) => word(b ? 1 : 0);
const ownersHex = () => encodeAbiParameters([{ type: "address[]" }], [OWNERS]);

// A mock JSON-RPC. `cfg` decides what the chain looks like.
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
        const failRpc = (message) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? 1, error: { code: -32000, message } }));
        };

        if (msg.method === "eth_getCode") {
          return reply(cfg.hasCode ? "0x6080604052348015600f57600080fd5b50" : "0x");
        }
        if (msg.method === "eth_call") {
          const data = String(msg.params?.[0]?.data || "");
          if (data.startsWith("0xe75235b8")) {
            if (!cfg.isSafe) return failRpc("execution reverted");
            return reply(word(cfg.threshold));
          }
          if (data.startsWith("0xa0e67e2b")) {
            if (!cfg.isSafe) return failRpc("execution reverted");
            return reply(ownersHex());
          }
          if (data.startsWith("0x91d14854")) return reply(bool(cfg.hasRole));
          return failRpc("unknown call");
        }
        return failRpc(`unknown method ${msg.method}`);
      });
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

function run(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["ops/safe.mjs", ...args], {
      env: { ...process.env, ...env },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

// --- plan -------------------------------------------------------------------
{
  const base = { SAFE_OWNERS: OWNERS.join(",") };
  const bad = await run(["plan", "--json"], { ...base, SAFE_THRESHOLD: "1" });
  ok("a 1-of-3 plan is refused", bad.code === 1, `exit ${bad.code}`);

  const tooHigh = await run(["plan", "--json"], { ...base, SAFE_THRESHOLD: "4" });
  ok("a threshold above the owner count is refused", tooHigh.code === 1, `exit ${tooHigh.code}`);

  const dup = await run(["plan", "--json"], { ...base, SAFE_OWNERS: `${OWNERS[0]},${OWNERS[0]}` });
  ok("a duplicate owner is refused", dup.code === 1, `exit ${dup.code}`);

  const good = await run(["plan", "--json"], {
    ...base,
    SAFE_THRESHOLD: "2",
    TOKEN_ADDRESS_POLYGON: TOKEN,
    TREASURY_ADDRESS_POLYGON: SAFE,
    ADMIN_ADDRESS: OWNERS[0],
    DAILY_MINT_CAP: "500",
  });
  ok("a 2-of-3 plan exits 0", good.code === 0, `exit ${good.code} ${good.err}`);
  let plan = null;
  try {
    plan = JSON.parse(good.out);
  } catch {
    ok("the plan is JSON", false, good.out.slice(0, 120));
  }
  if (plan) {
    ok("the plan says 2 of 3", plan.threshold === 2 && plan.owners.length === 3);
    const poly = plan.chains.find((c) => c.chain === "polygon");
    const names = poly ? poly.steps.map((s) => s.function) : [];
    ok(
      "the calls are in the safe order",
      JSON.stringify(names) ===
        JSON.stringify([
          "grantRole",
          "grantRole",
          "setDailyMintCap",
          "renounceRole",
          "renounceRole",
          "revokeRole",
        ]),
      names.join(",")
    );
    ok("grantRole comes first", poly?.steps[0]?.function === "grantRole");
    ok(
      "the cap is set before the minter is renounced",
      poly.steps.findIndex((s) => s.function === "setDailyMintCap") <
        poly.steps.findIndex((s) => s.function === "renounceRole")
    );
    ok("revoking the admin role is the last step", poly?.steps.at(-1)?.function === "revokeRole");
    ok("the plan uses the cap from the env", poly?.steps[2]?.args[0] === "500");
    ok("every step has calldata", poly.steps.every((s) => /^0x[0-9a-f]{8,}$/i.test(s.calldata)));
    ok("the minter grant goes to the Safe", String(poly.steps[0].args[1]).toLowerCase() === SAFE);
  }

  const noOwners = await run(["plan", "--json"], { SAFE_OWNERS: "", SAFE_THRESHOLD: "2" });
  ok(
    "a plan without owners still prints and warns",
    noOwners.code === 0 && noOwners.out.includes("SAFE_OWNERS is empty")
  );
}

// --- check ------------------------------------------------------------------
const env = (port) => ({
  RPC_URL_POLYGON: `http://127.0.0.1:${port}`,
  TOKEN_ADDRESS_POLYGON: TOKEN,
  TREASURY_ADDRESS_POLYGON: SAFE,
});

{
  const { server, port } = await mockChain({ hasCode: true, isSafe: true, threshold: 2, hasRole: true });
  const r = await run(["check", "--json"], env(port));
  const j = JSON.parse(r.out || "{}");
  ok("a 2-of-3 Safe with the role passes", r.code === 0, `exit ${r.code} ${r.err} ${r.out.slice(0, 200)}`);
  ok("the pass is reported once", j.summary?.pass === 1 && j.summary?.fail === 0);
  ok(
    "the threshold and owner count are read",
    j.chains?.[0]?.threshold === 2 && j.chains?.[0]?.owners?.length === 3
  );
  server.close();
}

{
  const { server, port } = await mockChain({ hasCode: true, isSafe: true, threshold: 1, hasRole: true });
  const r = await run(["check", "--json"], env(port));
  ok("a 1-of-3 Safe fails", r.code === 2, `exit ${r.code}`);
  ok("the reason is the threshold", /signature/.test(r.out));
  server.close();
}

{
  const { server, port } = await mockChain({ hasCode: false, isSafe: false, threshold: 0, hasRole: true });
  const r = await run(["check", "--json"], env(port));
  ok("a plain wallet fails", r.code === 2, `exit ${r.code}`);
  ok("the reason is the missing code", /no code/.test(r.out));
  server.close();
}

{
  const { server, port } = await mockChain({ hasCode: true, isSafe: true, threshold: 2, hasRole: false });
  const r = await run(["check", "--json"], env(port));
  ok("a Safe without the minter role fails", r.code === 2, `exit ${r.code}`);
  ok("the reason is the role", /MINTER_ROLE/.test(r.out));
  server.close();
}

{
  // Nothing listens on port 1, so the read fails.
  const r = await run(["check", "--json"], {
    RPC_URL_POLYGON: "http://127.0.0.1:1",
    TOKEN_ADDRESS_POLYGON: TOKEN,
    TREASURY_ADDRESS_POLYGON: SAFE,
  });
  const j = JSON.parse(r.out || "{}");
  ok("a dead RPC is not a pass", r.code !== 0, `exit ${r.code}`);
  ok("a dead RPC is not a hard failure either", r.code !== 2, `exit ${r.code}`);
  ok("the chain is reported unchecked", j.chains?.[0]?.state === "unchecked", j.chains?.[0]?.state);
}

{
  const r = await run(["check", "--json"], {
    RPC_URL_POLYGON: "",
    TOKEN_ADDRESS_POLYGON: "",
    TREASURY_ADDRESS_POLYGON: "",
    TATUM_API_KEY: "",
  });
  ok("nothing configured exits 1", r.code === 1, `exit ${r.code}`);
}

{
  const help = await run(["nonsense"]);
  ok("an unknown command exits 1", help.code === 1);
}

console.log(`\npass ${pass}  fail ${fail}\n`);
process.exitCode = fail === 0 ? 0 : 1;
