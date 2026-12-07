// Proposes, through the code multisig, a transaction exported by another tool
// for the program's upgrade authority to sign: the source verification record
// (solana-verify export-pda-tx) or the program's on-chain metadata, i.e. its
// security.txt and IDL (program-metadata write ... --export). Both only count
// when signed by the upgrade authority, which is the code multisig's vault.
//
// Only what these tools write is accepted. Every instruction must call the
// OtterSec verification program, the Program Metadata program, the System
// program (for their rent) or the Compute Budget program (dropped, as it has no
// effect inside a vault transaction), and the vault must be the only signer.
// Anything else stops the script before a proposal is created.
//
//   RPC_URL=... node scripts/vgacha/governance/propose-exported.mjs \
//     --multisig <CODE MULTISIG> --member <keypair file of a member> [--program <PROGRAM ID>] \
//     --tx <base58 transaction> [--tx <another> ...] | --file <file of base58 transactions, one a line>
//
// Several transactions (the metadata tool splits large writes) become one
// proposal each; approve and execute them in order.
//
// The proposals are Squads' (its SDK, on web3.js, legacy transactions as
// before); the program's upgrade authority and the vault are read with the
// VGacha SDK.
import fs from "node:fs";
import bs58 from "bs58";
import {
  ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionMessage, VersionedMessage, VersionedTransaction,
} from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import { createSolanaRpc } from "../kit.mjs";
import { VGACHA_PROGRAM_ADDRESS, governance } from "../sdk.mjs";

/** The programs these exports may call. */
export const OTTER_VERIFY = new PublicKey("verifycLy8mB96wd9wqq3WDXQwM4oU6r42Th37Db9fC");
export const PROGRAM_METADATA = new PublicKey("ProgM6JCCvbYkfKqJYHePx4xxSUSqJp7rh8Lyv7nk7S");
const ALLOWED = [OTTER_VERIFY, PROGRAM_METADATA, SystemProgram.programId];
/** Maximum rent an export may move from the vault, in lamports (an IDL of a few hundred KB needs far less). */
const MAX_RENT = 3_000_000_000n;

/** A base58 transaction (legacy or v0, signed or not) or a bare message, as a VersionedMessage. */
export function messageOf(base58) {
  const bytes = bs58.decode(base58.trim());
  try { return VersionedTransaction.deserialize(bytes).message; } catch { /* not a versioned transaction */ }
  try { return Transaction.from(bytes).compileMessage(); } catch { /* not a legacy transaction */ }
  return VersionedMessage.deserialize(bytes);
}

/**
 * The instructions of an exported transaction, checked: only the allowed
 * programs, with the vault as the only signer. Compute budget instructions are
 * dropped. Throws on anything else.
 */
export async function checkedInstructions(connection, message, vault) {
  const lookups = [];
  for (const l of message.addressTableLookups ?? []) {
    const t = (await connection.getAddressLookupTable(l.accountKey)).value;
    if (!t) throw new Error(`lookup table ${l.accountKey.toBase58()} not found`);
    lookups.push(t);
  }
  const ixs = TransactionMessage.decompile(message, { addressLookupTableAccounts: lookups }).instructions;
  // Accounts written by the verification and metadata instructions: the only
  // destinations allowed for the vault's SOL (their rent), up to MAX_RENT in total.
  const targets = new Set(ixs.filter((ix) => !ix.programId.equals(SystemProgram.programId) && ALLOWED.some((p) => p.equals(ix.programId)))
    .flatMap((ix) => ix.keys.filter((k) => k.isWritable).map((k) => k.pubkey.toBase58())));
  const out = [];
  let rent = 0n;
  for (const ix of ixs) {
    if (ix.programId.equals(ComputeBudgetProgram.programId)) continue;
    if (!ALLOWED.some((p) => p.equals(ix.programId))) throw new Error(`refused: an instruction to ${ix.programId.toBase58()}, not the verification or metadata program`);
    for (const k of ix.keys) if (k.isSigner && !k.pubkey.equals(vault)) throw new Error(`refused: ${k.pubkey.toBase58()} would have to sign, not only the vault`);
    if (ix.programId.equals(SystemProgram.programId)) {
      // Only CreateAccount (0) and Transfer (2) into an account those instructions write.
      const d = Buffer.from(ix.data);
      const kind = d.length >= 4 ? d.readUInt32LE(0) : -1;
      const to = ix.keys[1]?.pubkey.toBase58();
      if ((kind !== 0 && kind !== 2) || !to || !targets.has(to)) throw new Error(`refused: a System instruction (${kind}) that is not rent for the verification or metadata accounts`);
      rent += d.readBigUInt64LE(4);
    }
    out.push(ix);
  }
  if (rent > MAX_RENT) throw new Error(`refused: ${Number(rent) / 1e9} SOL of rent, more than these accounts ever need`);
  if (!out.some((ix) => !ix.programId.equals(SystemProgram.programId))) throw new Error("nothing to propose: the transaction holds no verification or metadata instruction");
  return out;
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const argv = process.argv.slice(2);
  const one = (k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : null; };
  const txs = argv.flatMap((a, i) => (a === "--tx" ? [argv[i + 1]] : []));
  if (one("file")) txs.push(...fs.readFileSync(one("file"), "utf8").split(/\s+/).filter(Boolean));
  if (!one("multisig") || !one("member") || !txs.length) throw new Error("--multisig, --member and --tx (or --file) are required");
  const conn = new Connection(process.env.RPC_URL, "confirmed");
  const rpc = createSolanaRpc(process.env.RPC_URL);
  const msPda = new PublicKey(one("multisig"));
  const member = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(one("member"), "utf8"))));
  const vault = new PublicKey(await governance.findMultisigVaultPda(msPda.toBase58()));
  const authority = await governance.fetchUpgradeAuthority(rpc, { programAddress: one("program") ?? VGACHA_PROGRAM_ADDRESS });
  if (authority !== vault.toBase58()) throw new Error(`this multisig's vault ${vault.toBase58()} is not the program's upgrade authority (${authority ?? "none"}): what it signs would not count`);
  for (const [n, raw] of txs.entries()) {
    const instructions = await checkedInstructions(conn, messageOf(raw), vault);
    const ms = await multisig.accounts.Multisig.fromAccountAddress(conn, msPda);
    const index = BigInt(ms.transactionIndex.toString()) + 1n;
    const message = new TransactionMessage({ payerKey: vault, recentBlockhash: (await conn.getLatestBlockhash()).blockhash, instructions });
    const tx = new Transaction().add(
      multisig.instructions.vaultTransactionCreate({ multisigPda: msPda, transactionIndex: index, creator: member.publicKey, vaultIndex: 0, ephemeralSigners: 0, transactionMessage: message }),
      multisig.instructions.proposalCreate({ multisigPda: msPda, transactionIndex: index, creator: member.publicKey }),
      multisig.instructions.proposalApprove({ multisigPda: msPda, transactionIndex: index, member: member.publicKey }),
    );
    tx.feePayer = member.publicKey;
    tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
    tx.sign(member);
    const sig = await conn.sendRawTransaction(tx.serialize());
    await conn.confirmTransaction(sig, "confirmed");
    const what = instructions.map((ix) => (ix.programId.equals(OTTER_VERIFY) ? "verification" : ix.programId.equals(PROGRAM_METADATA) ? "metadata" : "rent")).join(", ");
    console.log(`proposal ${index} (${n + 1} of ${txs.length}): ${what}; signature ${sig}`);
  }
  console.log("approve them with the other member, in order; each can run once the code multisig's time lock has passed");
}
