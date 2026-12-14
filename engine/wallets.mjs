// The wallet vault: every key this project needs, made once, kept in one encrypted file.
//
// One Tatum mnemonic, one derivation index per role. A mnemonic is the smallest thing that has
// to be protected, and a single index list means a lost laptop can rebuild every address from a
// paper copy of the words.
//
// The file sits on the data disk next to the ledger (see docs/RENDER.md §3.2), so a deploy does
// not touch it. Only the mnemonic is encrypted; the addresses stay readable, which lets the admin
// panel list the wallets while the vault is locked.
//
// Nothing here prints a key, and nothing here writes a key outside the encrypted field.

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  createHmac,
  pbkdf2Sync,
  randomBytes,
  scryptSync,
} from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { EvmWalletProvider } from "@tatumio/evm-wallet-provider";

export const ROLES = [
  { role: "deployer", chain: "evm", index: 0, env: "DEPLOYER_KEY", label: "Deployer" },
  { role: "minter-polygon", chain: "evm", index: 1, env: "MINTER_KEY_POLYGON", label: "Minter, Polygon" },
  { role: "minter-base", chain: "evm", index: 2, env: "MINTER_KEY_BASE", label: "Minter, Base" },
  { role: "treasury-polygon", chain: "evm", index: 3, env: "TREASURY_KEY_POLYGON", label: "Treasury, Polygon" },
  { role: "treasury-base", chain: "evm", index: 4, env: "TREASURY_KEY_BASE", label: "Treasury, Base" },
  { role: "solana-deployer", chain: "solana", index: 5, env: "SOLANA_DEPLOYER_KEY", label: "Solana deployer" },
];

const EVM_PATH = (i) => `m/44'/60'/0'/0/${i}`;
const SOLANA_PATH = (i) => `m/44'/501'/${i}'/0'`;
const MIN_PASSPHRASE = 12;

// Beside the ledger, always. A vault relative to the working directory lands on the container
// filesystem when the ledger lives on a disk, and the next deploy takes it with it.
export function vaultPath() {
  if (process.env.WALLET_VAULT) return process.env.WALLET_VAULT;
  const ledgerDir =
    process.env.DATA_DIR || path.dirname(process.env.LEDGER_DB || path.join("data", "ledger.db"));
  return path.join(ledgerDir, "wallets.vault.json");
}

// The public half of the vault, on its own so it can survive the vault. Addresses are not secret,
// and without them a lost vault file leaves nobody able to say which wallets the server made.
export function knownPath() {
  return path.join(path.dirname(vaultPath()), "wallets.known.json");
}

export function passphraseSet() {
  return Boolean(String(process.env.WALLET_PASSPHRASE || "").trim());
}

export function readVault() {
  const file = vaultPath();
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

// --- the secret half ---------------------------------------------------------
const KDF = { name: "scrypt", N: 16384, r: 8, p: 1 };

function deriveKey(passphrase, salt) {
  return scryptSync(String(passphrase).normalize("NFKD"), salt, 32, { N: KDF.N, r: KDF.r, p: KDF.p });
}

function seal(mnemonic, passphrase) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", deriveKey(passphrase, salt), iv);
  const secret = Buffer.concat([cipher.update(mnemonic, "utf8"), cipher.final()]);
  return {
    kdf: { ...KDF, salt: salt.toString("base64") },
    cipher: { name: "aes-256-gcm", iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64") },
    secret: secret.toString("base64"),
  };
}

function open(vault, passphrase) {
  const salt = Buffer.from(vault.kdf.salt, "base64");
  const iv = Buffer.from(vault.cipher.iv, "base64");
  const tag = Buffer.from(vault.cipher.tag, "base64");
  const decipher = createDecipheriv("aes-256-gcm", deriveKey(passphrase, salt), iv);
  decipher.setAuthTag(tag); // a wrong passphrase fails here, which is the whole point
  return Buffer.concat([decipher.update(Buffer.from(vault.secret, "base64")), decipher.final()]).toString("utf8");
}

export function openVault(passphrase = process.env.WALLET_PASSPHRASE) {
  const vault = readVault();
  if (!vault || !passphrase) return false;
  try {
    return open(vault, passphrase).split(" ").length >= 12;
  } catch {
    return false;
  }
}

// scrypt takes about 50 ms. Opening once per process keeps a batch of mints cheap, and the
// mtime in the key means an edited vault is read again. The passphrase is folded in through a
// hash, so a wrong passphrase never picks up the answer a right one already cached.
const cache = new Map();
const phraseTag = (passphrase) => createHash("sha256").update(String(passphrase)).digest("hex").slice(0, 16);
function mnemonicFrom(vault) {
  if (!passphraseSet()) return null;
  const file = vaultPath();
  let stamp = file;
  try {
    stamp = `${file}:${statSync(file).mtimeMs}`;
  } catch {}
  const key = `${stamp}:${phraseTag(process.env.WALLET_PASSPHRASE)}`;
  if (cache.has(key)) return cache.get(key);
  let mnemonic = null;
  try {
    mnemonic = open(vault, process.env.WALLET_PASSPHRASE);
  } catch {
    mnemonic = null;
  }
  cache.set(key, mnemonic);
  return mnemonic;
}

// --- the wallet provider ------------------------------------------------------
// The provider alone, never the Tatum SDK. `TatumSDK.init` opens an API client, and an account
// without that product answers "Smart Wallets are not activated for this account yet". Making a
// wallet needs no network at all: the provider is bip39 words and BIP-44 keys from ethers, and the
// words never leave this server. A key in the dashboard is not needed to generate a vault.
let provider = null;
function tatumWallet() {
  if (provider) return provider;
  // The provider wants a container, not an API client. It reads the network only to pick a
  // default derivation path, and every call here passes the path itself, so the container stays
  // empty and nothing reaches the network.
  const container = { getConfig: () => ({}), getRpc: () => null };
  provider = new EvmWalletProvider(container);
  return provider;
}

// --- Solana ------------------------------------------------------------------
// Tatum publishes no Solana wallet provider, so the Solana key comes from the same BIP39 words
// through standard SLIP-0010 ed25519. Any wallet that imports the mnemonic finds the same
// address, which is what makes the backup worth keeping.
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function b58(bytes) {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let out = "";
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = "1" + out;
  }
  return out;
}

// Exported so the tests can hold the derivation against the published vectors.
export function bip39Seed(mnemonic, passphrase = "") {
  return pbkdf2Sync(
    Buffer.from(mnemonic.normalize("NFKD"), "utf8"),
    Buffer.from(`mnemonic${passphrase}`.normalize("NFKD"), "utf8"),
    2048,
    64,
    "sha512"
  );
}

const ser32 = (i) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(i >>> 0);
  return b;
};

export function slip10Master(seed) {
  const i = createHmac("sha512", Buffer.from("ed25519 seed", "utf8")).update(seed).digest();
  return { key: i.subarray(0, 32), chain: i.subarray(32) };
}

// ed25519 has no public derivation, so every level is hardened.
function slip10Child(node, index) {
  const data = Buffer.concat([Buffer.from([0]), node.key, ser32(index + 0x80000000)]);
  const i = createHmac("sha512", node.chain).update(data).digest();
  return { key: i.subarray(0, 32), chain: i.subarray(32) };
}

function parsePath(p) {
  return p
    .replace(/^m\//, "")
    .split("/")
    .map((s) => Number(s.replace("'", "")));
}

function ed25519Public(seed) {
  // PKCS8 wraps a raw ed25519 seed in 16 bytes of header. Node can then do the scalar multiply.
  const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
  const spki = createPublicKey(createPrivateKey({ key: der, format: "der", type: "pkcs8" })).export({
    format: "der",
    type: "spki",
  });
  return spki.subarray(spki.length - 32);
}

// base58 of seed || public key: the 64-byte shape `solana-keygen` writes and the shape
// ops/keys.mjs reads for SOLANA_DEPLOYER_KEY.
function solanaWallet(mnemonic, index) {
  let node = slip10Master(bip39Seed(mnemonic));
  for (const level of parsePath(SOLANA_PATH(index))) node = slip10Child(node, level);
  const pub = ed25519Public(node.key);
  return { address: b58(pub), secretKey: b58(Buffer.concat([node.key, pub])) };
}

// --- create ------------------------------------------------------------------
export async function createVault({ passphrase = process.env.WALLET_PASSPHRASE, dir } = {}) {
  const phrase = String(passphrase || "");
  if (phrase.trim().length < MIN_PASSPHRASE) {
    throw Object.assign(new Error(`set WALLET_PASSPHRASE to at least ${MIN_PASSPHRASE} characters first`), {
      code: "passphrase_missing",
    });
  }

  const file = dir ? path.join(dir, "wallets.vault.json") : vaultPath();
  if (existsSync(file)) {
    throw Object.assign(new Error(`${file} already exists: a vault is never overwritten`), { code: "vault_exists" });
  }

  const wallet = await tatumWallet();
  const mnemonic = wallet.generateMnemonic();

  const wallets = [];
  for (const role of ROLES) {
    if (role.chain === "evm") {
      const address = await wallet.generateAddressFromMnemonic(mnemonic, role.index, EVM_PATH(role.index));
      wallets.push({ role: role.role, chain: role.chain, index: role.index, label: role.label, address, path: EVM_PATH(role.index) });
    } else {
      const { address } = solanaWallet(mnemonic, role.index);
      wallets.push({ role: role.role, chain: role.chain, index: role.index, label: role.label, address, path: SOLANA_PATH(role.index) });
    }
  }

  const vault = {
    v: 1,
    created_at: new Date().toISOString(),
    ...seal(mnemonic, phrase),
    wallets,
  };

  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(vault, null, 2)}\n`, { mode: 0o600 });
  // The addresses again, apart from the secret, so a lost vault still names its wallets.
  writeFileSync(
    path.join(path.dirname(file), "wallets.known.json"),
    `${JSON.stringify({ created_at: vault.created_at, wallets }, null, 2)}\n`,
    { mode: 0o644 }
  );
  return { created_at: vault.created_at, wallets };
}

// --- import ------------------------------------------------------------------
// Put an exported file back: the way to move a set to a new host, or to recover after a server
// that had no disk. The checks match a new vault: the words must open with this server's
// passphrase, and a vault that is already there is never replaced.
export function importVault({ vault, passphrase = process.env.WALLET_PASSPHRASE } = {}) {
  const fault = (code, message) => Object.assign(new Error(message), { code });
  const phrase = String(passphrase || "");
  if (phrase.trim().length < MIN_PASSPHRASE) {
    throw fault("passphrase_missing", `set WALLET_PASSPHRASE to at least ${MIN_PASSPHRASE} characters first`);
  }
  const file = vaultPath();
  if (existsSync(file)) throw fault("vault_exists", `${file} already exists: move it away before an import`);

  let parsed = vault;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      parsed = null;
    }
  }
  const sealed =
    parsed && typeof parsed === "object" && parsed.v === 1 && Array.isArray(parsed.wallets) &&
    parsed.kdf && typeof parsed.kdf.salt === "string" &&
    parsed.cipher && typeof parsed.cipher.iv === "string" && typeof parsed.cipher.tag === "string" &&
    typeof parsed.secret === "string";
  if (!sealed) throw fault("bad_vault", "that file is not a jailcoin vault");

  const wallets = parsed.wallets
    .filter((w) => w && typeof w.role === "string" && typeof w.address === "string")
    .map((w) => ({ role: w.role, chain: w.chain, index: w.index, label: w.label, address: w.address, path: w.path }));
  if (wallets.length === 0) throw fault("bad_vault", "that file holds no wallet");

  // The words are the only secret. Opening them here proves the passphrase matches, so an import
  // cannot leave a vault the panel can list but never unlock.
  try {
    open(parsed, phrase);
  } catch {
    throw fault("passphrase_mismatch", "that file needs another passphrase: set WALLET_PASSPHRASE to the one it was made with");
  }

  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 });
  writeFileSync(
    path.join(dir, "wallets.known.json"),
    `${JSON.stringify({ created_at: parsed.created_at || null, wallets }, null, 2)}\n`,
    { mode: 0o644 }
  );
  return { created_at: parsed.created_at || null, wallets };
}

// --- read --------------------------------------------------------------------
export function vaultStatus() {
  const base = {
    path: vaultPath(),
    exists: false,
    passphrase_set: passphraseSet(),
    locked: false,
    created_at: null,
    wallets: [],
    // What the server knows about the wallets when the vault file itself is gone.
    known: knownWallets(),
    known_created_at: knownCreatedAt(),
    missing: ROLES.map((r) => r.role),
  };
  try {
    const vault = readVault();
    if (!vault) return base;
    const wallets = (Array.isArray(vault.wallets) ? vault.wallets : []).map((w) => ({
      role: w.role,
      chain: w.chain,
      index: w.index,
      label: w.label,
      address: w.address,
      path: w.path,
    }));
    const have = new Set(wallets.map((w) => w.role));
    return {
      ...base,
      exists: true,
      // A vault with no passphrase, or the wrong one, is readable as a list of addresses only.
      locked: !openVault(),
      created_at: vault.created_at || null,
      wallets,
      missing: ROLES.filter((r) => !have.has(r.role)).map((r) => r.role),
    };
  } catch {
    return base;
  }
}

function readKnown() {
  try {
    const raw = readFileSync(knownPath(), "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed?.wallets) ? parsed : null;
  } catch {
    return null;
  }
}

const knownWallets = () =>
  (readKnown()?.wallets || []).map((w) => ({
    role: w.role,
    chain: w.chain,
    index: w.index,
    label: w.label,
    address: w.address,
    path: w.path,
  }));

const knownCreatedAt = () => readKnown()?.created_at || null;

const roleOf = (name) => ROLES.find((r) => r.role === name) || null;

// The engine asks for a key by role. Null means "no vault, or it is locked": the caller keeps
// reading the environment, so an API key in the dashboard still wins over the vault.
export async function keyFor(role) {
  const spec = roleOf(role);
  if (!spec) return null;
  const vault = readVault();
  if (!vault) return null;
  const mnemonic = mnemonicFrom(vault);
  if (!mnemonic) return null;
  if (spec.chain === "evm") {
    const wallet = await tatumWallet();
    return wallet.generatePrivateKeyFromMnemonic(mnemonic, spec.index, EVM_PATH(spec.index));
  }
  return solanaWallet(mnemonic, spec.index).secretKey;
}
