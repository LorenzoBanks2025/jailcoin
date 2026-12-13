// Compile every JailCoin contract with solc-js and write contracts/build/<Name>.json.
//
//   node contracts/compile.mjs
//
// Fails if a runtime bytecode is over the EIP-170 limit of 24,576 bytes, because a contract
// that big cannot be deployed.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const solc = require("solc");

const ROOT = path.dirname(new URL(import.meta.url).pathname);
const EIP170 = 24_576;

// The four contracts this repo deploys. The timelock is OpenZeppelin's TimelockController,
// used as is, so it is not compiled here.
const CONTRACTS = [
  { name: "JailCoin", file: "JailCoin.sol" },
  { name: "JAILStaking", file: "JAILStaking.sol" },
  { name: "JAILGovernance", file: "JAILGovernance.sol" },
  { name: "JAILTokenLock", file: "JAILTokenLock.sol" },
];

const sources = {};
for (const c of CONTRACTS) {
  sources[`contracts/${c.file}`] = { content: readFileSync(path.join(ROOT, c.file), "utf8") };
}

const input = {
  language: "Solidity",
  sources,
  settings: {
    optimizer: { enabled: true, runs: 200 },
    evmVersion: "paris", // Polygon and Base both accept paris today
    outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object"] } },
  },
};

function findImports(importPath) {
  try {
    return { contents: readFileSync(path.join(ROOT, "node_modules", importPath), "utf8") };
  } catch (err) {
    return { error: `cannot find ${importPath}: ${err.message}` };
  }
}

const out = JSON.parse(solc.compile(JSON.stringify(input), { import: findImports }));

const errors = (out.errors || []).filter((e) => e.severity === "error");
const warnings = (out.errors || []).filter((e) => e.severity === "warning");
for (const w of warnings) console.log(`warning ${w.formattedMessage.trim()}`);
if (errors.length) {
  for (const e of errors) console.error(`error ${e.formattedMessage.trim()}`);
  process.exit(1);
}

mkdirSync(path.join(ROOT, "build"), { recursive: true });

let tooBig = false;
for (const { name, file } of CONTRACTS) {
  const contract = out.contracts?.[`contracts/${file}`]?.[name];
  if (!contract) {
    console.error(`no ${name} in compiler output`);
    process.exit(1);
  }

  const bytecode = "0x" + contract.evm.bytecode.object;
  const deployed = "0x" + contract.evm.deployedBytecode.object;
  const deployBytes = contract.evm.bytecode.object.length / 2;
  const runtimeBytes = contract.evm.deployedBytecode.object.length / 2;

  writeFileSync(
    path.join(ROOT, "build", `${name}.json`),
    JSON.stringify(
      {
        contractName: name,
        abi: contract.abi,
        bytecode,
        deployedBytecode: deployed,
        sizes: { deployBytes, runtimeBytes },
      },
      null,
      2
    )
  );

  console.log(`compiled ${name}`);
  console.log(`  functions   ${contract.abi.filter((x) => x.type === "function").length}`);
  console.log(`  events      ${contract.abi.filter((x) => x.type === "event").map((e) => e.name).join(", ")}`);
  console.log(`  runtime     ${runtimeBytes} bytes (limit ${EIP170})`);
  console.log(`  deploy      ${deployBytes} bytes`);

  if (runtimeBytes > EIP170) {
    console.error(`error ${name} runtime is ${runtimeBytes} bytes, over the ${EIP170} limit`);
    tooBig = true;
  }
}

console.log(`wrote       contracts/build/${CONTRACTS.map((c) => c.name + ".json").join(", ")}`);
console.log(`  warnings    ${warnings.length}`);

if (tooBig) process.exit(1);
