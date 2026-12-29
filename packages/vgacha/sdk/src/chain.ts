/**
 * Small chain helpers the builders share: the rent the RPC reports (checked),
 * the recent slot time, a fresh token account, and instruction lists cleaned
 * of repeated associated-account creations.
 */
import {
  AccountRole, address, generateKeyPairSigner, getAddressEncoder,
  type AccountSignerMeta, type Address, type GetMinimumBalanceForRentExemptionApi, type GetRecentPerformanceSamplesApi, type Instruction, type Rpc,
  type TransactionSigner,
} from "@solana/kit";
import { ASSOCIATED_TOKEN_PROGRAM_ADDRESS, getInitializeAccount3Instruction, getTokenSize, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { VGachaError } from "./errors.js";

/**
 * How every transaction is read, at confirmed and any version up to 1. A version
 * 1 transaction (SIMD-0385) is refused with JSON-RPC error -32015 by a read
 * that allows only version 0, or sets no version.
 */
export const READ_TRANSACTION = Object.freeze({ commitment: "confirmed", maxSupportedTransactionVersion: 1 } as const);

/** The historical rent-exempt minimum for `size` bytes: (size + 128) at 3,480 lamports per byte-year for two years. */
export const RENT_REFERENCE = (size: number): bigint => BigInt(size + 128) * 3_480n * 2n;
/** A rent the RPC reports above this multiple of RENT_REFERENCE is not trusted. */
export const RENT_SANITY = 10n;

/**
 * The rent-exempt minimum (lamports) for `size` bytes as the RPC reports it,
 * so rent changes are followed (SIMD-0437). Throws RPC_UNTRUSTED when it is
 * missing or over RENT_SANITY times RENT_REFERENCE, which only a broken or
 * malicious node would report.
 */
export async function rentExemptMinimum(rpc: Rpc<GetMinimumBalanceForRentExemptionApi>, size: number): Promise<bigint> {
  const told = BigInt(await rpc.getMinimumBalanceForRentExemption(BigInt(size), { commitment: "confirmed" }).send());
  if (told <= 0n) throw new VGachaError("RPC_UNTRUSTED", `the RPC gave no rent for ${size} bytes (${told})`);
  if (told > RENT_REFERENCE(size) * RENT_SANITY) throw new VGachaError("RPC_UNTRUSTED", `the RPC's rent for ${size} bytes (${told} lamports) is over ${RENT_SANITY} times any the chain has charged, so it is not trusted`);
  return told;
}

/** The slot and time (unix seconds) the Clock sysvar's bytes hold, or null when they are missing or cut short. */
export function clockFrom(data: Uint8Array | null | undefined): { slot: bigint; unixTimestamp: bigint } | null {
  if (!data || data.byteLength < 40) return null;
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return { slot: v.getBigUint64(0, true), unixTimestamp: v.getBigInt64(32, true) };
}

const paceOf = new WeakMap<object, { at: number; ms: number | null }>();
/**
 * The recent average slot time in milliseconds (getRecentPerformanceSamples,
 * the last five), cached ten minutes per RPC client. Null when the RPC gives
 * no usable sample.
 */
export async function fetchMsPerSlot(rpc: Rpc<GetRecentPerformanceSamplesApi>): Promise<number | null> {
  const cached = paceOf.get(rpc);
  if (cached && Date.now() - cached.at < 600_000) return cached.ms;
  const samples = await rpc.getRecentPerformanceSamples(5).send();
  let slots = 0, secs = 0;
  for (const s of samples ?? []) {
    if (Number(s.numSlots) > 0 && Number(s.samplePeriodSecs) > 0) { slots += Number(s.numSlots); secs += Number(s.samplePeriodSecs); }
  }
  const ms = slots > 0 ? (secs * 1000) / slots : null;
  paceOf.set(rpc, { at: Date.now(), ms });
  return ms;
}

const SYSTEM_PROGRAM_ADDRESS = address("11111111111111111111111111111111");
/** The System program's create_account, with `account` (a new keypair, which signs) funded by `payer` and `space` bytes owned by `owner`. */
export function createAccountInstruction(payer: TransactionSigner, account: TransactionSigner, lamports: bigint, space: number, owner: Address): Instruction {
  const data = new Uint8Array(52);
  const v = new DataView(data.buffer);
  v.setUint32(0, 0, true); // CreateAccount
  v.setBigUint64(4, lamports, true);
  v.setBigUint64(12, BigInt(space), true);
  data.set(getAddressEncoder().encode(owner), 20);
  const signer = (s: TransactionSigner): AccountSignerMeta => ({ address: s.address, role: AccountRole.WRITABLE_SIGNER, signer: s });
  return { programAddress: SYSTEM_PROGRAM_ADDRESS, accounts: [signer(payer), signer(account)], data };
}

/**
 * A new token account of `mint` owned by `owner` at a fresh keypair's
 * address, its rent (`lamports`, the minimum for a token account) paid by
 * `payer`. It is for an owner whose associated account cannot receive
 * (frozen, or handed to another owner), since the program takes any account
 * of the owner's of the mint. The keypair signs (it is in the instructions).
 * `account` stands in for the fresh keypair when the caller has its own signer
 * for the new address (a Squads vault transaction's ephemeral signer).
 */
export async function freshTokenAccountInstructions(args: {
  payer: TransactionSigner; owner: Address; mint: Address; lamports: bigint; account?: TransactionSigner;
}): Promise<{ account: TransactionSigner; instructions: Instruction[] }> {
  const account = args.account ?? await generateKeyPairSigner();
  return {
    account,
    instructions: [
      createAccountInstruction(args.payer, account, args.lamports, getTokenSize(), TOKEN_PROGRAM_ADDRESS),
      getInitializeAccount3Instruction({ account: account.address, mint: args.mint, owner: args.owner }),
    ],
  };
}

/**
 * Instructions with every repeated CreateIdempotent of the same associated
 * token account dropped after the first. Several withdrawals or claims
 * packed into one transaction each carry one for the same account, and the
 * first already makes it for the others.
 */
export function withoutRepeatedAtaCreates(instructions: readonly Instruction[]): Instruction[] {
  const seen = new Set<string>();
  return instructions.filter((ix) => {
    if (ix.programAddress !== ASSOCIATED_TOKEN_PROGRAM_ADDRESS || ix.data?.length !== 1 || ix.data[0] !== 1) return true;
    const key = (ix.accounts ?? []).map((a) => `${a.address}:${a.role}`).join(",");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
