#!/usr/bin/env node
// Tests for engine/wallets.mjs. No chain and no Tatum key: a wallet is made locally, so this
// runs anywhere. The two published vectors prove the Solana derivation, because a Solana address
// that no other wallet can rebuild from the words is a bad backup.
//
//   node engine/test-wallets.mjs

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import {
  ROLES,
  bip39Seed,
  createVault,
  importVault,
  keyFor,
  openVault,
  readVault,
  slip10Master,
  vaultPath,
  vaultStatus,
} from "./wallets.mjs";


let pass = 0;
let fail = 0;
const ok = (name, cond, detail = "") => {
  if (cond) {
    pass += 1;
    console.log(`PASS  ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL  ${name}${detail ? `  (${detail})` : ""}`);
  }
};

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58decode(text) {
  let n = 0n;
  for (const ch of text) {
    const i = B58.indexOf(ch);
    if (i < 0) return null;
    n = n * 58n + BigInt(i);
  }
  const out = [];
  while (n > 0n) {
    out.unshift(Number(n % 256n));
    n /= 256n;
  }
  for (const ch of text) {
    if (ch !== "1") break;
    out.unshift(0);
  }
  return Buffer.from(out);
}

const dir = () => mkdtempSync(path.join(tmpdir(), "jailcoin-wallets-"));
const PHRASE = "test-passphrase-long-enough";
const ENV = { ...process.env };
const setEnv = ({ vault, passphrase }) => {
  if (vault === undefined) delete process.env.WALLET_VAULT;
  else process.env.WALLET_VAULT = vault;
  if (passphrase === undefined) delete process.env.WALLET_PASSPHRASE;
  else process.env.WALLET_PASSPHRASE = passphrase;
};

// --- 1. the published vectors -------------------------------------------------
{
  const words = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
  const seed = bip39Seed(words, "TREZOR");
  ok(
    "the BIP39 seed matches the published vector (passphrase TREZOR)",
    seed.toString("hex") ===
      "c55257c360c07c72029aebc1b53c05ed0362ada38ead3e3e9efa3708e53495531f09a6987599d18264c1e1c92f2cf141630c7a3c4ab7c81b2f001698e7463b04",
    seed.toString("hex").slice(0, 16)
  );
  ok(
    "the BIP39 seed matches the published vector (no passphrase)",
    bip39Seed(words).toString("hex") ===
      "5eb00bbddcf069084889a8ab9155568165f5c453ccb85e70811aaed6f6da5fc19a5ac40b389cd370d086206dec8aa6c43daea6690f20ad3d8d48b2d2ce9e38e4",
    bip39Seed(words).toString("hex").slice(0, 16)
  );
  const master = slip10Master(Buffer.from("000102030405060708090a0b0c0d0e0f", "hex"));
  ok(
    "SLIP-0010 ed25519 master key matches the published vector",
    master.key.toString("hex") === "2b4be7f19ee27bbf30c667b642d5f4aa69fd169872f8fc3059c08ebae2eb19e7",
    master.key.toString("hex").slice(0, 16)
  );
  ok(
    "SLIP-0010 master chain code matches the published vector",
    master.chain.toString("hex") === "90046a93de5380a72b5e45010748567d5ea02bbf6522f979e05c0d8d8ca9fffb",
    master.chain.toString("hex").slice(0, 16)
  );
}

// --- 2. a new vault -----------------------------------------------------------
const work = dir();
const file = path.join(work, "wallets.vault.json");
setEnv({ vault: file, passphrase: PHRASE });
const made = await createVault();
{
  ok("a vault holds every role", made.wallets.length === ROLES.length, String(made.wallets.length));
  ok("every role is present once", new Set(made.wallets.map((w) => w.role)).size === ROLES.length);
  ok("every address is distinct", new Set(made.wallets.map((w) => w.address)).size === ROLES.length);
  ok("no mnemonic in the returned object", !JSON.stringify(made).split(" ").includes("abandon"));
  const strings = [];
  const walk = (v) => (typeof v === "string" ? strings.push(v) : v && typeof v === "object" ? Object.values(v).forEach(walk) : null);
  walk(JSON.parse(readFileSync(file, "utf8")).wallets);
  ok("the readable half of the file holds no 12-word secret", strings.every((s) => s.split(" ").length < 12));
  ok("the file is 0600", (statSync(file).mode & 0o777) === 0o600, (statSync(file).mode & 0o777).toString(8));
  ok("the file has an encrypted secret", typeof readVault()?.secret === "string" && readVault().secret.length > 40);
  ok("the passphrase opens the vault", openVault() === true);
  ok("a wrong passphrase does not", openVault("not-the-passphrase-at-all") === false);
}

// --- 3. a vault is never overwritten -----------------------------------------
{
  const before = readFileSync(file, "utf8");
  let code = null;
  try {
    await createVault();
  } catch (err) {
    code = err.code;
  }
  ok("a second create refuses", code === "vault_exists", String(code));
  ok("the first vault is byte-identical", readFileSync(file, "utf8") === before);
}

// --- 4. a short or absent passphrase is refused -------------------------------
{
  const other = path.join(dir(), "wallets.vault.json");
  setEnv({ vault: other, passphrase: "short" });
  let code = null;
  try {
    await createVault();
  } catch (err) {
    code = err.code;
  }
  ok("a short passphrase is refused", code === "passphrase_missing", String(code));
  setEnv({ vault: other, passphrase: undefined });
  code = null;
  try {
    await createVault();
  } catch (err) {
    code = err.code;
  }
  ok("a missing passphrase is refused", code === "passphrase_missing", String(code));
}

// --- 5. the engine gets a usable key ------------------------------------------
setEnv({ vault: file, passphrase: PHRASE });
{
  const stored = made.wallets.find((w) => w.role === "deployer");
  const key = await keyFor("deployer");
  ok("the deployer key is a 32-byte hex key", /^0x[0-9a-f]{64}$/i.test(String(key)), String(key).slice(0, 6));
  ok(
    "the key rebuilds the address in the vault",
    privateKeyToAccount(key).address.toLowerCase() === stored.address.toLowerCase(),
    `${privateKeyToAccount(key).address} vs ${stored.address}`
  );
  ok("an unknown role gives no key", (await keyFor("nope")) === null);

  const solana = made.wallets.find((w) => w.role === "solana-deployer");
  const secret = await keyFor("solana-deployer");
  const raw = b58decode(String(secret));
  ok("the solana key is a 64-byte base58 secret", raw?.length === 64, String(raw?.length));
  ok("its public half is the address in the vault", b58decode(solana.address)?.equals(raw.subarray(32)) === true);
  ok("the solana key is deterministic", (await keyFor("solana-deployer")) === secret);
}

// --- 6. a locked vault gives no key and no crash ------------------------------
{
  const stored = made.wallets.find((w) => w.role === "deployer");
  setEnv({ vault: file, passphrase: "definitely-the-wrong-one" });
  ok("a wrong passphrase gives no key", (await keyFor("deployer")) === null);
  const locked = vaultStatus();
  ok("the status says locked", locked.locked === true);
  ok("a locked vault still lists its addresses", locked.wallets.length === ROLES.length);
  ok("a locked vault has nothing missing", locked.missing.length === 0);
  setEnv({ vault: file, passphrase: undefined });
  ok("no passphrase gives no key", (await keyFor("deployer")) === null);
  ok("the status says no passphrase", vaultStatus().passphrase_set === false);
  ok("the address is unchanged by the lock", locked.wallets.find((w) => w.role === "deployer").address === stored.address);
}

// --- 7. status before a vault exists -----------------------------------------
{
  setEnv({ vault: path.join(dir(), "wallets.vault.json"), passphrase: PHRASE });
  const status = vaultStatus();
  ok("a missing vault reports itself missing", status.exists === false);
  ok("a missing vault lists every role as missing", status.missing.length === ROLES.length);
  ok("a missing vault names its path", status.path === vaultPath());
  ok("a missing vault is not locked", status.locked === false);
  ok("reading a missing vault gives null", readVault() === null);
}

// --- 8. the public list outlives the vault ------------------------------------
{
  const work2 = dir();
  const file2 = path.join(work2, "wallets.vault.json");
  setEnv({ vault: file2, passphrase: PHRASE });
  const made2 = await createVault();
  const known = JSON.parse(readFileSync(path.join(work2, "wallets.known.json"), "utf8"));
  ok("a created vault also records its public addresses", known.wallets.length === ROLES.length);
  ok("the record carries no secret", !/mnemonic|cipher|ciphertext|salt|"iv"/i.test(JSON.stringify(known)));
  ok("the record is readable", (statSync(path.join(work2, "wallets.known.json")).mode & 0o777) === 0o644);
  rmSync(file2);
  const after = vaultStatus();
  ok("a deleted vault still reports itself missing", after.exists === false);
  ok("a deleted vault still names its wallets", after.known.length === ROLES.length);
  ok(
    "the remembered address matches the one that was made",
    after.known.find((w) => w.role === "deployer").address === made2.wallets.find((w) => w.role === "deployer").address
  );
  ok("the remembered list keeps the create time", after.known_created_at === made2.created_at);
  ok("a deleted vault gives no key", (await keyFor("deployer")) === null);
  ok("a fresh directory still reports an empty list", (() => {
    setEnv({ vault: path.join(dir(), "wallets.vault.json"), passphrase: PHRASE });
    return vaultStatus().known.length === 0;
  })());
}

// --- 9. the vault lands beside the ledger -------------------------------------
{
  const keep = { vault: process.env.WALLET_VAULT, ledger: process.env.LEDGER_DB, data: process.env.DATA_DIR };
  delete process.env.WALLET_VAULT;
  delete process.env.DATA_DIR;
  const ledger = path.join(dir(), "disk", "ledger.db");
  process.env.LEDGER_DB = ledger;
  ok("an unset vault path follows the ledger", vaultPath() === path.join(path.dirname(ledger), "wallets.vault.json"));
  delete process.env.LEDGER_DB;
  ok("with no ledger either, the default is data/", vaultPath() === path.join("data", "wallets.vault.json"));
  process.env.DATA_DIR = path.join(dir(), "disk2");
  ok("DATA_DIR wins over the ledger path", vaultPath() === path.join(process.env.DATA_DIR, "wallets.vault.json"));
  for (const [key, value] of Object.entries({ WALLET_VAULT: keep.vault, LEDGER_DB: keep.ledger, DATA_DIR: keep.data })) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

// --- 10. an exported vault goes back ------------------------------------------
{
  const codeOf = (fn) => {
    try {
      fn();
      return null;
    } catch (err) {
      return err.code;
    }
  };
  const source = dir();
  setEnv({ vault: path.join(source, "wallets.vault.json"), passphrase: PHRASE });
  const made3 = await createVault();
  const text = readFileSync(path.join(source, "wallets.vault.json"), "utf8");

  const target = dir();
  const targetFile = path.join(target, "wallets.vault.json");
  setEnv({ vault: targetFile, passphrase: PHRASE });
  const back = importVault({ vault: text });
  ok("an import holds every role", back.wallets.length === ROLES.length, String(back.wallets.length));
  ok(
    "the imported address is the one that was made",
    back.wallets.find((w) => w.role === "deployer").address === made3.wallets.find((w) => w.role === "deployer").address
  );
  ok("the file is at the server path after the import", vaultStatus().exists === true);
  ok("the imported vault opens with this passphrase", openVault() === true);
  ok("the imported file is 0600", (statSync(targetFile).mode & 0o777) === 0o600);
  ok(
    "the public list is written again",
    JSON.parse(readFileSync(path.join(target, "wallets.known.json"), "utf8")).wallets.length === ROLES.length
  );
  ok("an import never replaces a vault", codeOf(() => importVault({ vault: text })) === "vault_exists");
  ok("the imported vault gives a key", /^0x[0-9a-f]{64}$/.test(await keyFor("deployer")));

  // A file made with another passphrase must not land: the panel could list it but never open it.
  const otherDir = dir();
  setEnv({ vault: path.join(otherDir, "wallets.vault.json"), passphrase: "a different long passphrase" });
  ok("a file from another passphrase is refused", codeOf(() => importVault({ vault: text })) === "passphrase_mismatch");
  ok("a refused import writes nothing", !existsSync(path.join(otherDir, "wallets.vault.json")));

  setEnv({ vault: path.join(dir(), "wallets.vault.json"), passphrase: PHRASE });
  ok("junk is not a vault", codeOf(() => importVault({ vault: "not json" })) === "bad_vault");
  ok("an empty vault is not a vault", codeOf(() => importVault({ vault: { v: 1, wallets: [] } })) === "bad_vault");
  setEnv({ vault: path.join(dir(), "wallets.vault.json"), passphrase: "short" });
  ok("an import needs the passphrase too", codeOf(() => importVault({ vault: text })) === "passphrase_missing");
}

setEnv({ vault: ENV.WALLET_VAULT, passphrase: ENV.WALLET_PASSPHRASE });

console.log(`pass ${pass}  fail ${fail}`);
process.exit(fail ? 1 : 0);
