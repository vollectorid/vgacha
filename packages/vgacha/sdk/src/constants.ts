/**
 * Constants compiled into the program (they change only with a new program
 * release and SDK version). Runtime settings (prices, fees, bounds, timeout,
 * VRF key) are always read from the chain.
 */
import { address, type Address } from "@solana/kit";

export { VGACHA_PROGRAM_ADDRESS } from "./generated/programs/index.js";

/** A position's status (Position.status). */
export const PositionStatus = {
  /** In the draw, earning. */
  Live: 0,
  /** Out of the draw, waiting to go back in (relisted, or valued during a draw). */
  Parked: 1,
  /** In custody and out of the draw, because its issuer froze it (or its withdrawal was set aside). Its owner withdraws it once it can move. */
  Stuck: 2,
  /** Withdrawal requested from the draw. It is still in the draw, and leaves once no draw is pending. */
  Leaving: 3,
  /** Deposited, waiting for its first value from the price authority. */
  Pricing: 4,
  /** Won by a player and held in custody until they withdraw or relist it. */
  Held: 5,
  /**
   * In custody and out of the draw, with its earnings paid, because its value
   * fell under the resting line (half the entry minimum). It is still valued
   * as the market moves, and once valued back at or above the line it goes
   * back in. It can be withdrawn at once.
   */
  Resting: 6,
} as const;
export type PositionStatus = (typeof PositionStatus)[keyof typeof PositionStatus];

/** A pull request's status (PullRequest.status). */
export const RequestStatus = { Awaiting: 0, Drawn: 1 } as const;
export type RequestStatus = (typeof RequestStatus)[keyof typeof RequestStatus];

/** A collectible's standard, either Metaplex Core or a Token Metadata programmable NFT. */
export const CollectibleKind = { Core: 0, Pnft: 1 } as const;
export type CollectibleKind = (typeof CollectibleKind)[keyof typeof CollectibleKind];

/**
 * Seconds new pulls may still join once a withdrawal or a parked (relisted)
 * collectible waits. After that, they are refused until the withdrawals
 * complete (ExitsFirst) or the parked collectibles are back in the draw
 * (ParkedFirst). The program's QUEUE_GRACE_SECS.
 */
export const QUEUE_GRACE_SECS = 60n;
/**
 * Seconds withdrawals asked for with no pull pending hold new pulls back from
 * the first of them (ExitsFirst), so the pool's bot completes them before a
 * new pull can draw them. The program's EXIT_PRIORITY_SECS.
 */
export const EXIT_PRIORITY_SECS = 10n;
/**
 * Longest guardian freeze, in seconds (the program's FREEZE_SECS). While
 * frozen nothing moves (pulls, draws, deposits, pricing, withdrawals,
 * claims), and the freeze ends by itself.
 */
export const FREEZE_SECS = 864_000n;
/**
 * Seconds the pool stays open after a freeze before the guardian may freeze
 * it again (the program's FREEZE_OPEN_SECS), so withdrawals and claims always
 * get this window.
 */
export const FREEZE_OPEN_SECS = 259_200n;
/**
 * Seconds new pulls may still join after the price authority opens a reprice
 * window (the program's REPRICE_GRACE_SECS). After that they are refused
 * (RepricesFirst) until it ends, so collectibles in the draw can be repriced.
 */
export const REPRICE_GRACE_SECS = 30n;
/** The longest a reprice window lasts, from when it opened (the program's REPRICE_HOLD_SECS). */
export const REPRICE_HOLD_SECS = 300n;
/** Seconds after a reprice window ends before another may open (the program's REPRICE_COOLDOWN_SECS). */
export const REPRICE_COOLDOWN_SECS = 3_600n;
/**
 * A value's daily band (the program's VALUE_BAND_SECS and
 * VALUE_BAND_FACTOR). For a day from the change that began its window, a
 * value stays within twice and half its value when the window began.
 */
export const VALUE_BAND_SECS = 86_400n;
export const VALUE_BAND_FACTOR = 2n;
/**
 * The resting line (the program's REST_BELOW_BPS). A collectible in the draw
 * valued under this share of the entry minimum (half) rests out of the draw,
 * and goes back in once valued at or above the line again.
 */
export const REST_BELOW_BPS = 5_000n;
/**
 * How often the operator's price feed checks each collectible's price at its
 * source (seconds, a week). The bot reprices it when that price has moved.
 * This is an operating rule of the feed, not of the program.
 */
export const PRICE_CHECK_CYCLE_SECS = 604_800n;
/**
 * Seconds of the pool's running time a withdrawal (LEAVING) or a parked
 * collectible must wait before anyone may set it aside (the program's
 * STRAND_AFTER_SECS), counted from the latest of when it began to wait, the
 * last unpause and the end of the last freeze (strandDue).
 */
export const STRAND_AFTER_SECS = 600n;
/** The longest proof timeout the program takes (its MAX_FULFILL_TIMEOUT_SECS). */
export const MAX_FULFILL_TIMEOUT_SECS = 90n;
/** How long after a pull's timeout, or a freeze that outlasted it, only the beacon draws it, before the fallback may (the program's BEACON_GRACE_SECS). */
export const BEACON_GRACE_SECS = 3_600n;
/** For how many slots after a cluster restart the pulls paid are drawn by the fallback instead of the beacon (the program's RESTART_SETTLE_SLOTS). */
export const RESTART_SETTLE_SLOTS = 432_000n;
/** The most positions one claim_many may take (the program's MAX_CLAIM_BATCH). */
export const MAX_CLAIM_BATCH = 32;

/** The most pulls one request may pay for (the program's MAX_PULLS). */
export const MAX_PULLS = 10;
/** A collectible's draw weight is WEIGHT_SCALE / value. */
export const WEIGHT_SCALE = 10n ** 18n;
/** Scale of the earnings accumulators (`accPerPosition`, `accPerPremiumWeight`). */
export const ACC_SCALE = 10n ** 12n;
/**
 * The value (USDC base units) past which a collectible's premium weight stops
 * growing: $100,000 (the program's PREMIUM_WEIGHT_CAP_VALUE). A collectible's share
 * of the depositors' premium follows the square root of its value up to here.
 */
export const PREMIUM_WEIGHT_CAP_VALUE = 100_000_000_000n;
/** Basis points in a whole. */
export const BPS = 10_000n;
/** USDC decimals (amounts are in base units: 1 USDC = 1_000_000). */
export const USDC_DECIMALS = 6;

export const MPL_CORE_PROGRAM_ADDRESS: Address = address("CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d");
export const TOKEN_METADATA_PROGRAM_ADDRESS: Address = address("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
export const TOKEN_AUTH_RULES_PROGRAM_ADDRESS: Address = address("auth9SigNpDKz4sJJ1DfCTuZrZNSAgh9sFD3rboVmgg");
export const SYSVAR_INSTRUCTIONS_ADDRESS: Address = address("Sysvar1nstructions1111111111111111111111111");
export const SYSVAR_CLOCK_ADDRESS: Address = address("SysvarC1ock11111111111111111111111111111111");
export const SYSVAR_RENT_ADDRESS: Address = address("SysvarRent111111111111111111111111111111111");
export const SYSVAR_SLOT_HASHES_ADDRESS: Address = address("SysvarS1otHashes111111111111111111111111111");
export const SYSVAR_LAST_RESTART_SLOT_ADDRESS: Address = address("SysvarLastRestartS1ot1111111111111111111111");
