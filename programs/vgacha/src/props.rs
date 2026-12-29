//! Property tests of the pool's arithmetic: the properties `proofs.rs` proves
//! with Kani, checked here over millions of inputs, the extremes of every
//! range first, then random values spread over every bit width (a value of
//! each magnitude, not only large ones). They also cover what bounded model
//! checking finds too costly (128-bit divisions of symbolic values): the
//! weights, the pull price and the earnings.
//!
//! PROPS_ROUNDS scales the random part (default 2,000,000 per property).

use crate::test_support::*;
use crate::*;

fn rounds() -> u64 {
    std::env::var("PROPS_ROUNDS").ok().and_then(|v| v.parse().ok()).unwrap_or(2_000_000)
}

const EDGES64: [u64; 12] = [0, 1, 2, 3, 0xffff_ffff, 1 << 32, (1 << 32) + 1, (1 << 63) - 1, 1 << 63, u64::MAX - 1, u64::MAX, ONE_USDC];
fn edges128() -> Vec<u128> {
    let mut v: Vec<u128> = EDGES64.iter().map(|x| *x as u128).collect();
    v.extend([1u128 << 64, (1 << 64) + 1, (1 << 96) - 1, 1 << 96, (1 << 127) - 1, 1 << 127, u128::MAX - 1, u128::MAX,
        ACC_SCALE - 1, ACC_SCALE, ACC_SCALE + 1, u64::MAX as u128 * ACC_SCALE, u64::MAX as u128 * u64::MAX as u128, WEIGHT_SCALE]);
    v
}

#[test]
fn add_and_sub_u128_are_the_native_ones() {
    let e = edges128();
    for &a in &e { for &b in &e {
        if let Some(s) = a.checked_add(b) { assert_eq!(add_u128(a, b), s); }
        if a >= b { assert_eq!(sub_u128(a, b), a - b); }
    } }
    let mut r = Rng(0x9e37_79b9_7f4a_7c15);
    for _ in 0..rounds() {
        let (a, b) = (r.spread128(), r.spread128());
        if let Some(s) = a.checked_add(b) { assert_eq!(add_u128(a, b), s, "{a} + {b}"); }
        let (hi, lo) = if a >= b { (a, b) } else { (b, a) };
        assert_eq!(sub_u128(hi, lo), hi - lo, "{hi} - {lo}");
    }
    // Past the ends they panic, as `+` and `-` do.
    assert!(std::panic::catch_unwind(|| add_u128(u128::MAX, 1)).is_err());
    assert!(std::panic::catch_unwind(|| sub_u128(0, 1)).is_err());
}

#[test]
fn the_fixed_step_divisions_are_exact() {
    let e = edges128();
    let mut r = Rng(0xbf58_476d_1ce4_e5b9);
    let divisors: Vec<u64> = [1u64, 2, 3, 10_000, 244_140_625, 0xffff_ffff].to_vec();
    for &x in &e {
        for &d in &divisors { assert_eq!(div_u128_small(x, d), x / d as u128); }
        assert_eq!(div_acc_scale(x), x / ACC_SCALE);
        for &d in &EDGES64 {
            let want = if d == 0 || x / d as u128 > u64::MAX as u128 { None } else { Some((x / d as u128) as u64) };
            assert_eq!(div_u128_u64(x, d), want, "{x} / {d}");
        }
    }
    for _ in 0..rounds() {
        let x = r.spread128();
        let d = r.width(32).max(1);
        assert_eq!(div_u128_small(x, d), x / d as u128, "{x} / {d}");
        assert_eq!(div_acc_scale(x), x / ACC_SCALE, "{x} / 10^12");
        let d64 = r.spread();
        let want = if d64 == 0 || x / d64 as u128 > u64::MAX as u128 { None } else { Some((x / d64 as u128) as u64) };
        assert_eq!(div_u128_u64(x, d64), want, "{x} / {d64}");
    }
}

#[test]
fn earnings_round_down_and_never_overpay() {
    let check = |acc: u128, entry: u128| {
        let (units, scaled) = earnings(acc, entry);
        assert_eq!(scaled, units as u128 * ACC_SCALE);
        assert!(scaled <= acc - entry && acc - entry - scaled < ACC_SCALE, "earnings({acc}, {entry})");
    };
    // The most a position can accrue, u64::MAX whole base units (more than every USDC there is) and a fraction.
    let edge = u64::MAX as u128 * ACC_SCALE + (ACC_SCALE - 1);
    // The last pair is a past counterexample to the Kani harness of the same name.
    let cex = (95_704_405_555_309_141_037_073_954_421_841_321_986, 95_704_395_414_104_339_206_627_056_429_788_233_728);
    for (acc, entry) in [(edge, 0u128), (edge + 7, 7), (ACC_SCALE, 0), (ACC_SCALE - 1, 0), (0, 0), cex] { check(acc, entry); }
    assert_eq!(earnings(edge, 0).0, u64::MAX);
    let mut r = Rng(0x94d0_49bb_1331_11eb);
    for _ in 0..rounds() {
        let entry = r.spread128() >> 1;
        check(entry + (r.spread128() >> 25), entry); // under 2^103 apart, so within the edge
    }
}

#[test]
fn weights_are_positive_bounded_and_fit_a_full_pool() {
    let mut r = Rng(0xd6e8_feb8_6659_fd93);
    let floor = config(ONE_USDC, (WEIGHT_SCALE - 1) as u64, 0, 0);
    for v in [ONE_USDC, 1_000_001, 10_000_000, 1 << 40, (WEIGHT_SCALE / 2) as u64, (WEIGHT_SCALE - 1) as u64] {
        let w = weight_of(v, &floor).unwrap();
        assert!(w > 0 && w as u128 * v as u128 <= WEIGHT_SCALE && (w as u128 + 1) * v as u128 > WEIGHT_SCALE);
    }
    assert!(weight_of(999_999, &floor).is_err());
    // At the $1 floor a weight is at most 10^12, so the most collectibles the pages hold still sum under 2^64.
    assert!(weight_of(ONE_USDC, &floor).unwrap() as u128 * (PAGE_CAP * MAX_PAGES) as u128 <= u64::MAX as u128);
    for _ in 0..rounds() {
        let v = r.range(ONE_USDC, (WEIGHT_SCALE - 1) as u64);
        let w = weight_of(v, &floor).unwrap();
        assert!(w > 0 && w as u128 * v as u128 <= WEIGHT_SCALE && (w as u128 + 1) * v as u128 > WEIGHT_SCALE, "weight of {v}");
    }
}

/// The pull price over the whole domain of the Kani harness of the same name,
/// each setting at either end of its range as often as inside it. It is always
/// defined and is the harmonic mean of the live values (itself at least
/// min_value) times the markup, the fee is at most the price, and the
/// depositors' share is the mean less at most one unit.
#[test]
fn the_pull_price_is_at_least_the_floor_and_its_fee_never_more_than_it() {
    let mut r = Rng(0xa076_1d64_78bd_642f);
    // `lo`, `hi`, or (half the time) `inside`.
    let ends_or = |r: &mut Rng, lo: u64, hi: u64, inside: &dyn Fn(&mut Rng) -> u64| match r.next() % 4 {
        0 => lo,
        1 => hi,
        _ => inside(r),
    };
    let top = (WEIGHT_SCALE - 1) as u64;
    let n_max = (PAGE_CAP * MAX_PAGES) as u64;
    for _ in 0..rounds() {
        let premium = ends_or(&mut r, 0, MAX_PREMIUM_BPS as u64, &|r| r.range(0, MAX_PREMIUM_BPS as u64)) as u16;
        let fee = ends_or(&mut r, 0, MAX_PROTOCOL_FEE_BPS as u64, &|r| r.range(0, MAX_PROTOCOL_FEE_BPS as u64)) as u16;
        let min = ends_or(&mut r, ONE_USDC, top, &|r| r.range(ONE_USDC, 1_000_000_000));
        // A max near the min, so the live values' weights differ by a bounded factor.
        let max = ends_or(&mut r, min, top, &|r| { let spread = r.range(1, 100_000); r.range(min, min.saturating_mul(spread).min(top)) });
        let n = ends_or(&mut r, 1, n_max, &|r| r.range(1, n_max));
        let (w_lo, w_hi) = ((WEIGHT_SCALE / max as u128) as u64, (WEIGHT_SCALE / min as u128) as u64);
        let (lo, hi) = (n * w_lo, n * w_hi);
        let total = ends_or(&mut r, lo, hi, &|r| r.range(lo, hi));
        let mut cfg = config(min, max, premium, fee);
        cfg.active_count = n as u32;
        cfg.total_weight = total;
        let price = cfg.pull_price().unwrap_or_else(|_| panic!("no price for {n} collectibles weighing {total}"));
        let fee = cfg.fee_of(price);
        let h = n as u128 * WEIGHT_SCALE / total as u128;
        let markup = BPS + cfg.premium_bps as u128 + cfg.protocol_fee_bps as u128;
        assert!(h >= min as u128, "the mean {h} under the floor {min}");
        assert_eq!(price as u128, h * markup / BPS, "the price is the mean times the markup, rounded down");
        assert!(fee <= price && fee as u128 == price as u128 * cfg.protocol_fee_bps as u128 / markup);
        assert!((price - fee) as u128 + 1 >= h, "the depositors' share under the mean {h} by more than a unit");
    }
}

#[test]
fn the_draw_tree_reads_back_and_finds_at_every_size() {
    let mut r = Rng(0xe703_7ed1_a0b4_28db);
    for n in [1usize, 2, 8, 64, 1024, 4096] {
        let mut tree = vec![0u64; PAGE_CAP + 1]; // a page's, whatever its logical size
        let mut w = vec![0u64; n];
        for _ in 0..(n * 4).min(20_000) {
            let leaf = r.below(n);
            let add = w[leaf] == 0 || !r.next().is_multiple_of(3);
            let x = if add { r.next() % (1 << 40) } else { w[leaf] };
            fw_update(&mut tree, n, leaf, x, add).unwrap();
            if add { w[leaf] += x } else { w[leaf] -= x }
        }
        let total: u64 = w.iter().sum();
        assert_eq!(fw_prefix(&tree, n), total);
        for (leaf, &x) in w.iter().enumerate() { assert_eq!(fw_point(&tree, leaf), x); }
        if total == 0 { continue; }
        for _ in 0..20_000 {
            let target = r.next() % total;
            let (pos, residual) = fw_find(&tree, n, target);
            let before: u64 = w[..pos].iter().sum();
            assert!(pos < n && before <= target && target < before + w[pos] && residual == target - before);
        }
        // The two ends: the first unit and the last land in the first and last leaves with weight.
        let first = w.iter().position(|x| *x > 0).unwrap();
        let last = w.iter().rposition(|x| *x > 0).unwrap();
        assert_eq!(fw_find(&tree, n, 0).0, first);
        assert_eq!(fw_find(&tree, n, total - 1).0, last);
    }
}

/// On SlotHashes as the chain keeps it (up to 512 entries, newest first, some
/// slots skipped), the exact lookup and the fallback seed agree with reading the
/// entries one by one, for slots present, skipped and outside the range, and
/// windows starting anywhere before the newest entry.
#[test]
fn slot_hash_lookups_and_fallback_seeds_match_a_linear_scan() {
    let mut r = Rng(0x8ebc_6af0_9c88_c6e3);
    for case in 0..(rounds() / 100).max(4_000) {
        let len = match case % 5 { 0 => 512, 1 => 0, 2 => 1, _ => r.below(513) };
        let newest = r.range(10_000, 1 << 40);
        let slots: Vec<u64> = (0..len as u64).scan(newest, |s, _| { let slot = *s; *s -= 1 + r.next() % 3; Some(slot) }).collect();
        let data = slot_hashes(&slots);
        let oldest = slots.last().copied().unwrap_or(newest);
        for _ in 0..12 {
            let slot = r.range(oldest - 3, newest + 3);
            let want = slots.contains(&slot).then(|| slot_hash(slot));
            assert_eq!(slot_hash_in(&data, slot), want, "slot {slot} in {len} entries");
            // A window's first slot: near this one, or up to 3,000 slots before now.
            let now = newest + 1 + r.next() % 10;
            let first = if r.below(2) == 0 { slot.min(now - 1) } else { now - 1 - r.next() % 3_000 };
            let start = fallback_window_start(first, now, (len as u64).max(1));
            // Newest first, so the last entry at or after the start is the earliest.
            let want = slots.iter().rev().find(|&&s| s >= start).map(|&s| (s, slot_hash(s)));
            assert_eq!(fallback_seed_in(&data, first, now).ok(), want, "first {first}, now {now} in {len} entries");
        }
    }
    // Bytes too short for the count they claim are refused, never read past.
    let mut short = slot_hashes(&[10, 9, 8]);
    short.truncate(8 + 2 * SLOT_HASH_ENTRY);
    assert_eq!(slot_hash_in(&short, 9), None);
    assert!(fallback_seed_in(&short, 8, 11).is_err());
    assert!(fallback_seed_in(&[1, 2, 3], 8, 11).is_err());
}

/// The guardian's freeze: never renewed while it holds; a freeze made at `t`
/// holds exactly until `t + FREEZE_SECS` and no other may begin before the pool
/// has been open FREEZE_OPEN_SECS after it (ended by itself or lifted at `l`);
/// so over any span the pool is open at least FREEZE_OPEN_SECS between two
/// freezes, and nothing near the ends of the clock wraps.
#[test]
fn the_freeze_never_holds_longer_than_its_rule() {
    let mut rng = Rng(0x7f4a_7c15_9e37_79b9);
    let edges = [i64::MIN, i64::MIN + 1, -1, 0, 1, FREEZE_SECS, FREEZE_OPEN_SECS, i64::MAX - FREEZE_SECS - 1, i64::MAX - 1, i64::MAX];
    let check = |until: i64, now: i64| {
        // Never a freeze while one holds.
        if may_freeze_at(until, now) { assert!(!frozen_at(until, now), "may freeze while frozen: until {until}, now {now}"); }
        // Never a freeze within the open window after one ends.
        if now >= until && now < until.saturating_add(FREEZE_OPEN_SECS) { assert!(!may_freeze_at(until, now), "may freeze within the open window: until {until}, now {now}"); }
        // Frozen exactly before its end.
        assert_eq!(frozen_at(until, now), now < until);
    };
    for &a in &edges { for &b in &edges { check(a, b); } }
    for _ in 0..rounds() {
        let t = (rng.next() as i64) >> (rng.next() % 64);
        let Some(end) = t.checked_add(FREEZE_SECS) else { continue };
        // Frozen from t to its end, not at its end.
        let inside = t + (rng.next() % FREEZE_SECS as u64) as i64;
        assert!(frozen_at(end, inside) && !may_freeze_at(end, inside));
        assert!(!frozen_at(end, end));
        // Lifted at l, anywhere in it: open from l, and no freeze before l + FREEZE_OPEN_SECS.
        let l = t + (rng.next() % FREEZE_SECS as u64) as i64;
        let k = (rng.next() % (FREEZE_OPEN_SECS as u64 + 2)) as i64;
        if let Some(now) = l.checked_add(k) {
            assert!(!frozen_at(l, now));
            assert_eq!(may_freeze_at(l, now), k >= FREEZE_OPEN_SECS, "lift at {l}, {k}s after");
        }
        check(rng.next() as i64, rng.next() as i64);
    }
}

/// The price authority's reprice window: pulls wait exactly from its grace to
/// its end (as times a clock gives them, within 2^62 seconds), never with none
/// open nor on a clock gone back; and no window opens while one holds pulls
/// back nor within REPRICE_COOLDOWN_SECS of the last one's end, so pulls are
/// refused at most REPRICE_HOLD_SECS - REPRICE_GRACE_SECS in every
/// REPRICE_HOLD_SECS + REPRICE_COOLDOWN_SECS, whoever holds the key.
#[test]
fn a_reprice_window_never_holds_pulls_longer_than_its_rule() {
    let mut rng = Rng(0x3c6e_f372_fe94_f82b);
    let edges = [i64::MIN, i64::MIN + 1, -1, 0, 1, REPRICE_GRACE_SECS, REPRICE_HOLD_SECS, REPRICE_COOLDOWN_SECS,
        i64::MAX - REPRICE_HOLD_SECS, i64::MAX - 1, i64::MAX];
    let check = |since: i64, ended: i64, now: i64| {
        // Never a new window while one holds pulls back.
        if may_open_reprice_at(since, ended, now) { assert!(!reprices_first(since, now), "may open while pulls wait: since {since}, now {now}"); }
        // Never within the cooldown after the last end.
        let end = reprice_window_end(since, ended);
        if (now as i128) < end + REPRICE_COOLDOWN_SECS as i128 { assert!(!may_open_reprice_at(since, ended, now), "may open within the cooldown: end {end}, now {now}"); }
    };
    for &a in &edges { for &b in &edges { for &c in &edges { check(a, b, c); } } }
    for _ in 0..rounds() {
        let since = ((rng.next() >> 2) as i64) >> (rng.next() % 62);
        let now = ((rng.next() >> 2) as i64) >> (rng.next() % 62);
        assert_eq!(reprices_first(since, now), since != 0 && now - since >= REPRICE_GRACE_SECS && now - since < REPRICE_HOLD_SECS, "since {since}, now {now}");
        // Around a window opened at `since`, to the second.
        let k = (rng.next() % (REPRICE_HOLD_SECS + REPRICE_COOLDOWN_SECS + 2) as u64) as i64;
        if since > 0 {
            let at = since + k;
            assert_eq!(reprices_first(since, at), (REPRICE_GRACE_SECS..REPRICE_HOLD_SECS).contains(&k));
            assert_eq!(may_open_reprice_at(since, 0, at), k >= REPRICE_HOLD_SECS + REPRICE_COOLDOWN_SECS);
            // Ended early at e: pulls open from then, and the cooldown counts from e.
            let e = since + (rng.next() % REPRICE_HOLD_SECS as u64) as i64;
            assert!(!reprices_first(0, e));
            assert_eq!(may_open_reprice_at(0, e, e + k), k >= REPRICE_COOLDOWN_SECS);
        }
        check(rng.next() as i64, rng.next() as i64, rng.next() as i64);
    }
}

// ---------------------------------------------------------------------------
// The depositors' premium, shared by the square root of each value

#[test]
fn the_fixed_step_square_root_and_multiplication_are_exact() {
    let mut r = Rng(0x5851_f42d_4c95_7f2d);
    let isqrt = |n: u64| { let x = isqrt_u64(n); assert!((x as u128) * (x as u128) <= n as u128 && (x as u128 + 1) * (x as u128 + 1) > n as u128, "isqrt({n}) = {x}"); };
    for n in [0u64, 1, 2, 3, 4, 5, 8, 9, 10, 15, 16, 17, 999_999, 1_000_000, 1_000_001, PREMIUM_WEIGHT_CAP_VALUE - 1, PREMIUM_WEIGHT_CAP_VALUE,
        (1 << 32) - 1, 1 << 32, u64::MAX - 1, u64::MAX] { isqrt(n); }
    // Every root a premium weight can be, at the square it starts and around it, up to the largest and one past.
    for k in 0..=MAX_PREMIUM_WEIGHT + 1 { isqrt(k * k); isqrt((k * k).saturating_sub(1)); isqrt(k * k + 1); }
    let top = (1u64 << 32) - 1; // the largest root a u64 has
    isqrt(top * top); isqrt(top * top - 1);
    for _ in 0..rounds() {
        isqrt(r.spread());
        // An accumulator gap a pool can see times a premium weight.
        let (a, b) = (r.spread128() >> 20, r.range(0, MAX_PREMIUM_WEIGHT));
        assert_eq!(mul_u128_u64(a, b), a * b as u128, "{a} * {b}");
    }
}

#[test]
fn a_premium_weight_grows_with_the_value_never_faster_and_stops_at_the_cap() {
    let mut r = Rng(0x2127_599b_f432_5c37);
    let floor = config(ONE_USDC, (WEIGHT_SCALE - 1) as u64, 0, 0);
    let bw = |v: u64| premium_weight_of(weight_of(v, &floor).unwrap());
    // The 1 USDC floor, the cap, and above it, so the bounds the proofs take are the program's.
    assert_eq!(bw(ONE_USDC), MIN_PREMIUM_WEIGHT);
    assert_eq!(bw(PREMIUM_WEIGHT_CAP_VALUE), MAX_PREMIUM_WEIGHT);
    assert_eq!(bw(PREMIUM_WEIGHT_CAP_VALUE * 1_000), MAX_PREMIUM_WEIGHT);
    for _ in 0..rounds() {
        let (a, b) = (r.range(ONE_USDC, 10_000_000_000_000), r.range(ONE_USDC, 10_000_000_000_000));
        let (lo, hi) = (a.min(b), a.max(b));
        let (wl, wh) = (bw(lo), bw(hi));
        assert!((MIN_PREMIUM_WEIGHT..=MAX_PREMIUM_WEIGHT).contains(&wl), "premium weight of {lo}: {wl}");
        // A dearer collectible weighs at least as much...
        assert!(wh >= wl, "{lo} weighs {wl}, {hi} weighs {wh}");
        // ...and never weighs more per dollar of its value than a cheaper one (to the rounding of a whole root).
        assert!(wh as u128 * lo as u128 <= (wl as u128 + 1) * hi as u128, "{hi} weighs more per dollar than {lo}");
        // The square root of the value, to the unit (the value is read back from the draw weight).
        let v = lo.min(PREMIUM_WEIGHT_CAP_VALUE) as f64;
        assert!((wl as f64 - v.sqrt()).abs() <= 1.0, "premium weight of {lo}: {wl}, the root is {}", v.sqrt());
    }
}

#[test]
fn premium_earnings_round_down_never_overpay_and_never_pay_a_fraction_twice() {
    let mut r = Rng(0xc2b2_ae3d_27d4_eb4f);
    for _ in 0..rounds() {
        let entry = r.spread128() >> 2;
        let w = r.range(MIN_PREMIUM_WEIGHT, MAX_PREMIUM_WEIGHT);
        // Gaps of every size a position can see: at most u64::MAX whole base units at its weight
        // (more than every USDC there is), plus a fraction.
        let acc = entry + r.spread128() % ((u64::MAX as u128 * ACC_SCALE + ACC_SCALE - 1) / w as u128 + 1);
        let (units, consumed) = premium_earnings(acc, entry, w);
        let owed = (acc - entry) * w as u128; // what the weight earned, at ACC_SCALE
        // Rounded down to whole units, and never more than earned.
        assert!(units as u128 * ACC_SCALE <= owed && owed - units as u128 * ACC_SCALE < ACC_SCALE, "{units} from {owed}");
        // What moves the entry pays for at least those units, never more than the gap...
        assert!(consumed <= acc - entry && consumed * w as u128 >= units as u128 * ACC_SCALE);
        // ...and leaves at most the unpaid fraction for later.
        assert!((acc - entry - consumed) * w as u128 <= owed - units as u128 * ACC_SCALE);
        assert_eq!(premium_earnings(acc, entry, 0), (0, 0));
    }
}

#[test]
fn a_draws_price_splits_into_its_expected_price_premium_and_fee() {
    let mut r = Rng(0x1656_67b1_9e37_79f9);
    for _ in 0..rounds() {
        let (premium, fee) = (r.range(0, MAX_PREMIUM_BPS as u64) as u16, r.range(0, MAX_PROTOCOL_FEE_BPS as u64) as u16);
        let cfg = config(ONE_USDC, (WEIGHT_SCALE - 1) as u64, premium, fee);
        let h = r.range(ONE_USDC, 1 << 50);
        let markup = BPS + premium as u128 + fee as u128;
        let price = (h as u128 * markup / BPS) as u64;
        let (f, b) = (cfg.fee_of(price), cfg.premium_of(price));
        assert!(f as u128 + b as u128 <= price as u128);
        assert_eq!(b as u128, price as u128 * premium as u128 / markup);
        // The expected price is the mean, to a couple of units of rounding.
        let part = (price - f - b) as u128;
        assert!(part + 2 >= h as u128 && part <= h as u128 + 2, "expected price {part}, mean {h}");
    }
}

/// A pool run on the accumulators alone: collectibles of random values enter,
/// are repriced (their premium banked) and leave or are claimed at random, every
/// draw's expected price and premium accrue, and what is paid never exceeds what came
/// in, short only by the fractions rounding keeps (a unit or two a collectible).
#[test]
fn a_pool_never_pays_out_more_than_its_draws_brought_in() {
    let mut r = Rng(0x8cb9_2ba7_2f3d_8dd7);
    let runs = (rounds() / 20_000).max(20);
    for _ in 0..runs {
        let mut cfg = config(ONE_USDC, 100_000_000_000_000, 800, 200);
        let mut pool: Vec<Position> = Vec::new();
        let (mut came_in, mut paid, mut left) = (0u128, 0u128, 0u64);
        for _ in 0..400 {
            match r.next() % 6 {
                // A collectible enters the draw.
                0 | 1 => {
                    let v = if r.next().is_multiple_of(4) { r.range(1_000_000_000, 100_000_000_000_000) } else { r.range(50_000_000, 2_000_000_000) };
                    let mut p = zeroed_position();
                    p.value = v;
                    p.weight = weight_of(v, &cfg).unwrap();
                    reset_earnings(&cfg, &mut p);
                    cfg.total_weight += p.weight;
                    cfg.total_premium_weight += premium_weight_of(p.weight);
                    cfg.active_count += 1;
                    pool.push(p);
                }
                // One is repriced within a day's factor, the premium at its old weight carried.
                2 if !pool.is_empty() => {
                    let i = r.below(pool.len());
                    let p = &mut pool[i];
                    let v = (p.value as u128 * r.range(50, 200) as u128 / 100).clamp(ONE_USDC as u128, 100_000_000_000_000) as u64;
                    let w = weight_of(v, &cfg).unwrap();
                    bank_premium(&cfg, p).unwrap();
                    cfg.total_weight = cfg.total_weight - p.weight + w;
                    cfg.total_premium_weight = cfg.total_premium_weight - premium_weight_of(p.weight) + premium_weight_of(w);
                    p.value = v;
                    p.weight = w;
                }
                // One is claimed.
                3 if !pool.is_empty() => {
                    let i = r.below(pool.len());
                    let p = &mut pool[i];
                    let e = earned_by(p, cfg.acc_per_position, cfg.acc_per_premium_weight).unwrap();
                    p.entry_acc += e.consumed;
                    p.entry_premium_acc += e.premium_consumed;
                    p.premium_carry = 0;
                    paid += e.amount as u128;
                }
                // One leaves (drawn, withdrawn, rested): paid what it earned.
                4 if !pool.is_empty() => {
                    let i = r.below(pool.len());
                    let p = pool.swap_remove(i);
                    paid += earned_by(&p, cfg.acc_per_position, cfg.acc_per_premium_weight).unwrap().amount as u128;
                    cfg.total_weight -= p.weight;
                    cfg.total_premium_weight -= premium_weight_of(p.weight);
                    cfg.active_count -= 1;
                    left += 1;
                }
                // A draw: its expected price to every collectible, its premium by premium weight.
                _ if !pool.is_empty() => {
                    let price = cfg.pull_price().unwrap();
                    let (f, b) = (cfg.fee_of(price), cfg.premium_of(price));
                    let part = price - f - b;
                    cfg.acc_per_position += part as u128 * ACC_SCALE / cfg.active_count as u128;
                    cfg.acc_per_premium_weight += b as u128 * ACC_SCALE / cfg.total_premium_weight as u128;
                    came_in += (part + b) as u128;
                }
                _ => {}
            }
        }
        // Everything still in the draw, paid out too.
        for p in &pool { paid += earned_by(p, cfg.acc_per_position, cfg.acc_per_premium_weight).unwrap().amount as u128; }
        let collectibles = (pool.len() as u64 + left) as u128;
        assert!(paid <= came_in, "paid {paid} of {came_in}");
        // What rounding keeps back: under a unit of each accumulator a collectible, a unit a claim or reprice.
        assert!(came_in - paid <= 3 * collectibles + 400, "kept back {} of {came_in}", came_in - paid);
    }
}

/// Every way USDC leaves the vault, and every way what the pool owes changes,
/// is one the solvency proof covers (proofs.rs, "The books", and its table).
/// Counted in the source: a payout or a write added to lib.rs or helpers.rs
/// fails here until the proof has a harness for it and the counts are updated.
#[test]
fn every_vault_payout_is_one_the_solvency_proof_covers() {
    let (lib, helpers) = (include_str!("lib.rs"), include_str!("helpers.rs"));
    let expected: &[(&str, usize, usize)] = &[
        // sweep_fees, refill_keeper, claim_owed, claim, claim_many, refund_pull,
        // and pay_or_owe's own payment.
        ("pay_from_vault(", 6, 1),
        // strand_leaving, evict_blocked, rest, settle, a third party's withdrawal.
        ("pay_or_owe(", 5, 0),
        // Into the vault: request_pull. Out of it: pay_from_vault.
        ("token::transfer(", 1, 1),
        // draw_request, the only place the accumulators grow.
        ("acc_per_position +=", 1, 0),
        ("acc_per_premium_weight +=", 1, 0),
        // sweep_fees, refill_keeper, draw_request.
        ("fees_owed =", 3, 0),
        // claim_owed; pay_or_owe.
        ("owed_total =", 1, 1),
        // settle; leave_draw (finish_withdraw, strand_leaving, evict_blocked, rest).
        ("earnings_on_leaving(", 1, 2),
        ("take_earnings(", 3, 0),
        ("bank_premium(", 1, 1),
        ("reset_earnings(", 3, 1),
    ];
    for &(needle, in_lib, in_helpers) in expected {
        assert_eq!(
            (lib.matches(needle).count(), helpers.matches(needle).count()),
            (in_lib, in_helpers),
            "`{needle}` changed in lib.rs or helpers.rs: give it a harness in proofs.rs (\"The books\") and update this count",
        );
    }
}
