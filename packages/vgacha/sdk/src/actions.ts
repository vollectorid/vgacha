/**
 * Instruction builders for players, depositors and keepers. Each reads the
 * current chain state (config, position, the collectible's account), checks
 * what the program would refuse, and returns instructions to send (with
 * createSender, or your own Kit pipeline). The program re-checks every
 * account and amount, so a mistake here can only make a transaction fail.
 */
import { VGachaError } from "./errors.js";
import {
  AccountRole, address, getAddressDecoder, fetchEncodedAccounts, generateKeyPairSigner, getBase64Encoder, isSignerRole,
  type Address, type GetAccountInfoApi, type GetMinimumBalanceForRentExemptionApi, type GetMultipleAccountsApi,
  type GetProgramAccountsApi, type Instruction, type Rpc, type TransactionSigner,
} from "@solana/kit";
import { getCreateAssociatedTokenIdempotentInstructionAsync, getTokenSize, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import {
  fetchMaybeOwed, getPageSize, getRootSize, getPositionSize, getPullRequestSize, getPlayerStateSize, type Config, type Position,
} from "./generated/accounts/index.js";
import { ALLOWED_COLLECTION_DISCRIMINATOR } from "./generated/accounts/index.js";
import { decodeAllowedCollectionData, decodePositionData, decodePlayerStateData } from "./accounts.js";
import {
  getAddPageInstructionAsync, getClaimInstructionAsync, getClaimManyInstructionAsync, getClaimOwedInstructionAsync, getDepositInstructionAsync, getDepositPnftInstructionAsync,
  getEvictBlockedInstructionAsync, getRestInstructionAsync, getFinishWithdrawInstructionAsync, getRefundPullInstructionAsync, getRelistInstruction, getReloadParkedInstructionAsync,
  getReclaimRentInstructionAsync, getRequestPullInstructionAsync, getSettleInstructionAsync, getStrandLeavingInstructionAsync, getStrandParkedInstructionAsync, getSweepFeesInstructionAsync, getWithdrawInstructionAsync,
} from "./generated/instructions/index.js";
import { findAllowedPda, findAuthorityPda, findConfigPda, findOwedPda, findPositionPda, findRequestPda, findPlayerStatePda } from "./generated/pdas/index.js";
import { VGACHA_PROGRAM_ADDRESS } from "./generated/programs/index.js";
import { decodePullRequestData } from "./pull-request.js";
import {
  collectibleKindOf, coreCollectibleState, coreCollection, coreFrozen, coreOwner, metadataAddress, pnftCollectibleState, pnftTransferAccounts, ruleSetOf,
  tokenAccountOf, tokenRecordAddress, verifiedCollectionOf, type CollectibleState, type RawAccount,
} from "./collectibles.js";
import { CollectibleKind, MAX_CLAIM_BATCH, MAX_PULLS, MPL_CORE_PROGRAM_ADDRESS, PositionStatus, REPRICE_HOLD_SECS, RequestStatus, SYSVAR_CLOCK_ADDRESS, SYSVAR_RENT_ADDRESS } from "./constants.js";
import {
  decodePoolConfig, fetchPageAddresses, fetchPageHeads, fetchPoolConfig, fetchRawAccount, fetchRawAccounts, isUnderRestLine, PAGE_OCCUPANTS_AT, pullBlockedBy, strandDue, type ProgramOptions,
} from "./pool.js";
import { fetchPositions, fetchUnsettledAssets } from "./queries.js";
import { expectedPullTotal, positionEarnings, maxUnitPriceFor, pullMarginBps, pullPrice, quoteOf, type ValueFloors, type WeightMoments } from "./pricing.js";
import { fitsInOneTransaction, packInstructionGroups, type PackShape, type TransactionShape } from "./send.js";
import { clockFrom, createAccountInstruction, freshTokenAccountInstructions } from "./chain.js";
import type { CostedInstruction, InstructionCost } from "./instruction-facts.js";

type ReadRpc = Rpc<GetAccountInfoApi & GetMultipleAccountsApi>;
const withRemaining = (ix: Instruction, tail: Instruction["accounts"]): Instruction => ({ ...ix, accounts: [...(ix.accounts ?? []), ...(tail ?? [])] });
const inDraw = (status: number) => status === PositionStatus.Live || status === PositionStatus.Leaving;
const addr = getAddressDecoder();


/**
 * Whether a position in the draw still holds its slot on `page`, as the
 * program's require_live checks it (one 32-byte read). A drawn collectible's
 * slot is cleared at the draw, before its settlement. Its position keeps its
 * Live or Leaving status meanwhile, and the program refuses to claim,
 * withdraw, rest, evict or strand it (PositionDrawn).
 */
async function holdsItsSlot(rpc: Rpc<GetAccountInfoApi>, page: Address, pos: Pick<Position, "slot" | "asset">): Promise<boolean> {
  const { value } = await rpc.getAccountInfo(page, { encoding: "base64", commitment: "confirmed", dataSlice: { offset: PAGE_OCCUPANTS_AT + 32 * pos.slot, length: 32 } }).send();
  if (!value) return false;
  const d = getBase64Encoder().encode(value.data[0]);
  return d.length === 32 && addr.decode(d) === pos.asset;
}
const drawnError = (asset: Address) =>
  new VGachaError("POSITION_DRAWN", `${asset} was just drawn in a pull, so it becomes the player's once settled (within seconds) and can no longer be claimed or withdrawn`);

/** How a many-builder sizes its batches: the version, lookup tables and room to keep they will be sent with, and the program (for compute estimates). */
const packShape = (args: TransactionShape, programAddress: Address): PackShape => ({ version: args.version, addressLookupTables: args.addressLookupTables, reserve: args.reserve, programAddress });
const packGroups = packInstructionGroups;

/**
 * What one settle takes when the depositor's USDC account is there, as the
 * `cost` packing counts (a CostedInstruction): `paid` when it can receive, as
 * nearly every one can (50,100 units, a trace of 2 and 558 bytes of logs
 * measured), `owed` when it cannot and the Owed account is given (61,900, 4
 * and 736). Without it a settle counts as making the account, twice the
 * compute and three times the logs. getSettleInstructions gives it.
 */
export const SETTLE_COST: Readonly<Record<"paid" | "owed", InstructionCost>> = Object.freeze({
  paid: { computeUnits: 55_000, trace: 2, logBytes: 600 },
  owed: { computeUnits: 75_000, trace: 4, logBytes: 800 },
});

/** The unix time in a Clock sysvar's bytes (0 when unreadable). */
const unixTimeOf = (clock: RawAccount | undefined) => clockFrom(clock?.data)?.unixTimestamp ?? 0n;

async function configOf(rpc: Rpc<GetAccountInfoApi>, programAddress: Address) {
  const [address] = await findConfigPda({ programAddress });
  const config = await fetchPoolConfig(rpc, address);
  if (!config) throw new VGachaError("POOL_NOT_FOUND", `no pool at ${programAddress} on this cluster`);
  return config;
}

/**
 * The config, the chain's unix time (its Clock sysvar) and `more` accounts,
 * in one read, so the freeze and the queue rules are judged as the program
 * judges them, by the chain's clock.
 */
async function configAndClock(rpc: ReadRpc, programAddress: Address, more: Address[] = []): Promise<{ config: Config; now: bigint; more: RawAccount[] }> {
  const [address] = await findConfigPda({ programAddress });
  const [cfg, clock, ...rest] = await fetchRawAccounts(rpc, [address, SYSVAR_CLOCK_ADDRESS, ...more]);
  if (!cfg) throw new VGachaError("POOL_NOT_FOUND", `no pool at ${programAddress} on this cluster`);
  return { config: decodePoolConfig(cfg.data), now: unixTimeOf(clock), more: rest };
}
/** The position of `asset`, or null when it has none (the program refuses any instruction naming it). */
async function positionOrNull(rpc: Rpc<GetAccountInfoApi>, asset: Address, programAddress: Address): Promise<{ address: Address; data: Position } | null> {
  try {
    return await positionOf(rpc, asset, programAddress);
  } catch (e) {
    if (e instanceof VGachaError && e.code === "NOT_IN_POOL") return null;
    throw e;
  }
}
async function positionOf(rpc: Rpc<GetAccountInfoApi>, asset: Address, programAddress: Address): Promise<{ address: Address; data: Position }> {
  const [address] = await findPositionPda({ asset }, { programAddress });
  const raw = await fetchRawAccount(rpc, address);
  if (!raw || raw.programAddress !== programAddress) throw new VGachaError("NOT_IN_POOL", `no position for ${asset}, so it is not in the pool`);
  return { address, data: decodePositionData(raw.data) };
}
/** The pNFT remaining accounts to move `mint` from `from` to `to`, with the rule set its metadata names. */
async function pnftTail(rpc: Rpc<GetAccountInfoApi>, mint: Address, from: Address, to: Address) {
  const md = await fetchRawAccount(rpc, await metadataAddress(mint));
  if (!md) throw new VGachaError("MISSING_ACCOUNT", `${mint} has no Token Metadata account`);
  return pnftTransferAccounts(mint, from, to, ruleSetOf(md.data));
}

// ------------------------------------------------------------------ pulls

/** What getPullInstructions returns: the instruction to send, the request's address and the pull's figures. */
export type PullPlan = {
  instructions: Instruction[];
  /** The request's address ([pull, player, nonce]). Watch it, or read it with fetchPullResult. */
  request: Address;
  nonce: bigint;
  /** Current unit price, maximum unit price signed, and both times `count` (USDC base units). `maxTotal` is paid in, and the uncharged part is refunded. */
  unitPrice: bigint;
  maxUnitPrice: bigint;
  total: bigint;
  maxTotal: bigint;
  /** Lamports set aside for whoever draws the pull without a proof (returned to the player if the proof arrives). */
  tip: bigint;
  /** The margin over the quoted price the maximum allows (pullMarginBps). */
  marginBps: bigint;
  /** What the pull is expected to be charged in all, with each draw at the price after those before it, on average, from `moments` (`total` without them). */
  expectedTotal: bigint;
  /** Whether the live price is within the maximum. False only for a maximum given (or shown) under it, in which case the program would refuse the pull (PriceMoved), so do not ask the player to sign. */
  inBand: boolean;
  /** The pool's settings and counts the pull was built on. */
  config: Config;
};

/**
 * Pay for `count` pulls (1 to MAX_PULLS) at most `maxUnitPrice` each
 * (default: the quoted price plus pullMarginBps, which covers this pull's
 * own draws, those queued ahead and those landing while it is signed). A
 * multisig's vault signs much later than a wallet, so it passes `ahead` for
 * the draws that may land until its proposal runs (the pool's pace times the
 * approval time) or a higher `maxUnitPrice`, and `unsentPulls` for its pulls
 * proposed and not yet run. The pull
 * pays in the maximum per draw. Each draw is charged the pool's price at
 * that moment, and the remainder is refunded (getRefundPullInstructions). If
 * the price passes the maximum mid-pull, the remaining draws are skipped and
 * refunded, and a pull already over it when it lands is refused with nothing
 * charged. With `autoRelistMax`, drawn collectibles worth at most this go
 * straight back into the pool as the player's (0 for none).
 * Checks pause, freeze, pool size, ExitsFirst/ParkedFirst/RepricesFirst, and the wallet's
 * USDC (a frozen account, or one not the player's of the pool's mint, throws
 * USDC_ACCOUNT_UNUSABLE) and SOL before returning. Otherwise it throws a
 * VGachaError whose `context` holds the figures to tell the player:
 * POOL_FROZEN `{ until }`, NOT_ENOUGH_COLLECTIBLES `{ free }`, POOL_TOO_SMALL
 * `{ free, minFreeCollectibles }`, REPRICES_FIRST `{ until }`,
 * NOT_ENOUGH_USDC `{ maxTotal, held }`, NOT_ENOUGH_SOL `{ needs, lamports }`.
 * A `maxUnitPrice` over MAX_UNIT_PRICE_FACTOR times the live price,
 * or an `autoRelistMax` over the pool's greatest value, is taken for a
 * mistake (INVALID_OPTIONS).
 */
export async function getPullInstructions(args: {
  rpc: Rpc<GetAccountInfoApi & GetMultipleAccountsApi & GetMinimumBalanceForRentExemptionApi>;
  player: TransactionSigner; count: number; maxUnitPrice?: bigint; autoRelistMax?: bigint; nonce?: bigint;
  /**
   * This wallet's pulls built but not on chain yet, such as a multisig's
   * proposals still waiting for approval. The program takes nonces in order,
   * so this pull is built for the nonce after theirs. Not with `nonce`.
   */
  unsentPulls?: number;
  /**
   * The account that pays the transaction's fee, when not the player (a
   * multisig member who executes the vault's pull). The fee is then not
   * counted against the player's SOL.
   */
  feePayer?: TransactionSigner;
  /** The USDC account the pull pays from (one of the player's, of the pool's mint). Defaults to the player's associated one. */
  playerUsdc?: Address;
  /**
   * The unit price the player was shown. The maximum is that plus the
   * margin, capped at the live price plus the margin (a stale, higher shown
   * price would otherwise lock up more USDC than the pool can charge now).
   * Ignored when `maxUnitPrice` is given.
   */
  shownUnitPrice?: bigint;
  /** The pool's cheapest collectible (USDC base units), or floors under its values, when known. It tightens the margin. */
  cheapest?: bigint | ValueFloors;
  /** The pool's weight moments (the site's summary), when known. It tightens the margin to all but one run in a thousand. */
  moments?: WeightMoments | null;
  /** Draws other pulls may land first (aheadDraws of the pool's pace; AHEAD_DRAWS by default). */
  ahead?: number;
  /**
   * Lamports set aside for whoever draws the pull without a proof if its
   * proof never arrives (returned to the player otherwise). Default: twice
   * the network fee of this message (its signatures at SIGNATURE_FEE_REFERENCE
   * each). At most MAX_TIP.
   */
  tip?: bigint;
} & ProgramOptions): Promise<PullPlan> {
  const { rpc, player, count, programAddress = VGACHA_PROGRAM_ADDRESS } = args;
  if (!Number.isInteger(count) || count < 1 || count > MAX_PULLS) throw new VGachaError("INVALID_COUNT", `count must be 1 to ${MAX_PULLS}`);
  if (args.tip != null && (args.tip < 0n || args.tip > MAX_TIP)) throw new VGachaError("INVALID_TIP", `the tip must be 0 to ${MAX_TIP} lamports (it is in lamports, not SOL)`);
  if (args.maxUnitPrice != null && (args.maxUnitPrice <= 0n || args.maxUnitPrice > U64_MAX)) throw new VGachaError("INVALID_OPTIONS", `maxUnitPrice must be 1 to ${U64_MAX} USDC base units`);
  if (args.autoRelistMax != null && (args.autoRelistMax < 0n || args.autoRelistMax > U64_MAX)) throw new VGachaError("INVALID_OPTIONS", `autoRelistMax must be 0 to ${U64_MAX} USDC base units`);
  if (args.unsentPulls != null && (!Number.isSafeInteger(args.unsentPulls) || args.unsentPulls < 0)) throw new VGachaError("INVALID_OPTIONS", "unsentPulls must be a whole number, 0 or more");
  if (args.unsentPulls && args.nonce != null) throw new VGachaError("INVALID_OPTIONS", "pass nonce or unsentPulls, not both");
  // One read for the config, wallet, clock, pull counter, Rent sysvar and,
  // when the pool's mint is cached, the player's USDC account (otherwise read
  // after). Rents are computed from the sysvar rather than queried one by one.
  const [configAddress] = await findConfigPda({ programAddress });
  const [counterAddress] = await findPlayerStatePda({ player: player.address }, { programAddress });
  const knownMint = USDC_MINT_OF.get(programAddress);
  const knownUsdc = args.playerUsdc ?? (knownMint ? await tokenAccountOf(player.address, knownMint) : null);
  const got = await fetchRawWallets(rpc, [configAddress, player.address, SYSVAR_CLOCK_ADDRESS, counterAddress, SYSVAR_RENT_ADDRESS, ...(knownUsdc ? [knownUsdc] : [])]);
  if (!got[0]) throw new VGachaError("POOL_NOT_FOUND", `no pool at ${programAddress} on this cluster`);
  const config = decodePoolConfig(got[0].data);
  USDC_MINT_OF.set(programAddress, config.usdcMint);
  // Guardian freeze first, by the chain's clock (the program would refuse it
  // with Frozen). A freeze also pauses the pool, so it is told apart from a pause.
  const clockNow = unixTimeOf(got[2]);
  if (clockNow < config.frozenUntil) throw new VGachaError("POOL_FROZEN", `the pool is frozen by its guardian until ${new Date(Number(config.frozenUntil) * 1000).toISOString()}, and nothing moves until then`, { context: { until: config.frozenUntil } });
  if (config.paused) throw new VGachaError("POOL_PAUSED", "the pool is paused, so pulls are closed for now (withdrawals still work)");
  // The program's checks, before anything is signed.
  const free = config.activeCount - config.pendingCollectibles;
  if (free < count) throw new VGachaError("NOT_ENOUGH_COLLECTIBLES", `only ${Math.max(0, free)} collectibles are free for new pulls now`, { context: { free: Math.max(0, free) } });
  if (free < config.minFreeCollectibles) {
    throw new VGachaError("POOL_TOO_SMALL", "the pool needs more collectibles before pulls open", { context: { free: Math.max(0, free), minFreeCollectibles: config.minFreeCollectibles } });
  }
  const unitPrice = pullPrice(config);
  if (unitPrice == null || unitPrice === 0n) throw new VGachaError("NO_LIVE_COLLECTIBLES", "no collectible is live in the pool");
  if (args.maxUnitPrice != null && args.maxUnitPrice > unitPrice * MAX_UNIT_PRICE_FACTOR) {
    throw new VGachaError("INVALID_OPTIONS", `maxUnitPrice ${args.maxUnitPrice} is over ${MAX_UNIT_PRICE_FACTOR} times the live price (${unitPrice} USDC base units), which is taken for a mistake (USDC given for base units?)`);
  }
  if (args.autoRelistMax != null && args.autoRelistMax > config.maxValue) {
    throw new VGachaError("INVALID_OPTIONS", `autoRelistMax ${args.autoRelistMax} is over the pool's greatest value (${config.maxValue}), so pass config.maxValue to relist every collectible drawn`);
  }
  // Margin for pulls landing while the player signs, those queued ahead and
  // this pull's own draws, from the pool's make-up, so the pull is drawn in full.
  const marginBps = pullMarginBps(config, count, args.cheapest, args.moments, args.ahead);
  const live = maxUnitPriceFor(quoteOf(unitPrice), marginBps);
  const shown = args.shownUnitPrice != null ? maxUnitPriceFor(args.shownUnitPrice, marginBps) : null;
  const maxUnitPrice = args.maxUnitPrice ?? (shown != null && shown < live ? shown : live);
  // Balances required: USDC for maxTotal, and SOL for the request's rent,
  // each draw's position rent, the tip, the network fee and the
  // wallet's own rent-exempt minimum. A priority fee comes on top.
  const playerUsdc = args.playerUsdc ?? await tokenAccountOf(player.address, config.usdcMint);
  const [wallet, clock, counter, rentSysvar] = [got[1], got[2], got[3], got[4]];
  const usdc = knownUsdc === playerUsdc ? got[5] : (await fetchRawWallets(rpc, [playerUsdc]))[0];
  // A USDC account that cannot pay: frozen by the mint's issuer, or not the player's of the pool's mint.
  if (usdc && !tokenAccountUsable(usdc, player.address, config.usdcMint)) {
    throw new VGachaError("USDC_ACCOUNT_UNUSABLE", usdc.data[108] === 2
      ? "this wallet's USDC account is frozen by the token's issuer, so it cannot pay (pass playerUsdc, another USDC account of the wallet's)"
      : "the USDC account given is not this wallet's, of the pool's USDC mint");
  }
  const rentOf = rentFrom(rentSysvar?.data ?? null);
  const [requestRent, positionRent, walletRent] = rentOf
    ? [rentOf(getPullRequestSize()), rentOf(getPositionSize()), rentOf(0)]
    : await Promise.all([getPullRequestSize(), getPositionSize(), 0].map((n) => rpc.getMinimumBalanceForRentExemption(BigInt(n)).send()));
  // The queue rules (pullBlockedBy) refuse a pull for withdrawals (ExitsFirst)
  // or parked collectibles (ParkedFirst) waiting past QUEUE_GRACE_SECS, for
  // withdrawals within EXIT_PRIORITY_SECS with no pull pending, and for a
  // reprice window past its grace until it ends (RepricesFirst).
  const now = unixTimeOf(clock);
  const blocked = pullBlockedBy(config, now);
  if (blocked === "ExitsFirst") throw new VGachaError("EXITS_FIRST", "a withdrawal is going through first, and pulls open again in a few seconds");
  if (blocked === "ParkedFirst") throw new VGachaError("PARKED_FIRST", "relisted collectibles are going back into the draw first, and pulls open again in a few seconds");
  if (blocked === "RepricesFirst") {
    throw new VGachaError("REPRICES_FIRST", `prices in the pool are being updated first, and pulls open again within ${config.repriceSince + REPRICE_HOLD_SECS - now} seconds`, { context: { until: config.repriceSince + REPRICE_HOLD_SECS } });
  }
  // `total`: estimated charge at today's price. `maxTotal`: amount paid in; the uncharged part is refunded.
  const total = unitPrice * BigInt(count);
  const maxTotal = maxUnitPrice * BigInt(count);
  const held = usdc && usdc.data.length >= 72 ? new DataView(usdc.data.buffer, usdc.data.byteOffset).getBigUint64(64, true) : 0n;
  if (held < maxTotal) {
    throw new VGachaError("NOT_ENOUGH_USDC", `the pull pays in ${maxTotal} USDC base units (its maximum per collectible; what is not charged comes back) and this wallet holds ${held}`, { context: { maxTotal, held } });
  }
  // The wallet's next nonce from its on-chain counter (0 before its first
  // pull), after any of its pulls not sent yet. The program accepts only
  // that nonce, so a resent pull can never be paid twice.
  const nonce = args.nonce ?? (counter ? decodePlayerStateData(counter.data).nextNonce : 0n) + BigInt(args.unsentPulls ?? 0);
  const [request] = await findRequestPda({ player: player.address, nonce }, { programAddress });
  const build = (tip: bigint) => getRequestPullInstructionAsync({
    player, request, playerUsdc,
    count, maxUnitPrice, nonce, autoRelistMax: args.autoRelistMax ?? 0n, tip,
  }, { programAddress });
  // The network fee for this message, as the network defines it today: lamports per signature times its
  // signatures (the fee payer's and the instruction's signers); the default tip is twice that.
  const fee = signatureFeeOf([await build(args.tip ?? 0n)], player.address);
  const tip = args.tip ?? fee * 2n;
  const ix = await build(tip);
  // A wallet's first pull also creates its pull counter.
  const counterRent = counter ? 0n : await rpc.getMinimumBalanceForRentExemption(BigInt(getPlayerStateSize())).send();
  const paysFee = args.feePayer == null || args.feePayer.address === player.address;
  const needs = requestRent + positionRent * BigInt(count) + tip + counterRent + (paysFee ? fee : 0n) + walletRent;
  const lamports = wallet?.lamports ?? 0n;
  if (lamports < needs) {
    throw new VGachaError("NOT_ENOUGH_SOL", `the pull needs ${needs} lamports in this wallet (rent and the tip it sets aside${paysFee ? ", and the fee" : ""}) and it holds ${lamports}`, { context: { needs, lamports } });
  }
  return {
    instructions: [ix], request, nonce, unitPrice, maxUnitPrice, total, maxTotal, tip, marginBps,
    expectedTotal: expectedPullTotal(config, count, quoteOf(unitPrice), args.moments), inBand: unitPrice <= maxUnitPrice, config,
  };
}

/**
 * Refund a drawn pull's uncharged USDC to its player (permissionless). It
 * pays `playerUsdc` when given, or else the player's associated USDC account. The
 * program takes only an existing USDC account of the player's, and a frozen
 * one cannot receive. When the player sends its own refund and its associated
 * account is missing, it is created first; when that account cannot receive
 * (frozen, or handed to another owner), a new USDC account of the player's is
 * created for it (a fresh keypair, which signs, or `newPlayerUsdc` when given;
 * returned as `playerUsdc`), both at the player's cost. A multisig's vault
 * cannot sign for a fresh keypair, so it passes its vault transaction's
 * ephemeral signer as `newPlayerUsdc`. Anyone else gets null for a player whose
 * associated account is missing or cannot receive, because third parties do
 * not pay for an account its owner can close, and the refund waits in the pull until
 * the player can take it. Null when nothing is owed, and while the guardian's
 * freeze holds (judged by the chain's clock, as the program refuses it with
 * Frozen).
 */
export async function getRefundPullInstructions(args: {
  rpc: ReadRpc & Rpc<GetMinimumBalanceForRentExemptionApi>; request: Address; caller: TransactionSigner; playerUsdc?: Address;
  /** The signer for the player's new USDC account, when one is needed, in place of a fresh keypair. */
  newPlayerUsdc?: TransactionSigner;
} & ProgramOptions): Promise<{ instructions: Instruction[]; amount: bigint; playerUsdc: Address } | null> {
  const { rpc, request, caller, programAddress = VGACHA_PROGRAM_ADDRESS } = args;
  const { config, now, more: [reqRaw] } = await configAndClock(rpc, programAddress, [request]);
  if (!reqRaw || reqRaw.programAddress !== programAddress || now < config.frozenUntil) return null;
  const req = decodePullRequestData(reqRaw.data);
  if (req.status !== RequestStatus.Drawn || req.refund === 0n) return null;
  const { player, refund: amount } = req;
  const refund = (to: Address) => getRefundPullInstructionAsync({ caller, request, player, playerUsdc: to }, { programAddress });
  // An account the caller names, whose mint and owner the program checks.
  if (args.playerUsdc) return { instructions: [await refund(args.playerUsdc)], amount, playerUsdc: args.playerUsdc };
  const ata = await tokenAccountOf(player, config.usdcMint);
  const info = await fetchRawAccount(rpc, ata);
  if (info && tokenAccountUsable(info, player, config.usdcMint)) return { instructions: [await refund(ata)], amount, playerUsdc: ata };
  if (caller.address !== player) return null;
  if (!info) {
    const own = await getCreateAssociatedTokenIdempotentInstructionAsync({ payer: caller, owner: player, mint: config.usdcMint, ata, tokenProgram: TOKEN_PROGRAM_ADDRESS });
    return { instructions: [own, await refund(ata)], amount, playerUsdc: ata };
  }
  // Its associated account cannot receive, so it gets a new USDC account of its own.
  const lamports = await rpc.getMinimumBalanceForRentExemption(BigInt(getTokenSize())).send();
  const fresh = await freshTokenAccountInstructions({ payer: caller, owner: player, mint: config.usdcMint, lamports, account: args.newPlayerUsdc });
  return { instructions: [...fresh.instructions, await refund(fresh.account.address)], amount, playerUsdc: fresh.account.address };
}

/**
 * Move accrued protocol fees from the vault to the pool's treasury
 * (permissionless). Fees stay in the vault until swept, so the treasury's
 * account can never block a draw. The keeper's allowance stays owed (for
 * refill_keeper), so `amount`, what the sweep moves, is the fees owed less
 * that. Null when there is nothing to move, less than `minAmount` (USDC base
 * units, default 0, so a keeper can sweep once enough has built up rather
 * than each time a fee comes in), or while the guardian's freeze holds
 * (judged by the chain's clock, as the program refuses it with Frozen).
 */
export async function getSweepFeesInstructions(args: { rpc: ReadRpc; minAmount?: bigint } & ProgramOptions): Promise<{ instructions: Instruction[]; amount: bigint } | null> {
  const { rpc, minAmount = 0n, programAddress = VGACHA_PROGRAM_ADDRESS } = args;
  const { config, now } = await configAndClock(rpc, programAddress);
  if (now < config.frozenUntil) return null;
  // As the program's sweep_split: keep min(fees owed, the keeper's allowance) when a keeper is set.
  const reserve = config.keeper === NO_KEEPER ? 0n : config.keeperAllowance;
  // biome-ignore lint/complexity/useMathMinMax: bigints, which Math.min does not take
  const amount = config.feesOwed - (config.feesOwed < reserve ? config.feesOwed : reserve);
  if (amount === 0n || amount < minAmount) return null;
  const ix = await getSweepFeesInstructionAsync({ treasury: config.treasury }, { programAddress });
  return { instructions: [ix], amount };
}

/**
 * Return to the pool's rent fund what the root and the pages hold above their
 * rent-exempt minimum at the chain's current rent (permissionless; the bot does
 * it about once a day). Rent falls in steps (SIMD-0437), and each account keeps
 * what it was funded with (a page is about 172 KB). reclaim_rent leaves each at
 * its minimum and sends the rest to the fund, whose surplus pays the pool's
 * keeper first. It reads the root's page list and every page's balance (no
 * page data), with the minimum the RPC reports. There is one reclaim_rent
 * instruction per transaction, each packing as many of the pages that hold
 * anything above their minimum as fit one transaction for `feePayer`
 * (fitsInOneTransaction, at `version`), with the root's excess in the first.
 * `transactions` holds one instruction list per transaction, to send in turn.
 * `skipped` is always empty, since it names no collectible and is there only
 * for the many-builders' shape. No transactions when nothing
 * is above the minimum, or while the pool is frozen (by the chain's clock).
 */
export async function getReclaimRentInstructions(args: {
  rpc: ReadRpc & Rpc<GetMinimumBalanceForRentExemptionApi>; feePayer: TransactionSigner;
} & ProgramOptions & TransactionShape): Promise<{ transactions: Instruction[][]; skipped: SkippedCollectible[] }> {
  const { rpc, feePayer, programAddress = VGACHA_PROGRAM_ADDRESS } = args;
  const shape = packShape(args, programAddress);
  const none = { transactions: [], skipped: [] };
  const { config, now } = await configAndClock(rpc, programAddress);
  if (now < config.frozenUntil) return none;
  const [rootMin, pageMin] = await Promise.all([BigInt(getRootSize()), BigInt(getPageSize())].map((size) => rpc.getMinimumBalanceForRentExemption(size, { commitment: "confirmed" }).send()));
  const pages = (await fetchPageHeads(rpc, config.root)).map((p) => p.address);
  // Balances only (no data, since a page is about 172 KB).
  const accounts = [config.root, ...pages];
  const balances: bigint[] = [];
  for (let i = 0; i < accounts.length; i += 100) {
    const { value } = await rpc.getMultipleAccounts(accounts.slice(i, i + 100), { encoding: "base64", commitment: "confirmed", dataSlice: { offset: 0, length: 0 } }).send();
    for (const a of value) balances.push(a ? BigInt(a.lamports) : 0n);
  }
  const excess = (lamports: bigint, minimum: bigint) => (lamports > minimum ? lamports - minimum : 0n);
  const rootExcess = excess(balances[0]!, rootMin!);
  const above = pages.map((address, i) => ({ address, excess: excess(balances[i + 1]!, pageMin!) })).filter((p) => p.excess > 0n);
  if (rootExcess === 0n && !above.length) return none;
  const reclaim = async (keys: Address[]) => withRemaining(await getReclaimRentInstructionAsync({ root: config.root }, { programAddress }), keys.map((a) => ({ address: a, role: AccountRole.WRITABLE })));
  // Pages into each instruction while its transaction fits; the root's excess goes with the first.
  const out: Instruction[][] = [];
  let part: Address[] = [];
  for (const p of above) {
    if (part.length && !fitsInOneTransaction([await reclaim([...part, p.address])], feePayer, shape)) {
      out.push([await reclaim(part)]);
      part = [];
    }
    part.push(p.address);
  }
  if (part.length || !out.length) out.push([await reclaim(part)]);
  return { transactions: out, skipped: [] };
}

/** The default key: no keeper set. */
const NO_KEEPER = address("11111111111111111111111111111111");
/** Cached USDC mint per program address, so later pulls batch every read into one call. */
const USDC_MINT_OF = new Map<Address, Address>();
/**
 * Rent-exempt minimum calculator from the Rent sysvar's bytes, as the runtime
 * computes it: (128 + size) x lamports per byte-year x exemption threshold
 * (years). Null if the bytes are not a valid Rent sysvar.
 */
export function rentFrom(data: Uint8Array | null): ((size: number) => bigint) | null {
  if (!data || data.length < 16) return null;
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const perByteYear = v.getBigUint64(0, true);
  const years = v.getFloat64(8, true);
  if (!(years > 0)) return null;
  return (size: number) => BigInt(Math.floor(Number(BigInt(128 + size) * perByteYear) * years));
}

/**
 * The most a pull may set aside for whoever draws it without a proof
 * (lamports, 0.01 SOL). That is hundreds of times the fee of the transaction
 * it pays for, so a larger tip is taken for a mistake (SOL given for lamports).
 */
export const MAX_TIP = 10_000_000n;

/** Solana's base fee per signature (lamports), unchanged since genesis. */
export const SIGNATURE_FEE_REFERENCE = 5_000n;
/** The most a pull's `maxUnitPrice` may be, as a multiple of the live price. Anything above it is taken for a mistake. */
export const MAX_UNIT_PRICE_FACTOR = 2n;
const U64_MAX = 2n ** 64n - 1n;

/**
 * The network fee of a transaction of these instructions paid by `payer`,
 * as the network defines it today, which is SIGNATURE_FEE_REFERENCE lamports
 * for each signature (the fee payer's and each signer's the instructions
 * name), not counting a priority fee. It is computed locally, with no
 * blockhash or fee quote to read.
 */
export function signatureFeeOf(instructions: readonly Instruction[], payer: Address): bigint {
  const signers = new Set<Address>([payer]);
  for (const ix of instructions) for (const a of ix.accounts ?? []) if (isSignerRole(a.role)) signers.add(a.address);
  return SIGNATURE_FEE_REFERENCE * BigInt(signers.size);
}

/** Accounts with their owner, lamports and bytes in one read (null for a missing one). */
async function fetchRawWallets(rpc: Rpc<GetMultipleAccountsApi>, addresses: Address[]) {
  const got = await fetchEncodedAccounts(rpc, addresses, { commitment: "confirmed" });
  return got.map((a) => (a.exists ? { programAddress: a.programAddress, lamports: a.lamports as bigint, data: new Uint8Array(a.data) } : null));
}

/**
 * Settle a drawn pull's unsettled collectibles (permissionless; keepers do it
 * within seconds). Each becomes the player's, held in custody, and its
 * depositor is paid. There is one settle instruction per collectible, packed
 * into as few transactions as fit for `settler` (fitsInOneTransaction, at
 * `version`, 1 by default). `transactions` holds one instruction list per
 * transaction, to send in turn, and `skipped` any drawn collectible whose
 * position is not on chain (MISSING_ACCOUNT). No transactions when nothing is
 * left to settle, and while the guardian's freeze holds (judged by the chain's
 * clock, as the program refuses it with Frozen).
 */
export async function getSettleInstructions(args: {
  rpc: ReadRpc & Rpc<GetMinimumBalanceForRentExemptionApi>; request: Address; settler: TransactionSigner;
  /** Only these draws (their indexes in the pull); default every unsettled one. */
  indexes?: number[];
} & ProgramOptions & TransactionShape): Promise<{ transactions: Instruction[][]; skipped: SkippedCollectible[] }> {
  const { rpc, request, settler, programAddress = VGACHA_PROGRAM_ADDRESS } = args;
  const none = { transactions: [], skipped: [] };
  // Request, config and clock in one read.
  const { config, now, more: [reqRaw] } = await configAndClock(rpc, programAddress, [request]);
  if (!reqRaw || reqRaw.programAddress !== programAddress || now < config.frozenUntil) return none;
  const req = decodePullRequestData(reqRaw.data);
  if (req.status !== RequestStatus.Drawn) return none;
  const wanted = args.indexes ? new Set(args.indexes) : null;
  const open = req.draws.slice(0, req.count).map((d, index) => ({ ...d, index })).filter((d) => !d.settled && (!wanted || wanted.has(d.index)));
  if (!open.length) return none;
  // Positions of the drawn collectibles, in one read.
  const positionKeys = await Promise.all(open.map(async (d) => (await findPositionPda({ asset: d.asset }, { programAddress }))[0]));
  const skipped: SkippedCollectible[] = [];
  const found = (await fetchRawAccounts(rpc, positionKeys)).flatMap((raw, i) => {
    if (raw && raw.programAddress === programAddress) return [{ draw: open[i]!, key: positionKeys[i]!, position: decodePositionData(raw.data) }];
    skipped.push({ asset: open[i]!.asset, error: new VGachaError("MISSING_ACCOUNT", `the drawn collectible ${open[i]!.asset} has no position`) });
    return [];
  });
  if (!found.length) return { transactions: [], skipped };
  // Depositors' USDC accounts, in one read. A missing one is created by the
  // program (rent repaid to the settler from the position's rent); one that
  // cannot receive (frozen, or reassigned) gets the depositor's Owed account
  // instead, which keeps the earnings to claim. A depositor's account can
  // therefore never block a settlement, and the settler pays only the fee.
  const depositors = [...new Set(found.map((f) => f.position.depositor))];
  const atas = await Promise.all(depositors.map((d) => tokenAccountOf(d, config.usdcMint)));
  const ataInfo = await fetchRawAccounts(rpc, atas);
  const owedOf = new Map<Address, Address>();
  const paid = new Set<Address>();
  for (const [i, d] of depositors.entries()) {
    const info = ataInfo[i] ?? null;
    if (info && tokenAccountUsable(info, d, config.usdcMint)) paid.add(d);
    else if (info) owedOf.set(d, (await findOwedPda({ depositor: d }, { programAddress }))[0]);
  }
  const settles = await Promise.all(found.map(async (f): Promise<CostedInstruction> => {
    const { depositor } = f.position;
    const ix = await getSettleInstructionAsync({
      settler, request, player: req.player, depositor, depositorUsdc: atas[depositors.indexOf(depositor)]!,
      usdcMint: config.usdcMint, index: f.draw.index, position: f.key, owed: owedOf.get(depositor),
    }, { programAddress });
    return paid.has(depositor) ? { ...ix, cost: SETTLE_COST.paid } : owedOf.has(depositor) ? { ...ix, cost: SETTLE_COST.owed } : ix;
  }));
  // Ten settles of distinct depositors pass 1,232 bytes (version 0), so as many go in each transaction as fit.
  return { transactions: packGroups(settles.map((ix) => [ix]), settler, [], packShape(args, programAddress)), skipped };
}

/**
 * Whether a token account can receive a payment, as the program checks it:
 * initialized and unfrozen, of `mint`, owned by `owner`. When a depositor's
 * associated account fails this, a payout sent by someone else goes to its
 * Owed account instead.
 */
export function tokenAccountUsable(raw: { programAddress: Address; data: Uint8Array }, owner: Address, mint: Address): boolean {
  if (raw.programAddress !== TOKEN_PROGRAM_ADDRESS || raw.data.length < 109 || raw.data[108] !== 1) return false;
  return addr.decode(raw.data.subarray(0, 32)) === mint && addr.decode(raw.data.subarray(32, 64)) === owner;
}

/** Payout accounts for `depositor`: its associated USDC account, its Owed PDA when that cannot receive, and whether the ATA exists. */
async function payoutAccounts(rpc: ReadRpc, depositor: Address, mint: Address, programAddress: Address) {
  const usdc = await tokenAccountOf(depositor, mint);
  const info = await fetchRawAccount(rpc, usdc);
  const owed = info && !tokenAccountUsable(info, depositor, mint) ? (await findOwedPda({ depositor }, { programAddress }))[0] : undefined;
  return { usdc, owed, exists: !!info };
}

// ------------------------------------------------------------------ collectibles

/**
 * The deposit instructions of each asset, or why the SDK refuses it, from
 * batched reads (getMultipleAccounts, 100 a call): the collectibles; then
 * every pNFT's metadata, token account and token record at once; then every
 * collection's Allowed account and the collection itself at once. A pNFT's
 * metadata is read once, for its collection and its rule set.
 */
async function depositsOf(rpc: ReadRpc, depositor: TransactionSigner, assets: Address[], acceptMinOf: (asset: Address) => bigint, programAddress: Address): Promise<(Instruction[] | VGachaError)[]> {
  const collectibles = await fetchRawAccounts(rpc, assets);
  const kinds = collectibles.map((c) => collectibleKindOf(c ?? null));
  // pNFTs: metadata, the depositor's token account and its token record, three accounts each, in one batched read.
  const pnfts = assets.flatMap((_, i) => (collectibles[i] && kinds[i] != null && kinds[i] !== CollectibleKind.Core ? [i] : []));
  const pnftKeys = await Promise.all(pnfts.map(async (i) => {
    const token = await tokenAccountOf(depositor.address, assets[i]!);
    return [await metadataAddress(assets[i]!), token, await tokenRecordAddress(assets[i]!, token)] as const;
  }));
  const pnftRaws = await fetchRawAccounts(rpc, pnftKeys.flat());
  const pnftOf = new Map(pnfts.map((i, k) => [i, { md: pnftRaws[3 * k] ?? null, held: pnftRaws[3 * k + 1] ?? null, record: pnftRaws[3 * k + 2] ?? null }]));
  const out: (Instruction[] | VGachaError | { collection: Address })[] = assets.map((asset, i) => {
    const collectible = collectibles[i] ?? null;
    if (!collectible || kinds[i] == null) return new VGachaError("NOT_A_COLLECTIBLE", `${asset} is not a Metaplex Core asset or an SPL mint`);
    let collection: Address | null;
    if (kinds[i] === CollectibleKind.Core) {
      if (coreOwner(collectible.data) !== depositor.address) return new VGachaError("NOT_IN_WALLET", "this collectible is not in this wallet");
      collection = coreCollection(collectible.data);
    } else {
      // pNFT: the depositor must hold the unit and its token record must be
      // unlocked (listed or staked elsewhere, it cannot move).
      const { md, held, record } = pnftOf.get(i)!;
      if (!held || held.data.length < 72 || new DataView(held.data.buffer, held.data.byteOffset).getBigUint64(64, true) !== 1n) {
        return new VGachaError("NOT_IN_WALLET", "this collectible is not in this wallet");
      }
      if (record && record.data[0] === 11 && record.data[2] !== 0) {
        return new VGachaError("COLLECTIBLE_LOCKED", "this collectible is locked (listed or delegated elsewhere), so unlock it there first");
      }
      collection = md ? verifiedCollectionOf(md.data) : null;
    }
    if (!collection) return new VGachaError("NO_COLLECTION", "this collectible has no (verified) collection");
    return { collection };
  });
  // Each collection's Allowed account and the collection itself, in one batched read.
  const collections = [...new Set(out.flatMap((o) => (o && "collection" in o ? [o.collection] : [])))];
  const allowedKeys = await Promise.all(collections.map(async (collection) => (await findAllowedPda({ collection }, { programAddress }))[0]));
  const collectionRaws = await fetchRawAccounts(rpc, [...allowedKeys, ...collections]);
  const allowedOf = new Map(collections.map((c, k) => [c, collectionRaws[k] ?? null]));
  const collectionOf = new Map(collections.map((c, k) => [c, collectionRaws[collections.length + k] ?? null]));
  const [authority] = await findAuthorityPda({ programAddress });
  return Promise.all(out.map(async (o, i): Promise<Instruction[] | VGachaError> => {
    if (o instanceof VGachaError || Array.isArray(o)) return o;
    const asset = assets[i]!;
    const { collection } = o;
    const acceptMin = acceptMinOf(asset);
    if (!allowedOf.get(collection)) return new VGachaError("COLLECTION_NOT_ADMITTED", "the pool does not take this collection");
    if (kinds[i] === CollectibleKind.Core) {
      if (coreFrozen(collectibles[i]!.data, collectionOf.get(collection)?.data ?? null)) return new VGachaError("COLLECTIBLE_FROZEN", "its issuer has frozen this collectible, so unfreeze it there first");
      return [await getDepositInstructionAsync({ depositor, asset, collection, acceptMin }, { programAddress })];
    }
    const md = pnftOf.get(i)!.md;
    if (!md) return new VGachaError("MISSING_ACCOUNT", `${asset} has no Token Metadata account`);
    const ix = await getDepositPnftInstructionAsync({ depositor, mint: asset, collection, acceptMin }, { programAddress });
    return [withRemaining(ix, await pnftTransferAccounts(asset, depositor.address, authority, ruleSetOf(md.data)))];
  }));
}

/**
 * Deposit a collectible (Core asset or pNFT, told apart by its account). It
 * enters the draw once the price authority values it. `acceptMin` is the
 * least value accepted (0 for any within the pool's bounds). Below it, the
 * collectible stays out for the depositor to withdraw. Throws before signing
 * for a collectible not in the wallet, locked, without an admitted
 * collection, or frozen by its issuer.
 */
export async function getDepositInstructions(args: { rpc: ReadRpc; depositor: TransactionSigner; asset: Address; acceptMin?: bigint } & ProgramOptions): Promise<Instruction[]> {
  const { rpc, depositor, asset, acceptMin = 0n, programAddress = VGACHA_PROGRAM_ADDRESS } = args;
  const [got] = await depositsOf(rpc, depositor, [asset], () => acceptMin, programAddress);
  if (got instanceof VGachaError) throw got;
  return got!;
}

/** A collectible refused by a many-builder, with the reason (as the single builder would throw it). */
export type SkippedCollectible = { asset: Address; error: VGachaError };

/**
 * Deposit many collectibles (getDepositInstructions for each, with the same
 * `acceptMin`, or each its own from `acceptMins`), packed into as few transactions as fit (at `version`, 1 by default) for
 * `feePayer` (default `depositor`; fitsInOneTransaction), as one instruction
 * list per transaction, to send in turn. A collectible the SDK refuses
 * (not in the wallet, locked, frozen, not admitted) is returned in `skipped`
 * with its VGachaError, and the others are deposited. The accounts are read
 * in batches (three or four getMultipleAccounts calls for up to 100
 * collectibles), not one by one.
 */
export async function getDepositManyInstructions(args: {
  rpc: ReadRpc; depositor: TransactionSigner; assets: Address[]; acceptMin?: bigint;
  /** The least value each collectible named here accepts, in place of `acceptMin` for it (an application that asks it per collectible). */
  acceptMins?: ReadonlyMap<Address, bigint>;
  /** The account that pays the transactions' fees, when not `depositor`. The batches are sized for it. */
  feePayer?: TransactionSigner;
} & ProgramOptions & TransactionShape): Promise<{ transactions: Instruction[][]; skipped: SkippedCollectible[] }> {
  const { rpc, depositor, acceptMin = 0n, acceptMins, feePayer = depositor, programAddress = VGACHA_PROGRAM_ADDRESS } = args;
  for (const [asset, min] of acceptMins ?? []) {
    if (typeof min !== "bigint" || min < 0n || min > U64_MAX) throw new VGachaError("INVALID_OPTIONS", `acceptMins for ${asset} must be 0 to ${U64_MAX} USDC base units`);
  }
  const assets = [...new Set(args.assets)];
  const groups: Instruction[][] = [];
  const skipped: SkippedCollectible[] = [];
  (await depositsOf(rpc, depositor, assets, (asset) => acceptMins?.get(asset) ?? acceptMin, programAddress)).forEach((got, i) => {
    if (got instanceof VGachaError) skipped.push({ asset: assets[i]!, error: got });
    else groups.push(got);
  });
  return { transactions: packGroups(groups, feePayer, [], packShape(args, programAddress)), skipped };
}

/**
 * The withdraw instruction for a position of `owner`'s. One in the draw only
 * becomes Leaving (finish_withdraw sends it later), so a pNFT's Token
 * Metadata accounts are added only for one that leaves at once.
 */
async function withdrawInstruction(
  rpc: Rpc<GetAccountInfoApi>, owner: TransactionSigner, config: Config, pos: { address: Address; data: Position }, collectible: RawAccount,
  page: Address | undefined, usdc: Address, programAddress: Address, metadata?: RawAccount,
): Promise<Instruction> {
  const isPnft = pos.data.kind === CollectibleKind.Pnft;
  const ix = await getWithdrawInstructionAsync({
    depositor: owner, root: config.root, page, position: pos.address, asset: pos.data.asset,
    collection: isPnft ? undefined : currentCollection(collectible, pos.data.collection), depositorUsdc: usdc,
  }, { programAddress });
  if (!isPnft || inDraw(pos.data.status)) return ix;
  const [authority] = await findAuthorityPda({ programAddress });
  // The metadata read beforehand (a batch), else now.
  if (metadata === undefined) return withRemaining(ix, await pnftTail(rpc, pos.data.asset, authority, owner.address));
  if (!metadata) throw new VGachaError("MISSING_ACCOUNT", `${pos.data.asset} has no Token Metadata account`);
  return withRemaining(ix, await pnftTransferAccounts(pos.data.asset, authority, owner.address, ruleSetOf(metadata.data)));
}

/**
 * Withdraw a collectible with its earnings (any status; a won collectible is
 * withdrawn by its winner). One in the draw becomes Leaving and goes out once
 * no draw is pending (completed by getFinishWithdrawInstructions, which
 * keepers send within seconds); any other leaves at once. One frozen by its
 * issuer pays its earnings and stays in custody until it can move. Throws
 * POSITION_DRAWN for one just drawn in a pull (the player's once settled).
 */
export async function getWithdrawInstructions(args: { rpc: ReadRpc; owner: TransactionSigner; asset: Address } & ProgramOptions): Promise<Instruction[]> {
  const { rpc, owner, asset, programAddress = VGACHA_PROGRAM_ADDRESS } = args;
  const [config, pos, collectible] = await Promise.all([configOf(rpc, programAddress), positionOf(rpc, asset, programAddress), fetchRawAccount(rpc, asset)]);
  if (pos.data.depositor !== owner.address) throw new VGachaError("NOT_YOURS", "this collectible is not yours in the pool");
  const page = inDraw(pos.data.status) ? (await fetchPageAddresses(rpc, config.root, [pos.data.page])).get(pos.data.page) : undefined;
  if (page && !(await holdsItsSlot(rpc, page, pos.data))) throw drawnError(asset);
  const usdc = await tokenAccountOf(owner.address, config.usdcMint);
  const ata = await getCreateAssociatedTokenIdempotentInstructionAsync({ payer: owner, owner: owner.address, mint: config.usdcMint, ata: usdc, tokenProgram: TOKEN_PROGRAM_ADDRESS });
  return [ata, await withdrawInstruction(rpc, owner, config, pos, collectible, page, usdc, programAddress)];
}

/**
 * Withdraw many collectibles (as getWithdrawInstructions), with batched
 * reads, packed into as few transactions as fit (at `version`, 1 by default) for
 * `feePayer` (default `owner`; fitsInOneTransaction), as one instruction list
 * per transaction, to send in turn. The owner's USDC account is created in
 * the first only when it is missing. Collectibles not in the pool, not the
 * owner's, or just drawn in a pull are returned in `skipped` with their
 * VGachaError (NOT_IN_POOL, NOT_YOURS, POSITION_DRAWN). Throws
 * USDC_ACCOUNT_UNUSABLE when the owner's USDC account cannot take a payment.
 */
export async function getWithdrawManyInstructions(args: {
  rpc: ReadRpc & Rpc<GetProgramAccountsApi>; owner: TransactionSigner; assets: Address[];
  /** The account that pays the transactions' fees, when not `owner`. The batches are sized for it. */
  feePayer?: TransactionSigner;
} & ProgramOptions & TransactionShape): Promise<{ transactions: Instruction[][]; skipped: SkippedCollectible[] }> {
  const { rpc, owner, feePayer = owner, programAddress = VGACHA_PROGRAM_ADDRESS } = args;
  const assets = [...new Set(args.assets)];
  const config = await configOf(rpc, programAddress);
  const keys = await Promise.all(assets.map(async (asset) => (await findPositionPda({ asset }, { programAddress }))[0]));
  const [raws, collectibles] = await Promise.all([fetchRawAccounts(rpc, keys), fetchRawAccounts(rpc, assets)]);
  const skipped: SkippedCollectible[] = [];
  const mine: { pos: { address: Address; data: Position }; collectible: RawAccount }[] = [];
  raws.forEach((raw, i) => {
    const asset = assets[i]!;
    const data = raw && raw.programAddress === programAddress ? decodePositionData(raw.data) : null;
    if (!data) skipped.push({ asset, error: new VGachaError("NOT_IN_POOL", `no position for ${asset}, so it is not in the pool`) });
    else if (data.depositor !== owner.address) skipped.push({ asset, error: new VGachaError("NOT_YOURS", "this collectible is not yours in the pool") });
    else mine.push({ pos: { address: keys[i]!, data }, collectible: collectibles[i] ?? null });
  });
  // The program refuses the withdrawal of collectibles drawn and not settled yet (PositionDrawn).
  const drawing = mine.filter((m) => inDraw(m.pos.data.status));
  const pages = await fetchPageAddresses(rpc, config.root, drawing.map((m) => m.pos.data.page));
  const unsettled = drawing.length ? await fetchUnsettledAssets(rpc, { programAddress }) : new Set<Address>();
  const going = mine.filter((m) => {
    if (!(inDraw(m.pos.data.status) && unsettled.has(m.pos.data.asset))) return true;
    skipped.push({ asset: m.pos.data.asset, error: drawnError(m.pos.data.asset) });
    return false;
  });
  if (!going.length) return { transactions: [], skipped };
  const usdc = await tokenAccountOf(owner.address, config.usdcMint);
  const info = await fetchRawAccount(rpc, usdc);
  if (info && !tokenAccountUsable(info, owner.address, config.usdcMint)) {
    throw new VGachaError("USDC_ACCOUNT_UNUSABLE", "your USDC account cannot take a payment (frozen, or another owner's)");
  }
  // The metadata of every pNFT leaving at once, in one batched read (its rule set goes in its transfer).
  const leavingPnfts = going.filter((m) => m.pos.data.kind === CollectibleKind.Pnft && !inDraw(m.pos.data.status));
  const metadata = await fetchRawAccounts(rpc, await Promise.all(leavingPnfts.map((m) => metadataAddress(m.pos.data.asset))));
  const metadataOf = new Map(leavingPnfts.map((m, i) => [m.pos.data.asset, metadata[i] ?? null]));
  const groups: Instruction[][] = [];
  for (const m of going) {
    groups.push([await withdrawInstruction(rpc, owner, config, m.pos, m.collectible, inDraw(m.pos.data.status) ? pages.get(m.pos.data.page) : undefined, usdc, programAddress, metadataOf.get(m.pos.data.asset))]);
  }
  const ata = info ? [] : [await getCreateAssociatedTokenIdempotentInstructionAsync({ payer: owner, owner: owner.address, mint: config.usdcMint, ata: usdc, tokenProgram: TOKEN_PROGRAM_ADDRESS })];
  return { transactions: packGroups(groups, feePayer, ata, packShape(args, programAddress)), skipped };
}

/**
 * Claim what a collectible in the draw has earned, and it stays in the draw.
 * Throws POSITION_DRAWN for one just drawn in a pull (its earnings go to its
 * depositor at settlement).
 */
export async function getClaimInstructions(args: { rpc: ReadRpc; owner: TransactionSigner; asset: Address } & ProgramOptions): Promise<Instruction[]> {
  const { rpc, owner, asset, programAddress = VGACHA_PROGRAM_ADDRESS } = args;
  const [config, pos] = await Promise.all([configOf(rpc, programAddress), positionOf(rpc, asset, programAddress)]);
  if (!inDraw(pos.data.status)) throw new VGachaError("NOT_EARNING", "only a collectible in the draw earns, so there is nothing to claim");
  const page = (await fetchPageAddresses(rpc, config.root, [pos.data.page])).get(pos.data.page)!;
  if (!(await holdsItsSlot(rpc, page, pos.data))) throw drawnError(asset);
  const usdc = await tokenAccountOf(owner.address, config.usdcMint);
  return [
    await getCreateAssociatedTokenIdempotentInstructionAsync({ payer: owner, owner: owner.address, mint: config.usdcMint, ata: usdc, tokenProgram: TOKEN_PROGRAM_ADDRESS }),
    await getClaimInstructionAsync({ depositor: owner, page, position: pos.address, depositorUsdc: usdc }, { programAddress }),
  ];
}

/**
 * Claim the earnings of many collectibles, one payment per transaction.
 * Returns one instruction list per transaction, each filled while it fits
 * one transaction as createSender builds it at `version` (1 by default) for `feePayer` (default `owner`;
 * fitsInOneTransaction) and up to MAX_CLAIM_BATCH. The owner's USDC account
 * is created in the first only when it is missing. Collectibles not in the
 * draw, not the owner's, or just drawn in a pull (their earnings go to their
 * depositor at settlement; one of them would fail its whole batch) are
 * returned in `skipped` with their VGachaError (NOT_IN_POOL, NOT_YOURS,
 * NOT_EARNING, POSITION_DRAWN). Throws USDC_ACCOUNT_UNUSABLE when the
 * owner's USDC account cannot take a payment.
 */
export async function getClaimManyInstructions(args: {
  rpc: ReadRpc & Rpc<GetProgramAccountsApi>; owner: TransactionSigner; assets: Address[];
  /** The account that pays the transactions' fees, when not `owner`. The batches are sized for it. */
  feePayer?: TransactionSigner;
} & ProgramOptions & TransactionShape): Promise<{ transactions: Instruction[][]; skipped: SkippedCollectible[] }> {
  const { rpc, owner, feePayer = owner, programAddress = VGACHA_PROGRAM_ADDRESS } = args;
  const shape = packShape(args, programAddress);
  // Each collectible once, because the program refuses a batch naming a position twice (BadBatch).
  const assets = [...new Set(args.assets)];
  const config = await configOf(rpc, programAddress);
  const keys = await Promise.all(assets.map(async (asset) => (await findPositionPda({ asset }, { programAddress }))[0]));
  const raws = await fetchRawAccounts(rpc, keys);
  const earning: { asset: Address; position: Address; page: number }[] = [], skipped: SkippedCollectible[] = [];
  raws.forEach((raw, i) => {
    const asset = assets[i]!;
    const pos = raw && raw.programAddress === programAddress ? decodePositionData(raw.data) : null;
    if (!pos) skipped.push({ asset, error: new VGachaError("NOT_IN_POOL", `no position for ${asset}, so it is not in the pool`) });
    else if (pos.depositor !== owner.address) skipped.push({ asset, error: new VGachaError("NOT_YOURS", "this collectible is not yours in the pool") });
    else if (!inDraw(pos.status)) skipped.push({ asset, error: new VGachaError("NOT_EARNING", "only a collectible in the draw earns, so there is nothing to claim") });
    else earning.push({ asset, position: keys[i]!, page: pos.page });
  });
  // Drawn and not settled yet: still Live or Leaving, but out of their slots (PositionDrawn).
  const unsettled = earning.length ? await fetchUnsettledAssets(rpc, { programAddress }) : new Set<Address>();
  const live = earning.filter((c) => !unsettled.has(c.asset));
  skipped.push(...earning.filter((c) => unsettled.has(c.asset)).map((c) => ({ asset: c.asset, error: drawnError(c.asset) })));
  if (!live.length) return { transactions: [], skipped };
  const pages = await fetchPageAddresses(rpc, config.root, live.map((c) => c.page));
  const usdc = await tokenAccountOf(owner.address, config.usdcMint);
  const info = await fetchRawAccount(rpc, usdc);
  if (info && !tokenAccountUsable(info, owner.address, config.usdcMint)) {
    throw new VGachaError("USDC_ACCOUNT_UNUSABLE", "your USDC account cannot take a payment (frozen, or another owner's)");
  }
  const ata = info ? [] : [await getCreateAssociatedTokenIdempotentInstructionAsync({ payer: owner, owner: owner.address, mint: config.usdcMint, ata: usdc, tokenProgram: TOKEN_PROGRAM_ADDRESS })];
  const claim = await getClaimManyInstructionAsync({ depositor: owner, depositorUsdc: usdc }, { programAddress });
  // Remaining accounts in (page, position) pairs, as the program reads them.
  const build = (part: typeof live, first: boolean) => [...(first ? ata : []), withRemaining(claim, part.flatMap((c) => [
    { address: pages.get(c.page)!, role: AccountRole.READONLY }, { address: c.position, role: AccountRole.WRITABLE },
  ]))];
  const transactions: Instruction[][] = [];
  let part: typeof live = [];
  for (const collectible of live) {
    const next = [...part, collectible];
    if (part.length && (next.length > MAX_CLAIM_BATCH || !fitsInOneTransaction(build(next, !transactions.length), feePayer, shape))) {
      transactions.push(build(part, !transactions.length));
      part = [collectible];
    } else part = next;
  }
  if (part.length) transactions.push(build(part, !transactions.length));
  return { transactions, skipped };
}

/** Relist a collectible won and held for `owner` back into the pool as theirs. A keeper then reloads it into the draw. */
export async function getRelistInstructions(args: { rpc: Rpc<GetAccountInfoApi>; owner: TransactionSigner; asset: Address } & ProgramOptions): Promise<Instruction[]> {
  const { rpc, owner, asset, programAddress = VGACHA_PROGRAM_ADDRESS } = args;
  const pos = await positionOf(rpc, asset, programAddress);
  if (pos.data.status !== PositionStatus.Held || pos.data.depositor !== owner.address) throw new VGachaError("NOT_HELD", "this collectible is not held for you");
  // The config tracks parked collectibles (ParkedFirst).
  const [config] = await findConfigPda({ programAddress });
  return [getRelistInstruction({ owner, position: pos.address, config }, { programAddress })];
}

// ------------------------------------------------------------------ keepers (permissionless)

/**
 * Complete a Leaving withdrawal once no draw is pending. The collectible and
 * earnings go to the depositor. The caller pays only the fee (a missing USDC
 * account is created by the program and repaid from the position's rent).
 * Empty when the program would refuse it: no such position, not Leaving, a
 * draw pending (DrawPending), the guardian's freeze (by the chain's clock),
 * or just drawn in a pull (it becomes the player's at settlement).
 */
export async function getFinishWithdrawInstructions(args: { rpc: ReadRpc; caller: TransactionSigner; asset: Address } & ProgramOptions): Promise<Instruction[]> {
  const { rpc, caller, asset, programAddress = VGACHA_PROGRAM_ADDRESS } = args;
  const [{ config, now, more: [collectible] }, pos] = await Promise.all([configAndClock(rpc, programAddress, [asset]), positionOrNull(rpc, asset, programAddress)]);
  if (!pos || pos.data.status !== PositionStatus.Leaving || config.pendingRequests > 0 || now < config.frozenUntil) return [];
  const page = (await fetchPageAddresses(rpc, config.root, [pos.data.page])).get(pos.data.page)!;
  if (!(await holdsItsSlot(rpc, page, pos.data))) return [];
  const pay = await payoutAccounts(rpc, pos.data.depositor, config.usdcMint, programAddress);
  const isPnft = pos.data.kind === CollectibleKind.Pnft;
  const ix = await getFinishWithdrawInstructionAsync({
    caller, depositor: pos.data.depositor, root: config.root, page, position: pos.address, asset,
    collection: isPnft ? undefined : currentCollection(collectible ?? null, pos.data.collection), depositorUsdc: pay.usdc, usdcMint: config.usdcMint, owed: pay.owed,
  }, { programAddress });
  if (!isPnft) return [ix];
  const [authority] = await findAuthorityPda({ programAddress });
  return [withRemaining(ix, await pnftTail(rpc, asset, authority, pos.data.depositor))];
}

/**
 * Set aside a Leaving withdrawal that cannot complete (its issuer blocks the
 * transfer without freezing it, or its depositor made the delivery fail),
 * which would otherwise hold back every pull (ExitsFirst). The collectible
 * leaves the draw and stays in custody as Stuck for its depositor to take out,
 * its earnings paid to the depositor (or its Owed). Permissionless once the
 * withdrawal has waited STRAND_AFTER_SECS of the pool's running time
 * (strandDue, by the chain's clock; the pool's keeper may do it at once),
 * with no draw pending. Send it only after getFinishWithdrawInstructions'
 * transaction failed, since a withdrawal that can complete should do so. Empty while the
 * program would refuse it (not Leaving, not due, a draw pending, frozen, or
 * just drawn in a pull). A missing depositor USDC account is created at the
 * caller's cost only when there are earnings to pay.
 */
export async function getStrandLeavingInstructions(args: { rpc: ReadRpc; caller: TransactionSigner; asset: Address } & ProgramOptions): Promise<Instruction[]> {
  const { rpc, caller, asset, programAddress = VGACHA_PROGRAM_ADDRESS } = args;
  const [{ config, now }, pos] = await Promise.all([configAndClock(rpc, programAddress), positionOrNull(rpc, asset, programAddress)]);
  if (!pos || pos.data.status !== PositionStatus.Leaving || config.pendingRequests > 0 || config.leavingCount === 0 || now < config.frozenUntil) return [];
  const keeper = config.keeper !== NO_KEEPER && caller.address === config.keeper;
  if (!keeper && !strandDue(pos.data.waitingSince, config, now)) return [];
  const page = (await fetchPageAddresses(rpc, config.root, [pos.data.page])).get(pos.data.page)!;
  if (!(await holdsItsSlot(rpc, page, pos.data))) return [];
  const pay = await payoutAccounts(rpc, pos.data.depositor, config.usdcMint, programAddress);
  const ix = await getStrandLeavingInstructionAsync({
    caller, depositor: pos.data.depositor, root: config.root, page, position: pos.address, depositorUsdc: pay.usdc, owed: pay.owed,
  }, { programAddress });
  return [...(await missingPayoutAccount(caller, pos.data, config, pay)), ix];
}

/**
 * Put a Parked collectible (relisted, or valued while a pull was pending)
 * back into the draw (permissionless, no draw pending, not paused). The
 * program returns one that cannot come back to its owner as Held (its
 * collection no longer admitted, its issuer froze or took it, or its value
 * outside the pool's bounds), and rests one valued under the resting line.
 * Parked collectibles that have waited QUEUE_GRACE_SECS hold back every pull
 * (ParkedFirst) until they are back in. The page is chosen as the program
 * requires, which means one with a freed slot if any page has one, or else the
 * root's last page while it has a never-used slot. When the last page is full and the
 * collectible will take a slot, the transaction also creates the next page
 * and registers it (add_page), its rent fronted by `caller` and repaid by
 * the program from the pool's rent fund in the same instruction (refused,
 * RentFundShort, if the fund cannot cover it). One going back to its owner
 * or resting opens none (it needs no slot, and a page is about 1.2 SOL of
 * the fund). Empty while the program would refuse it (no such position, not
 * Parked, paused, frozen by the chain's clock, or a draw pending).
 */
export async function getReloadParkedInstructions(args: {
  rpc: ReadRpc & Rpc<GetMinimumBalanceForRentExemptionApi>; caller: TransactionSigner; asset: Address;
} & ProgramOptions): Promise<Instruction[]> {
  const { rpc, caller, asset, programAddress = VGACHA_PROGRAM_ADDRESS } = args;
  const [{ config, now, more: [collectible] }, pos] = await Promise.all([configAndClock(rpc, programAddress, [asset]), positionOrNull(rpc, asset, programAddress)]);
  if (!pos || pos.data.status !== PositionStatus.Parked || config.paused || config.pendingRequests > 0 || now < config.frozenUntil) return [];
  const isPnft = pos.data.kind === CollectibleKind.Pnft;
  const [authority] = await findAuthorityPda({ programAddress });
  const [allowed] = await findAllowedPda({ collection: pos.data.collection }, { programAddress });
  // What the program reads to decide (reload_parked): its collection still admitted, the collectible held, its value in bounds.
  const current = isPnft ? undefined : currentCollection(collectible ?? null, pos.data.collection);
  const [allowedAcc, held, collectionAcc] = await fetchRawAccounts(rpc, [
    allowed, isPnft ? await tokenAccountOf(authority, asset) : asset, ...(current ? [current] : []),
  ]);
  const admitted = !!allowedAcc && allowedAcc.programAddress === programAddress && ALLOWED_COLLECTION_DISCRIMINATOR.every((b, i) => allowedAcc.data[i] === b)
    && ((a) => a.collection === pos.data.collection && a.kind === pos.data.kind)(decodeAllowedCollectionData(allowedAcc.data));
  const state = isPnft
    ? pnftCollectibleState(held ?? null, asset, authority)
    : coreCollectibleState(held ?? null, collectionAcc?.programAddress === MPL_CORE_PROGRAM_ADDRESS ? collectionAcc.data : null, authority);
  // It takes a slot only if it comes back (admitted, held) and its value lets it in (within the bounds, not under the resting line).
  const value = pos.data.value;
  const enters = admitted && state === "movable" && value >= config.minValue && value <= config.maxValue && value > 0n && !isUnderRestLine(value, config);
  const heads = await fetchPageHeads(rpc, config.root);
  const last = heads.at(-1);
  if (!last) throw new VGachaError("MISSING_ACCOUNT", "the pool's root lists no page");
  const room = enters ? (heads.find((h) => h.freeLen > 0) ?? (last.nextUnused < config.pageSlots ? last : null)) : last;
  const pre: Instruction[] = [];
  let page = room?.address;
  if (!page) {
    // Every page is full, so open the next one in the same transaction, as the pool's bot does.
    const fresh = await generateKeyPairSigner();
    const lamports = await rpc.getMinimumBalanceForRentExemption(BigInt(getPageSize())).send();
    pre.push(
      createAccountInstruction(caller, fresh, lamports, getPageSize(), programAddress),
      await getAddPageInstructionAsync({ payer: caller, root: config.root, lastPage: last.address, newPage: fresh }, { programAddress }),
    );
    page = fresh.address;
  }
  const ix = await getReloadParkedInstructionAsync({
    caller, root: config.root, page, position: pos.address, asset, allowed, collection: current,
  }, { programAddress });
  if (!isPnft) return [...pre, ix];
  // A pNFT is read where the pool holds it, so its Token Metadata accounts run from the pool to the pool.
  const md = await fetchRawAccount(rpc, await metadataAddress(asset));
  return [...pre, withRemaining(ix, await pnftTransferAccounts(asset, authority, authority, md ? ruleSetOf(md.data) : null))];
}

/**
 * Return a Parked collectible that could not go back into the draw to its
 * owner, as Held (permissionless; only its status changes). The bot reloads
 * parked collectibles within seconds of a moment with no pull pending, so one
 * still parked after STRAND_AFTER_SECS of the pool's running time (strandDue,
 * by the chain's clock) cannot re-enter, and would hold back every pull
 * (ParkedFirst). Send it only after getReloadParkedInstructions' transaction
 * failed. Empty until due, and while paused or frozen.
 */
export async function getStrandParkedInstructions(args: { rpc: ReadRpc; caller: TransactionSigner; asset: Address } & ProgramOptions): Promise<Instruction[]> {
  const { rpc, caller, asset, programAddress = VGACHA_PROGRAM_ADDRESS } = args;
  const [{ config, now }, pos] = await Promise.all([configAndClock(rpc, programAddress), positionOrNull(rpc, asset, programAddress)]);
  if (!pos || pos.data.status !== PositionStatus.Parked || config.paused || now < config.frozenUntil) return [];
  if (!strandDue(pos.data.waitingSince, config, now)) return [];
  return [await getStrandParkedInstructionAsync({ caller, position: pos.address }, { programAddress })];
}

/**
 * The depositor's associated USDC account to create before a payout a third
 * party sends (rest, evict_blocked, strand_leaving), only when it is missing
 * and there are earnings to pay. With nothing owed the program takes the bare
 * address (pay_or_owe), so nobody pays rent for an account it does not need.
 */
async function missingPayoutAccount(
  caller: TransactionSigner, pos: Position, config: Config, pay: { usdc: Address; exists: boolean },
): Promise<Instruction[]> {
  if (pay.exists || positionEarnings(config, pos) === 0n) return [];
  return [await getCreateAssociatedTokenIdempotentInstructionAsync({ payer: caller, owner: pos.depositor, mint: config.usdcMint, ata: pay.usdc, tokenProgram: TOKEN_PROGRAM_ADDRESS })];
}

/** State of a collectible in custody (held, frozen, gone or unknown), read from its own account. */
export async function fetchCollectibleState(args: { rpc: ReadRpc; asset: Address } & ProgramOptions): Promise<CollectibleState> {
  const { rpc, asset, programAddress = VGACHA_PROGRAM_ADDRESS } = args;
  const pos = await positionOf(rpc, asset, programAddress);
  const [authority] = await findAuthorityPda({ programAddress });
  if (pos.data.kind === CollectibleKind.Pnft) return pnftCollectibleState(await fetchRawAccount(rpc, await tokenAccountOf(authority, asset)), asset, authority);
  const collectible = await fetchRawAccount(rpc, asset);
  const now = currentCollection(collectible, pos.data.collection);
  const collection = now ? await fetchRawAccount(rpc, now) : null;
  return coreCollectibleState(collectible ?? null, collection?.programAddress === MPL_CORE_PROGRAM_ADDRESS ? collection.data : null, authority);
}

/**
 * Every collectible in the draw that its issuer froze, moved or burned (what
 * a keeper evicts), found with batched reads, from `positions` when given,
 * or else from a scan of the Live and the Leaving ones.
 */
export async function findBlockedCollectibles(args: {
  rpc: ReadRpc & Rpc<GetProgramAccountsApi>;
  /** The positions in the draw (Live and Leaving), when a scan already read them (a keeper's round), so no scan is needed. */
  positions?: readonly { data: Position }[];
} & ProgramOptions): Promise<{ asset: Address; state: "frozen" | "gone" }[]> {
  const { rpc, programAddress = VGACHA_PROGRAM_ADDRESS } = args;
  const [authority] = await findAuthorityPda({ programAddress });
  const positions = (args.positions ?? [
    ...(await fetchPositions(rpc, { status: PositionStatus.Live, programAddress })),
    ...(await fetchPositions(rpc, { status: PositionStatus.Leaving, programAddress })),
  ]).map((p) => p.data).filter((p) => inDraw(p.status));
  if (!positions.length) return [];
  const keyOf = async (p: Position) => (p.kind === CollectibleKind.Pnft ? tokenAccountOf(authority, p.asset) : p.asset);
  const collectibleKeys = await Promise.all(positions.map(keyOf));
  const raws = await fetchRawAccounts(rpc, collectibleKeys);
  // Each Core asset's collection now (it may have moved since the deposit), as the program reads it.
  const current = positions.map((p, i) => (p.kind === CollectibleKind.Core ? currentCollection(raws[i] ?? null, p.collection) : undefined));
  const collections = [...new Set(current.filter((c): c is Address => c != null))];
  const collectionRaws = await fetchRawAccounts(rpc, collections);
  const collectionData = new Map(collections.map((c, i) => {
    const raw = collectionRaws[i];
    return [c, raw && raw.programAddress === MPL_CORE_PROGRAM_ADDRESS ? raw.data : null] as const;
  }));
  const out: { asset: Address; state: "frozen" | "gone" }[] = [];
  positions.forEach((p, i) => {
    const now = current[i];
    const state = p.kind === CollectibleKind.Pnft
      ? pnftCollectibleState(raws[i] ?? null, p.asset, authority)
      : coreCollectibleState(raws[i] ?? null, now ? (collectionData.get(now) ?? null) : null, authority);
    if (state === "frozen" || state === "gone") out.push({ asset: p.asset, state });
  });
  return out;
}

/**
 * Remove from the draw a collectible its issuer froze, moved or burned, so no
 * player pays for it (permissionless, once no draw is pending, since the
 * program refuses it during one with DrawPending). Empty for a collectible that can still
 * move, one just drawn in a pull (the player's at settlement), or while a
 * draw is pending or the guardian's freeze holds (the program would refuse
 * it). A missing depositor USDC account is created at the caller's cost only
 * when there are earnings to pay.
 */
export async function getEvictBlockedInstructions(args: { rpc: ReadRpc; caller: TransactionSigner; asset: Address } & ProgramOptions): Promise<Instruction[]> {
  const { rpc, caller, asset, programAddress = VGACHA_PROGRAM_ADDRESS } = args;
  const [{ config, now }, pos] = await Promise.all([configAndClock(rpc, programAddress), positionOrNull(rpc, asset, programAddress)]);
  if (!pos || config.pendingRequests > 0 || !inDraw(pos.data.status) || now < config.frozenUntil) return [];
  const state = await fetchCollectibleState({ rpc, asset, programAddress });
  if (state !== "frozen" && state !== "gone") return [];
  const page = (await fetchPageAddresses(rpc, config.root, [pos.data.page])).get(pos.data.page)!;
  if (!(await holdsItsSlot(rpc, page, pos.data))) return [];
  const [pay, collectible] = await Promise.all([payoutAccounts(rpc, pos.data.depositor, config.usdcMint, programAddress), fetchRawAccount(rpc, asset)]);
  const isPnft = pos.data.kind === CollectibleKind.Pnft;
  const ix = await getEvictBlockedInstructionAsync({
    caller, depositor: pos.data.depositor, root: config.root, page, position: pos.address, asset,
    collection: isPnft ? undefined : currentCollection(collectible, pos.data.collection), depositorUsdc: pay.usdc, owed: pay.owed,
  }, { programAddress });
  // Create a missing USDC account so the depositor is paid directly (only
  // when there is something to pay); an unusable one routes the earnings to
  // its Owed account.
  const pre = await missingPayoutAccount(caller, pos.data, config, pay);
  if (!isPnft) return [...pre, ix];
  const [authority] = await findAuthorityPda({ programAddress });
  return [...pre, withRemaining(ix, await pnftTail(rpc, asset, authority, pos.data.depositor))];
}

/**
 * Rest a collectible in the draw valued under the resting line (half the
 * entry minimum). It leaves the draw with its earnings paid to its depositor
 * (or its Owed), and waits in custody until valued back at or above the line
 * (permissionless, once no draw is pending, since the program refuses it
 * during one with DrawPending). Empty for one the program would refuse (not in the
 * draw, at or above the line, just drawn in a pull, a draw pending, or the
 * guardian's freeze). A
 * missing depositor USDC account is created at the caller's cost only when
 * there are earnings to pay.
 */
export async function getRestInstructions(args: { rpc: ReadRpc; caller: TransactionSigner; asset: Address } & ProgramOptions): Promise<Instruction[]> {
  const { rpc, caller, asset, programAddress = VGACHA_PROGRAM_ADDRESS } = args;
  const [{ config, now }, pos] = await Promise.all([configAndClock(rpc, programAddress), positionOrNull(rpc, asset, programAddress)]);
  if (!pos || config.pendingRequests > 0 || pos.data.status !== PositionStatus.Live || !isUnderRestLine(pos.data.value, config) || now < config.frozenUntil) return [];
  const page = (await fetchPageAddresses(rpc, config.root, [pos.data.page])).get(pos.data.page)!;
  if (!(await holdsItsSlot(rpc, page, pos.data))) return [];
  const pay = await payoutAccounts(rpc, pos.data.depositor, config.usdcMint, programAddress);
  const ix = await getRestInstructionAsync({
    caller, depositor: pos.data.depositor, root: config.root, page, position: pos.address, depositorUsdc: pay.usdc, owed: pay.owed,
  }, { programAddress });
  // Create a missing USDC account so the depositor is paid directly (only
  // when there is something to pay); an unusable one routes the earnings to
  // its Owed account.
  return [...(await missingPayoutAccount(caller, pos.data, config, pay)), ix];
}

/**
 * The collection a Core collectible is in now (it may have changed since the
 * deposit), as the program reads it to move the asset; `recorded` when the
 * account is not a readable Core asset.
 */
function currentCollection(collectible: { programAddress: Address; data: Uint8Array } | null, recorded: Address): Address | undefined {
  if (!collectible || collectible.programAddress !== MPL_CORE_PROGRAM_ADDRESS || collectible.data[0] !== 1) return recorded;
  return coreCollection(collectible.data) ?? undefined;
}

/**
 * Claim `owner`'s Owed balance (payouts that could not reach its USDC account)
 * to its associated USDC account (created if missing), or to `usdcAccount`
 * when the associated one cannot receive. Empty when nothing is owed. Works
 * while the pool is paused.
 */
export async function getClaimOwedInstructions(args: { rpc: ReadRpc; owner: TransactionSigner; usdcAccount?: Address } & ProgramOptions): Promise<Instruction[]> {
  const { rpc, owner, usdcAccount, programAddress = VGACHA_PROGRAM_ADDRESS } = args;
  const [owedAddress] = await findOwedPda({ depositor: owner.address }, { programAddress });
  const [config, owed] = await Promise.all([configOf(rpc, programAddress), fetchMaybeOwed(rpc, owedAddress, { commitment: "confirmed" })]);
  if (!owed.exists || owed.data.amount === 0n) return [];
  const pay = usdcAccount ?? await tokenAccountOf(owner.address, config.usdcMint);
  const info = usdcAccount ? null : await fetchRawAccount(rpc, pay);
  if (!usdcAccount && info && !tokenAccountUsable(info, owner.address, config.usdcMint)) {
    throw new VGachaError("USDC_ACCOUNT_UNUSABLE", "your USDC account cannot take a payment (frozen, or another owner's), so pass usdcAccount, another USDC account of yours");
  }
  const pre = !usdcAccount && !info ? [await getCreateAssociatedTokenIdempotentInstructionAsync({ payer: owner, owner: owner.address, mint: config.usdcMint, ata: pay, tokenProgram: TOKEN_PROGRAM_ADDRESS })] : [];
  return [...pre, await getClaimOwedInstructionAsync({ depositor: owner, owed: owedAddress, depositorUsdc: pay }, { programAddress })];
}
