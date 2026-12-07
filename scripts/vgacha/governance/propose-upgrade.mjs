// Proposes an upgrade of the pool's program (the only way its code changes).
//
// Creates one code-multisig proposal with one vault transaction:
// record_release (version, git commit, plain-language notes and the hash of
// the new code, which the program checks against the buffer), then the
// loader's Upgrade from that buffer. Both execute together once the
// multisig's 7-day time lock has passed; until then the notes, commit and
// hash are public, so anyone can review the change (and exit) first. The
// release account stays on chain as the program's history.
//
//   1. Build verifiably (scripts/vgacha/verify-build.sh) at the commit to ship.
//   2. Write the buffer and give it to the code multisig's vault:
//        solana program write-buffer target/deploy/vgacha.so
//        solana program set-buffer-authority <BUFFER> --new-buffer-authority <VAULT>
//   3. RPC_URL=... node scripts/vgacha/governance/propose-upgrade.mjs \
//        --multisig <CODE MULTISIG> --buffer <BUFFER> --so target/deploy/vgacha.so \
//        --version 1.2.0 --commit <40-hex git SHA> --notes "What changed and why" \
//        --member <keypair file of a member> [--program <PROGRAM ID>]
//   4. The second member approves in the Squads app; after the time lock either
//      member executes it (with a 1.4M compute limit, since the buffer is hashed on chain).
// The vault pays the release account's rent (about 0.003 SOL), so keep some SOL in it.
//
// The proposal is Squads' (its SDK, on web3.js, a legacy transaction as
// before); its instructions, the buffer's checks and the pool's state come
// from the VGacha SDK.
import fs from "node:fs";
import { Connection, Keypair, PublicKey, TransactionMessage, Transaction } from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import { createSolanaRpc } from "../kit.mjs";
import { decodePoolAccount, fetchRawAccount, findConfigPda, VGACHA_PROGRAM_ADDRESS, governance as gov } from "../sdk.mjs";
import { toWeb3Instruction } from "./web3-kit.mjs";

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]]] : acc), []));
for (const k of ["multisig", "buffer", "so", "version", "commit", "notes", "member"]) if (!args[k]) throw new Error(`--${k} is required`);
const conn = new Connection(process.env.RPC_URL, "confirmed");
const rpc = createSolanaRpc(process.env.RPC_URL);
const programAddress = args.program ?? VGACHA_PROGRAM_ADDRESS;
const msPda = new PublicKey(args.multisig);
const buffer = new PublicKey(args.buffer);
const member = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(args.member, "utf8"))));
const vault = new PublicKey(await gov.findMultisigVaultPda(msPda.toBase58()));

// The buffer must hold exactly the built binary, under the vault's authority.
// The program re-checks the hash on chain; this catches a mismatch before the vote.
const want = gov.binaryHash(new Uint8Array(fs.readFileSync(args.so)));
const info = await conn.getAccountInfo(buffer);
if (!info || info.owner.toBase58() !== gov.BPF_LOADER_UPGRADEABLE_ADDRESS) throw new Error("not a loader buffer");
const got = gov.binaryHash(Uint8Array.from(info.data), { header: true });
if (got !== want) throw new Error(`the buffer's code hashes to ${got}, the binary to ${want}: not the build you mean to ship`);
if (info.data[4] !== 1 || !new PublicKey(info.data.subarray(5, 37)).equals(vault)) throw new Error(`the buffer's authority is not the code vault ${vault.toBase58()}`);
const authority = await gov.fetchUpgradeAuthority(rpc, { programAddress });
if (authority !== vault.toBase58()) throw new Error(`the program's upgrade authority is ${authority ?? "none"}, not this multisig's vault`);

const config = decodePoolAccount("Config", (await fetchRawAccount(rpc, (await findConfigPda({ programAddress }))[0])).data);
// A larger build needs the program account extended first, or the upgrade
// would fail only after the time lock. The loader's ExtendProgram needs no
// authority (anyone may pay for space; only the authority can fill it) and
// cannot run inside a multisig transaction, so the member sends it now and
// pays the rent for the added bytes.
const extendBytes = await gov.extensionNeeded(rpc, buffer.toBase58(), { programAddress });
if (extendBytes) {
  const ix = toWeb3Instruction(await gov.getExtendProgramInstruction({ programAddress, payer: member.publicKey.toBase58(), bytes: extendBytes }));
  const grow = new Transaction().add(ix);
  grow.feePayer = member.publicKey;
  grow.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  grow.sign(member);
  const gsig = await conn.sendRawTransaction(grow.serialize());
  await conn.confirmTransaction(gsig, "confirmed");
  if (await gov.extensionNeeded(rpc, buffer.toBase58(), { programAddress })) throw new Error("the program did not grow enough for the new code");
  console.log(`the code is ${extendBytes} bytes larger: the program grew first (${gsig})`);
}
const proposal = await gov.getUpgradeProposalInstructions({
  programAddress, authority: vault.toBase58(), buffer: buffer.toBase58(), spill: member.publicKey.toBase58(), releaseIndex: Number(config.releaseCount),
  version: args.version, commit: args.commit, binaryHash: want, notes: args.notes,
});
const instructions = proposal.instructions.map(toWeb3Instruction), release = proposal.release;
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
console.log(`proposal ${index} of ${msPda.toBase58()}: release ${args.version} (${args.commit.slice(0, 10)}), code ${want}`);
console.log(`release account ${release}; signature ${sig}`);
console.log(`approve it with the other member; it can run ${ms.timeLock} seconds after approval`);
