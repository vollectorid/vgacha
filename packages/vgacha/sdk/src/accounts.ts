/**
 * Reading the program's accounts. Each kind is decoded with its discriminator
 * checked and an older, shorter layout padded as the program reads it. This
 * module also scans program accounts through an injectable reader (an RPC's
 * paged extension, where it has one), gives the byte offsets the scans
 * filter on, and finds the accounts an upgrade left short, to grow.
 */
import {
  getAddressEncoder, getBase64Decoder, getBase64Encoder, getProgramDerivedAddress,
  type Address, type Commitment, type GetAccountInfoApi, type GetProgramAccountsApi, type ReadonlyUint8Array, type Rpc,
} from "@solana/kit";
import { VGachaError } from "./errors.js";
import {
  ALLOWED_COLLECTION_DISCRIMINATOR, CONFIG_DISCRIMINATOR, OWED_DISCRIMINATOR, POSITION_DISCRIMINATOR, PULL_REQUEST_DISCRIMINATOR, RELEASE_DISCRIMINATOR,
  PLAYER_STATE_DISCRIMINATOR, getAllowedCollectionDecoder, getAllowedCollectionSize, getConfigSize, getOwedDecoder, getPositionDecoder, getPositionSize,
  getPullRequestSize, getReleaseDecoder, getPlayerStateDecoder, getPlayerStateSize,
  type AllowedCollection, type Config, type Owed, type Position, type PullRequest, type Release, type PlayerState,
} from "./generated/accounts/index.js";
import { VGACHA_PROGRAM_ADDRESS } from "./generated/programs/index.js";
import { decodePoolConfig } from "./pool.js";
import { decodePullRequestData } from "./pull-request.js";

// ------------------------------------------------------------------ decoding

const hasDiscriminator = (data: Uint8Array, disc: ReadonlyUint8Array) => data.length >= 8 && disc.every((b, i) => data[i] === b);


/** Bytes padded with zeros to `size` (an account an upgrade lengthened and grow_account has not grown yet). */
function padded(data: Uint8Array, size: number): Uint8Array {
  if (data.length >= size) return data;
  const full = new Uint8Array(size);
  full.set(data);
  return full;
}

/** Decode a Position's bytes, a shorter (older) layout padded with zeros, as the program reads it. */
export function decodePositionData(data: Uint8Array): Position {
  return getPositionDecoder().decode(padded(data, getPositionSize()));
}
/** Decode a PlayerState's bytes, a shorter (older) layout padded with zeros. */
export function decodePlayerStateData(data: Uint8Array): PlayerState {
  return getPlayerStateDecoder().decode(padded(data, getPlayerStateSize()));
}
/** Decode an AllowedCollection's bytes, a shorter (older) layout padded with zeros. */
export function decodeAllowedCollectionData(data: Uint8Array): AllowedCollection {
  return getAllowedCollectionDecoder().decode(padded(data, getAllowedCollectionSize()));
}

/** The program's Borsh account kinds, as the IDL names them. */
export type PoolAccountKind = "Config" | "Position" | "PullRequest" | "AllowedCollection" | "Release" | "PlayerState" | "Owed";
type Decoded = { Config: Config; Position: Position; PullRequest: PullRequest; AllowedCollection: AllowedCollection; Release: Release; PlayerState: PlayerState; Owed: Owed };

const KINDS: { [K in PoolAccountKind]: { discriminator: ReadonlyUint8Array; decode: (d: Uint8Array) => Decoded[K]; size: (() => number) | null } } = {
  Config: { discriminator: CONFIG_DISCRIMINATOR, decode: decodePoolConfig, size: getConfigSize },
  Position: { discriminator: POSITION_DISCRIMINATOR, decode: decodePositionData, size: getPositionSize },
  PullRequest: { discriminator: PULL_REQUEST_DISCRIMINATOR, decode: decodePullRequestData, size: getPullRequestSize },
  AllowedCollection: { discriminator: ALLOWED_COLLECTION_DISCRIMINATOR, decode: decodeAllowedCollectionData, size: getAllowedCollectionSize },
  PlayerState: { discriminator: PLAYER_STATE_DISCRIMINATOR, decode: decodePlayerStateData, size: getPlayerStateSize },
  // Release has a variable-length note (no fixed size); Owed never grew.
  Release: { discriminator: RELEASE_DISCRIMINATOR, decode: (d) => getReleaseDecoder().decode(d), size: null },
  Owed: { discriminator: OWED_DISCRIMINATOR, decode: (d) => getOwedDecoder().decode(d), size: null },
};

/**
 * The account kinds an upgrade may lengthen (findShortAccounts checks them,
 * and decodePoolAccount pads them). Release is not one, because its notes
 * are a variable-length string.
 */
export const GROWABLE_ACCOUNTS = ["Config", "Position", "AllowedCollection", "PlayerState", "PullRequest"] as const satisfies readonly PoolAccountKind[];

/** A kind's 8-byte discriminator (the first bytes of each of its accounts). */
export const discriminatorOf = (kind: PoolAccountKind): ReadonlyUint8Array => KINDS[kind].discriminator;

/** The size, in bytes, of a growable kind's account in this layout (GROWABLE_ACCOUNTS). A smaller one was created before an upgrade appended fields. */
export const growableSizeOf = (kind: (typeof GROWABLE_ACCOUNTS)[number]): number => KINDS[kind].size!();

/**
 * Decode one of the program's Borsh accounts by kind, checking its
 * discriminator (throws NOT_A_POOL_ACCOUNT otherwise). An account shorter than
 * the current layout (an upgrade appended fields and grow_account has not run
 * yet) reads the missing fields as zero, as the program does.
 */
export function decodePoolAccount<K extends PoolAccountKind>(kind: K, data: Uint8Array): Decoded[K] {
  const k = KINDS[kind];
  if (!hasDiscriminator(data, k.discriminator)) throw new VGachaError("NOT_A_POOL_ACCOUNT", `not a ${kind} account`);
  return k.decode(data) as Decoded[K];
}

/**
 * Byte offsets (discriminator included) of the fields scans filter on:
 * a Position's depositor and status, a PullRequest's id, player and status.
 */
export const ACCOUNT_OFFSETS = {
  positionDepositor: 8,
  positionStatus: 8 + 32 * 3 + 8 + 8 + 4 + 2,
  requestId: 8,
  requestPlayer: 8 + 8,
  requestStatus: 8 + 8 + 32 + 1 + 8 * 3,
} as const;

// ------------------------------------------------------------------ scans

/** A memcmp filter matching `bytes` at `offset` (the discriminator is at offset 0). */
export type AccountFilter = { offset: number; bytes: Uint8Array };

/** An account a scan found, with its address and its bytes. */
export type ScannedAccount = { address: Address; data: Uint8Array };

/**
 * A reader of program accounts tried before getProgramAccounts by every scan
 * of the SDK (fetchProgramAccounts, fetchPositions, fetchOpenPulls, the
 * fallback draw's queue head), for an RPC with a paged or cheaper extension.
 * `filters` include the kind's discriminator at offset 0. Return the
 * accounts and the slot of the read (the first page's, for a paged read), or
 * null to have the scan read the usual way.
 */
export type ProgramAccountsReader = (args: {
  rpc: unknown; programAddress: Address; filters: AccountFilter[]; commitment: Commitment; pageSize: number;
}) => Promise<{ accounts: ScannedAccount[]; slot: bigint | null } | null>;

let reader: ProgramAccountsReader | null = null;

/**
 * Set the reader every scan tries first (null, the default, means plain
 * getProgramAccounts). It applies to the whole module, so set it once at
 * start-up.
 */
export function useProgramAccountsReader(next: ProgramAccountsReader | null): void {
  reader = typeof next === "function" ? next : null;
}

const b64 = getBase64Decoder();
const b64Bytes = getBase64Encoder();

/**
 * Every account of the program matching `filters` ([{ offset, bytes }], the
 * discriminator among them), with the slot of the read. It reads through the
 * reader set with useProgramAccountsReader when that answers, or else with
 * one getProgramAccounts call (and its context slot).
 */
export async function fetchProgramAccounts(
  rpc: Rpc<GetProgramAccountsApi>, filters: AccountFilter[],
  { programAddress = VGACHA_PROGRAM_ADDRESS, commitment = "confirmed", pageSize = 10_000 }: { programAddress?: Address; commitment?: Commitment; pageSize?: number } = {},
): Promise<{ slot: bigint | null; accounts: ScannedAccount[] }> {
  const paged = reader ? await reader({ rpc, programAddress, filters, commitment, pageSize }) : null;
  if (paged) return paged;
  const memcmp = filters.map(({ offset, bytes }) => ({ memcmp: { offset: BigInt(offset), bytes: b64.decode(bytes) as never, encoding: "base64" as const } }));
  const found = await rpc.getProgramAccounts(programAddress, { encoding: "base64", commitment, filters: memcmp, withContext: true }).send();
  return {
    slot: found.context.slot,
    accounts: found.value.map((a) => ({ address: a.pubkey, data: new Uint8Array(b64Bytes.encode(a.account.data[0])) })),
  };
}

/** Every account of one kind matching `filters` (its discriminator added), decoded, with the slot of the read. */
export async function fetchPoolAccounts<K extends PoolAccountKind>(
  rpc: Rpc<GetProgramAccountsApi>, kind: K, filters: AccountFilter[] = [],
  options: { programAddress?: Address; commitment?: Commitment; pageSize?: number } = {},
): Promise<{ slot: bigint | null; accounts: { address: Address; data: Decoded[K] }[] }> {
  const all = [{ offset: 0, bytes: Uint8Array.from(KINDS[kind].discriminator as Uint8Array) }, ...filters];
  const { slot, accounts } = await fetchProgramAccounts(rpc, all, options);
  return { slot, accounts: accounts.map((a) => ({ address: a.address, data: decodePoolAccount(kind, a.data) })) };
}

/** The open pull request with queue id `id`, or null once closed (one filtered scan). */
export async function fetchPullRequestById(
  rpc: Rpc<GetProgramAccountsApi>, id: bigint, options: { programAddress?: Address; commitment?: Commitment } = {},
): Promise<{ address: Address; data: PullRequest } | null> {
  const le = new Uint8Array(8);
  new DataView(le.buffer).setBigUint64(0, id, true);
  const { accounts } = await fetchPoolAccounts(rpc, "PullRequest", [{ offset: ACCOUNT_OFFSETS.requestId, bytes: le }], options);
  return accounts[0] ?? null;
}

/**
 * The program's accounts smaller than their kind's current size (an upgrade
 * appended fields), to grow with grow_account. It makes one sizes-only
 * getProgramAccounts call per growable kind.
 */
export async function findShortAccounts(
  rpc: Rpc<GetProgramAccountsApi>, { programAddress = VGACHA_PROGRAM_ADDRESS }: { programAddress?: Address } = {},
): Promise<{ address: Address; kind: (typeof GROWABLE_ACCOUNTS)[number]; space: number; want: number }[]> {
  const out: { address: Address; kind: (typeof GROWABLE_ACCOUNTS)[number]; space: number; want: number }[] = [];
  for (const kind of GROWABLE_ACCOUNTS) {
    const want = KINDS[kind].size!();
    const found = await rpc.getProgramAccounts(programAddress, {
      encoding: "base64", commitment: "confirmed", dataSlice: { offset: 0, length: 0 },
      filters: [{ memcmp: { offset: 0n, bytes: b64.decode(Uint8Array.from(KINDS[kind].discriminator as Uint8Array)) as never, encoding: "base64" } }],
    }).send();
    for (const a of found) {
      const space = Number(a.account.space);
      if (Number.isFinite(space) && space < want) out.push({ address: a.pubkey, kind, space, want });
    }
  }
  return out;
}

// ------------------------------------------------------------------ the program's own account

/** The BPF upgradeable loader, which holds the program's code in its ProgramData account. */
export const BPF_LOADER_UPGRADEABLE_ADDRESS = "BPFLoaderUpgradeab1e11111111111111111111111" as Address;

/** The program's ProgramData account (where the upgradeable loader keeps its code, its upgrade authority and its last deploy slot). */
export async function findProgramDataAddress(programAddress: Address = VGACHA_PROGRAM_ADDRESS): Promise<Address> {
  const [pda] = await getProgramDerivedAddress({ programAddress: BPF_LOADER_UPGRADEABLE_ADDRESS, seeds: [getAddressEncoder().encode(programAddress)] });
  return pda;
}

/** Slot of the program's last deployment (ProgramData bytes 4 to 12), to tell that an upgrade has run; null if it cannot be read. */
export async function fetchDeploySlot(rpc: Rpc<GetAccountInfoApi>, { programAddress = VGACHA_PROGRAM_ADDRESS }: { programAddress?: Address } = {}): Promise<bigint | null> {
  const { value } = await rpc.getAccountInfo(await findProgramDataAddress(programAddress), { encoding: "base64", commitment: "confirmed", dataSlice: { offset: 0, length: 12 } }).send();
  if (!value) return null;
  const d = new Uint8Array(b64Bytes.encode(value.data[0]));
  if (d.length < 12) return null;
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  return v.getUint32(0, true) === 3 ? v.getBigUint64(4, true) : null;
}
