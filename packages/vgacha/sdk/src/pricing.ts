/**
 * The pool's arithmetic, exactly as the program does it (integer USDC base
 * units, same rounding), so a price shown is the price charged.
 */
import { ACC_SCALE, PREMIUM_WEIGHT_CAP_VALUE, BPS, REST_BELOW_BPS, WEIGHT_SCALE } from "./constants.js";

/** The Config fields the price depends on. */
export type PriceInputs = { activeCount: number; totalWeight: bigint; premiumBps: number; protocolFeeBps: number };

/** Expected value of one draw, which is the harmonic mean of live values (null when none is live). */
export function expectedValue(config: Pick<PriceInputs, "activeCount" | "totalWeight">): bigint | null {
  if (config.totalWeight === 0n) return null;
  return (BigInt(config.activeCount) * WEIGHT_SCALE) / config.totalWeight;
}

/**
 * Unit price of a pull as the program charges it, which is the expected
 * value plus the depositor premium and protocol fee (null when none is live, or past a
 * u64, where the program refuses the pull with Overflow).
 */
export function pullPrice(config: PriceInputs): bigint | null {
  const h = expectedValue(config);
  if (h == null) return null;
  const price = (h * (BPS + BigInt(config.premiumBps) + BigInt(config.protocolFeeBps))) / BPS;
  return price <= U64_MAX ? price : null;
}
const U64_MAX = 2n ** 64n - 1n;

/** The protocol fee contained in a price (the program's fee_of). */
export function feeOf(price: bigint, config: Pick<PriceInputs, "premiumBps" | "protocolFeeBps">): bigint {
  return (price * BigInt(config.protocolFeeBps)) / (BPS + BigInt(config.premiumBps) + BigInt(config.protocolFeeBps));
}

/** A price rounded up to the whole cent, which is the price to show and never below what is charged. */
export function quoteOf(unit: bigint): bigint {
  return ((unit + 9_999n) / 10_000n) * 10_000n;
}

/** The Config fields a pull's margin depends on. */
export type MarginInputs = Pick<PriceInputs, "activeCount" | "totalWeight"> & { pendingCollectibles: number; minValue: bigint; minEntryValue?: bigint };

/**
 * The least a collectible in the draw is worth when nothing better is known:
 * the resting line (half the entry minimum; under it a collectible rests out
 * of the draw), or the pool's minimum value if that is higher. A collectible
 * priced under the line stays in the draw until a keeper rests it (once no
 * pull is pending), so for that short while the margin can fall short of the
 * worst case; then a pull's last draws past its signed maximum are not drawn,
 * and what they were paid comes back. Taking the pool's minimum value instead
 * would size every margin for that window (at a $1 minimum, the 50% cap).
 */
function drawFloor(config: MarginInputs): bigint {
  const line = ((config.minEntryValue ?? 0n) * REST_BELOW_BPS) / BPS;
  // biome-ignore lint/complexity/useMathMinMax: bigints, which Math.max does not take
  return line > config.minValue ? line : config.minValue;
}

/**
 * Draws by other players' pulls that may land between the price a player is
 * shown and their pull (a few pulls at once). The margin covers them.
 */
export const AHEAD_DRAWS = 5;
/** Seconds a player may take from building a pull to its landing (wallet, network), for aheadDraws. */
export const SIGNING_SECS = 30;

/**
 * Draws other players' pulls may land while a player signs, from the pool's
 * pace (collectibles drawn a minute lately): SIGNING_SECS of it, on the high
 * side (the mean plus three standard deviations of a Poisson count), at
 * least AHEAD_DRAWS.
 */
export function aheadDraws(drawsPerMinute?: number | null): number {
  const mean = Math.max(0, Number(drawsPerMinute) || 0) * (SIGNING_SECS / 60);
  return Math.max(AHEAD_DRAWS, Math.ceil(mean + 3 * Math.sqrt(mean)));
}
/** Least margin (bps), which covers a deposit, withdrawal or new value landing meanwhile. */
export const MIN_MARGIN_BPS = 50n;
/** Cap on a margin's rise (reached on a nearly empty pool). */
export const MAX_DRAW_RISE_BPS = 5_000n;
/** The most a margin can be (pullMarginBps). A pull at it may stop before its last collectibles. */
export const MAX_MARGIN_BPS = MAX_DRAW_RISE_BPS;

/** Sums of the pool's draw weights, their squares and cubes (w = 1/price in USD). */
export type WeightMoments = { m1: number; m2: number; m3: number };

/**
 * Margin (bps) over the shown price for a pull of `count`, which is how far
 * the price can rise before this pull's last draw from the draws before it.
 * Those are `ahead` by pulls landing first (aheadDraws of the pool's pace),
 * those queued ahead now (pendingCollectibles), and this pull's own earlier
 * draws. With `moments`, it covers all but about one run of draws in a
 * thousand (mean plus three standard deviations of the weight drawn), never
 * past the worst case. Without them, it covers the worst case, where every
 * draw is the cheapest (`cheapest` as a value or floors, else the resting
 * line, half `minEntryValue`, or `minValue` if higher). It is at least
 * MIN_MARGIN_BPS and at most MAX_DRAW_RISE_BPS. The pull pays in its maximum
 * per draw, each draw is charged the price at that moment and the rest is
 * refunded (refund_pull), and a draw past it is not made.
 */
export function pullMarginBps(config: MarginInputs, count = 1, cheapest?: bigint | ValueFloors, moments?: WeightMoments | null, ahead: number = AHEAD_DRAWS): bigint {
  const rise = riseBps(config, config.pendingCollectibles + Math.max(AHEAD_DRAWS, ahead || 0) + Math.max(0, count - 1), cheapest, moments);
  return rise > MIN_MARGIN_BPS ? rise : MIN_MARGIN_BPS;
}

/**
 * What a pull of `count` is expected to cost in all at `unit` per collectible
 * now, with each draw at the price after those before it, on average, from
 * `moments`, or `unit` times `count` without them.
 */
export function expectedPullTotal(config: MarginInputs, count: number, unit: bigint, moments?: WeightMoments | null): bigint {
  const n = config.activeCount;
  const h = Number(expectedValue(config) ?? 0n);
  const pending = config.pendingCollectibles;
  const path = removalPath(moments, Math.min(pending + count, n - 1));
  if (!path || !(n > 1 && h > 0)) return unit * BigInt(count);
  const W = n / h;
  const cap = 1 + Number(MAX_DRAW_RISE_BPS) / 10_000;
  let total = 0;
  for (let i = 0; i < count; i++) {
    const r = Math.min(pending + i, n - 1);
    const left = W - (r > 0 ? path.means[r - 1]! : 0);
    total += Number(unit) * (left > 0 ? Math.min(Math.max(1, (n - r) / left / h), cap) : cap);
  }
  return BigInt(Math.ceil(total));
}

/**
 * Upper bound (bps) on how far the price can rise before a pull's last draw
 * from the draws already queued, meaning this pull's earlier draws and those
 * of pulls queued ahead (pullMarginBps also covers pulls landing meanwhile).
 */
export function drawRiseBps(config: MarginInputs, count: number, cheapest?: bigint | ValueFloors): bigint {
  return riseBps(config, config.pendingCollectibles + Math.max(0, count - 1), cheapest);
}

/** Floors under the pool's values, each saying `count` collectibles are worth at least `value` (its price ranges with their lowest value). */
export type ValueFloors = ReadonlyArray<{ value: bigint; count: number }>;

/**
 * How far (bps, capped) the price rises once `draws` collectibles leave the
 * pool. Removing weight `removed` leaves the harmonic mean of N collectibles at
 * (N - r) / (N/h - removed). `removed` is the worst case (the cheapest first:
 * `cheapest` as a value or floors, else the resting line for every one) or, with
 * `moments`, the mean plus three standard deviations of r draws' weight when
 * that is less. At most N - 1 can leave before the last draw.
 */
function riseBps(config: MarginInputs, draws: number, cheapest?: bigint | ValueFloors, moments?: WeightMoments | null): bigint {
  const n = config.activeCount;
  const h = Number(expectedValue(config) ?? 0n);
  const r = Math.min(Math.max(0, draws), n - 1);
  if (!(n > 0 && h > 0) || !(r > 0)) return 0n;
  const worst = removedWeight(r, cheapest, drawFloor(config));
  const path = removalPath(moments, r);
  const likely = path ? path.means[r - 1]! + 3 * path.sd : null;
  const removed = likely != null && (!(worst > 0) || likely < worst) ? likely : worst;
  if (!(removed > 0)) return 0n;
  const left = n / h - removed;
  if (!(left > 0)) return MAX_DRAW_RISE_BPS;
  const rise = Math.ceil(((n - r) / left / h - 1) * 10_000);
  return BigInt(Math.min(Math.max(rise, 0), Number(MAX_DRAW_RISE_BPS)));
}

/**
 * The weight r draws remove, from the moments (1/USD), in 1/base unit. Each
 * draw in turn adds the mean (m2 / m1) and variance of the weight it takes,
 * and the moments are then lowered by what it takes on average
 * (m_k - m_(k+1) / m1, the fourth estimated as m3^2 / m2), so the cheap
 * collectibles running out is counted. Returns the running mean after each
 * draw, and the total's standard deviation.
 */
function removalPath(moments: WeightMoments | null | undefined, draws: number): { means: number[]; sd: number } | null {
  if (!moments || !(moments.m1 > 0 && moments.m2 > 0 && moments.m3 > 0) || !(draws > 0)) return null;
  let { m1, m2, m3 } = moments;
  const means: number[] = [];
  let mean = 0;
  let variance = 0;
  for (let i = 0; i < draws; i++) {
    if (!(m1 > 0 && m2 > 0 && m3 > 0)) {
      means.push(mean / 1e6);
      continue;
    }
    const mu = m2 / m1;
    mean += mu;
    variance += Math.max(0, m3 / m1 - mu * mu);
    means.push(mean / 1e6);
    const m4 = (m3 * m3) / m2;
    [m1, m2, m3] = [m1 - mu, m2 - m3 / m1, m3 - m4 / m1];
  }
  return { means, sd: Math.sqrt(variance) / 1e6 };
}

/** The most weight (sum of 1/value) `r` collectibles can carry under `cheapest`. */
function removedWeight(r: number, cheapest: bigint | ValueFloors | undefined, minValue: bigint): number {
  const floor = Number(minValue);
  const ladder = Array.isArray(cheapest)
    ? (cheapest as ValueFloors).map((s) => ({ value: Number(s.value), count: s.count })).filter((s) => s.value > 0 && s.count > 0).sort((a, b) => a.value - b.value)
    : [];
  if (!ladder.length) {
    // No usable floor (none given, an empty list, or only zeros): the least in the draw, the worst case.
    const low = Number(typeof cheapest === "bigint" && cheapest > 0n ? cheapest : minValue);
    return low > 0 ? r / low : 0;
  }
  let left = r;
  let removed = 0;
  for (const s of ladder) {
    const k = Math.min(left, s.count);
    removed += k / s.value;
    left -= k;
    if (left <= 0) return removed;
  }
  // More draws than the floors count: the rest at the least value known.
  const low = floor > 0 ? Math.min(floor, ladder[0]!.value) : ladder[0]!.value;
  return removed + left / low;
}

/** Maximum unit price to sign for a shown price, which is the price plus margin, rounded up to the cent. */
export function maxUnitPriceFor(shown: bigint, marginBps: bigint): bigint {
  return quoteOf((shown * (BPS + marginBps) + BPS - 1n) / BPS);
}

/** Draw weight for a value: WEIGHT_SCALE / value. */
export const weightOf = (value: bigint): bigint => WEIGHT_SCALE / value;

/** Chance that one draw picks a collectible, as weight / totalWeight. */
export function oddsOf(weight: bigint, totalWeight: bigint): number {
  return totalWeight > 0n ? Number((weight * 10n ** 12n) / totalWeight) / 1e12 : 0;
}

/** What listing a collectible would mean in the pool as it stands (see `listingOdds`). */
export interface ListingOdds {
  /** Its draw weight once in (`weightOf(value)`). */
  weight: bigint;
  /** Its chance on one draw, against everything in the draw now and itself (1 in an empty pool). */
  chance: number;
  /** The draws it waits on average before one picks it (1 / chance), where each collectible a pull draws is one draw. */
  expectedDraws: number;
  /** Its premium weight once in (`premiumWeightOf(weight)`). */
  premiumWeight: bigint;
  /**
   * What it is paid on average by its draw over its value, in bps (`expectedPremiumBps`):
   * 800 is its value plus 8%.
   */
  expectedPremiumBps: number;
  /** How often it is paid less than its value by its draw, 0 to 1 (`underPriceOdds`). */
  underPrice: number;
  /** How often it is paid less than half its value by its draw, 0 to 1. */
  underHalfPrice: number;
}

/** The Config fields what a listed collectible is paid depends on. */
export type PremiumInputs = { activeCount: number; totalPremiumWeight: bigint; premiumBps: number };

/**
 * What listing a collectible valued at `value` (USDC base units) would mean in
 * the pool as it stands (`config` the pool's now). It gives its weight, its
 * chance on one draw, the draws it waits on average before one picks it, what
 * it is paid on average by then (`expectedPremiumBps`) and how often that comes
 * to less than its value, or half of it (`underPriceOdds`). Treat it as a guide,
 * not a forecast, since the pool changes meanwhile.
 */
export function listingOdds(value: bigint, config: Pick<PriceInputs, "totalWeight"> & PremiumInputs): ListingOdds {
  if (value <= 0n) throw new RangeError("listingOdds: the value must be positive");
  const weight = weightOf(value);
  const chance = oddsOf(weight, config.totalWeight + weight);
  const premium = expectedPremiumBps(value, config);
  return {
    weight,
    chance,
    expectedDraws: chance > 0 ? 1 / chance : Number.POSITIVE_INFINITY,
    premiumWeight: premiumWeightOf(weight),
    expectedPremiumBps: premium,
    underPrice: underPriceOdds(premium),
    underHalfPrice: underPriceOdds(premium, 0.5),
  };
}

/**
 * How often a collectible paid its value plus `premiumBps` on average (its
 * `expectedPremiumBps`) is paid less than `share` of its value (1, its whole
 * value, by default) by the time it is drawn, 0 to 1.
 *
 * What it is paid before its draw, over its value, spreads like a waiting
 * time: exponentially, with that average as its mean, in a pool large enough
 * that one draw barely moves the rest (within a couple of points from 20
 * collectibles up; a smaller pool gives the same average in bigger steps). It
 * holds however long the collectible has been in: what is still to come on it
 * has the same odds. Its value plus 8% on average is paid less than its value
 * 60% of the time.
 *
 * For a collectible already in the draw, what it earned is its own whatever
 * happens, so only the rest of its value is at risk: pass `share` = 1 - earned
 * / value (claims included), and once it has earned its value nothing is
 * (share 0 gives 0).
 */
export function underPriceOdds(premiumBps: number, share = 1): number {
  if (!(share >= 0)) throw new RangeError("underPriceOdds: the share must not be negative");
  return 1 - Math.exp(-share / (1 + premiumBps / Number(BPS)));
}

/** `floor(sqrt(n))` for n >= 0, exactly. */
export function isqrt(n: bigint): bigint {
  if (n < 0n) throw new RangeError("isqrt: n must not be negative");
  if (n < 2n) return n;
  // Newton's method from above, which falls to the floor root and stops there.
  let x = 1n << BigInt((n.toString(2).length + 1) >> 1);
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

/**
 * A collectible's premium weight, from its draw weight (the program's
 * premium_weight_of): the integer square root of its value, read back as
 * WEIGHT_SCALE / weight, capped at PREMIUM_WEIGHT_CAP_VALUE. Its share of each
 * pull's depositors' premium is its premium weight over the total of those in the
 * draw (`Config.totalPremiumWeight`).
 */
export function premiumWeightOf(weight: bigint): bigint {
  const value = WEIGHT_SCALE / (weight > 0n ? weight : 1n);
  // biome-ignore lint/complexity/useMathMinMax: Math.min takes no bigints
  return isqrt(value < PREMIUM_WEIGHT_CAP_VALUE ? value : PREMIUM_WEIGHT_CAP_VALUE);
}

/**
 * What a collectible valued at `value` is paid on average by its draw, over
 * its value, in bps, in the pool as it stands: the expected price of every pull
 * pays every collectible its value on average, and the depositors' premium
 * (`premiumBps`) is shared by premium weight, so a collectible gets the premium
 * times its premium weight over the average premium weight in the draw: a pricier
 * one, which waits longer, a larger share of its value, a cheaper one a smaller
 * share, up to the share of a PREMIUM_WEIGHT_CAP_VALUE one, and the premium itself
 * across the pool. 800 is +8%. `inDraw` when it is in the draw already
 * (counted in the totals); otherwise it is counted as if listed now.
 */
export function expectedPremiumBps(value: bigint, config: PremiumInputs, inDraw = false): number {
  if (value <= 0n) throw new RangeError("expectedPremiumBps: the value must be positive");
  const w = premiumWeightOf(weightOf(value));
  const total = config.totalPremiumWeight + (inDraw ? 0n : w);
  const count = BigInt(config.activeCount + (inDraw ? 0 : 1));
  if (total <= 0n || count <= 0n) return config.premiumBps;
  return Number((BigInt(config.premiumBps) * w * count) / total);
}

/** The accumulators a position's earnings are read against: the pool's now (`Config`), or a draw's. */
export type Accumulators = { accPerPosition: bigint; accPerPremiumWeight: bigint };
/** The Position fields its earnings depend on. */
export type EarningsEntries = { entryAcc: bigint; entryPremiumAcc: bigint; premiumCarry: bigint; weight: bigint };

/**
 * What a position in the draw has earned and not been paid (USDC base units),
 * exactly as the program pays it: its equal share of the expected price, its premium
 * at its premium weight, and the premium it carries from earlier values.
 */
export function positionEarnings(acc: Accumulators, position: EarningsEntries): bigint {
  const base = (acc.accPerPosition - position.entryAcc) / ACC_SCALE;
  const premium = ((acc.accPerPremiumWeight - position.entryPremiumAcc) * premiumWeightOf(position.weight)) / ACC_SCALE;
  return base + premium + position.premiumCarry;
}

/**
 * What the collectible drawn at `index` of a drawn pull earned up to its own
 * draw (later draws of the same pull do not count), paid at its settlement.
 */
export function drawnEarnings(request: { drawAcc: readonly bigint[]; drawPremiumAcc: readonly bigint[] }, index: number, position: EarningsEntries): bigint {
  const [accPerPosition, accPerPremiumWeight] = [request.drawAcc[index], request.drawPremiumAcc[index]];
  if (accPerPosition === undefined || accPerPremiumWeight === undefined) throw new RangeError(`drawnEarnings: no draw ${index}`);
  return positionEarnings({ accPerPosition, accPerPremiumWeight }, position);
}
