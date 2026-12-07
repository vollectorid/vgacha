// Recorded outputs ("goldens"): what the JavaScript client the SDK replaced
// returned for the inputs these tests use, frozen once in fixtures/parity
// before that client was removed, so the parity tests keep their regression
// value with no code of it left. An instruction is kept as its program, its
// accounts with their signer and writable flags, and its data in base64; a
// bigint as a string ending in "n" ("42n"); everything else as plain JSON.
import { readFileSync } from "node:fs";
import { isSignerRole, isWritableRole, type Instruction } from "@solana/kit";

/** An instruction as recorded and compared: program, accounts with their roles, data in base64. */
export type InstructionView = { program: string; accounts: { address: string; signer: boolean; writable: boolean }[]; data: string };

/** A Kit instruction in its recorded form. */
export const instructionView = (ix: Instruction): InstructionView => ({
  program: ix.programAddress as string,
  accounts: (ix.accounts ?? []).map((a) => ({ address: a.address as string, signer: isSignerRole(a.role), writable: isWritableRole(a.role) })),
  data: Buffer.from(Uint8Array.from(ix.data ?? [])).toString("base64"),
});

const revive = (_key: string, v: unknown) => (typeof v === "string" && /^-?\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v);

/** The recorded outputs in `file`, by name; a name not recorded fails the test that asks for it. */
export function goldens(file: URL) {
  const all = JSON.parse(readFileSync(file, "utf8"), revive) as Record<string, unknown>;
  // biome-ignore lint/suspicious/noExplicitAny: a recorded value is whatever the test compares it with
  return <T = any>(name: string): T => {
    if (!Object.hasOwn(all, name)) throw new Error(`no recorded output "${name}" in ${file.pathname}`);
    return all[name] as T;
  };
}
