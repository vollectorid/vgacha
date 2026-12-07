// A pull's price, quote, fee and margin, and the values the price authority may set, as the program reckons them.
import { describe, expect, it } from "vitest";
import {
  aheadDraws, drawRiseBps, expectedPullTotal, feeOf, MAX_MARGIN_BPS, maxUnitPriceFor, MIN_MARGIN_BPS, nextPriceCheck, PositionStatus, PRICE_CHECK_CYCLE_SECS,
  pullMarginBps, pullPrice, quoteOf, repriceHold, REPRICE_GRACE_SECS, REPRICE_HOLD_SECS, isUnderRestLine, restLine, valueBounds, WEIGHT_SCALE, weightOf,
} from "../src/index.js";
import { goldens } from "./golden.js";
import { fixture } from "./helpers.js";

/** What the JavaScript client the SDK replaced returned for the same inputs. */
const g = goldens(new URL("./fixtures/parity/unit.json", import.meta.url));

/** A pool of `n` collectibles at the harmonic mean `h`. */
const cfg = (n: number, h: bigint, { pending = 0, minValue = 10_000_000n } = {}) =>
  ({ activeCount: n, totalWeight: (BigInt(n) * WEIGHT_SCALE) / h, pendingCollectibles: pending, minValue });

describe("the price of a pull", () => {
  it("computes the price, quote, margin and fee exactly as the program (and the site) do", () => {
    for (const p of fixture("pricing.json")) {
      const config = { ...p.config, totalWeight: BigInt(p.config.totalWeight), minValue: BigInt(p.config.minValue) };
      const unit = pullPrice(config)!;
      expect(String(unit)).toBe(p.unitPrice);
      expect(String(quoteOf(unit))).toBe(p.quote);
      expect(String(pullMarginBps(config, p.count))).toBe(p.marginBps);
      expect(String(maxUnitPriceFor(quoteOf(unit), pullMarginBps(config, p.count)))).toBe(p.maxUnitPrice);
      expect(aheadDraws(p.perMinute)).toBe(p.ahead);
      expect(String(pullMarginBps(config, p.count, undefined, p.moments, aheadDraws(p.perMinute)))).toBe(p.momentsMarginBps);
      expect(String(expectedPullTotal(config, p.count, quoteOf(unit), p.moments))).toBe(p.expectedTotal);
      expect(String(feeOf(unit, config))).toBe(p.fee);
    }
  });

  it("has no price with no collectible live", () => {
    expect(pullPrice({ activeCount: 0, totalWeight: 0n, premiumBps: 800, protocolFeeBps: 200 })).toBeNull();
  });

  it("is null past a u64, where the program refuses the pull (Overflow), and exact up to it", () => {
    const at = (activeCount: number, bps: number) => ({ activeCount, totalWeight: 1n, premiumBps: bps, protocolFeeBps: 0 });
    // As the client priced them: 18 with no markup is 1.8e19, under 2^64; 19 is past it (null), 17 with a 10% markup too, 16 with it fits.
    for (const [n, bps] of [[18, 0], [19, 0], [17, 1_000], [16, 1_000]] as const) expect(pullPrice(at(n, bps)), `${n} at ${bps} bps`).toBe(g(`the price of ${n} at ${bps} bps`));
    expect(pullPrice(at(17, 0))).toBe(17n * WEIGHT_SCALE);
  });
});

describe("a pull's margin", () => {
  it("bounds how far the price can rise before a pull's last collectible", () => {
    const pool = cfg(500, 97_000_000n);
    expect(drawRiseBps(pool, 1, 50_000_000n)).toBe(0n);
    const ten = drawRiseBps(pool, 10, 50_000_000n);
    expect(ten > 0n && ten < 500n).toBe(true);
    expect(drawRiseBps(cfg(500, 97_000_000n, { pending: 40 }), 10, 50_000_000n) > ten).toBe(true);
    expect(drawRiseBps(pool, 10)).toBe(drawRiseBps(pool, 10, 10_000_000n));
    expect(drawRiseBps(cfg(12, 97_000_000n), 10, 10_000_000n)).toBe(5_000n);
  });

  it("sets a pull's margin from the pool's make-up, not its size alone", () => {
    expect(pullMarginBps(cfg(20, 50_000_000n), 10, 50_000_000n)).toBe(MIN_MARGIN_BPS);
    expect(pullMarginBps(cfg(5_000, 97_000_000n), 1, 50_000_000n)).toBe(MIN_MARGIN_BPS);
    expect(pullMarginBps(cfg(20, 95_238_000n), 1, 50_000_000n) > 500n).toBe(true);
    const pool = cfg(500, 97_000_000n);
    expect(pullMarginBps(pool, 10, 50_000_000n) > drawRiseBps(pool, 10, 50_000_000n)).toBe(true);
    expect(pullMarginBps(cfg(500, 97_000_000n, { pending: 40 }), 1, 50_000_000n) > pullMarginBps(pool, 1, 50_000_000n)).toBe(true);
    const floors = [{ value: 50_000_000n, count: 1 }, { value: 500_000_000n, count: 499 }];
    expect(pullMarginBps(pool, 10, floors) < pullMarginBps(pool, 10, 50_000_000n)).toBe(true);
    expect(pullMarginBps(pool, 10, [{ value: 50_000_000n, count: 500 }])).toBe(pullMarginBps(pool, 10, 50_000_000n));
    // With no floors known, the worst case is the resting line (half the entry minimum), not a $1 pool minimum,
    // since nothing under the line stays in the draw.
    const launch = { ...pool, minValue: 1_000_000n, minEntryValue: 100_000_000n };
    expect(pullMarginBps(launch, 10, [])).toBe(pullMarginBps(pool, 10, 50_000_000n));
    expect(pullMarginBps(launch, 10)).toBe(pullMarginBps(launch, 10, 50_000_000n));
    expect(pullMarginBps({ ...launch, minValue: 60_000_000n }, 10)).toBe(pullMarginBps(pool, 10, 60_000_000n));
    // With the pool's weight moments: never past the worst case; the expected cost between today's and the most paid in.
    const values = Array.from({ length: 500 }, (_, i) => 50 + ((i * 7919) % 950));
    const ws = values.map((v) => 1 / v);
    const moments = { m1: ws.reduce((a, w) => a + w, 0), m2: ws.reduce((a, w) => a + w * w, 0), m3: ws.reduce((a, w) => a + w * w * w, 0) };
    const real = { activeCount: 500, totalWeight: values.reduce((s, v) => s + weightOf(BigInt(v) * 1_000_000n), 0n), pendingCollectibles: 0, minValue: 10_000_000n };
    const m = pullMarginBps(real, 10, 50_000_000n, moments);
    expect(m <= pullMarginBps(real, 10, 50_000_000n)).toBe(true);
    const unit = 100_000_000n;
    const expected = expectedPullTotal(real, 10, unit, moments);
    expect(expected >= unit * 10n && expected <= maxUnitPriceFor(unit, m) * 10n).toBe(true);
    expect(expectedPullTotal(real, 10, unit)).toBe(unit * 10n);
  });

  it("takes no floors, or only zero ones, for the worst case (the pool's minimum), not for no rise", () => {
    const pool = cfg(500, 97_000_000n);
    const worst = pullMarginBps(pool, 10);
    expect(worst > MIN_MARGIN_BPS).toBe(true);
    for (const floors of [[], [{ value: 0n, count: 0 }], [{ value: 0n, count: 500 }], [{ value: 50_000_000n, count: 0 }]]) {
      expect(pullMarginBps(pool, 10, floors)).toBe(worst);
      expect(drawRiseBps(pool, 10, floors)).toBe(drawRiseBps(pool, 10));
    }
    expect(worst).toBe(g("the worst-case margin of a pull of ten from 500"));
    for (const [i, floors] of [[{ value: 0n, count: 0 }], [{ value: 0n, count: 500 }], [{ value: 50_000_000n, count: 0 }]].entries()) {
      expect(pullMarginBps(pool, 10, floors)).toBe(g(`the margin of a pull of ten from 500, zero floors ${i + 1}`));
    }
    expect(pullMarginBps(pool, 10, 0n)).toBe(worst);
  });

  it("on a pool of two, a pull of ten counts the one that can leave before the last, at most the cap", () => {
    const two = cfg(2, 100_000_000n);
    expect(pullMarginBps(two, 10)).toBe(MAX_MARGIN_BPS);
    expect(pullMarginBps(two, 10, [])).toBe(g("the margin of a pull of ten from two"));
    // Valued 180 and 220: one draw, the cheaper one leaving, takes the price from their harmonic mean (198) to 220, about 11%.
    const pair = { activeCount: 2, totalWeight: WEIGHT_SCALE / 180_000_000n + WEIGHT_SCALE / 220_000_000n, pendingCollectibles: 0, minValue: 180_000_000n };
    const floors = [{ value: 180_000_000n, count: 1 }, { value: 220_000_000n, count: 1 }];
    const rise = drawRiseBps(pair, 10, floors);
    expect(rise > 1_100n && rise < 1_120n).toBe(true);
    expect(rise).toBe(g("one draw's rise, from two valued 180 and 220"));
  });
});

describe("the price authority's reprice window", () => {
  const t = 1_700_000_000n;
  it("holds pulls from its grace to its end, as the program reckons it", () => {
    expect(repriceHold({ repriceSince: 0n }, t)).toBeNull();
    expect(repriceHold({ repriceSince: t }, t)).toEqual({ from: t + REPRICE_GRACE_SECS, until: t + REPRICE_HOLD_SECS });
    expect(repriceHold({ repriceSince: t }, t + REPRICE_HOLD_SECS - 1n)).not.toBeNull();
    expect(repriceHold({ repriceSince: t }, t + REPRICE_HOLD_SECS)).toBeNull();
    expect(repriceHold({ repriceSince: t }, t - 1n)).toBeNull();
  });
});

describe("values the price authority may set, and the resting line", () => {
  const pool = { minEntryValue: 100_000_000n, minValue: 10_000_000n, maxValue: 100_000_000_000n };
  const now = 1_700_000_000n;
  it("rests under half the entry minimum, not at it", () => {
    expect(restLine(pool)).toBe(50_000_000n);
    expect(isUnderRestLine(49_999_999n, pool)).toBe(true);
    expect(isUnderRestLine(50_000_000n, pool)).toBe(false);
    expect(isUnderRestLine(99_999_999n, pool)).toBe(false);
    expect(isUnderRestLine(1n, { minEntryValue: 0n })).toBe(false);
  });
  it("a value in its day moves within half and twice the day's base", () => {
    const b = valueBounds({ status: PositionStatus.Live, value: 80_000_000n, bandBase: 100_000_000n, bandStart: now - 3_600n, acceptMin: 0n }, pool, now)!;
    expect([b.min, b.max, b.until, b.base]).toEqual([50_000_000n, 200_000_000n, now - 3_600n + 86_400n, 100_000_000n]);
  });
  it("past its day the band starts again from the current value; never under the floor", () => {
    const b = valueBounds({ status: PositionStatus.Resting, value: 30_000_000n, bandBase: 40_000_000n, bandStart: now - 90_000n, acceptMin: 0n }, pool, now)!;
    expect([b.min, b.max, b.until, b.base]).toEqual([15_000_000n, 60_000_000n, null, 30_000_000n]);
    const f = valueBounds({ status: PositionStatus.Live, value: 12_000_000n, bandBase: 12_000_000n, bandStart: now, acceptMin: 0n }, pool, now)!;
    expect(f.min).toBe(10_000_000n);
  });
  it("a parked one keeps what it accepted; a first value has no daily band; a stuck one takes none", () => {
    expect(valueBounds({ status: PositionStatus.Parked, value: 120_000_000n, bandBase: 120_000_000n, bandStart: now, acceptMin: 100_000_000n }, pool, now)!.min).toBe(100_000_000n);
    const first = valueBounds({ status: PositionStatus.Pricing, value: 0n, bandBase: 0n, bandStart: 0n, acceptMin: 150_000_000n }, pool, now)!;
    expect([first.min, first.max, first.until]).toEqual([150_000_000n, pool.maxValue, null]);
    expect(valueBounds({ status: PositionStatus.Stuck, value: 0n, bandBase: 0n, bandStart: 0n, acceptMin: 0n }, pool, now)).toBeNull();
  });
  it("the next price check is a cycle after the last", () => {
    expect(nextPriceCheck(now)).toBe(now + PRICE_CHECK_CYCLE_SECS);
  });
});
