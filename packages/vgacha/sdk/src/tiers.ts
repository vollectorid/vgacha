/**
 * A collectible's tier in a pull, set by its value as a multiple of the
 * pull's quoted price (tierBase), not a fixed dollar range, so an Uncommon is always
 * worth at least what the pull cost.
 *
 *   Common    below 1x
 *   Uncommon  from 1x
 *   Rare      from 5x
 *   Epic      from 25x
 *   Legendary from 100x
 */
import { BPS } from "./constants.js";
import { quoteOf } from "./pricing.js";

/** The tiers, lowest first. */
export const TIER_KEYS = ["common", "uncommon", "rare", "epic", "legendary"] as const;
export type TierKey = (typeof TIER_KEYS)[number];
/** Each tier's lower bound as a multiple of the tier base, in TIER_KEYS order. */
export const TIER_FROM: readonly bigint[] = [0n, 1n, 5n, 25n, 100n];

/** The tier base of a pull paid at `unitPrice`, which is its quoted price (rounded up to the cent), or 0 when there is none. */
export const tierBase = (unitPrice: bigint | null | undefined): bigint => (unitPrice == null ? 0n : quoteOf(unitPrice));

/** Break-even value of a pull paid at `unitPrice`: unitPrice / (1 + premiumBps / 10,000). */
export const breakEven = (unitPrice: bigint | null | undefined, premiumBps: number): bigint =>
  unitPrice == null ? 0n : (unitPrice * BPS) / (BPS + BigInt(premiumBps));

/** Each tier's lower bound (TIER_KEYS order) for a tier base. */
export const tierBounds = (base: bigint): bigint[] => TIER_FROM.map((m) => m * base);

/** The tier of a collectible worth `value` for a tier base `base` ("common" when the base is 0). */
export function tierKey(value: bigint, base: bigint): TierKey {
  if (base <= 0n) return TIER_KEYS[0];
  for (let i = TIER_FROM.length - 1; i > 0; i--) if (value >= TIER_FROM[i]! * base) return TIER_KEYS[i]!;
  return TIER_KEYS[0];
}
