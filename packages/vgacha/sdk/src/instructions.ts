/**
 * Reading the program's instructions back, which gives an instruction's name
 * as the program and its IDL give it ("request_pull"), and its arguments and named
 * accounts, from its data and account list (a transaction's, a multisig
 * proposal's, a simulation's).
 */
import { AccountRole, type AccountMeta, type Address, type ReadonlyUint8Array } from "@solana/kit";
import { VGACHA_PROGRAM_ADDRESS, VGachaInstruction, identifyVGachaInstruction, parseVGachaInstruction } from "./generated/programs/index.js";

const NO_KEY = "11111111111111111111111111111111" as Address;
const snake = (name: string) => name.replace(/[A-Z]/g, (c, i) => (i ? "_" : "") + c.toLowerCase());

/** The program's name for the instruction whose discriminator starts `data` ("set_params", as its IDL names it), or null. */
export function poolInstructionName(data: ReadonlyUint8Array): string | null {
  try {
    return snake(VGachaInstruction[identifyVGachaInstruction(data)] as string);
  } catch {
    return null;
  }
}

/** One of the program's instructions, decoded. */
export type DecodedPoolInstruction = {
  /** As the program and its IDL name it: "request_pull". */
  name: string;
  /** Its arguments by name (camelCase, as the generated builders take them), the discriminator left out. */
  args: Record<string, unknown>;
  /** Its named accounts' addresses, or null when the instruction came without accounts (its data alone). */
  accounts: Record<string, Address> | null;
  /** Accounts past the named ones (the pages a draw passes, a pNFT's Token Metadata accounts), in order. */
  remaining: AccountMeta[];
};

/**
 * Decode one of the program's instructions into its name, its arguments,
 * its named accounts and the rest. `accounts` may be left out to decode the data
 * alone. Null when it is not
 * one of the program's (another program's address, or data no instruction
 * of the program starts with).
 */
export function decodePoolInstruction(
  ix: { programAddress?: Address; data: ReadonlyUint8Array; accounts?: readonly AccountMeta[] },
  { programAddress = VGACHA_PROGRAM_ADDRESS }: { programAddress?: Address } = {},
): DecodedPoolInstruction | null {
  if (ix.programAddress != null && ix.programAddress !== programAddress) return null;
  const name = poolInstructionName(ix.data);
  if (!name) return null;
  // Without accounts, placeholders stand in for them (the parser wants as many as the instruction names).
  const accounts = ix.accounts ?? Array.from({ length: 64 }, () => ({ address: NO_KEY, role: AccountRole.READONLY }));
  let parsed: { accounts?: Record<string, { address: Address } | undefined>; data?: Record<string, unknown> };
  try {
    parsed = parseVGachaInstruction({ programAddress, data: ix.data, accounts } as never) as typeof parsed;
  } catch {
    return null;
  }
  const { discriminator: _, ...args } = parsed.data ?? {};
  // Each named account takes one meta, including an optional one that is left out (passed as the program's address).
  const named = Object.entries(parsed.accounts ?? {});
  const used = named.length;
  return {
    name, args,
    accounts: ix.accounts ? Object.fromEntries(named.flatMap(([k, m]) => (m ? [[k, m.address]] : []))) : null,
    remaining: ix.accounts ? ix.accounts.slice(used) : [],
  };
}
