// Create the Solana SPL mint for JailCoin.
//
//   node contracts/solana-setup.mjs              # dry run: shows the plan and the addresses
//   node contracts/solana-setup.mjs --send       # sends the transaction
//
// Environment:
//   SOLANA_RPC              https RPC (default https://api.devnet.solana.com)
//   SOLANA_AUTHORITY_SECRET the mint authority keypair, as a JSON array (solana-keygen format)
//   SOLANA_DECIMALS         default 9
//
// The mint authority key must never be the same key the batcher uses at runtime for
// award transfers. Keep it offline except for this step and the occasional batch.
//
// A bare SPL mint has no on-chain daily cap. If you want one, this is the place to add a
// small Anchor program with a PDA authority; the ledger cap then becomes the second limit.

import { Connection, Keypair, PublicKey, Transaction, SystemProgram, sendAndConfirmTransaction } from "@solana/web3.js";
import {
  createInitializeMint2Instruction,
  getMinimumBalanceForRentExemptMint,
  MINT_SIZE,
  TOKEN_PROGRAM_ID,
  getMint,
} from "@solana/spl-token";

const RPC = process.env.SOLANA_RPC || "https://api.devnet.solana.com";
const SEND = process.argv.includes("--send");
const decimals = Number(process.env.SOLANA_DECIMALS || 9);
const secret = process.env.SOLANA_AUTHORITY_SECRET;

if (!secret) {
  console.error("cannot run: SOLANA_AUTHORITY_SECRET is not set (the mint authority keypair)");
  process.exit(1);
}
if (!Number.isInteger(decimals) || decimals < 0 || decimals > 9) {
  console.error("cannot run: SOLANA_DECIMALS must be a whole number from 0 to 9");
  process.exit(1);
}

let authority;
try {
  authority = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(secret)));
} catch {
  console.error("cannot run: SOLANA_AUTHORITY_SECRET must be the JSON array from solana-keygen");
  process.exit(1);
}

const created = Keypair.generate();
const connection = new Connection(RPC, "confirmed");

console.log(`rpc         ${RPC}`);
console.log(`authority   ${authority.publicKey.toBase58()}`);
console.log(`new mint    ${created.publicKey.toBase58()}`);
console.log(`decimals    ${decimals}`);

const balance = await connection.getBalance(authority.publicKey);
console.log(`balance     ${balance / 1e9} SOL`);

const rent = await getMinimumBalanceForRentExemptMint(connection);
console.log(`mint rent   ${rent / 1e9} SOL`);

if (!SEND) {
  console.log(`
dry run: nothing sent. The transaction would:
  1. create account ${created.publicKey.toBase58()} with ${rent} lamports, owned by the token program
  2. initialise it as a mint, ${decimals} decimals, freeze authority = none
  3. set the mint authority to ${authority.publicKey.toBase58()}

To send it: node contracts/solana-setup.mjs --send
`);
  process.exit(0);
}

if (balance < rent + 5000) {
  console.error("cannot run: the authority has no SOL for rent and fees");
  process.exit(1);
}

const tx = new Transaction().add(
  SystemProgram.createAccount({
    fromPubkey: authority.publicKey,
    newAccountPubkey: created.publicKey,
    space: MINT_SIZE,
    lamports: rent,
    programId: TOKEN_PROGRAM_ID,
  }),
  createInitializeMint2Instruction(created.publicKey, decimals, authority.publicKey, null, TOKEN_PROGRAM_ID)
);

const sig = await sendAndConfirmTransaction(connection, tx, [authority, created], { commitment: "confirmed" });
const mint = await getMint(connection, created.publicKey);

console.log(`\nsent        ${sig}`);
console.log(`mint        ${mint.address.toBase58()}`);
console.log(`supply      ${mint.supply}`);
console.log(`authority   ${mint.mintAuthority?.toBase58()}`);
console.log(`
next steps
  1. Save the mint address as TOKEN_ADDRESS_SOLANA in the batcher environment.
  2. Put the authority key offline. The batcher loads it only for a batch, then drops it.
  3. There is no on-chain cap on a bare SPL mint. The ledger cap and the reconciler are the
     only limits, so never run the batcher with no reconciler.
`);
