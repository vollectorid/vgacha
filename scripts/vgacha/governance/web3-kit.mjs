// Squads' SDK (@sqds/multisig) speaks web3.js; the pool's instructions come
// from the VGacha SDK as Kit instructions. A vault transaction is a web3.js
// TransactionMessage of web3.js instructions, so the SDK's go in through
// this one conversion, account for account, and the proposal Squads executes is
// the same as before.
import { PublicKey, TransactionInstruction } from "@solana/web3.js";

/** A Kit instruction ({ programAddress, accounts: [{ address, role }], data }) as a web3.js TransactionInstruction. */
export const toWeb3Instruction = (ix) => new TransactionInstruction({
  programId: new PublicKey(ix.programAddress),
  data: Buffer.from(ix.data ?? []),
  // Kit's AccountRole: 0 read-only, 1 writable, 2 read-only signer, 3 writable signer.
  keys: (ix.accounts ?? []).map((a) => ({ pubkey: new PublicKey(a.address), isSigner: a.role >= 2, isWritable: (a.role & 1) === 1 })),
});
