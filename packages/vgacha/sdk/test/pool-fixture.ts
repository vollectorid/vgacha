// A pool held in memory, served as a Kit RPC, so the SDK (and the site's tests)
// can be asked to build from a known chain state.
import { sha256 } from "@noble/hashes/sha2.js";
import {
  address, createKeyPairSignerFromPrivateKeyBytes, generateKeyPairSigner, getAddressEncoder, getBase58Encoder, getBase64Decoder, getBase64Encoder,
  type Address, type Instruction,
} from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import {
  findAllowedPda, findAuthorityPda, findConfigPda, findPositionPda, findRentFundPda, getAllowedCollectionEncoder, getConfigDecoder, getConfigEncoder, getPageEncoder,
  getPageSize, getPositionEncoder, getPullRequestEncoder, getRootEncoder, MAX_PAGES, MPL_CORE_PROGRAM_ADDRESS, PositionStatus, RequestStatus, SYSVAR_CLOCK_ADDRESS,
  SYSVAR_LAST_RESTART_SLOT_ADDRESS, SYSVAR_RENT_ADDRESS, SYSVAR_SLOT_HASHES_ADDRESS, VGACHA_PROGRAM_ADDRESS,
} from "../src/index.js";

export const enc = getAddressEncoder();
const b64 = getBase64Decoder();
export const NO_KEY = address("11111111111111111111111111111111");
export const CLOCK = SYSVAR_CLOCK_ADDRESS;
export const LAST_RESTART_SLOT = SYSVAR_LAST_RESTART_SLOT_ADDRESS;
export const RENT = SYSVAR_RENT_ADDRESS;
export const SLOT_HASHES = SYSVAR_SLOT_HASHES_ADDRESS;
const SYSVAR_OWNER = address("Sysvar1111111111111111111111111111111111111");
/** A program that is not the pool's (the Stake program), to own an instruction or print the pool's event bytes. */
export const OTHER_PROGRAM = address("Stake11111111111111111111111111111111111111");
export const ATA_PROGRAM = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

export type Stored = { owner: Address; data: Uint8Array; lamports?: bigint };

/** A wallet's address that is the same on every run (its key from `label`), so a test's outputs can be compared with recorded ones. */
export async function fixedAddress(label: string): Promise<Address> {
  return (await createKeyPairSignerFromPrivateKeyBytes(sha256(new TextEncoder().encode(label)))).address;
}

/** A new address on every call. */
export const freshAddress = async () => (await generateKeyPairSigner()).address;

/** A Config with zeros but for `fields`. */
export function configBytes(fields: Record<string, unknown>) {
  const zero = getConfigDecoder().decode(new Uint8Array(getConfigEncoder().fixedSize));
  return new Uint8Array(getConfigEncoder().encode({ ...zero, ...fields } as never));
}

/** The USDC mint, root and treasury of the pool `poolWith` makes. */
export const USDC = address("B4bGFYN9uh4bGJJ1ZJ3csPj27NHfR94QHCTSvmTXMnRz");
export const ROOT = address("4jMTWBPMwkhTo4WoV6b5H3SvQ6yuwV4GCEJrGTQnfxMA");
export const TREASURY = address("9GHH1xoJMwhh3KwV9Tk63FqXX6ZzbrtSidUD7eyY7aBp");

/** A pool of its Config alone (USDC, ROOT and TREASURY in it), zeros but for `fields`. Tests add the accounts they need. */
export async function poolWith(fields: Record<string, unknown>): Promise<Map<string, Stored>> {
  const [config] = await findConfigPda();
  return new Map([[config, { owner: VGACHA_PROGRAM_ADDRESS, data: configBytes({ usdcMint: USDC, root: ROOT, treasury: TREASURY, ...fields }) }]]);
}

/** A Fenwick tree of `n` leaves over `leaves`, as the program keeps the root's and each page's weights. */
export function fenwick(leaves: bigint[], n: number): bigint[] {
  const t: bigint[] = Array(n + 1).fill(0n);
  for (const [i, w] of leaves.entries()) for (let j = i + 1; j <= n; j += j & -j) t[j] = t[j]! + w;
  return t;
}

/** A page's tree, its first `pageSlots` slots weighted `weights` and the rest of its 4,096 empty. */
export const pageTree = (weights: bigint[], pageSlots: number) => [...fenwick(weights, pageSlots), ...Array(4097 - pageSlots - 1).fill(0n)];

/** The pool's root: `pages` page addresses, and the page tree when given. */
export function rootBytes(pages: Address[], tree: bigint[] = Array(MAX_PAGES + 1).fill(0n)) {
  return new Uint8Array(getRootEncoder().encode({
    pageCount: pages.length, pad: 0, tree,
    pages: Array.from({ length: MAX_PAGES }, (_, i) => (pages[i] ? enc.encode(pages[i]!) : new Uint8Array(32))),
  } as never));
}

/** A page: its index, the occupants of its first slots, its slot use and its tree when given. */
export function pageBytes(index: number, occupants: (Address | null)[], { nextUnused = occupants.length, freeLen = 0, tree = Array(4097).fill(0n) as bigint[] } = {}) {
  return new Uint8Array(getPageEncoder().encode({
    index, nextUnused, freeLen, tree,
    occupant: Array.from({ length: 4096 }, (_, i) => (occupants[i] ? enc.encode(occupants[i]!) : new Uint8Array(32))), free: Array(4096).fill(0),
  } as never));
}

/** A position's bytes: a Live Core collectible in slot 0 of page 0, but for `fields`. */
export function positionBytes(fields: Record<string, unknown>) {
  return new Uint8Array(getPositionEncoder().encode({
    collection: NO_KEY, value: 10_000_000n, weight: 1n, page: 0, slot: 0, status: PositionStatus.Live, entryAcc: 0n, entryPremiumAcc: 0n, premiumCarry: 0n, bump: 255,
    kind: 0, bandStart: 0n, bandBase: 0n, waitingSince: 0n, acceptMin: 0n, ...fields,
  } as never));
}

/** An AllowedCollection account admitting `collection` as `kind` (0: Core). */
export function allowedBytes(collection: Address, kind = 0) {
  return new Uint8Array(getAllowedCollectionEncoder().encode({ collection, kind, bump: 255, reserved: new Uint8Array(32) }));
}

/** A token account of `mint` held by `owner` (`amount` units, frozen when asked). */
export function tokenAccount(mint: Address, owner: Address, { amount = 0n, frozen = false } = {}): Stored {
  const d = new Uint8Array(165);
  d.set(enc.encode(mint), 0); d.set(enc.encode(owner), 32);
  new DataView(d.buffer).setBigUint64(64, amount, true);
  d[108] = frozen ? 2 : 1;
  return { owner: TOKEN_PROGRAM_ADDRESS as Address, data: d };
}

/** The Clock sysvar at `unix` seconds and `slot`. */
export function clockAt(unix: bigint, slot = 1n): Stored {
  const d = new Uint8Array(40);
  new DataView(d.buffer).setBigUint64(0, slot, true);
  new DataView(d.buffer).setBigInt64(32, unix, true);
  return { owner: SYSVAR_OWNER, data: d };
}

/** The LastRestartSlot sysvar: the slot the cluster last restarted at, 0 for never. */
export function lastRestartAt(slot: bigint): Stored {
  const data = new Uint8Array(8);
  new DataView(data.buffer).setBigUint64(0, slot, true);
  return { owner: address("Sysvar1111111111111111111111111111111111111"), data };
}

/** The SlotHashes sysvar holding `slots`, newest first, with `hashes` (by default, the i-th all bytes i + 1). */
export function slotHashes(slots: bigint[], hashes = slots.map((_, i) => new Uint8Array(32).fill(i + 1))): Stored {
  const d = new Uint8Array(8 + 40 * slots.length);
  const v = new DataView(d.buffer);
  v.setBigUint64(0, BigInt(slots.length), true);
  slots.forEach((s, i) => { v.setBigUint64(8 + 40 * i, s, true); d.set(hashes[i]!, 16 + 40 * i); });
  return { owner: SYSVAR_OWNER, data: d };
}

/** The Rent sysvar: 3,480 lamports per byte-year, two years. */
export function rentSysvar(): Stored {
  const d = new Uint8Array(17);
  new DataView(d.buffer).setBigUint64(0, 3_480n, true);
  new DataView(d.buffer).setFloat64(8, 2, true);
  return { owner: SYSVAR_OWNER, data: d };
}
/** The rent-exempt minimum the fake RPC reports, as the Rent sysvar above computes it. */
export const rentOf = (size: number) => BigInt((128 + size) * 3_480 * 2);

/** A pull request's bytes: drawn, `assets` its draws, none settled, but for `fields`. */
export function pullBytes(player: Address, assets: Address[], fields: Record<string, unknown> = {}) {
  return new Uint8Array(getPullRequestEncoder().encode({
    id: 1n, player, count: assets.length, unitPrice: 1n, price: 1n, fee: 0n, status: RequestStatus.Drawn, alpha: new Uint8Array(32), requestedAt: 0n,
    drawnAt: 0n, settledCount: 0, draws: Array.from({ length: 10 }, (_, i) => ({ asset: assets[i] ?? NO_KEY, settled: false })), bump: 255, nonce: 0n,
    autoRelistMax: 0n, requestedSlot: 0n, maxUnitPrice: 1n, refund: 0n, drawAcc: Array(10).fill(0n), drawPremiumAcc: Array(10).fill(0n), requestedCount: assets.length, fallbackSlot: 0n, tip: 0n,
    fallbackWindow: 0n, reserved: new Uint8Array(64), ...fields,
  } as never));
}

/** A Metaplex Core asset owned by `owner` in `collection`, with no plugins. */
export function coreAsset(owner: Address, collection: Address): Stored {
  const d = new Uint8Array(1 + 32 + 1 + 32 + 4 + 4 + 1);
  d[0] = 1; d.set(enc.encode(owner), 1); d[33] = 2; d.set(enc.encode(collection), 34);
  return { owner: MPL_CORE_PROGRAM_ADDRESS, data: d };
}

/** Whether `ixs` create an associated token account. */
export const createsAta = (ixs: Instruction[]) => ixs.some((ix) => ix.programAddress === ATA_PROGRAM);

/**
 * A pool with one of everything a keeper acts on: a Leaving, a Parked, a Live
 * collectible under the resting line and gone (restable, evictable), and a
 * drawn pull with a refund; `chainNow` the chain's clock, `fields` the config.
 */
export async function stockedPool(fields: Record<string, unknown> = {}, chainNow = BigInt(Math.floor(Date.now() / 1000))) {
  const m = new Map<string, Stored>();
  const usdc = await freshAddress(), root = await freshAddress(), page = await freshAddress(), keeper = await freshAddress(), collection = await freshAddress();
  const [authority] = await findAuthorityPda();
  const [leaving, parked, live] = [await freshAddress(), await freshAddress(), await freshAddress()];
  const program = (data: Uint8Array, lamports?: bigint): Stored => ({ owner: VGACHA_PROGRAM_ADDRESS, data, lamports });
  m.set((await findConfigPda())[0], program(configBytes({
    usdcMint: usdc, root, treasury: await freshAddress(), keeper, keeperShareBps: 100, keeperMargin: 1_000_000n, keeperAllowance: 5_000_000n, feesOwed: 9_000_000n,
    pageSlots: 4, minValue: 1_000_000n, maxValue: 10n ** 12n, minEntryValue: 100_000_000n, leavingCount: 1, parkedCount: 1, ...fields,
  })));
  m.set(CLOCK, clockAt(chainNow, 500n));
  m.set(RENT, rentSysvar());
  m.set(root, program(rootBytes([page]), rentOf(200_000) + 1_000n));
  m.set(page, program(pageBytes(0, [leaving, live], { nextUnused: 4 }), rentOf(getPageSize()) + 1_000n));
  m.set((await findPositionPda({ asset: leaving }))[0], program(positionBytes({ depositor: keeper, asset: leaving, status: PositionStatus.Leaving, waitingSince: 1n, slot: 0 })));
  m.set((await findPositionPda({ asset: parked }))[0], program(positionBytes({ depositor: keeper, asset: parked, status: PositionStatus.Parked, waitingSince: 1n, value: 150_000_000n, collection })));
  m.set((await findPositionPda({ asset: live }))[0], program(positionBytes({ depositor: keeper, asset: live, value: 1_000_000n, slot: 1 })));
  m.set((await findAllowedPda({ collection }))[0], program(allowedBytes(collection)));
  m.set(parked, coreAsset(authority, collection));
  const request = await freshAddress();
  m.set(request, program(pullBytes(keeper, [live], { refund: 5n })));
  m.set((await findRentFundPda())[0], { owner: NO_KEY, data: new Uint8Array(0), lamports: rentOf(getPageSize()) * 5n });
  return { m, keeper, leaving, parked, live, request, usdc, collection, authority, page };
}

type Filter = { memcmp?: { offset: bigint | number; bytes: string; encoding?: string }; dataSize?: bigint | number };
const matches = (data: Uint8Array, f: Filter) => {
  if (f.dataSize != null) return data.length === Number(f.dataSize);
  if (!f.memcmp) return true;
  const want = f.memcmp.encoding === "base64" ? getBase64Encoder().encode(f.memcmp.bytes) : getBase58Encoder().encode(f.memcmp.bytes);
  const at = Number(f.memcmp.offset);
  return want.every((b, i) => data[at + i] === b);
};
const sliced = (x: Stored, slice?: { offset: number; length: number }) => (slice ? x.data.subarray(slice.offset, slice.offset + slice.length) : x.data);

/** A fake Kit RPC over `accounts`: data slices, memcmp filters, rent, balances, a blockhash and a fee. */
export function fakeAccountsRpc(accounts: Map<string, Stored>) {
  const view = (a: string, slice?: { offset: number; length: number }) => {
    const x = accounts.get(a);
    if (!x) return null;
    return { data: [b64.decode(sliced(x, slice)), "base64"], owner: x.owner, lamports: x.lamports ?? 1_000_000n, executable: false, space: BigInt(x.data.length), rentEpoch: 0n };
  };
  const reply = <T>(value: T) => ({ send: async () => value });
  return {
    getAccountInfo: (a: string, c?: { dataSlice?: { offset: number; length: number } }) => reply({ context: { slot: 1n }, value: view(a, c?.dataSlice) }),
    getMultipleAccounts: (as: string[], c?: { dataSlice?: { offset: number; length: number } }) => reply({ context: { slot: 1n }, value: as.map((a) => view(a, c?.dataSlice)) }),
    getMinimumBalanceForRentExemption: (size: bigint) => reply(rentOf(Number(size))),
    getBalance: (a: string) => reply({ context: { slot: 1n }, value: accounts.get(a)?.lamports ?? 0n }),
    getLatestBlockhash: () => reply({ context: { slot: 1n }, value: { blockhash: "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM", lastValidBlockHeight: 100n } }),
    getFeeForMessage: () => reply({ context: { slot: 1n }, value: 5_000n }),
    // As an RPC answers it: with its context when asked (withContext), else the list alone.
    getProgramAccounts: (program: string, c: { filters?: Filter[]; withContext?: boolean; dataSlice?: { offset: number; length: number } }) => ({
      send: async () => {
        const found = [...accounts].filter(([, x]) => x.owner === program && (c.filters ?? []).every((f) => matches(x.data, f))).map(([pubkey]) => ({ pubkey, account: view(pubkey, c.dataSlice) }));
        return c.withContext ? { context: { slot: 7n }, value: found } : found;
      },
    }),
  } as never;
}

/** fakeAccountsRpc, counting the calls of each method and recording each scan's filters. */
export function recordingAccountsRpc(accounts: Map<string, Stored>) {
  const inner = fakeAccountsRpc(accounts) as Record<string, (...a: unknown[]) => { send: () => Promise<unknown> }>;
  const calls: Record<string, number> = {};
  const scans: Filter[][] = [];
  const rpc = new Proxy(inner, {
    get: (target, name: string) => (...args: unknown[]) => {
      calls[name] = (calls[name] ?? 0) + 1;
      if (name === "getProgramAccounts") scans.push((args[1] as { filters?: Filter[] }).filters ?? []);
      return target[name]!(...args);
    },
  });
  return { rpc: rpc as never, calls, scans };
}
