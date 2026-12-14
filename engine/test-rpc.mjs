#!/usr/bin/env node
// Tests for engine/rpc.mjs. No chain: a local server answers the JSON-RPC call.
//
//   node engine/test-rpc.mjs
//
// The point of these checks: one node per chain, your own env wins, and the Tatum key
// goes only to a Tatum host.

import { createServer } from "node:http";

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

const KEY = "test-key-not-real";

// rpc.mjs reads process.env on every call, so each block can set its own world.
const withEnv = (env, fn) => {
  const saved = {};
  const names = ["TATUM_API_KEY", "RPC_URL_POLYGON", "RPC_URL_AMOY", "RPC_URL_BASE", "RPC_URL_BASE_SEPOLIA", "RPC_URL_SOLANA", "RPC_URL_SOLANA_DEVNET"];
  for (const n of names) {
    saved[n] = process.env[n];
    delete process.env[n];
  }
  Object.assign(process.env, env);
  try {
    return fn();
  } finally {
    for (const n of names) {
      if (saved[n] === undefined) delete process.env[n];
      else process.env[n] = saved[n];
    }
  }
};

const rpc = await import("./rpc.mjs");
const { rpcUrl, rpcSource, headers, httpOptions, jsonRpc, describe, rpcEnvName, isTatum } = rpc;

// --- the default node per chain ----------------------------------------------
withEnv({ TATUM_API_KEY: KEY }, () => {
  ok("polygon defaults to the Tatum mainnet gateway", rpcUrl("polygon") === "https://polygon-mainnet.gateway.tatum.io", rpcUrl("polygon"));
  ok("amoy defaults to the Tatum Amoy gateway", rpcUrl("amoy") === "https://polygon-amoy.gateway.tatum.io", rpcUrl("amoy"));
  ok("base defaults to the Tatum Base gateway", rpcUrl("base") === "https://base-mainnet.gateway.tatum.io", rpcUrl("base"));
  ok("baseSepolia defaults to the Tatum Sepolia gateway", rpcUrl("baseSepolia") === "https://base-sepolia.gateway.tatum.io", rpcUrl("baseSepolia"));
  // Solana is the exception on purpose: the free Tatum plan gates getBalance, so a Solana read
  // through Tatum answers "paid plans only". The public node answers for nothing.
  ok("solana skips Tatum for the public mainnet node", rpcUrl("solana") === "https://api.mainnet-beta.solana.com", rpcUrl("solana"));
  ok("solanaDevnet skips Tatum for the public devnet node", rpcUrl("solanaDevnet") === "https://api.devnet.solana.com", rpcUrl("solanaDevnet"));
  ok("the solana source is the public node", rpcSource("solanaDevnet") === "public", rpcSource("solanaDevnet"));
  ok("the source is tatum", rpcSource("baseSepolia") === "tatum", rpcSource("baseSepolia"));
  ok("the env name is the one to set", rpcEnvName("baseSepolia") === "RPC_URL_BASE_SEPOLIA", rpcEnvName("baseSepolia"));
});

// --- your own node wins ------------------------------------------------------
withEnv({ TATUM_API_KEY: KEY, RPC_URL_AMOY: "http://127.0.0.1:8545" }, () => {
  ok("RPC_URL_AMOY beats the gateway", rpcUrl("amoy") === "http://127.0.0.1:8545", rpcUrl("amoy"));
  ok("the source is env", rpcSource("amoy") === "env", rpcSource("amoy"));
});

// --- the old shared name, only when there is no key --------------------------
withEnv({ RPC_URL_POLYGON: "http://127.0.0.1:9000" }, () => {
  ok("RPC_URL_POLYGON still serves amoy without a key", rpcUrl("amoy") === "http://127.0.0.1:9000", rpcUrl("amoy"));
  ok("the source is alias", rpcSource("amoy") === "alias", rpcSource("amoy"));
});

// --- nothing set -------------------------------------------------------------
withEnv({}, () => {
  ok("no key and no env gives null", rpcUrl("polygon") === null, String(rpcUrl("polygon")));
  ok("the source is none", rpcSource("polygon") === "none", rpcSource("polygon"));
  ok("describe says there is no node", describe("polygon") === "polygon: no node", describe("polygon"));
});

// --- the key goes only to a Tatum host --------------------------------------
withEnv({ TATUM_API_KEY: KEY }, () => {
  ok("a Tatum host is recognised", isTatum("https://base-sepolia.gateway.tatum.io") === true);
  ok("a trailing slash is still a Tatum host", isTatum("https://base-sepolia.gateway.tatum.io/") === true);
  ok("a Tatum host carries the key", headers("https://base-sepolia.gateway.tatum.io")["x-api-key"] === KEY);
  ok(
    "a local node does not carry the key",
    headers("http://127.0.0.1:8545")["x-api-key"] === undefined,
    JSON.stringify(Object.keys(headers("http://127.0.0.1:8545")))
  );
  ok(
    "another provider does not carry the key",
    headers("https://rpc.example.com/abc")["x-api-key"] === undefined
  );
  ok(
    "a lookalike host does not carry the key",
    headers("https://base-sepolia.gateway.tatum.io.evil.test")["x-api-key"] === undefined
  );
  ok(
    "httpOptions wraps the headers for viem",
    httpOptions("https://base-mainnet.gateway.tatum.io").fetchOptions.headers["x-api-key"] === KEY
  );
  ok("describe never contains the key", !describe("base").includes(KEY), describe("base"));
  ok("describe names the host and the source", describe("base") === "base: base-mainnet.gateway.tatum.io (tatum)", describe("base"));
});

// --- a real call to a local mock ---------------------------------------------
{
  let seen = null;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen = { key: req.headers["x-api-key"] || null, method: JSON.parse(body).method };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x89" }));
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${server.address().port}`;

  const out = await jsonRpc(url, "eth_chainId", []);
  ok("jsonRpc returns the result", out === "0x89", String(out));
  ok("jsonRpc sends the method", seen?.method === "eth_chainId", String(seen?.method));
  ok("jsonRpc sends no key to a local node", seen?.key === null, String(seen?.key));

  // an error reply is an error, not a silent null
  const bad = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { message: "boom" } }));
    });
  });
  await new Promise((done) => bad.listen(0, "127.0.0.1", done));
  let threw = false;
  try {
    await jsonRpc(`http://127.0.0.1:${bad.address().port}`, "eth_chainId", []);
  } catch (err) {
    threw = /boom/.test(err.message);
  }
  ok("a JSON-RPC error throws with its message", threw);
  bad.close();

  // a 500 is an error too, and the message names the host but never a key
  const up = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => res.writeHead(500).end("no"));
  });
  await new Promise((done) => up.listen(0, "127.0.0.1", done));
  let text = "";
  try {
    await jsonRpc(`http://127.0.0.1:${up.address().port}`, "eth_chainId", []);
  } catch (err) {
    text = err.message;
  }
  ok("an HTTP error names the status", /RPC HTTP 500/.test(text), text);
  up.close();
  server.close();
}

// --- a bad chain name is loud, not silent ------------------------------------
{
  let threw = false;
  try {
    rpcUrl("dogecoin");
  } catch (err) {
    threw = /unknown chain/.test(err.message);
  }
  ok("an unknown chain throws", threw);
}

console.log(`\npass ${pass}  fail ${fail}\n`);
process.exitCode = fail === 0 ? 0 : 1;
