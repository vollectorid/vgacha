/**
 * Reading the pool's settings and state from its Config account, and the
 * current pull price, computed as the program computes it.
 */
import { VGachaError } from "./errors.js";
import {
  fetchEncodedAccount, fetchEncodedAccounts, getAddressDecoder, getBase64Encoder,
  type Address, type GetAccountInfoApi, type GetMultipleAccountsApi, type Rpc,
} from "@solana/kit";
import { CONFIG_DISCRIMINATOR, getConfigDecoder, getConfigSize, ROOT_DISCRIMINATOR, type Config, type Position } from "./generated/accounts/index.js";
import { findConfigPda } from "./generated/pdas/index.js";
import { VGACHA_PROGRAM_ADDRESS } from "./generated/programs/index.js";
import { expectedValue, maxUnitPriceFor, pullMarginBps, pullPrice, quoteOf } from "./pricing.js";
import {
  BPS, EXIT_PRIORITY_SECS, PRICE_CHECK_CYCLE_SECS, QUEUE_GRACE_SECS, PositionStatus, REPRICE_COOLDOWN_SECS, REPRICE_GRACE_SECS, REPRICE_HOLD_SECS, VALUE_BAND_FACTOR,
  VALUE_BAND_SECS, REST_BELOW_BPS, STRAND_AFTER_SECS,
} from "./constants.js";
import type { RawAccount } from "./collectibles.js";

/** The program a call is for (default: the deployed VGacha program). */
export type ProgramOptions = { programAddress?: Address };
type ReadRpc = Rpc<GetAccountInfoApi & GetMultipleAccountsApi>;

/** The pool as it stands, and what a pull costs now. Amounts in USDC base units. */
export type Pool = {
  /** The Config account's address and decoded contents. */
  address: Address;
  config: Config;
  /**
   * Whether a one-collectible pull would be accepted now, meaning the pool is
   * not paused or frozen (by the local clock) and has enough free
   * collectibles (at least min_free_collectibles) and a price. It can still be refused while
   * withdrawals, relists or reprices go first (exitsFirstFrom,
   * parkedFirstFrom, repricesFirst).
   */
  open: boolean;
  /**
   * Unix time the guardian's freeze ends (the admin may lift it sooner), or
   * null when not frozen by the local clock (the program uses the chain's).
   * While frozen nothing moves, including pulls, draws, deposits, pricing,
   * withdrawals and claims.
   */
  frozenUntil: bigint | null;
  /** Collectibles in the draw. */
  liveCollectibles: number;
  /** Live collectibles not reserved by pending pulls, which is the most a new pull may ask for (MAX_PULLS at most per pull). */
  freeCollectibles: number;
  /**
   * Unix time from which new pulls are refused (ExitsFirst) until the waiting
   * withdrawals complete, or null when none waits. It is QUEUE_GRACE_SECS
   * after the first of them (a keeper completes them within seconds of a
   * moment with no pull pending). With no pull pending they are also refused for the first
   * EXIT_PRIORITY_SECS (pullBlockedBy tells both).
   */
  exitsFirstFrom: bigint | null;
  /**
   * Unix time from which new pulls are refused (ParkedFirst) until parked
   * collectibles are back in the draw, or null when none waits. A keeper puts
   * them back as soon as no pull is pending.
   */
  parkedFirstFrom: bigint | null;
  /**
   * The price authority's reprice window, while one is open and has not run
   * its course. New pulls are refused (RepricesFirst) from `from` until
   * `until` at the latest (it is usually ended sooner, once the reprices are
   * in). Null otherwise.
   */
  repricesFirst: { from: bigint; until: bigint } | null;
  /** Expected value of one draw (null when none is live). */
  expectedValue: bigint | null;
  /** Current unit price as the program charges it (null when none is live). */
  unitPrice: bigint | null;
  /** unitPrice rounded up to the cent, which is the price to show. */
  quote: bigint | null;
  /** Default slippage margin for this pool's size, and the resulting maximum unit price. */
  marginBps: bigint;
  maxUnitPrice: bigint | null;
};

/**
 * Decode the pool's Config from its bytes. An account shorter than the
 * current layout (an upgrade appended fields and grow_account has not run
 * yet) reads the missing fields as zero, as the program does.
 */
export function decodePoolConfig(data: Uint8Array): Config {
  if (data.length < 8 || !CONFIG_DISCRIMINATOR.every((b, i) => data[i] === b)) throw new VGachaError("POOL_NOT_FOUND", "not the pool's Config account");
  const size = getConfigSize();
  if (data.length >= size) return getConfigDecoder().decode(data);
  const full = new Uint8Array(size);
  full.set(data);
  return getConfigDecoder().decode(full);
}

/** The resting line in USDC base units, which is half the entry minimum. */
export function restLine(config: Pick<Config, "minEntryValue">): bigint {
  return (config.minEntryValue * REST_BELOW_BPS) / BPS;
}

/** Whether `value` is under the resting line (as the program decides it, without rounding). */
export function isUnderRestLine(value: bigint, config: Pick<Config, "minEntryValue">): boolean {
  return value * BPS < config.minEntryValue * REST_BELOW_BPS;
}

/** The values the price authority may set for a position now, as the program checks them. */
export type ValueBounds = {
  /** Lowest and highest value it may take now (USDC base units). */
  min: bigint;
  max: bigint;
  /** When its daily band ends (unix seconds), or null when its next change begins a new one (or it has none, as for a first value). */
  until: bigint | null;
  /** The value its band is built on (its value when the window began, within the pool's bounds), or null for a first value. */
  base: bigint | null;
};

/**
 * The values `set_value` accepts for `position` at `now` (unix seconds), as the
 * program checks them, or null for a STUCK one. A first value (Pricing) runs
 * from the entry minimum (and what the depositor accepted) to the pool's
 * maximum, with no daily band. Otherwise within half and twice the band's base, within the
 * pool's bounds, and for a Parked one at least what it accepted.
 */
export function valueBounds(
  position: Pick<Position, "status" | "value" | "bandBase" | "bandStart" | "acceptMin">,
  config: Pick<Config, "minValue" | "maxValue" | "minEntryValue">,
  now: bigint,
): ValueBounds | null {
  const max2 = (a: bigint, b: bigint) => (a > b ? a : b);
  const min2 = (a: bigint, b: bigint) => (a < b ? a : b);
  if (position.status === PositionStatus.Stuck) return null;
  if (position.status === PositionStatus.Pricing) {
    return { min: max2(max2(config.minEntryValue, position.acceptMin), config.minValue), max: config.maxValue, until: null, base: null };
  }
  const over = now >= position.bandStart + VALUE_BAND_SECS;
  const base = min2(max2(over ? position.value : position.bandBase, config.minValue), config.maxValue);
  let min = max2((base + VALUE_BAND_FACTOR - 1n) / VALUE_BAND_FACTOR, config.minValue);
  if (position.status === PositionStatus.Parked) min = max2(min, position.acceptMin);
  return { min, max: min2(base * VALUE_BAND_FACTOR, config.maxValue), until: over ? null : position.bandStart + VALUE_BAND_SECS, base };
}

/**
 * When the operator's price feed checks a collectible's price again, which is
 * a cycle (PRICE_CHECK_CYCLE_SECS) after its last check (unix seconds, from
 * the site's API as `priceCheckedAt`). This is an operating rule, not the
 * program's, and the feed may check sooner (a deposit, a valuation asked for live).
 */
export function nextPriceCheck(lastCheckedAt: bigint): bigint {
  return lastCheckedAt + PRICE_CHECK_CYCLE_SECS;
}

/**
 * The reprice window in force at `now` (unix seconds; the chain's clock when
 * known), as the program reckons it. New pulls are refused from `from` until
 * `until` at the latest. Null when none is open, or it has run its course.
 */
export function repriceHold(config: Pick<Config, "repriceSince">, now: bigint): { from: bigint; until: bigint } | null {
  const since = config.repriceSince;
  if (since <= 0n || now < since || now >= since + REPRICE_HOLD_SECS) return null;
  return { from: since + REPRICE_GRACE_SECS, until: since + REPRICE_HOLD_SECS };
}

/** Whether the program refuses a pull at `now` for a reprice window (RepricesFirst), as it reckons it. */
export function repricesFirst(config: Pick<Config, "repriceSince">, now: bigint): boolean {
  const hold = repriceHold(config, now);
  return !!hold && now >= hold.from;
}

/**
 * Whether the price authority may open a reprice window at `now`: none open,
 * and REPRICE_COOLDOWN_SECS passed since the last one ended (at the latest
 * REPRICE_HOLD_SECS after it opened), as the program checks it.
 */
export function mayOpenRepriceWindow(config: Pick<Config, "repriceSince" | "repriceEnded">, now: bigint): boolean {
  const lastEnd = config.repriceSince !== 0n ? config.repriceSince + REPRICE_HOLD_SECS : config.repriceEnded;
  return now >= lastEnd + REPRICE_COOLDOWN_SECS;
}

/**
 * Whether `count` withdrawals or parked collectibles, the first waiting since
 * `since`, hold new pulls back at `now` (the program's queue_first).
 */
const queueFirst = (count: number, since: bigint, now: bigint): boolean => count > 0 && now >= since + QUEUE_GRACE_SECS;

/**
 * Whether waiting withdrawals hold new pulls back at `now`, as the program's
 * exits_first decides it. They do past the grace, and with no pull pending
 * also within the first EXIT_PRIORITY_SECS of their run.
 */
function exitsFirst(config: Pick<Config, "leavingCount" | "leavingSince" | "pendingRequests">, now: bigint): boolean {
  const waited = now - config.leavingSince;
  const early = config.leavingCount > 0 && config.pendingRequests === 0 && waited >= 0n && waited < EXIT_PRIORITY_SECS;
  return early || queueFirst(config.leavingCount, config.leavingSince, now);
}

/** Why request_pull would refuse a pull by the program's queue rules, as pullBlockedBy gives it. */
export type PullBlock = "ExitsFirst" | "ParkedFirst" | "RepricesFirst";

/**
 * Why request_pull would refuse a pull at `now` by the program's queue rules:
 * "ExitsFirst" (withdrawals within their priority with no pull pending, or
 * past QUEUE_GRACE_SECS), "ParkedFirst"
 * (relisted collectibles have waited QUEUE_GRACE_SECS), "RepricesFirst"
 * (inside a reprice window, past its
 * grace), or null. The names are the program's errors (explainError takes them).
 */
export function pullBlockedBy(
  config: Pick<Config, "leavingCount" | "leavingSince" | "pendingRequests" | "parkedCount" | "parkedSince" | "repriceSince">, now: bigint,
): PullBlock | null {
  if (exitsFirst(config, now)) return "ExitsFirst";
  if (queueFirst(config.parkedCount, config.parkedSince, now)) return "ParkedFirst";
  if (repricesFirst(config, now)) return "RepricesFirst";
  return null;
}

/** Unix time the guardian's freeze ends, or null when not frozen at `now` (pass the chain's clock when known). */
export function frozenUntilAt(config: Pick<Config, "frozenUntil">, now: bigint): bigint | null {
  return config.frozenUntil > now ? config.frozenUntil : null;
}

/** Whether a position is in the draw, meaning Live, or Leaving (in until its withdrawal completes). */
export const isInDraw = (status: number): boolean => status === PositionStatus.Live || status === PositionStatus.Leaving;

/**
 * Whether a wait that began at `since` (unix seconds) is long enough at `now`
 * for strand_parked or strand_leaving, as the program's strand_due decides it:
 * STRAND_AFTER_SECS counted from the latest of `since`, the last unpause
 * (`resumedAt`) and the end of the last freeze (`frozenUntil`). Time the pool
 * was paused or frozen does not count, and nothing is due while frozen.
 */
export function strandDue(since: bigint, config: Pick<Config, "resumedAt" | "frozenUntil">, now: bigint): boolean {
  let from = since > config.resumedAt ? since : config.resumedAt;
  if (config.frozenUntil > from) from = config.frozenUntil;
  return now - from >= STRAND_AFTER_SECS;
}

/** The decoded Config at `address`, or null if there is none. */
export async function fetchPoolConfig(rpc: Rpc<GetAccountInfoApi>, address: Address): Promise<Config | null> {
  const raw = await fetchRawAccount(rpc, address);
  return raw ? decodePoolConfig(raw.data) : null;
}

/** Read the pool's state and current price. Throws POOL_NOT_FOUND when there is no pool. */
export async function fetchPool(rpc: Rpc<GetAccountInfoApi>, { programAddress = VGACHA_PROGRAM_ADDRESS }: ProgramOptions = {}): Promise<Pool> {
  const [configAddress] = await findConfigPda({ programAddress });
  const config = await fetchPoolConfig(rpc, configAddress);
  if (!config) throw new VGachaError("POOL_NOT_FOUND", `no pool at ${programAddress} on this cluster (is the RPC on the right cluster, and the program address the right one?)`);
  const unitPrice = pullPrice(config);
  const free = Math.max(0, config.activeCount - config.pendingCollectibles);
  const marginBps = pullMarginBps(config);
  const quote = unitPrice == null ? null : quoteOf(unitPrice);
  const frozenUntil = config.frozenUntil > BigInt(Math.floor(Date.now() / 1000)) ? config.frozenUntil : null;
  return {
    address: configAddress, config, frozenUntil,
    open: frozenUntil == null && !config.paused && free >= 1 && free >= config.minFreeCollectibles && unitPrice != null && unitPrice > 0n,
    liveCollectibles: config.activeCount,
    freeCollectibles: free,
    exitsFirstFrom: config.leavingCount > 0 ? config.leavingSince + QUEUE_GRACE_SECS : null,
    parkedFirstFrom: config.parkedCount > 0 ? config.parkedSince + QUEUE_GRACE_SECS : null,
    repricesFirst: repriceHold(config, BigInt(Math.floor(Date.now() / 1000))),
    expectedValue: expectedValue(config), unitPrice, quote, marginBps,
    maxUnitPrice: quote == null ? null : maxUnitPriceFor(quote, marginBps),
  };
}

/**
 * Byte offset of the root's page list (zero-copy, repr(C)), which comes after
 * the discriminator, the page count, padding and the page tree (4,097 u64).
 */
export const ROOT_PAGES_AT = 8 + 4 + 4 + 8 * 4097;
/** Byte offset of the root's page count. */
const ROOT_COUNT_AT = 8;
/** Slots a page has room for at most (the program's PAGE_CAP). A pool's own is Config.pageSlots. */
export const PAGE_CAP = 4096;
/** Byte offset of a page's head: index (u32), next never-used slot (u16), freed slots (u16). */
const PAGE_HEAD_AT = 8;
/** Byte offset of a page's Fenwick tree over its slots (zero-copy, repr(C)): PAGE_CAP + 1 u64 after the discriminator and the head. */
export const PAGE_TREE_AT = 8 + 4 + 2 + 2;
/** Byte offset of a page's occupants (32 bytes a slot), after its tree. */
export const PAGE_OCCUPANTS_AT = PAGE_TREE_AT + 8 * (PAGE_CAP + 1);

/** Whether bytes read from the start of the root include every page address the root counts. */
export function rootSliceComplete(data: Uint8Array): boolean {
  if (data.length < ROOT_PAGES_AT) return false;
  const count = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(ROOT_COUNT_AT, true);
  return data.length >= ROOT_PAGES_AT + 32 * count;
}

/** The root as the draw reads it, with its page count, its page tree (MAX_PAGES + 1 entries, 1-based) and its pages' addresses. */
export type RootView = { pageCount: number; tree: bigint[]; pages: Address[] };

/**
 * Decode the root from its bytes, all of them or a slice from the start that
 * covers every page it counts (rootSliceComplete). The root is about 164 KB,
 * and a reader that knows the page count reads only that much. Throws
 * NOT_A_POOL_ACCOUNT for another account's bytes, MISSING_ACCOUNT for a
 * slice that stops before its last page.
 */
export function decodeRootData(data: Uint8Array): RootView {
  if (data.length < ROOT_PAGES_AT || !ROOT_DISCRIMINATOR.every((b, i) => data[i] === b)) throw new VGachaError("NOT_A_POOL_ACCOUNT", "not the pool's root");
  if (!rootSliceComplete(data)) throw new VGachaError("MISSING_ACCOUNT", "the root's bytes stop before its last page: read more of it");
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const pageCount = v.getUint32(ROOT_COUNT_AT, true);
  const tree = Array.from({ length: 4097 }, (_, i) => v.getBigUint64(ROOT_TREE_AT + 8 * i, true));
  const dec = getAddressDecoder();
  const pages = Array.from({ length: pageCount }, (_, i) => dec.decode(data.subarray(ROOT_PAGES_AT + 32 * i, ROOT_PAGES_AT + 32 * (i + 1))));
  return { pageCount, tree, pages };
}
/** Byte offset of the root's page tree. */
const ROOT_TREE_AT = 8 + 4 + 4;

/** A page's address, its index in the root, and its slot use (its next never-used slot and its freed slots). */
export type PageHead = { address: Address; index: number; nextUnused: number; freeLen: number };

/** Every page's address and slot use, in the root's order, in a few small reads (a page is about 172 KB; only its 8-byte head is read). */
export async function fetchPageHeads(rpc: ReadRpc, root: Address): Promise<PageHead[]> {
  const { value } = await rpc.getAccountInfo(root, { encoding: "base64", commitment: "confirmed", dataSlice: { offset: ROOT_COUNT_AT, length: 4 } }).send();
  if (!value) throw new VGachaError("POOL_NOT_FOUND", "the pool's root account was not found");
  const head = getBase64Encoder().encode(value.data[0]);
  const count = head.length >= 4 ? new DataView(head.buffer, head.byteOffset).getUint32(0, true) : 0;
  const byIndex = await fetchPageAddresses(rpc, root, Array.from({ length: count }, (_, i) => i));
  const addresses = Array.from({ length: count }, (_, i) => byIndex.get(i)!);
  const out: PageHead[] = [];
  for (let i = 0; i < addresses.length; i += 100) {
    const part = addresses.slice(i, i + 100);
    const { value: got } = await rpc.getMultipleAccounts(part, { encoding: "base64", commitment: "confirmed", dataSlice: { offset: PAGE_HEAD_AT, length: 8 } }).send();
    got.forEach((a, j) => {
      const d = a ? getBase64Encoder().encode(a.data[0]) : new Uint8Array(0);
      if (d.length < 8) throw new VGachaError("MISSING_ACCOUNT", `page ${i + j} (${part[j]}) was not found`);
      const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
      out.push({ address: part[j]!, index: v.getUint32(0, true), nextUnused: v.getUint16(4, true), freeLen: v.getUint16(6, true) });
    });
  }
  return out;
}

/** Whether the newest page is full, so the next collectible needs a new page (three small slice reads). */
export async function lastPageFull(rpc: Rpc<GetAccountInfoApi>, config: Pick<Config, "root" | "pageSlots">): Promise<boolean> {
  const slice = async (address: Address, offset: number, length: number) => {
    const { value } = await rpc.getAccountInfo(address, { encoding: "base64", commitment: "confirmed", dataSlice: { offset, length } }).send();
    const d = value ? new Uint8Array(getBase64Encoder().encode(value.data[0])) : new Uint8Array(0);
    if (d.length < length) throw new VGachaError("MISSING_ACCOUNT", `${address} was not found`);
    return d;
  };
  const count = new DataView((await slice(config.root, ROOT_COUNT_AT, 4)).buffer).getUint32(0, true);
  if (count === 0) return true;
  const last = getAddressDecoder().decode(await slice(config.root, ROOT_PAGES_AT + 32 * (count - 1), 32));
  const used = new DataView((await slice(last, PAGE_HEAD_AT + 4, 2)).buffer).getUint16(0, true);
  return used >= config.pageSlots;
}

/**
 * Page addresses by index. Reads one slice of the root (32 bytes per page up
 * to the highest index) instead of the whole account (about 164 KB).
 */
export async function fetchPageAddresses(rpc: Rpc<GetAccountInfoApi>, root: Address, indexes: number[]): Promise<Map<number, Address>> {
  const out = new Map<number, Address>();
  if (!indexes.length) return out;
  const top = Math.max(...indexes);
  const { value } = await rpc.getAccountInfo(root, { encoding: "base64", commitment: "confirmed", dataSlice: { offset: ROOT_PAGES_AT, length: 32 * (top + 1) } }).send();
  if (!value) throw new VGachaError("POOL_NOT_FOUND", "the pool's root account was not found");
  const d = new Uint8Array(getBase64Encoder().encode(value.data[0]));
  if (d.length < 32 * (top + 1)) throw new VGachaError("MISSING_ACCOUNT", "the pool's root does not list that page");
  const dec = getAddressDecoder();
  for (const i of new Set(indexes)) out.set(i, dec.decode(d.subarray(32 * i, 32 * (i + 1))));
  return out;
}

/** Many accounts as RawAccount (null when missing), 100 per call. */
export async function fetchRawAccounts(rpc: ReadRpc, addresses: Address[]): Promise<RawAccount[]> {
  const out: RawAccount[] = [];
  for (let i = 0; i < addresses.length; i += 100) {
    const got = await fetchEncodedAccounts(rpc, addresses.slice(i, i + 100), { commitment: "confirmed" });
    for (const a of got) out.push(a.exists ? { programAddress: a.programAddress, data: new Uint8Array(a.data) } : null);
  }
  return out;
}

/** One account as RawAccount. */
export async function fetchRawAccount(rpc: Rpc<GetAccountInfoApi>, address: Address): Promise<RawAccount> {
  const a = await fetchEncodedAccount(rpc, address, { commitment: "confirmed" });
  return a.exists ? { programAddress: a.programAddress, data: new Uint8Array(a.data) } : null;
}
