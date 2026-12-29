// Helpers the offline tests share. Bytes as hex and base64, the fixture
// files, seeded random numbers, the error a promise fails with, values as
// the goldens record them, program logs, and the checks of a packed
// transaction against the network's limits. (The fakes are in
// pool-fixture.ts and send-fixture.ts, which the site's tests import too, so
// those two never import vitest.)
import { readFileSync } from "node:fs";
import { expect } from "vitest";
import {
  appendTransactionMessageInstructions, blockhash, compileTransaction, createTransactionMessage, getBase64Decoder, getTransactionEncoder, pipe,
  setTransactionMessageComputeUnitLimit, setTransactionMessageComputeUnitPrice, setTransactionMessageConfig, setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash, setTransactionMessageLoadedAccountsDataSizeLimit, type Address, type Instruction, type ReadonlyUint8Array,
  type TransactionSigner,
} from "@solana/kit";
import {
  accountsLockedBy, estimateComputeUnits, estimateInstructionTrace, estimateLogBytes, MAX_INSTRUCTION_TRACE, MAX_LOG_BYTES, MAX_TRANSACTION_ACCOUNTS, PACK_COMPUTE_BUDGET, type VGachaError,
} from "../src/index.js";

export const hex = (b: Uint8Array | ReadonlyUint8Array) => Buffer.from(b).toString("hex");
export const unhex = (h: string) => Uint8Array.from(Buffer.from(h, "hex"));
export const fromBase64 = (s: string) => Uint8Array.from(Buffer.from(s, "base64"));
/** A JSON file of test/fixtures. */
export const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));

/** Deterministic numbers (xorshift32), so a failing case replays from its seed. */
export function rng(seed: number) {
  let x = seed >>> 0 || 1;
  const step = () => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return x >>> 0; };
  const next = () => step() / 2 ** 32;
  return {
    next,
    int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)),
    big: (lo: bigint, hi: bigint) => lo + BigInt(Math.floor(next() * Number(hi - lo + 1n))),
    bytes: (n: number) => Uint8Array.from({ length: n }, () => step() & 0xff),
  };
}

/** Deterministic numbers (mulberry32), well spread from the first draw even for small consecutive seeds. */
export function mulberry32(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The error `p` fails with, or a failure of the test if it resolves. */
export const failure = (p: Promise<unknown>) => p.then(() => { throw new Error("it resolved"); }, (e: unknown) => e as VGachaError);

/** Values as the goldens record them, with bytes as hex, bigints and numbers as strings, and no account discriminator. */
export function plain(v: unknown): unknown {
  if (typeof v === "bigint" || typeof v === "number") return String(v);
  if (v instanceof Uint8Array) return hex(v);
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).filter(([k]) => k !== "discriminator").map(([k, x]) => [k, plain(x)]));
  return v;
}

const b64 = getBase64Decoder();
/** The log line of an event's bytes. */
export const programData = (bytes: Uint8Array | ReadonlyUint8Array) => `Program data: ${b64.decode(bytes)}`;
/** `lines` logged inside a top-level invocation of `program`. */
export const inProgram = (program: Address, lines: string[]) => [`Program ${program} invoke [1]`, ...lines, `Program ${program} success`];

/**
 * A wire transaction's size, built as createSender builds it: version 0 with
 * a priority fee and both limits as Compute Budget instructions, or version 1
 * with them in its config. Built here with Kit alone, not with the SDK's builder.
 */
export function wireSize(instructions: Instruction[], payer: TransactionSigner, version: 0 | 1 = 0) {
  const lifetime = { blockhash: blockhash("4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM"), lastValidBlockHeight: 1n };
  if (version === 1) {
    const message = pipe(
      createTransactionMessage({ version: 1 }),
      (m) => setTransactionMessageFeePayerSigner(payer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
      (m) => appendTransactionMessageInstructions(instructions, m),
      (m) => setTransactionMessageConfig({ computeUnitLimit: 1_400_000, loadedAccountsDataSizeLimit: 64 * 1024 * 1024, priorityFeeLamports: 1n }, m),
    );
    return getTransactionEncoder().encode(compileTransaction(message)).length;
  }
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(payer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
    (m) => setTransactionMessageComputeUnitPrice(1n, m),
    (m) => setTransactionMessageComputeUnitLimit(1_400_000, m),
    (m) => setTransactionMessageLoadedAccountsDataSizeLimit(64 * 1024 * 1024, m),
  );
  return getTransactionEncoder().encode(compileTransaction(message)).length;
}

/** The size limit of each version. */
export const SIZE_LIMIT = { 1: 4096, 0: 1232 } as const;
/** What a packed transaction must keep to. Its version's size, at most 64 accounts, the compute the packers allow, the instruction trace and the logs. */
export function expectSendable(instructions: Instruction[], payer: TransactionSigner, version: 0 | 1) {
  expect(wireSize(instructions, payer, version)).toBeLessThanOrEqual(SIZE_LIMIT[version]);
  expect(accountsLockedBy(instructions, payer.address) + (version === 0 ? 1 : 0)).toBeLessThanOrEqual(MAX_TRANSACTION_ACCOUNTS);
  expect(estimateComputeUnits(instructions)).toBeLessThanOrEqual(PACK_COMPUTE_BUDGET);
  // The runtime's instruction trace and the logs it keeps, with room for what a send adds (compute budget, a tip).
  expect(estimateInstructionTrace(instructions)).toBeLessThanOrEqual(MAX_INSTRUCTION_TRACE - (version === 0 ? 4 : 3));
  expect(estimateLogBytes(instructions)).toBeLessThanOrEqual(MAX_LOG_BYTES - 500);
}
/** Batches at version 1 are never more than at version 0, since a version 1 transaction holds as much or more. */
export const VERSIONS = [1, 0] as const;
