// Offline checks of propose-exported.mjs: the exported transactions it turns
// into proposals, and the ones it refuses.
//   node scripts/vgacha/governance/test-exported.mjs
import bs58 from "bs58";
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, ComputeBudgetProgram } from "@solana/web3.js";
import { checkedInstructions, messageOf, OTTER_VERIFY, PROGRAM_METADATA } from "./propose-exported.mjs";
const vault = Keypair.generate().publicKey, pda = Keypair.generate().publicKey, thief = Keypair.generate().publicKey;
const connection = { getAddressLookupTable: async () => ({ value: null }) };
/** `instructions` as another tool exports them, in a transaction the vault pays for, unsigned and in base58. */
const exported = (...instructions) => {
  const t = new Transaction().add(...instructions);
  t.feePayer = vault;
  t.recentBlockhash = PublicKey.default.toBase58();
  return bs58.encode(t.serialize({ requireAllSignatures: false, verifySignatures: false }));
};
/** A write of the program's on-chain metadata, and of a verification record, each to its PDA with the vault signing. */
const metadataWrite = new TransactionInstruction({ programId: PROGRAM_METADATA, keys: [{ pubkey: pda, isWritable: true, isSigner: false }, { pubkey: vault, isWritable: true, isSigner: true }], data: Buffer.from([1, 2, 3]) });
const verificationWrite = new TransactionInstruction({ programId: OTTER_VERIFY, keys: [{ pubkey: pda, isWritable: true, isSigner: false }, { pubkey: vault, isWritable: true, isSigner: true }], data: Buffer.from([9]) });

let passed = 0;
const check = (holds, what) => { if (!holds) throw new Error(`FAILED: ${what}`); passed++; };
/** Checks that the export `raw` is refused, for the reason `reason` matches. */
const refuses = async (raw, reason, what) => {
  let error = null;
  try { await checkedInstructions(connection, messageOf(raw), vault); } catch (e) { error = e; }
  check(error != null && reason.test(error.message), error == null ? `${what}, but it was taken` : `${what}, but for another reason: ${error.message}`);
};

const taken = await checkedInstructions(connection, messageOf(exported(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 }), SystemProgram.transfer({ fromPubkey: vault, toPubkey: pda, lamports: 2_000_000 }), metadataWrite)), vault);
check(taken.length === 2 && taken[1].programId.equals(PROGRAM_METADATA), "a metadata write and its rent are taken, the compute budget left out");
check((await checkedInstructions(connection, messageOf(exported(verificationWrite)), vault)).length === 1, "a verification record is taken");
await refuses(exported(metadataWrite, SystemProgram.transfer({ fromPubkey: vault, toPubkey: thief, lamports: 1_000_000_000 })), /not rent/, "the vault's SOL sent anywhere else is refused");
await refuses(exported(SystemProgram.transfer({ fromPubkey: vault, toPubkey: pda, lamports: 5_000_000_000 }), metadataWrite), /more than/, "rent past the cap is refused");
await refuses(exported(new TransactionInstruction({ programId: Keypair.generate().publicKey, keys: [], data: Buffer.alloc(0) })), /not the verification/, "another program is refused");
await refuses(exported(new TransactionInstruction({ programId: PROGRAM_METADATA, keys: [{ pubkey: thief, isWritable: false, isSigner: true }], data: Buffer.alloc(1) })), /would have to sign/, "a second signer is refused");
await refuses(exported(SystemProgram.transfer({ fromPubkey: vault, toPubkey: pda, lamports: 1 })), /nothing to propose|not rent/, "rent alone is refused");
console.log(`propose-exported filter: ${passed} checks passed`);
