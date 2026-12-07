/**
 * Off-chain replay of the draw, exactly as the program runs it, and the
 * fallback draw anyone may send once a pull is past its timeout. Players
 * never depend on the VRF operator, because if it is down, the pull is drawn
 * from a slot hash nobody chose.
 */
import { VGachaError } from "./errors.js";
import {
  getAddressDecoder, type Address, type GetAccountInfoApi, type GetMultipleAccountsApi, type GetProgramAccountsApi, type Instruction,
  AccountRole, type Rpc, type TransactionSigner,
} from "@solana/kit";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  getRootDecoder, type PullRequest,
} from "./generated/accounts/index.js";
import { getFulfillFallbackInstructionAsync, getFulfillPullInstructionAsync } from "./generated/instructions/index.js";
import { findConfigPda } from "./generated/pdas/index.js";
import { fetchPullRequestById } from "./accounts.js";
import { VGACHA_PROGRAM_ADDRESS } from "./generated/programs/index.js";
import { RequestStatus } from "./constants.js";
import { pullPrice } from "./pricing.js";
import { decodePoolConfig, fetchRawAccounts, PAGE_CAP, PAGE_OCCUPANTS_AT, PAGE_TREE_AT, type ProgramOptions } from "./pool.js";
import { fallbackBeta } from "./vrf.js";

/** Leaves in the root's page tree (the program's MAX_PAGES). */
export const MAX_PAGES = 4096;
const SLOT_HASHES = "SysvarS1otHashes111111111111111111111111111" as Address;
const CLOCK = "SysvarC1ock11111111111111111111111111111111" as Address;

// Fenwick trees, laid out as the program keeps them (1-based: leaf i at index i + 1).
const prefix = (tree: bigint[], end: number) => { let s = 0n; for (let i = end; i > 0; i -= i & -i) s += tree[i]!; return s; };
const point = (tree: bigint[], leaf: number) => prefix(tree, leaf + 1) - prefix(tree, leaf);
function find(tree: bigint[], n: number, target: bigint): [number, bigint] {
  // Same as the program's fw_find, where the step starts at n (tree sizes are powers of two).
  let pos = 0;
  for (let step = n; step > 0; step >>= 1) {
    const next = pos + step;
    if (next <= n && tree[next]! <= target) { pos = next; target -= tree[next]!; }
  }
  return [pos, target];
}
const sub = (tree: bigint[], n: number, leaf: number, w: bigint) => { for (let i = leaf + 1; i <= n; i += i & -i) tree[i] = tree[i]! - w; };

/** One planned draw. `price`: what it is charged (the pool's price at that draw), or null when planned without pricing. */
export type PlannedDraw = { asset: Address; page: Address; pageIndex: number; slot: number; weight: bigint; price: bigint | null };

/** Inputs to price each draw as the program does, namely the pool's numbers and the request's maximum unit price. */
export type DrawPricing = { activeCount: number; maxUnitPrice: bigint; premiumBps: number; protocolFeeBps: number };

/** The pool's numbers and a request's maximum unit price, to price each draw as the program does. */
export const drawPricing = (
  config: { activeCount: number; premiumBps: number; protocolFeeBps: number }, request: { maxUnitPrice: bigint },
): DrawPricing => ({ activeCount: config.activeCount, maxUnitPrice: request.maxUnitPrice, premiumBps: config.premiumBps, protocolFeeBps: config.protocolFeeBps });

/**
 * The draw's working state, holding the root's tree, the pages read so far
 * (their trees), the total weight and the live count, as draws take
 * collectibles out. Carried across several pulls fulfilled in one transaction (each
 * planned on what the ones before left), from drawState.
 */
export type DrawState = {
  rootTree: bigint[];
  /**
   * Each page read: its tree, its account's bytes (`data`) and the occupants
   * named so far (`occupant[slot]`, filled as a slot is drawn, since a draw
   * names one of a page's 4,096 occupants and the others are never decoded).
   */
  pages: Map<number, { tree: bigint[]; occupant: Address[]; data?: Uint8Array }>;
  total: bigint;
  /** Live collectibles, to price each draw, or null when planned without pricing. */
  active: number | null;
};

/** Whether `totalWeight` is the sum of the root's tree, meaning both were read at one moment (the reads a plan can be built on). */
export const drawStateAgrees = (rootTree: bigint[], totalWeight: bigint): boolean => prefix(rootTree, MAX_PAGES) === totalWeight;

/**
 * The state to plan the first pull of a round on, from the root's tree and
 * the pool's total weight (read at one moment, or it throws POOL_MOVED), and
 * its live count when draws are priced.
 */
export function drawState(rootTree: bigint[], totalWeight: bigint, activeCount: number | null = null): DrawState {
  if (!drawStateAgrees(rootTree, totalWeight)) throw new VGachaError("POOL_MOVED", "the root's tree does not sum to the pool's total weight: read both at once");
  return { rootTree: [...rootTree], pages: new Map(), total: totalWeight, active: activeCount };
}

/** A deep copy of a draw state, to plan a pull that may be left out of the transaction (the plan then runs on the copy). */
export function cloneDrawState(state: DrawState): DrawState {
  return {
    rootTree: [...state.rootTree], total: state.total, active: state.active,
    // The occupants are a page's own, the same in every copy, so they are shared, with the bytes they are read from.
    pages: new Map([...state.pages].map(([i, p]) => [i, { tree: [...p.tree], occupant: p.occupant, data: p.data }])),
  };
}

/**
 * The collectibles a 64-byte seed draws and the pages the fulfillment must
 * pass, exactly as the program does. Each draw takes one sha256(seed || i)
 * target, picks a page from the root's tree, then a slot from that page's
 * tree, without replacement. With `pricing`, each draw is priced as the program prices it
 * and the plan stops at the first draw over the maximum. With `state`
 * (drawState), the plan runs on it and leaves it as the program will after
 * this pull, for the next pull of the same transaction, and `rootTree` and
 * `totalWeight` are then not needed. Throws POOL_MOVED when the inputs were
 * read at different moments.
 */
export async function planDraws(args: {
  seed: Uint8Array; count: number; pageAddresses: Address[]; pageSlots: number;
  loadPage: (address: Address) => Promise<Uint8Array>; pricing?: DrawPricing;
} & ({ state: DrawState; rootTree?: bigint[]; totalWeight?: bigint } | { state?: undefined; rootTree: bigint[]; totalWeight: bigint })): Promise<{ draws: PlannedDraw[]; pages: Address[]; charged: bigint }> {
  const st = args.state ?? drawState(args.rootTree, args.totalWeight, args.pricing?.activeCount ?? null);
  if (args.pricing && st.active == null) st.active = args.pricing.activeCount;
  const rootTree = st.rootTree;
  const dec = getAddressDecoder();
  let charged = 0n;
  const draws: PlannedDraw[] = [];
  for (let i = 0; i < args.count; i++) {
    if (st.total === 0n) throw new VGachaError("POOL_MOVED", "the pool emptied before the last draw: read the pool again");
    let price: bigint | null = null;
    if (args.pricing) {
      price = pullPrice({ activeCount: st.active ?? 0, totalWeight: st.total, premiumBps: args.pricing.premiumBps, protocolFeeBps: args.pricing.protocolFeeBps });
      if (price == null || price > args.pricing.maxUnitPrice) break;
    }
    const h = sha256(Uint8Array.from([...args.seed, i]));
    let word = 0n;
    for (let k = 15; k >= 0; k--) word = (word << 8n) | BigInt(h[k]!);
    const [pageIndex, residual] = find(rootTree, MAX_PAGES, word % st.total);
    // The total, the root and the pages are separate accounts; read at
    // different moments they disagree, and the plan would name the wrong pages.
    const address = args.pageAddresses[pageIndex];
    if (!address) throw new VGachaError("POOL_MOVED", `the draw lands past the root's ${args.pageAddresses.length} pages: read the pool again`);
    let page = st.pages.get(pageIndex);
    if (!page) {
      const data = await args.loadPage(address);
      if (data.length < PAGE_OCCUPANTS_AT + 32 * PAGE_CAP) throw new VGachaError("NOT_A_POOL_ACCOUNT", `page ${pageIndex} is ${data.length} bytes: not a whole page account`);
      // Its tree alone is decoded here, an occupant when its slot is drawn.
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      page = { tree: Array.from({ length: PAGE_CAP + 1 }, (_, k) => view.getBigUint64(PAGE_TREE_AT + 8 * k, true)), occupant: [], data };
      // Nothing is drawn from this page yet, so its weight must match the root's.
      if (prefix(page.tree, args.pageSlots) !== point(rootTree, pageIndex)) throw new VGachaError("POOL_MOVED", `page ${pageIndex} does not weigh what the root says: read the pool again`);
      st.pages.set(pageIndex, page);
    }
    const [slot] = find(page.tree, args.pageSlots, residual);
    const weight = point(page.tree, slot);
    if (weight === 0n) throw new VGachaError("POOL_MOVED", `page ${pageIndex} slot ${slot} is empty: read the pool again`);
    const asset = (page.occupant[slot] ??= dec.decode(page.data!.subarray(PAGE_OCCUPANTS_AT + 32 * slot, PAGE_OCCUPANTS_AT + 32 * (slot + 1))));
    draws.push({ asset, page: address, pageIndex, slot, weight, price });
    sub(page.tree, args.pageSlots, slot, weight);
    sub(rootTree, MAX_PAGES, pageIndex, weight);
    st.total -= weight;
    if (st.active != null) st.active -= 1;
    if (price != null) charged += price;
  }
  return { draws, pages: [...new Set(draws.map((d) => d.page))], charged };
}

/**
 * The fallback seed for a pull, from the SlotHashes sysvar's bytes. It uses
 * the earliest slot with a hash in the current window. Windows start at
 * `firstSlot` and are `window` slots long (the SlotHashes length the pull saw
 * when paid, its `fallbackWindow`), or as many as the sysvar holds now if
 * fewer, exactly as the program lays them, so every caller gets the same seed
 * within a window. Null before `firstSlot` or when no hash is available yet.
 */
export function fallbackSeedFrom(slotHashes: Uint8Array, firstSlot: bigint, nowSlot: bigint, window?: bigint): { slot: bigint; hash: Uint8Array } | null {
  if (nowSlot <= firstSlot || slotHashes.byteLength < 8) return null;
  const v = new DataView(slotHashes.buffer, slotHashes.byteOffset, slotHashes.byteLength);
  const len = Number(v.getBigUint64(0, true));
  if (len === 0 || slotHashes.byteLength < 8 + len * 40) return null;
  // min(len, max(window, 1)), as the program computes it (helpers::fallback_seed_within).
  const stored = window == null ? BigInt(len) : window > 0n ? window : 1n;
  const w = stored < BigInt(len) ? stored : BigInt(len);
  const start = firstSlot + ((nowSlot - 1n - firstSlot) / w) * w;
  let found: { slot: bigint; hash: Uint8Array } | null = null;
  for (let i = 0; i < len; i++) {
    const at = 8 + i * 40;
    const slot = v.getBigUint64(at, true);
    if (slot < start) break;
    found = { slot, hash: slotHashes.slice(at + 8, at + 40) };
  }
  return found;
}

/** Entries the SlotHashes bytes hold, which is their count, or as many as the bytes carry if fewer (a read cut short). */
const slotHashCount = (v: DataView) => Math.min(Number(v.getBigUint64(0, true)), Math.floor((v.byteLength - 8) / 40));

/** The oldest slot in the SlotHashes sysvar's bytes, or null if empty. A pull paid before it can only be drawn by the fallback. */
export function oldestSlotHash(slotHashes: Uint8Array): bigint | null {
  if (slotHashes.byteLength < 8) return null;
  const v = new DataView(slotHashes.buffer, slotHashes.byteOffset, slotHashes.byteLength);
  const len = slotHashCount(v);
  return len ? v.getBigUint64(8 + (len - 1) * 40, true) : null;
}

/** The hash of exactly `slot` in the SlotHashes sysvar's bytes (newest first), or null if absent. This is the hash a proven pull's seed mixes in (seededBeta). */
export function slotHashIn(slotHashes: Uint8Array, slot: bigint): Uint8Array | null {
  if (slotHashes.byteLength < 8) return null;
  const v = new DataView(slotHashes.buffer, slotHashes.byteOffset, slotHashes.byteLength);
  const len = slotHashCount(v);
  for (let i = 0; i < len; i++) {
    const at = 8 + i * 40;
    const s = v.getBigUint64(at, true);
    if (s === slot) return slotHashes.slice(at + 8, at + 40);
    if (s < slot) return null;
  }
  return null;
}

/**
 * First slot from which a pull may be drawn by the fallback (stored in the
 * request when it is paid). A VRF proof is accepted only before it.
 */
export const fallbackFirstSlot = (req: Pick<PullRequest, "fallbackSlot">) => req.fallbackSlot;

/**
 * fulfill_pull for one pull, with `proof` (80 bytes, the VRF key's proof of
 * the request's alpha, from `@vollectorid/vgacha-sdk/prover`) and the `pages`
 * its draws land on (planDraws, on the seed seededBeta gives), writable, in
 * the remaining accounts. `root` is the pool's (Config.root). Several pulls
 * go in one transaction in request order, each planned on the state the ones
 * before it leave (planDraws with a shared drawState). Pack them with
 * packInstructionGroups.
 */
export async function getFulfillPullInstructions(args: {
  submitter: TransactionSigner; root: Address; request: Address; proof: Uint8Array; pages: readonly Address[];
} & ProgramOptions): Promise<Instruction[]> {
  const { submitter, root, request, proof, pages, programAddress = VGACHA_PROGRAM_ADDRESS } = args;
  if (proof.length !== 80) throw new VGachaError("INVALID_OPTIONS", `a VRF proof is 80 bytes, not ${proof.length}`);
  const ix = await getFulfillPullInstructionAsync({ submitter, root, request, proof }, { programAddress });
  return [{ ...ix, accounts: [...(ix.accounts ?? []), ...pages.map((address) => ({ address, role: AccountRole.WRITABLE }))] }];
}

/**
 * Draw the oldest pending pull by the fallback once the chain is past its
 * fallback slot (permissionless). Null while nothing is due, and while the
 * guardian's freeze holds (the program refuses it with Frozen). The pages are
 * planned from the seed the program will use. If the transaction lands in
 * the next window the seed changes and it fails, so build it again.
 */
export async function getFulfillFallbackInstructions(args: {
  rpc: Rpc<GetAccountInfoApi & GetMultipleAccountsApi & GetProgramAccountsApi>; submitter: TransactionSigner;
} & ProgramOptions): Promise<{
  instructions: Instruction[]; requestId: bigint; request: Address; seedSlot: bigint; seed: { slot: bigint; hash: Uint8Array };
  collectibles: Address[]; plan: { draws: PlannedDraw[]; pages: Address[]; charged: bigint };
} | null> {
  const { rpc, submitter, programAddress = VGACHA_PROGRAM_ADDRESS } = args;
  const [configAddress] = await findConfigPda({ programAddress });
  // The config and the chain's clock first (two small accounts). The root (about 164 KB) and SlotHashes (20 KB) are read only once the pull is due.
  const [cfgFirst, clockFirst] = await fetchRawAccounts(rpc, [configAddress, CLOCK]);
  if (!cfgFirst) return null;
  const config = decodePoolConfig(cfgFirst.data);
  // While the guardian's freeze holds the program refuses it (Frozen), by the chain's clock.
  const clockView = clockFirst && clockFirst.data.length >= 40 ? new DataView(clockFirst.data.buffer, clockFirst.data.byteOffset, clockFirst.data.byteLength) : null;
  if (clockView && clockView.getBigInt64(32, true) < config.frozenUntil) return null;
  const id = config.nextFulfillId;
  if (id >= config.nextRequestId) return null;
  // Find the queue head by its id (offset 8 of a PullRequest), not by size. A
  // request paid before an upgrade appended fields is shorter until grown, and
  // reads its missing fields as zero, as the program does.
  const hit = await fetchPullRequestById(rpc, id, { programAddress });
  if (!hit) return null;
  const req = hit.data;
  if (req.status !== RequestStatus.Awaiting) return null;
  // Not due yet (the transaction lands in a later slot than this read), so nothing more to read.
  if (clockView && clockView.getBigUint64(0, true) + 1n <= fallbackFirstSlot(req)) return null;
  // Config, root, clock and slot hashes in one read, so they reflect the same slot.
  const [cfgNow, rootNow, hashes, clock] = await fetchRawAccounts(rpc, [configAddress, config.root, SLOT_HASHES, CLOCK]);
  if (!cfgNow || !rootNow || !hashes || !clock) return null;
  const pool = decodePoolConfig(cfgNow.data);
  if (pool.nextFulfillId !== id) return null; // drawn meanwhile
  const cv = new DataView(clock.data.buffer, clock.data.byteOffset, clock.data.byteLength);
  const slot = cv.getBigUint64(0, true);
  // Then by the chain's clock, as the program checks it.
  if (clock.data.length >= 40 && cv.getBigInt64(32, true) < pool.frozenUntil) return null;
  // The transaction lands after this read, so plan for the next slot.
  const seed = fallbackSeedFrom(hashes.data, fallbackFirstSlot(req), slot + 1n, req.fallbackWindow);
  if (!seed) return null;
  const root = getRootDecoder().decode(rootNow.data);
  // Read at two moments (an RPC can serve one read from two slots), so build it again.
  if (!drawStateAgrees(root.tree, pool.totalWeight)) return null;
  const dec = getAddressDecoder();
  const plan = await planDraws({
    seed: fallbackBeta(new Uint8Array(req.alpha), seed.slot, seed.hash), count: req.count, rootTree: root.tree,
    pageAddresses: root.pages.slice(0, root.pageCount).map((p) => dec.decode(p)), pageSlots: pool.pageSlots, totalWeight: pool.totalWeight,
    loadPage: async (a) => { const [p] = await fetchRawAccounts(rpc, [a]); if (!p) throw new VGachaError("MISSING_ACCOUNT", `page ${a} not found`); return p.data; },
    // Price each draw as the program will, stopping where it will.
    pricing: { activeCount: pool.activeCount, maxUnitPrice: req.maxUnitPrice, premiumBps: pool.premiumBps, protocolFeeBps: pool.protocolFeeBps },
  });
  const ix = await getFulfillFallbackInstructionAsync({ submitter, root: config.root, request: hit.address }, { programAddress });
  return {
    instructions: [{ ...ix, accounts: [...(ix.accounts ?? []), ...plan.pages.map((address) => ({ address, role: AccountRole.WRITABLE }))] }],
    requestId: id, request: hit.address, seedSlot: seed.slot, seed, collectibles: plan.draws.map((d) => d.asset), plan,
  };
}
