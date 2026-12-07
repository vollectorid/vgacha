/**
 * Helpers for the keeper and the price authority, covering where a
 * collectible's first value puts it (a page with room, or a new page),
 * set_value, and the keeper's refills from fees and from the rent fund's surplus, computed as
 * the program computes them.
 */
import {
  generateKeyPairSigner, type Address, type GetAccountInfoApi, type GetBalanceApi, type GetMinimumBalanceForRentExemptionApi, type GetMultipleAccountsApi,
  type Instruction, type Rpc, type TransactionSigner,
} from "@solana/kit";
import { getCreateAssociatedTokenIdempotentInstructionAsync, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { decodePositionData } from "./accounts.js";
import { createAccountInstruction, rentExemptMinimum } from "./chain.js";
import { tokenAccountOf } from "./collectibles.js";
import { VGachaError } from "./errors.js";
import { getPageSize, type Config } from "./generated/accounts/index.js";
import { getAddPageInstructionAsync, getRefillKeeperInstructionAsync, getSetValueInstructionAsync, getTakeRentSurplusInstructionAsync } from "./generated/instructions/index.js";
import { findAllowedPda, findConfigPda, findPositionPda, findRentFundPda } from "./generated/pdas/index.js";
import { VGACHA_PROGRAM_ADDRESS } from "./generated/programs/index.js";
import { rentFrom } from "./actions.js";
import { decodePoolConfig, fetchPageHeads, fetchRawAccount, fetchRawAccounts, type ProgramOptions } from "./pool.js";

type ReadRpc = Rpc<GetAccountInfoApi & GetMultipleAccountsApi>;
const NO_KEY = "11111111111111111111111111111111" as Address;

/** A page for one collectible, and what must run first to open it (empty unless a new page is opened; its keypair is a signer in them). */
export type PageSpot = { page: Address; instructions: Instruction[] };

/**
 * Page allocator for collectibles about to enter the draw (first values).
 * Each `next()` gives the page for one more, using freed slots on any page
 * first, then the newest page's never-used slots. When none are left and
 * `openPage` is true (the default), the first call past them opens a new
 * page. `payer` creates it (its rent repaid by the program from the pool's
 * rent fund in add_page) and the instructions go first in that transaction,
 * and later calls use it too. With `openPage` false, `next()` is null once
 * full, and the caller waits for a keeper to open one. `room` is the number
 * of free slots now.
 */
export async function planPages(args: {
  rpc: ReadRpc & Rpc<GetMinimumBalanceForRentExemptionApi>; payer: TransactionSigner; openPage?: boolean;
} & ProgramOptions): Promise<{ config: Config; room: number; next: () => Promise<PageSpot | null> }> {
  const { rpc, payer, openPage = true, programAddress = VGACHA_PROGRAM_ADDRESS } = args;
  const [configAddress] = await findConfigPda({ programAddress });
  const raw = await fetchRawAccount(rpc, configAddress);
  if (!raw) throw new VGachaError("POOL_NOT_FOUND", `no pool at ${programAddress} on this cluster`);
  const config = decodePoolConfig(raw.data);
  const heads = await fetchPageHeads(rpc, config.root);
  const last = heads.at(-1);
  if (!last) throw new VGachaError("MISSING_ACCOUNT", "the pool's root lists no page");
  const room = heads
    .map((h, i) => ({ page: h.address, left: h.freeLen + (i === heads.length - 1 ? Math.max(0, config.pageSlots - h.nextUnused) : 0) }))
    .filter((r) => r.left > 0);
  let opened: Address | null = null;
  const next = async (): Promise<PageSpot | null> => {
    const spot = room.find((r) => r.left > 0);
    if (spot) { spot.left--; return { page: spot.page, instructions: [] }; }
    if (opened) return { page: opened, instructions: [] };
    if (!openPage) return null;
    const fresh = await generateKeyPairSigner();
    const lamports = await rentExemptMinimum(rpc, getPageSize());
    opened = fresh.address;
    return {
      page: fresh.address,
      instructions: [
        createAccountInstruction(payer, fresh, lamports, getPageSize(), programAddress),
        await getAddPageInstructionAsync({ payer, root: config.root, lastPage: last.address, newPage: fresh }, { programAddress }),
      ],
    };
  };
  return { config, room: room.reduce((n, r) => n + r.left, 0), next };
}

/**
 * set_value, signed by the price authority (`value` in USDC base units). A
 * first value puts the collectible in the draw at `page` (from planPages), or
 * parks it while a draw is pending. Later values update its value and odds
 * (`page` is its own page while in the draw, and none when parked).
 * `expectedValue` is the value this price was built on (0 for a first
 * value), and the program refuses it if the position's value is no longer that
 * (StaleValue), so an older price landing after a newer one changes nothing.
 * `collection` and `expectedValue` are read from the position when not given.
 */
export async function getSetValueInstructions(args: {
  priceAuthority: TransactionSigner; asset: Address; value: bigint; root: Address; page?: Address | null;
  expectedValue?: bigint; collection?: Address; rpc?: Rpc<GetAccountInfoApi>;
} & ProgramOptions): Promise<Instruction[]> {
  const { priceAuthority, asset, value, root, page, programAddress = VGACHA_PROGRAM_ADDRESS } = args;
  let { collection, expectedValue } = args;
  const [position] = await findPositionPda({ asset }, { programAddress });
  if (collection == null || expectedValue == null) {
    if (!args.rpc) throw new VGachaError("MISSING_ACCOUNT", "give the collectible's collection and expectedValue (the value this price was built on, 0 for a first value), or an rpc to read them");
    const raw = await fetchRawAccount(args.rpc, position);
    if (!raw || raw.programAddress !== programAddress) throw new VGachaError("NOT_IN_POOL", `no position for ${asset}, so it is not in the pool`);
    const pos = decodePositionData(raw.data);
    collection ??= pos.collection;
    expectedValue ??= pos.value;
  }
  const [allowed] = await findAllowedPda({ collection }, { programAddress });
  return [await getSetValueInstructionAsync({ priceAuthority, root, page: page ?? undefined, position, allowed, value, expectedValue }, { programAddress })];
}

/**
 * Pages' worth of rent the rent fund always keeps (the program's
 * RENT_FUND_RESERVE_PAGES), one for the next page and one as a margin for
 * reloads into fresh slots and rent increases.
 */
export const RENT_FUND_RESERVE_PAGES = 2n;

/** The rent fund as take_rent_surplus reckons it, in lamports. */
export type RentFundState = { fund: bigint; pageRent: bigint; owed: bigint; reserve: bigint; surplus: bigint };

/**
 * The rent fund as take_rent_surplus computes it (the program's
 * rent_fund_reserve). `reserve` is RENT_FUND_RESERVE_PAGES pages' rent, plus
 * a slot's share of a page's rent (rounded up) for every collectible pricing,
 * parked, held, resting or drawn and not settled, plus the fund's own
 * minimum, and `surplus` is what the fund holds above it. Rents are as the
 * RPC reports them (rentExemptMinimum).
 */
export async function fetchRentFund(
  rpc: Rpc<GetBalanceApi & GetMinimumBalanceForRentExemptionApi>, config: Pick<Config, "pageSlots" | "pricingCount" | "parkedCount" | "heldCount" | "restingCount" | "pendingCollectibles">,
  { programAddress = VGACHA_PROGRAM_ADDRESS }: ProgramOptions = {},
): Promise<RentFundState> {
  const [fundAddress] = await findRentFundPda({ programAddress });
  const [{ value: fund }, pageRent, fundMinimum] = await Promise.all([
    rpc.getBalance(fundAddress, { commitment: "confirmed" }).send(), rentExemptMinimum(rpc, getPageSize()), rentExemptMinimum(rpc, 0),
  ]);
  const slots = BigInt(config.pageSlots);
  const share = slots > 0n ? (pageRent + slots - 1n) / slots : 0n;
  const waiting = BigInt(config.pricingCount) + BigInt(config.parkedCount) + BigInt(config.heldCount) + BigInt(config.restingCount) + BigInt(config.pendingCollectibles);
  const owed = share * waiting;
  const reserve = pageRent * RENT_FUND_RESERVE_PAGES + owed + fundMinimum;
  return { fund: BigInt(fund), pageRent, owed, reserve, surplus: BigInt(fund) > reserve ? BigInt(fund) - reserve : 0n };
}

/**
 * The least the keeper's refill floor ever comes to, in lamports (the
 * program's KEEPER_CUSHION, 1 SOL). It keeps the keeper a cushion for days
 * it cannot refill once rent falls and a page's rent no longer gives one.
 */
export const KEEPER_CUSHION = 1_000_000_000n;

/**
 * The keeper's refill floor as the program computes it (refill_floor). It is
 * a new page's rent plus the config's margin, and never less than
 * KEEPER_CUSHION.
 */
export function refillFloor(pageRent: bigint, keeperMargin: bigint): bigint {
  const floor = pageRent + keeperMargin;
  return floor > KEEPER_CUSHION ? floor : KEEPER_CUSHION;
}

/** The most take_rent_surplus pays a keeper holding `lamports`, which is what brings it to its floor plus one margin. */
export function rentSurplusCap(pageRent: bigint, keeperMargin: bigint, lamports: bigint): bigint {
  const most = refillFloor(pageRent, keeperMargin) + keeperMargin;
  return most > lamports ? most - lamports : 0n;
}

/**
 * The keeper balance (lamports) below which refill_keeper pays it, as the
 * program computes it. It is the refill floor (a new page's rent plus the
 * margin, never under KEEPER_CUSHION) plus what the rent fund lacks for the
 * next page, which the keeper fronts. Null when no keeper is set or refills
 * are off (a share of 0).
 */
export async function keeperFloor(
  rpc: Rpc<GetBalanceApi & GetMinimumBalanceForRentExemptionApi>, config: Pick<Config, "keeper" | "keeperShareBps" | "keeperMargin">,
  { programAddress = VGACHA_PROGRAM_ADDRESS }: ProgramOptions = {},
): Promise<bigint | null> {
  if (config.keeper === NO_KEY || config.keeperShareBps === 0) return null;
  const [fundAddress] = await findRentFundPda({ programAddress });
  const [pageRent, fundMinimum, { value: fund }] = await Promise.all([
    rentExemptMinimum(rpc, getPageSize()), rentExemptMinimum(rpc, 0), rpc.getBalance(fundAddress, { commitment: "confirmed" }).send(),
  ]);
  const need = pageRent + fundMinimum;
  return refillFloor(pageRent, config.keeperMargin) + (need > BigInt(fund) ? need - BigInt(fund) : 0n);
}

const CLOCK = "SysvarC1ock11111111111111111111111111111111" as Address;
const RENT = "SysvarRent111111111111111111111111111111111" as Address;

/**
 * What refill_keeper and take_rent_surplus decide from, in one read, as the
 * program computes it: the config, the chain's clock, the keeper's and the
 * rent fund's lamports, and the rents from the Rent sysvar (a page's, the
 * fund's own minimum), the fund's reserve and its surplus. Null when there is
 * no pool.
 */
async function keeperState(rpc: ReadRpc, keeper: Address, programAddress: Address) {
  const [configAddress] = await findConfigPda({ programAddress });
  const [fundAddress] = await findRentFundPda({ programAddress });
  const [cfgRaw, clock, rentRaw] = await fetchRawAccounts(rpc, [configAddress, CLOCK, RENT]);
  const { value: [keeperAcc, fundAcc] } = await rpc.getMultipleAccounts([keeper, fundAddress], { encoding: "base64", commitment: "confirmed", dataSlice: { offset: 0, length: 0 } }).send();
  if (!cfgRaw) return null;
  const config = decodePoolConfig(cfgRaw.data);
  const now = clock && clock.data.length >= 40 ? new DataView(clock.data.buffer, clock.data.byteOffset).getBigInt64(32, true) : 0n;
  const rentOf = rentFrom(rentRaw?.data ?? null);
  if (!rentOf) throw new VGachaError("RPC_UNTRUSTED", "the Rent sysvar could not be read");
  const pageRent = rentOf(getPageSize());
  const fundMinimum = rentOf(0);
  const lamports = keeperAcc ? BigInt(keeperAcc.lamports) : 0n;
  const fund = fundAcc ? BigInt(fundAcc.lamports) : 0n;
  // rent_fund_reserve: two pages' rent, a slot's share for every collectible not in the draw, the fund's own minimum.
  const slots = BigInt(config.pageSlots);
  const share = slots > 0n ? (pageRent + slots - 1n) / slots : 0n;
  const waiting = BigInt(config.pricingCount) + BigInt(config.parkedCount) + BigInt(config.heldCount) + BigInt(config.restingCount) + BigInt(config.pendingCollectibles);
  const reserve = pageRent * RENT_FUND_RESERVE_PAGES + share * waiting + fundMinimum;
  const keeperSet = config.keeper !== NO_KEY && config.keeperShareBps > 0 && config.keeper === keeper;
  return { config, now, pageRent, fundMinimum, lamports, fund, reserve, surplus: fund > reserve ? fund - reserve : 0n, keeperSet, keeperOwned: keeperAcc ? keeperAcc.owner : NO_KEY }; // a missing account is the System program's
}

/**
 * take_rent_surplus, which refills the pool's keeper in SOL from what the
 * rent fund holds above its reserve (permissionless; no signer). The program
 * pays the fund's surplus before any fees, so refill_keeper is refused
 * (RentSurplusFirst) while there is one. `amount` caps what it takes (by
 * default all the program allows, which is what brings the keeper to its
 * floor plus one margin, within the surplus). Null whenever the program
 * would refuse it, which happens with no keeper (or refills off), `keeper`
 * not the pool's, the keeper not under its floor (refillFloor), nothing
 * above the reserve, or the pool paused or frozen (by
 * the chain's clock).
 */
export async function getTakeRentSurplusInstructions(args: {
  rpc: ReadRpc; keeper: Address; amount?: bigint;
} & ProgramOptions): Promise<{ instructions: Instruction[]; amount: bigint } | null> {
  const { rpc, keeper, programAddress = VGACHA_PROGRAM_ADDRESS } = args;
  const st = await keeperState(rpc, keeper, programAddress);
  if (!st?.keeperSet || st.config.paused || st.now < st.config.frozenUntil || st.keeperOwned !== NO_KEY) return null;
  const floor = refillFloor(st.pageRent, st.config.keeperMargin);
  if (st.lamports >= floor) return null;
  // As the program, at most what brings the keeper to its floor plus one margin, within the surplus.
  const most = rentSurplusCap(st.pageRent, st.config.keeperMargin, st.lamports);
  let amount = args.amount != null && args.amount < most ? args.amount : most;
  if (amount > st.surplus) amount = st.surplus;
  if (amount <= 0n) return null;
  return { instructions: [await getTakeRentSurplusInstructionAsync({ keeper, amount }, { programAddress })], amount };
}

/**
 * refill_keeper, which pays the keeper up to `amount` (USDC base units) from
 * the fees owed, capped by the program at its allowance. The keeper's USDC
 * account is created first if missing (the keeper pays). Returns the
 * instructions, that account and the amount the program will pay. Null
 * whenever the program would refuse it, which happens with no keeper (or
 * refills off), `keeper` not the pool's, its balance not under its floor
 * (keeperFloor), the rent fund holding a surplus (RentSurplusFirst, so send
 * getTakeRentSurplusInstructions first), nothing to pay (fees owed or
 * allowance), or the pool paused or frozen (by the chain's clock).
 *
 * `surplusTaken` is the lamports a take_rent_surplus earlier in the same
 * transaction moves from the rent fund to the keeper, as the program allows
 * ("possibly in the same transaction"). The checks are then made on the state
 * after it (the keeper that much richer, the fund that much poorer).
 */
export async function getRefillKeeperInstructions(args: {
  rpc: ReadRpc; keeper: TransactionSigner; amount: bigint; surplusTaken?: bigint;
} & ProgramOptions): Promise<{ instructions: Instruction[]; keeperUsdc: Address; amount: bigint } | null> {
  const { rpc, keeper, programAddress = VGACHA_PROGRAM_ADDRESS } = args;
  const st = await keeperState(rpc, keeper.address, programAddress);
  if (!st) throw new VGachaError("POOL_NOT_FOUND", `no pool at ${programAddress} on this cluster`);
  const { config } = st;
  if (!st.keeperSet || config.paused || st.now < config.frozenUntil) return null;
  const taken = args.surplusTaken ?? 0n;
  if (taken < 0n || taken > st.surplus) throw new VGachaError("INVALID_OPTIONS", `surplusTaken ${taken} is not within the rent fund's surplus of ${st.surplus}`);
  const lamports = st.lamports + taken, fund = st.fund - taken, surplus = st.surplus - taken;
  // The refill floor, and on top of it what the rent fund lacks for the next page.
  const need = st.pageRent + st.fundMinimum;
  const floor = refillFloor(st.pageRent, config.keeperMargin) + (need > fund ? need - fund : 0n);
  if (lamports >= floor || surplus > 0n) return null;
  // refill_amount: the least of what is asked, the allowance and the fees owed.
  let amount = args.amount;
  if (config.keeperAllowance < amount) amount = config.keeperAllowance;
  if (config.feesOwed < amount) amount = config.feesOwed;
  if (amount <= 0n) return null;
  const keeperUsdc = await tokenAccountOf(keeper.address, config.usdcMint);
  return {
    keeperUsdc, amount,
    instructions: [
      await getCreateAssociatedTokenIdempotentInstructionAsync({ payer: keeper, owner: keeper.address, mint: config.usdcMint, ata: keeperUsdc, tokenProgram: TOKEN_PROGRAM_ADDRESS }),
      await getRefillKeeperInstructionAsync({ keeper, keeperUsdc, amount }, { programAddress }),
    ],
  };
}
