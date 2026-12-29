/**
 * The program's instructions by discriminator, from the table
 * scripts/generate.mjs writes from the IDL: which of the pool's shared
 * accounts each writes, and what each takes of a transaction's limits. Sending uses it in place of
 * the generated parsers, so an application that sends does not ship every
 * instruction's codecs.
 */
import type { Instruction, ReadonlyUint8Array } from "@solana/kit";
import { VGACHA_INSTRUCTION_FACTS, type VGachaInstructionFacts } from "./generated/instructionFacts.js";

const hex = (bytes: ReadonlyUint8Array) => {
  let s = "";
  for (let i = 0; i < 8; i++) s += bytes[i]!.toString(16).padStart(2, "0");
  return s;
};

/** What the table says of the instruction whose data is `data` (its first 8 bytes), or null when no instruction of the program starts with them. */
export function instructionFactsOf(data: ReadonlyUint8Array | undefined): VGachaInstructionFacts | null {
  if (!data || data.length < 8) return null;
  return VGACHA_INSTRUCTION_FACTS[hex(data)] ?? null;
}

/** What one instruction takes of the limits a transaction cannot show in its bytes. */
export type InstructionCost = {
  /** Compute units. */
  computeUnits: number;
  /** Entries of the instruction trace (itself and every instruction it calls). */
  trace: number;
  /** Bytes of the transaction's logs. */
  logBytes: number;
};

/**
 * An instruction whose builder knows what it takes better than the table's
 * worst case (a settlement whose depositor's USDC account is there, a draw of
 * a known number of collectibles). Packing counts `cost` when an instruction
 * carries one. It is not part of the transaction, and a copy
 * (`{ ...instruction }`) keeps it.
 */
export type CostedInstruction = Instruction & { cost?: InstructionCost };
