/**
 * Governance, read from the chain. This covers the Squads v4 multisigs that
 * hold the program's upgrade authority and the pool's admin role, and every
 * proposal not yet executed, described so users see a change coming before
 * its time lock lets it run. It also covers the releases the program records,
 * the instructions of an upgrade proposal, and the source verification its
 * upgrade authority recorded with OtterSec.
 *
 * Published apart, as `@vollectorid/vgacha-sdk/governance` (players and
 * depositors need none of it). Squads accounts are decoded by hand (their
 * layout is fixed by the deployed program), so there is no Squads dependency.
 * Multisig transactions stay version 0, so build them as such.
 */
import {
  AccountRole, createNoopSigner, getAddressDecoder, getAddressEncoder, getBase64Decoder, getBase64Encoder, getProgramDerivedAddress, getU64Encoder, getUtf8Encoder,
  type Address, type GetAccountInfoApi, type GetMultipleAccountsApi, type GetProgramAccountsApi, type Instruction, type Rpc,
} from "@solana/kit";
import { sha256 } from "@noble/hashes/sha2.js";
import { BPF_LOADER_UPGRADEABLE_ADDRESS, fetchPoolAccounts, findProgramDataAddress } from "./accounts.js";
import type { Config, Release } from "./generated/accounts/index.js";
import { getGuardianFreezeInstructionAsync, getGuardianPauseInstructionAsync, getRecordReleaseInstructionAsync } from "./generated/instructions/index.js";
import { findConfigPda } from "./generated/pdas/index.js";
import { SYSVAR_CLOCK_ADDRESS, SYSVAR_RENT_ADDRESS } from "./constants.js";
import { decodePoolConfig } from "./pool.js";
import { VGACHA_PROGRAM_ADDRESS, parseVGachaInstruction } from "./generated/programs/index.js";
import { poolInstructionName } from "./instructions.js";
import { VGachaError } from "./errors.js";
import {
  accountsLockedBy, estimateComputeUnits, estimateInstructionTrace, fitsInOneTransaction, MAX_INSTRUCTION_TRACE, MAX_TRANSACTION_ACCOUNTS, PACK_COMPUTE_BUDGET, SQUADS_VAULT_RESERVE,
  transactionSizeLimitOf, transactionSizeOf, type TransactionVersionChoice,
} from "./send.js";

/** The Squads v4 program. */
export const SQUADS_V4_PROGRAM_ADDRESS = "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf" as Address;
export { BPF_LOADER_UPGRADEABLE_ADDRESS };

const utf8 = getUtf8Encoder();
const addr = getAddressDecoder();
const addrBytes = getAddressEncoder();
const NO_KEY = "11111111111111111111111111111111" as Address;
const accountDiscriminator = (name: string) => sha256(utf8.encode(`account:${name}`) as Uint8Array).slice(0, 8);
const DISC = {
  Multisig: accountDiscriminator("Multisig"), Proposal: accountDiscriminator("Proposal"), VaultTransaction: accountDiscriminator("VaultTransaction"),
  ConfigTransaction: accountDiscriminator("ConfigTransaction"), Batch: accountDiscriminator("Batch"),
};
type SquadsKind = keyof typeof DISC;
const isA = (data: Uint8Array | null, name: SquadsKind) => !!data && data.length >= 8 && DISC[name].every((b, i) => data[i] === b);
function expectKind(data: Uint8Array, name: SquadsKind) {
  if (!isA(data, name)) throw new Error(`not a Squads ${name} account`);
}

/** A minimal sequential Borsh reader over an account's bytes. */
function reader(data: Uint8Array) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let at = 8;
  const r = {
    u8: () => view.getUint8(at++),
    u16: () => { const v = view.getUint16(at, true); at += 2; return v; },
    u32: () => { const v = view.getUint32(at, true); at += 4; return v; },
    u64: () => { const v = view.getBigUint64(at, true); at += 8; return v; },
    i64: () => { const v = view.getBigInt64(at, true); at += 8; return v; },
    key: (): Address => { const k = addr.decode(data.subarray(at, at + 32)); at += 32; return k; },
    bytes: (n: number) => { const b = data.slice(at, at + n); at += n; return b; },
    vec: <T>(item: () => T): T[] => { const n = r.u32(); return Array.from({ length: n }, item); },
  };
  return r;
}

/** A Squads v4 Multisig, with its members, threshold, time lock (seconds), and whether it is autonomous (no config authority). */
export type Multisig = {
  createKey: Address; configAuthority: Address; autonomous: boolean; threshold: number; timeLock: number;
  transactionIndex: bigint; staleTransactionIndex: bigint; rentCollector: Address | null; members: { key: Address; permissions: number }[];
};
/** Decode a Squads Multisig account's bytes (throws when they are not one). */
export function decodeMultisig(data: Uint8Array): Multisig {
  expectKind(data, "Multisig");
  const r = reader(data);
  const createKey = r.key(), configAuthority = r.key();
  const threshold = r.u16(), timeLock = r.u32();
  const transactionIndex = r.u64(), staleTransactionIndex = r.u64();
  const rentCollector = r.u8() ? r.key() : null;
  r.u8(); // bump
  const members = r.vec(() => ({ key: r.key(), permissions: r.u8() }));
  // Without a config authority the multisig is autonomous, meaning its members,
  // threshold and time lock change only by its own vote, behind its time lock.
  return { createKey, configAuthority, autonomous: configAuthority === NO_KEY, threshold, timeLock, transactionIndex, staleTransactionIndex, rentCollector, members };
}

const PROPOSAL_STATUS = ["draft", "active", "rejected", "approved", "executing", "executed", "cancelled"] as const;
/** A Squads Proposal, with its status, the status's time (unix seconds; null while executing) and its votes. */
export type Proposal = {
  multisig: Address; transactionIndex: bigint; status: (typeof PROPOSAL_STATUS)[number] | "unknown"; timestamp: number | null;
  approved: Address[]; rejected: Address[]; cancelled: Address[];
};
/** Decode a Squads Proposal account's bytes (throws when they are not one). */
export function decodeProposal(data: Uint8Array): Proposal {
  expectKind(data, "Proposal");
  const r = reader(data);
  const multisig = r.key(), transactionIndex = r.u64();
  const status = PROPOSAL_STATUS[r.u8()] ?? "unknown";
  const timestamp = status === "executing" ? null : Number(r.i64());
  r.u8(); // bump
  const approved = r.vec(() => r.key());
  const rejected = r.vec(() => r.key());
  const cancelled = r.vec(() => r.key());
  return { multisig, transactionIndex, status, timestamp, approved, rejected, cancelled };
}

/**
 * A Squads VaultTransaction, with the instructions the vault signs if its
 * proposal executes and the address lookup tables its message loads more
 * accounts from. Their contents are not read, so an index past `accountKeys`
 * names an account in one of them.
 */
export type VaultTransaction = {
  multisig: Address; creator: Address; index: bigint; vaultIndex: number; accountKeys: Address[];
  instructions: { programIdIndex: number; accountIndexes: number[]; data: Uint8Array }[];
  addressTableLookups: { accountKey: Address; writableIndexes: number[]; readonlyIndexes: number[] }[];
};
/** Decode a Squads VaultTransaction account's bytes (throws when they are not one). */
export function decodeVaultTransaction(data: Uint8Array): VaultTransaction {
  expectKind(data, "VaultTransaction");
  const r = reader(data);
  const multisig = r.key(), creator = r.key(), index = r.u64();
  r.u8(); // bump
  const vaultIndex = r.u8();
  r.u8(); // vault bump
  r.vec(() => r.u8()); // ephemeral signer bumps
  r.u8(); r.u8(); r.u8(); // signer and writable counts
  const accountKeys = r.vec(() => r.key());
  const instructions = r.vec(() => ({ programIdIndex: r.u8(), accountIndexes: r.vec(() => r.u8()), data: r.bytes(r.u32()) }));
  const addressTableLookups = r.vec(() => ({ accountKey: r.key(), writableIndexes: r.vec(() => r.u8()), readonlyIndexes: r.vec(() => r.u8()) }));
  return { multisig, creator, index, vaultIndex, accountKeys, instructions, addressTableLookups };
}

const CONFIG_ACTIONS = ["add_member", "remove_member", "change_threshold", "set_time_lock", "add_spending_limit", "remove_spending_limit", "set_rent_collector"];
/** One change a Squads ConfigTransaction makes to the multisig itself, as { kind: "config:<action>", ...its values }. */
export type ConfigAction = { kind: string } & Record<string, unknown>;
/** Decode a Squads ConfigTransaction, which changes the multisig itself (members, threshold, time lock, spending limits, rent collector). */
export function decodeConfigTransaction(data: Uint8Array): { multisig: Address; creator: Address; index: bigint; actions: ConfigAction[] } {
  expectKind(data, "ConfigTransaction");
  const r = reader(data);
  const multisig = r.key(), creator = r.key(), index = r.u64();
  r.u8(); // bump
  const actions = r.vec((): ConfigAction => {
    const tag = r.u8();
    const kind = `config:${CONFIG_ACTIONS[tag] ?? "unknown"}`;
    switch (tag) {
      case 0: return { kind, member: r.key(), permissions: r.u8() };
      case 1: return { kind, member: r.key() };
      case 2: return { kind, threshold: r.u16() };
      case 3: return { kind, timeLock: r.u32() };
      case 4: {
        r.key(); const vaultIndex = r.u8(); const mint = r.key(); const amount = r.u64().toString(); r.u8();
        const members = r.vec(() => r.key()); const destinations = r.vec(() => r.key());
        return { kind, vaultIndex, mint, amount, members, destinations };
      }
      case 5: return { kind, spendingLimit: r.key() };
      case 6: return { kind, to: r.u8() ? r.key() : null };
      default: throw new Error(`unknown config action ${tag}`);
    }
  });
  return { multisig, creator, index, actions };
}

const u64 = (n: bigint) => getU64Encoder().encode(n);
/** A multisig's vault (index 0 by default), the account that holds the role and signs what the multisig executes. */
export async function findMultisigVaultPda(multisig: Address, index = 0): Promise<Address> {
  const [pda] = await getProgramDerivedAddress({ programAddress: SQUADS_V4_PROGRAM_ADDRESS, seeds: [utf8.encode("multisig"), addrBytes.encode(multisig), utf8.encode("vault"), Uint8Array.of(index)] });
  return pda;
}
async function transactionPda(multisig: Address, index: bigint) {
  const [pda] = await getProgramDerivedAddress({ programAddress: SQUADS_V4_PROGRAM_ADDRESS, seeds: [utf8.encode("multisig"), addrBytes.encode(multisig), utf8.encode("transaction"), u64(index)] });
  return pda;
}
async function proposalPda(multisig: Address, index: bigint) {
  const [pda] = await getProgramDerivedAddress({ programAddress: SQUADS_V4_PROGRAM_ADDRESS, seeds: [utf8.encode("multisig"), addrBytes.encode(multisig), utf8.encode("transaction"), u64(index), utf8.encode("proposal")] });
  return pda;
}

// ------------------------------------------------------------------ proposing and executing

const instructionDiscriminator = (name: string) => sha256(utf8.encode(`global:${name}`) as Uint8Array).slice(0, 8);
/** The Squads v4 instructions a proposal takes, by their Anchor discriminators. */
export const SQUADS_INSTRUCTION_DISCRIMINATORS = {
  vaultTransactionCreate: instructionDiscriminator("vault_transaction_create"),
  proposalCreate: instructionDiscriminator("proposal_create"),
  proposalApprove: instructionDiscriminator("proposal_approve"),
  vaultTransactionExecute: instructionDiscriminator("vault_transaction_execute"),
};
const SQUADS_IX = SQUADS_INSTRUCTION_DISCRIMINATORS;
const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
const concat = (...parts: ArrayLike<number>[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};
const u32le = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };
const u16le = (n: number) => { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, n, true); return b; };
const isSignerRole = (r: AccountRole) => r === AccountRole.READONLY_SIGNER || r === AccountRole.WRITABLE_SIGNER;
const isWritableRole = (r: AccountRole) => r === AccountRole.WRITABLE || r === AccountRole.WRITABLE_SIGNER;

/**
 * `instructions` as the message a Squads vault transaction stores, compiled
 * as Squads' SDK compiles it: the payer first, then each instruction's
 * program and accounts in order, grouped as signers that write, signers that
 * read, the rest that write and the rest that read, with no lookup tables.
 * The vault pays and is the only signer they may name, because it signs when
 * the multisig executes.
 */
function vaultMessage(vault: Address, instructions: readonly Instruction[]) {
  const keys = new Map<Address, { signer: boolean; writable: boolean }>([[vault, { signer: true, writable: true }]]);
  const meta = (a: Address) => {
    let m = keys.get(a);
    if (!m) { m = { signer: false, writable: false }; keys.set(a, m); }
    return m;
  };
  for (const ix of instructions) {
    meta(ix.programAddress);
    for (const a of ix.accounts ?? []) {
      const m = meta(a.address);
      if (isSignerRole(a.role)) m.signer = true;
      if (isWritableRole(a.role)) m.writable = true;
    }
  }
  const all = [...keys.entries()];
  const stray = all.find(([k, m]) => m.signer && k !== vault);
  if (stray) throw new Error(`only the vault signs a vault transaction built here, not ${stray[0]}`);
  const group = (signer: boolean, writable: boolean) => all.filter(([, m]) => m.signer === signer && m.writable === writable).map(([k]) => k);
  const writableSigners = group(true, true), readonlySigners = group(true, false), writableOthers = group(false, true);
  const accountKeys = [...writableSigners, ...readonlySigners, ...writableOthers, ...group(false, false)];
  const numSigners = writableSigners.length + readonlySigners.length;
  const index = (a: Address) => accountKeys.indexOf(a);
  const bytes = concat(
    [numSigners, writableSigners.length, writableOthers.length],
    [accountKeys.length], ...accountKeys.map((k) => addrBytes.encode(k)),
    [instructions.length],
    ...instructions.flatMap((ix) => {
      const accounts = (ix.accounts ?? []).map((a) => index(a.address));
      const data = ix.data ?? new Uint8Array();
      return [[index(ix.programAddress)], [accounts.length], accounts, u16le(data.length), data];
    }),
    [0], // no address table lookups
  );
  // What the execute instruction passes on, in the message's order. The vault is never a signer there: it is a PDA.
  const writableAt = (i: number) => (i < numSigners ? i < writableSigners.length : i - numSigners < writableOthers.length);
  const executeAccounts = accountKeys.map((address, i) => ({ address, role: writableAt(i) ? AccountRole.WRITABLE : AccountRole.READONLY }));
  return { bytes, executeAccounts };
}

/**
 * The instructions that make `instructions` a proposal of `multisig` (vault
 * index 0) at `transactionIndex` (the multisig's transaction index plus
 * one), all signed by `member`, who also pays both accounts' rent. They
 * create the vault transaction and the proposal, then add the member's
 * approval. With `execute` they also run it in the same transaction, which
 * works only where one approval meets the threshold and there is no time
 * lock (a guardian multisig: 1 of 2, no lock). Elsewhere leave `execute`
 * off and the proposal waits for the other members.
 *
 * Throws TOO_LARGE when they do not fit one transaction of `version` (0 by
 * default, 1,232 bytes) paid by `member`, or when what the vault runs would
 * not fit the transaction that executes it. Split `instructions` over
 * several proposals then (a many-builder does it, given
 * SQUADS_VAULT_RESERVE).
 */
export async function getVaultProposalInstructions(args: {
  multisig: Address; member: Address; transactionIndex: bigint; instructions: readonly Instruction[]; execute?: boolean;
  /** The version the proposal is sent at (0 by default). */
  version?: TransactionVersionChoice;
  /** The program the pool's instructions are for, to count what they take (default the VGacha program). */
  programAddress?: Address;
}): Promise<{ instructions: Instruction[]; vault: Address; transaction: Address; proposal: Address }> {
  const { multisig, member, transactionIndex, execute = false, version = 0, programAddress } = args;
  const vault = await findMultisigVaultPda(multisig, 0);
  const transaction = await transactionPda(multisig, transactionIndex);
  const proposal = await proposalPda(multisig, transactionIndex);
  const message = vaultMessage(vault, args.instructions);
  const create: Instruction = {
    programAddress: SQUADS_V4_PROGRAM_ADDRESS,
    accounts: [
      { address: multisig, role: AccountRole.WRITABLE }, { address: transaction, role: AccountRole.WRITABLE },
      { address: member, role: AccountRole.READONLY_SIGNER }, { address: member, role: AccountRole.WRITABLE_SIGNER },
      { address: SYSTEM_PROGRAM, role: AccountRole.READONLY },
    ],
    // Vault index 0, no ephemeral signers, the message, no memo.
    data: concat(SQUADS_IX.vaultTransactionCreate, [0, 0], u32le(message.bytes.length), message.bytes, [0]),
  };
  const propose: Instruction = {
    programAddress: SQUADS_V4_PROGRAM_ADDRESS,
    accounts: [
      { address: multisig, role: AccountRole.READONLY }, { address: proposal, role: AccountRole.WRITABLE },
      { address: member, role: AccountRole.READONLY_SIGNER }, { address: member, role: AccountRole.WRITABLE_SIGNER },
      { address: SYSTEM_PROGRAM, role: AccountRole.READONLY },
    ],
    // Not a draft: open for votes at once.
    data: concat(SQUADS_IX.proposalCreate, u64(transactionIndex), [0]),
  };
  const approve: Instruction = {
    programAddress: SQUADS_V4_PROGRAM_ADDRESS,
    accounts: [{ address: multisig, role: AccountRole.READONLY }, { address: member, role: AccountRole.WRITABLE_SIGNER }, { address: proposal, role: AccountRole.WRITABLE }],
    data: concat(SQUADS_IX.proposalApprove, [0]),
  };
  const out = [create, propose, approve];
  if (execute) {
    out.push({
      programAddress: SQUADS_V4_PROGRAM_ADDRESS,
      accounts: [
        { address: multisig, role: AccountRole.READONLY }, { address: proposal, role: AccountRole.WRITABLE },
        { address: transaction, role: AccountRole.READONLY }, { address: member, role: AccountRole.READONLY_SIGNER },
        ...message.executeAccounts,
      ],
      data: SQUADS_IX.vaultTransactionExecute,
    });
  }
  const payer = createNoopSigner(member);
  const fits = fitsInOneTransaction(out, payer, { version, programAddress });
  // What the execute runs. It names the vault's accounts and carries none of their instructions' bytes, so its size is never the larger.
  const runs = accountsLockedBy(args.instructions, vault) <= MAX_TRANSACTION_ACCOUNTS - SQUADS_VAULT_RESERVE.accounts
    && estimateComputeUnits(args.instructions, programAddress) <= PACK_COMPUTE_BUDGET - SQUADS_VAULT_RESERVE.computeUnits
    && estimateInstructionTrace(args.instructions, programAddress) <= MAX_INSTRUCTION_TRACE - SQUADS_VAULT_RESERVE.trace - 3; // and its three Compute Budget instructions
  if (!fits || !runs) {
    const size = transactionSizeOf(out, payer, { version }), limit = transactionSizeLimitOf(version), accounts = accountsLockedBy(out, member);
    throw new VGachaError(
      "TOO_LARGE",
      fits
        ? "what the vault runs does not fit the transaction that executes it (its accounts, compute or calls), so split its instructions over several proposals"
        : `the proposal takes ${size ?? "over"} of ${limit} bytes and ${accounts} of ${MAX_TRANSACTION_ACCOUNTS} accounts at version ${version}, so split its instructions over several proposals`,
      { context: { instructions: out, size, limit, accounts } },
    );
  }
  return { instructions: out, vault, transaction, proposal };
}

/** Squads v4 member permissions: propose (initiate), vote and execute. */
const PERMISSIONS_ALL = 1 | 2 | 4;

/** What the guardian can do: pause the pool, or freeze it (up to 10 days). */
export type GuardianAction = "pause" | "freeze";

/**
 * Pause the pool, or freeze it, through the guardian multisig, in one
 * transaction `member` signs: the proposal, its approval and its execution.
 * It checks first that the multisig's vault is the guardian the pool names,
 * that one approval executes at once (threshold 1, no time lock) and that
 * `member` may propose, vote and execute; it throws otherwise. The member
 * pays the fee and the rent of the proposal's two accounts (a few
 * thousandths of a SOL).
 */
export async function getGuardianActionInstructions(args: {
  rpc: Rpc<GetAccountInfoApi>; multisig: Address; member: Address; action: GuardianAction; programAddress?: Address;
}): Promise<{ instructions: Instruction[]; transactionIndex: bigint; vault: Address }> {
  const { rpc, multisig, member, action, programAddress = VGACHA_PROGRAM_ADDRESS } = args;
  const read = async (a: Address) => {
    const { value } = await rpc.getAccountInfo(a, { encoding: "base64", commitment: "confirmed" }).send();
    return value ? new Uint8Array(getBase64Encoder().encode((value.data as unknown as [string, string])[0])) : null;
  };
  const [msData, configData] = await Promise.all([read(multisig), findConfigPda({ programAddress }).then(([pda]) => read(pda))]);
  if (!msData) throw new Error(`no multisig at ${multisig}`);
  if (!configData) throw new Error("the pool is not initialized");
  const ms = decodeMultisig(msData);
  const vault = await findMultisigVaultPda(multisig, 0);
  const guardian = decodePoolConfig(configData).guardian;
  if (guardian !== vault) throw new Error(`this multisig's vault (${vault}) is not the pool's guardian (${guardian === NO_KEY ? "none set" : guardian})`);
  if (ms.threshold !== 1 || ms.timeLock !== 0) throw new Error(`the guardian multisig needs ${ms.threshold} approvals and waits ${ms.timeLock} s, so it cannot act in one transaction`);
  const me = ms.members.find((m) => m.key === member);
  if (!me) throw new Error(`${member} is not a member of the guardian multisig`);
  if ((me.permissions & PERMISSIONS_ALL) !== PERMISSIONS_ALL) throw new Error(`${member} may not propose, approve and execute in the guardian multisig`);
  const signer = createNoopSigner(vault);
  const inner = action === "pause"
    ? await getGuardianPauseInstructionAsync({ guardian: signer }, { programAddress })
    : await getGuardianFreezeInstructionAsync({ guardian: signer }, { programAddress });
  const plainInner: Instruction = { ...inner, accounts: inner.accounts.map((a) => ({ address: a.address, role: a.role })) };
  const transactionIndex = ms.transactionIndex + 1n;
  const { instructions } = await getVaultProposalInstructions({ multisig, member, transactionIndex, instructions: [plainInner], execute: true, programAddress });
  return { instructions, transactionIndex, vault };
}

// ------------------------------------------------------------------ releases

const hex = (b: Uint8Array | ArrayLike<number>) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const fromHex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (x) => Number.parseInt(x, 16));
/** Size of a loader buffer's header: its state tag (u32) and authority (Option<Pubkey>). */
const BUFFER_HEADER = 37;
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes.subarray(0, bytes.indexOf(0) < 0 ? bytes.length : bytes.indexOf(0)));

/**
 * The hex hash of a program binary as solana-verify computes it (SHA-256
 * with trailing zero bytes dropped), the hash a release records. Takes a .so
 * file's bytes, or a buffer account's data with `header: true` (skips its
 * 37-byte header).
 */
export function binaryHash(bytes: Uint8Array, { header = false } = {}): string {
  let end = bytes.length;
  const start = header ? BUFFER_HEADER : 0;
  while (end > start && bytes[end - 1] === 0) end--;
  return hex(sha256(bytes.subarray(start, end)));
}

/** A release in readable form, with its version text, hex commit and hash. */
export type ReleaseView = { index: number | null; version: string; commit: string; binaryHash: string; buffer: Address | null; notes: string; recordedAt: number | null };

/** A Release account (or record_release arguments) in readable form. */
export function releaseView(r: Pick<Release, "version" | "commit" | "binaryHash" | "notes"> & { index?: number; buffer?: Address; recordedAt?: bigint }): ReleaseView {
  return {
    index: r.index ?? null, version: text(Uint8Array.from(r.version)), commit: hex(Uint8Array.from(r.commit)), binaryHash: hex(Uint8Array.from(r.binaryHash)),
    buffer: r.buffer ?? null, notes: r.notes, recordedAt: r.recordedAt != null ? Number(r.recordedAt) : null,
  };
}

/** Every release the program recorded, oldest first. */
export async function fetchReleases(rpc: Rpc<GetProgramAccountsApi>, { programAddress = VGACHA_PROGRAM_ADDRESS }: { programAddress?: Address } = {}): Promise<(ReleaseView & { address: Address })[]> {
  const { accounts } = await fetchPoolAccounts(rpc, "Release", [], { programAddress });
  return accounts.map((a) => ({ ...releaseView(a.data as never), address: a.address })).sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
}

/** A release record's address: PDA ["release", index (u32, little-endian)]. */
export async function findReleasePda(index: number, { programAddress = VGACHA_PROGRAM_ADDRESS }: { programAddress?: Address } = {}): Promise<Address> {
  const le = new Uint8Array(4);
  new DataView(le.buffer).setUint32(0, index, true);
  const [pda] = await getProgramDerivedAddress({ programAddress, seeds: [utf8.encode("release"), le] });
  return pda;
}

/** The program's upgrade authority, or null when the program is immutable (or not found). */
export async function fetchUpgradeAuthority(rpc: Rpc<GetAccountInfoApi>, { programAddress = VGACHA_PROGRAM_ADDRESS }: { programAddress?: Address } = {}): Promise<Address | null> {
  const { value } = await rpc.getAccountInfo(await findProgramDataAddress(programAddress), { encoding: "base64", commitment: "confirmed", dataSlice: { offset: 0, length: 45 } }).send();
  if (!value) return null;
  // ProgramData: tag u32 (3), slot u64, Option<Pubkey>.
  const d = new Uint8Array(getBase64Encoder().encode(value.data[0]));
  return d.length >= 45 && d[12] === 1 ? addr.decode(d.subarray(13, 45)) : null;
}

/** OtterSec's verification API: public records of which source a program was verified against. */
export const VERIFY_API_URL = "https://verify.osec.io";

/** A program's source verification, from the record its upgrade authority uploaded. */
export type Verification = {
  /** Verified, and the hash of the code on chain is the hash of the code built from the source. */
  verified: boolean;
  /** The repository the record names, without the commit OtterSec appends to it (`/tree/<commit>`), or null. */
  repo: string | null;
  /** The commit (hex, 7 to 40 digits) the record names, or null. */
  commit: string | null;
  /** The hash of the code on chain the API computed, or null. */
  onChainHash: string | null;
  /** When the API last verified it, as it reports it, or null. */
  checkedAt: string | null;
  /** Who uploaded the record, which is the authority asked for. */
  signer: string;
};

/**
 * The deployed program's source verification (OtterSec's API,
 * VERIFY_API_URL), from the record uploaded by its upgrade `authority`
 * (fetchUpgradeAuthority). Records by anyone else are ignored, since anyone
 * can upload one naming any repository. Null without an authority, without
 * such a record, or when the API cannot be read within `timeoutMs` (default
 * 4,000). `fetch` defaults to the global one.
 */
export async function fetchVerification(
  authority: Address | null | undefined,
  { programAddress = VGACHA_PROGRAM_ADDRESS, fetch: fetchImpl = globalThis.fetch, timeoutMs = 4_000 }: { programAddress?: Address; fetch?: typeof globalThis.fetch; timeoutMs?: number } = {},
): Promise<Verification | null> {
  if (!authority) return null;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${VERIFY_API_URL}/status-all/${programAddress}`, { signal: ctl.signal });
    if (!res.ok) return null;
    const all: unknown = await res.json();
    type Row = { signer?: unknown; is_verified?: unknown; on_chain_hash?: unknown; executable_hash?: unknown; repo_url?: unknown; commit?: unknown; last_verified_at?: unknown };
    const own = (Array.isArray(all) ? (all as (Row | null)[]) : []).find((r) => r?.signer === authority);
    if (!own) return null;
    return {
      verified: !!own.is_verified && own.on_chain_hash === own.executable_hash,
      repo: typeof own.repo_url === "string" ? own.repo_url.replace(/\/tree\/[0-9a-f]{7,40}\/?$/i, "").replace(/\/+$/, "") : null,
      commit: typeof own.commit === "string" && /^[0-9a-f]{7,40}$/.test(own.commit) ? own.commit : null,
      onChainHash: typeof own.on_chain_hash === "string" ? own.on_chain_hash : null,
      checkedAt: typeof own.last_verified_at === "string" ? own.last_verified_at : null,
      signer: authority,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Bytes the program's data account must grow by to hold the code in
 * `buffer` (0 if it fits). An upgrade into a too-small account fails, and in
 * a time-locked proposal that failure would show only once the lock expires,
 * so grow it first with getExtendProgramInstruction.
 */
export async function extensionNeeded(rpc: Rpc<GetMultipleAccountsApi>, buffer: Address, { programAddress = VGACHA_PROGRAM_ADDRESS }: { programAddress?: Address } = {}): Promise<number> {
  const programData = await findProgramDataAddress(programAddress);
  const { value: [pd, buf] } = await rpc.getMultipleAccounts([programData, buffer], { encoding: "base64", commitment: "confirmed", dataSlice: { offset: 0, length: 0 } }).send();
  if (!pd || !buf) throw new Error("the program's data or the buffer is missing");
  const need = (Number(buf.space) - BUFFER_HEADER) - (Number(pd.space) - 45);
  return Math.max(need, 0);
}

/** The least ExtendProgram grows by, in bytes (SIMD-0431). */
export const MIN_EXTEND_BYTES = 10_240;

/**
 * The loader's ExtendProgram, which grows the program's data account by
 * `bytes` (at least MIN_EXTEND_BYTES), with `payer` paying the rent. It needs no
 * upgrade-authority signature and cannot be invoked through CPI, so it is
 * sent directly, not through the multisig, before the upgrade executes.
 */
export async function getExtendProgramInstruction({ programAddress = VGACHA_PROGRAM_ADDRESS, payer, bytes }: { programAddress?: Address; payer: Address; bytes: number }): Promise<Instruction> {
  const data = new Uint8Array(8);
  const v = new DataView(data.buffer);
  v.setUint32(0, 6, true);
  v.setUint32(4, Math.max(bytes, MIN_EXTEND_BYTES), true);
  return {
    programAddress: BPF_LOADER_UPGRADEABLE_ADDRESS, data,
    accounts: [
      { address: await findProgramDataAddress(programAddress), role: AccountRole.WRITABLE }, { address: programAddress, role: AccountRole.WRITABLE },
      { address: NO_KEY, role: AccountRole.READONLY }, { address: payer, role: AccountRole.WRITABLE_SIGNER },
    ],
  };
}

/**
 * The instructions of an upgrade proposal, which are record_release (version,
 * commit, notes and binary hash, which the program checks against the
 * buffer) followed by the loader's Upgrade. Put both in one vault transaction of the code
 * multisig, so they execute together after its time lock and the release
 * notes are public the whole time. `authority` is the vault (it signs when
 * the multisig executes), and `releaseIndex` the pool's current release
 * count.
 */
export async function getUpgradeProposalInstructions(args: {
  programAddress?: Address; authority: Address; buffer: Address; spill: Address; releaseIndex: number;
  version: string; commit: string; binaryHash: string; notes: string;
}): Promise<{ instructions: Instruction[]; release: Address }> {
  const { programAddress = VGACHA_PROGRAM_ADDRESS, authority, buffer, spill, releaseIndex, commit, binaryHash: hash, notes } = args;
  const vb = utf8.encode(args.version);
  if (!vb.length || vb.length > 16) throw new Error("version: 1 to 16 bytes");
  const version = new Uint8Array(16);
  version.set(vb);
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error("commit: a 40-character git SHA-1");
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("binary hash: 64 hex characters");
  if (!notes || utf8.encode(notes).length > 280) throw new Error("notes: 1 to 280 bytes");
  const release = await findReleasePda(releaseIndex, { programAddress });
  const programData = await findProgramDataAddress(programAddress);
  const record = await getRecordReleaseInstructionAsync({
    authority: createNoopSigner(authority), release, program: programAddress, programData, buffer,
    version, commit: fromHex(commit), binaryHash: fromHex(hash), notes,
  }, { programAddress });
  const upgrade: Instruction = {
    programAddress: BPF_LOADER_UPGRADEABLE_ADDRESS, data: Uint8Array.of(3, 0, 0, 0),
    accounts: [
      { address: programData, role: AccountRole.WRITABLE }, { address: programAddress, role: AccountRole.WRITABLE }, { address: buffer, role: AccountRole.WRITABLE },
      { address: spill, role: AccountRole.WRITABLE }, { address: SYSVAR_RENT_ADDRESS, role: AccountRole.READONLY }, { address: SYSVAR_CLOCK_ADDRESS, role: AccountRole.READONLY },
      { address: authority, role: AccountRole.READONLY_SIGNER },
    ],
  };
  // The vault signs when the multisig executes, so no signer object goes with the proposal.
  const plainRecord: Instruction = { ...record, accounts: record.accounts.map((a) => ({ address: a.address, role: a.role })) };
  return { instructions: [plainRecord, upgrade], release };
}

// ------------------------------------------------------------------ pending changes

/** Decoded values made JSON-safe: bigints as strings, bytes in hex (addresses are strings already). */
function plain(v: unknown): unknown {
  if (typeof v === "bigint") return v.toString();
  if (v instanceof Uint8Array) return hex(v);
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  return v;
}

/** One instruction of a vault transaction, classified: { kind, ... }. */
export type ChangeAction = { kind: string; [field: string]: unknown };

function describe(ix: VaultTransaction["instructions"][number], keys: Address[], programAddress: Address): ChangeAction {
  // An account is loaded from a lookup table (an index past the static keys), so what the instruction does
  // cannot be read without the table's contents, and could be anything (an upgrade, a close).
  if (ix.programIdIndex >= keys.length || ix.accountIndexes.some((i) => i >= keys.length)) {
    return { kind: "opaque", program: keys[ix.programIdIndex] ?? null, reason: "it names accounts loaded from an address lookup table" };
  }
  const program = keys[ix.programIdIndex];
  const key = (i: number) => keys[ix.accountIndexes[i]!] ?? null;
  if (program === BPF_LOADER_UPGRADEABLE_ADDRESS) {
    const op = ix.data.length >= 4 ? new DataView(ix.data.buffer, ix.data.byteOffset).getUint32(0, true) : -1;
    // Close: [account, recipient, authority, program?]. The loader closes a program's data, which ends the program,
    // only when the program is named: without it, only a buffer can be closed.
    if (op === 5) return key(3) ? { kind: "close", account: key(0), recipient: key(1), program: key(3) } : { kind: "close_buffer", account: key(0), recipient: key(1) };
    // Upgrade: [programdata, program, buffer, spill, rent, clock, authority].
    if (op === 3 && key(1) === programAddress) return { kind: "upgrade", buffer: key(2) };
    // SetAuthority: [account, current, new?].
    if (op === 4 || op === 7) return { kind: "upgrade_authority", account: key(0), to: key(2) };
    // ExtendProgram(Checked): [programdata, program, ...].
    if ((op === 6 || op === 9) && key(1) === programAddress) return { kind: "extend" };
    return { kind: "loader" };
  }
  if (program === programAddress) {
    const kind = poolInstructionName(ix.data) ?? "pool";
    let parsed: { data?: Record<string, unknown>; accounts?: Record<string, { address: Address } | undefined> };
    try {
      parsed = parseVGachaInstruction({
        programAddress, data: ix.data, accounts: ix.accountIndexes.map((i) => ({ address: keys[i] ?? NO_KEY, role: AccountRole.READONLY })),
      } as never) as typeof parsed;
    } catch {
      return { kind, opaqueArgs: true };
    }
    const { discriminator: _, ...args } = parsed.data ?? {};
    if (kind === "record_release") return { kind, release: { ...releaseView(args as never), buffer: parsed.accounts?.buffer?.address ?? null } };
    // Its arguments (new admin, VRF key, keeper, parameters), so the change can be shown before it runs.
    return { kind, args: plain(args) };
  }
  return { kind: "other", program: program ?? null };
}

/**
 * A one-line description of what a pending pool instruction would change,
 * or null when it is not user-relevant. For set_params, only fields that
 * differ from `current` (the decoded Config) are listed.
 */
export function describeChange(action: ChangeAction | null | undefined, current: Partial<Config> | null = null): string | null {
  const a = (action?.args ?? {}) as Record<string, unknown>;
  switch (action?.kind) {
    case "propose_admin": return `hands the pool's admin role to ${a.newAdmin ?? a.admin ?? "another account"}`;
    case "set_vrf_key": return "replaces the key that proves every draw";
    case "set_guardian": return `names ${a.guardian ?? "another"} as the guardian (who can pause the pool, or freeze it for up to 10 days)`;
    case "lift_freeze": return "ends the guardian's freeze before its time, so withdrawals and claims open again at once";
    case "close": return `closes ${String(action.account ?? "an account")} through the program loader (program ${String(action.program)}), and a program whose data is closed can no longer run`;
    case "opaque": return "does something that cannot be read from the proposal (accounts from an address lookup table), so review it by hand";
    case "set_keeper": return `names ${a.keeper ?? "another"} as the keeper, its share of the fees ${a.shareBps ?? "?"} bps, its allowance up to ${a.allowanceMax ?? "?"} base units`;
    case "set_params": {
      const p = (a.params ?? {}) as Record<string, unknown>;
      const was = (k: string) => { const v = (current as Record<string, unknown> | null)?.[k]; return v == null ? null : String(v); };
      const NAMES: Record<string, string> = {
        premiumBps: "depositors' premium (bps)", protocolFeeBps: "protocol fee (bps)", treasury: "treasury", priceAuthority: "price authority",
        minValue: "least value", maxValue: "greatest value", fulfillTimeoutSecs: "draw timeout (s)", minFreeCollectibles: "least collectibles to pull", minEntryValue: "least entry value",
      };
      const bits = Object.entries(NAMES).filter(([k]) => p[k] != null && String(p[k]) !== was(k)).map(([k, name]) => `${name} ${was(k) ?? "?"} to ${String(p[k])}`);
      if (p.paused != null && (current == null || Boolean(current.paused) !== Boolean(p.paused))) bits.push(p.paused ? "pauses the pool" : "unpauses the pool");
      return bits.length ? `changes the pool's parameters: ${bits.join(", ")}` : "sets the pool's parameters as they are now";
    }
    default: return null;
  }
}

/** A proposal not yet executed, with what it does and when it can execute. */
export type PendingChange = {
  index: string; status: Proposal["status"]; approvals: number; threshold: number; approvedAt: number | null;
  /** Executable once the time lock has passed since approval (unix seconds). */
  executableAt: number | null;
  actions: ChangeAction[];
  release: ReleaseView | null;
  /**
   * An upgrade without a matching record_release (same buffer), a program
   * closed, or an instruction that cannot be read (opaque). Any of these may
   * change the program without a release on record.
   */
  undocumented: boolean;
  /** Contents not decoded (a batch, an unknown account, an instruction naming accounts from a lookup table), to review by hand. */
  opaque: boolean;
  stale: boolean;
};

/**
 * Every proposal of `multisig` not yet executed (active ones are collecting
 * approvals, and approved ones are in or past their time lock), with what it
 * does and when it can execute. Covers vault transactions (instructions decoded), config
 * transactions (multisig changes) and batches, and anything not decoded is
 * kept and flagged `opaque`. Approved proposals at or below the stale index
 * are kept because they can still execute, while active ones there are
 * dropped because they can never be approved. If the RPC refuses the scan, the proposals are
 * read by index instead, the latest `recent` of them (1,000 by default, 100 to a call), and
 * `partial` is true only when the multisig has older ones left unread.
 */
export async function fetchPendingChanges(args: {
  rpc: Rpc<GetAccountInfoApi & GetMultipleAccountsApi & GetProgramAccountsApi>; multisig: Address; programAddress?: Address; recent?: number;
}): Promise<{ multisig: Multisig | null; pending: PendingChange[]; partial: boolean }> {
  const { rpc, multisig, programAddress = VGACHA_PROGRAM_ADDRESS, recent = 1000 } = args;
  const bytesOf = (a: { data: [string, string] } | null) => (a ? new Uint8Array(getBase64Encoder().encode(a.data[0])) : null);
  const { value: msInfo } = await rpc.getAccountInfo(multisig, { encoding: "base64", commitment: "confirmed" }).send();
  if (!msInfo) return { multisig: null, pending: [], partial: false };
  const ms = decodeMultisig(bytesOf(msInfo as never)!);
  let found: Proposal[];
  let partial = false;
  try {
    const all = await rpc.getProgramAccounts(SQUADS_V4_PROGRAM_ADDRESS, {
      encoding: "base64", commitment: "confirmed",
      filters: [
        { memcmp: { offset: 0n, bytes: getBase64Decoder().decode(DISC.Proposal) as never, encoding: "base64" } },
        { memcmp: { offset: 8n, bytes: getBase64Decoder().decode(addrBytes.encode(multisig)) as never, encoding: "base64" } },
      ],
    }).send();
    found = all.map((a) => decodeProposal(bytesOf(a.account as never)!));
  } catch {
    const last = ms.transactionIndex;
    const first = last - BigInt(Math.min(recent, Number(last))) + 1n;
    // Indexes start at 1: from there every proposal is read, and none is missed.
    partial = first > 1n;
    const indexes: bigint[] = [];
    for (let i = first; i <= last; i++) indexes.push(i);
    const keys = await Promise.all(indexes.map((i) => proposalPda(multisig, i)));
    // getMultipleAccounts takes 100 accounts a call.
    const chunks: Address[][] = [];
    for (let i = 0; i < keys.length; i += 100) chunks.push(keys.slice(i, i + 100));
    const read = await Promise.all(chunks.map((c) => rpc.getMultipleAccounts(c, { encoding: "base64", commitment: "confirmed" }).send()));
    found = read.flatMap(({ value }) => value).flatMap((a) => { try { return a ? [decodeProposal(bytesOf(a as never)!)] : []; } catch { return []; } });
  }
  const open = found
    .filter((p) => p.multisig === multisig)
    .filter((p) => p.status === "approved" || (p.status === "active" && p.transactionIndex > ms.staleTransactionIndex))
    .sort((a, b) => (a.transactionIndex < b.transactionIndex ? -1 : 1));
  if (!open.length) return { multisig: ms, pending: [], partial };
  const txKeys = await Promise.all(open.map((p) => transactionPda(multisig, p.transactionIndex)));
  const { value: transactions } = await rpc.getMultipleAccounts(txKeys, { encoding: "base64", commitment: "confirmed" }).send();
  const pending = open.map((p, k): PendingChange => {
    const data = bytesOf((transactions[k] ?? null) as never);
    let actions: ChangeAction[];
    let opaque = false;
    try {
      if (isA(data, "VaultTransaction")) {
        const t = decodeVaultTransaction(data!);
        actions = t.instructions.map((ix) => describe(ix, t.accountKeys, programAddress));
        if (actions.some((a) => a.kind === "opaque")) opaque = true;
      } else if (isA(data, "ConfigTransaction")) {
        actions = decodeConfigTransaction(data!).actions;
      } else if (isA(data, "Batch")) {
        actions = [{ kind: "batch" }]; opaque = true;
      } else {
        actions = [{ kind: "unknown" }]; opaque = true;
      }
    } catch {
      actions = [{ kind: "unknown" }]; opaque = true;
    }
    const upgrade = actions.find((a) => a.kind === "upgrade");
    const release = (actions.find((a) => a.kind === "record_release")?.release as ReleaseView | undefined) ?? null;
    return {
      index: p.transactionIndex.toString(), status: p.status, approvals: p.approved.length, threshold: ms.threshold,
      approvedAt: p.status === "approved" ? p.timestamp : null,
      executableAt: p.status === "approved" && p.timestamp != null ? p.timestamp + ms.timeLock : null,
      actions, release,
      undocumented: (!!upgrade && (!release || release.buffer !== upgrade.buffer)) || actions.some((a) => a.kind === "close" || a.kind === "opaque"),
      opaque, stale: p.transactionIndex <= ms.staleTransactionIndex,
    };
  });
  return { multisig: ms, pending, partial };
}
