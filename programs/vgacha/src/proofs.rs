//! Formal proofs of the pool's pure arithmetic, for every input in range,
//! with Kani (bounded model checking: each harness is proven for all values
//! its symbolic inputs can take, not sampled). Built only under `cargo kani`:
//!
//!     cargo kani --lib                      # every harness
//!     cargo kani --lib --harness <name>     # one
//!
//! What is proven, harness by harness:
//! - 128-bit add/sub in fixed steps equal `+`/`-` (and panic exactly when
//!   those would overflow).
//! - The fixed-step divisions equal `/` exactly: by a divisor under 2^32, by
//!   10^12 (the earnings scale), and 128-by-64 with the quotient's range.
//! - Earnings round down, never pay more than accrued, and lose less than
//!   one unit.
//! - A collectible's weight is positive and never more than its share of the scale.
//! - The premium: the fixed-step square root is the floor root; a premium weight is
//!   between 1,000 and 316,227 for every weight a value in range gives; the
//!   128-by-64-bit product of a gap and a weight never overflows (the rounding
//!   on top of the exact steps is argued beside it and checked by the tests).
//! - The pull price: never fails for a pool within its parameters, is at
//!   least the pool's floor, the fee never exceeds it, and depositors get
//!   the harmonic mean less at most one unit of rounding.
//! - The draw tree (Fenwick): after any inserts, every point weight and the
//!   total read back, and a target always lands in the leaf whose interval
//!   holds it; removing a collectible leaves the rest untouched.
//! - The fees: a sweep sends the treasury the fees owed less the keeper's
//!   reserve and keeps the rest, the two adding up exactly; a keeper's refill
//!   never pays more than it asked, its allowance or the fees owed, and never
//!   takes either under zero; its allowance takes at most its share of each
//!   fee and never passes its max.
//! - The rent fund pays the keeper only what lies above its reserve, never
//!   more than asked; a never-used slot is taken only once every slot ever
//!   used is occupied.
//! - The SlotHashes lookup finds a slot's hash exactly when the slot has an
//!   entry, and refuses bytes too short for the count they claim. The fallback
//!   seed is the earliest hash at or after its window's start, the window (the
//!   SlotHashes entries the pull saw, or fewer if the sysvar holds fewer now)
//!   being the same for every moment inside it and never starting before the
//!   sysvar's oldest entry.
//! - A pull's beacon round is one round, fixed at payment, due less than a
//!   period after its timeout, and proofs end by the clock when it is due. At
//!   no moment may a proof and the beacon, or a proof and the fallback, both
//!   draw it, and near a cluster restart the beacon never does.
//! - The beacon's field: sums, differences and halvings stay under the prime
//!   and undo each other. Its products and inverses are checked against
//!   arkworks' (beacon_tests.rs): solvers do not finish on 256-bit products.
//! - The parked collectibles' count follows them, each counted and taken off
//!   once, and pulls wait for them, or for withdrawals, only past
//!   QUEUE_GRACE_SECS, and for withdrawals with no pull pending also within
//!   their first EXIT_PRIORITY_SECS.
//! - The guardian's freeze is never renewed while it holds nor within
//!   FREEZE_OPEN_SECS of its end.
//! - The price authority's reprice window holds pulls back only from its grace
//!   to its end, and never opens again within its cooldown.
//! - The books: the vault always holds every USDC the pool owes (the
//!   depositors' earnings, pulls paid in and refunds, fees, owed earnings),
//!   after any sequence of instructions, so every payout is covered. An
//!   inductive invariant, one harness per instruction that moves USDC or what
//!   is owed (the section at the end says what each one covers and what it
//!   takes as given).

use crate::test_support::*;
use crate::*;

/// The most a position can accrue, in accumulator units, which is u64::MAX whole
/// base units (more than every USDC there is) at the ACC_SCALE scale plus a
/// fraction. Also the most any amount a vault's USDC stands for can be.
const MAX_ACCRUAL: u128 = u64::MAX as u128 * ACC_SCALE + (ACC_SCALE - 1);

fn any_config() -> Config {
    let mut cfg = zeroed_config();
    cfg.premium_bps = kani::any();
    cfg.protocol_fee_bps = kani::any();
    cfg.min_value = kani::any();
    cfg.max_value = kani::any();
    kani::assume(cfg.premium_bps <= MAX_PREMIUM_BPS);
    kani::assume(cfg.protocol_fee_bps <= MAX_PROTOCOL_FEE_BPS);
    kani::assume(cfg.min_value >= ONE_USDC && cfg.max_value >= cfg.min_value);
    kani::assume((cfg.max_value as u128) < WEIGHT_SCALE);
    cfg
}

// ---------------------------------------------------------------------------
// Fixed-step 128-bit arithmetic

#[kani::proof]
fn add_u128_is_addition() {
    let (a, b): (u128, u128) = (kani::any(), kani::any());
    kani::assume(a.checked_add(b).is_some());
    assert_eq!(add_u128(a, b), a + b);
}

#[kani::proof]
#[kani::should_panic]
fn add_u128_panics_on_overflow() {
    let (a, b): (u128, u128) = (kani::any(), kani::any());
    kani::assume(a.checked_add(b).is_none());
    add_u128(a, b);
}

#[kani::proof]
fn sub_u128_is_subtraction() {
    let (a, b): (u128, u128) = (kani::any(), kani::any());
    kani::assume(a >= b);
    assert_eq!(sub_u128(a, b), a - b);
}

#[kani::proof]
#[kani::should_panic]
fn sub_u128_panics_on_underflow() {
    let (a, b): (u128, u128) = (kani::any(), kani::any());
    kani::assume(a < b);
    sub_u128(a, b);
}

#[kani::proof]
#[kani::unwind(5)]
fn div_u128_small_is_division() {
    let (x, d): (u128, u64) = (kani::any(), kani::any());
    kani::assume(d > 0 && d < 1 << 32);
    let q = div_u128_small(x, d);
    // q = floor(x / d), stated without a 128-bit division: q*d <= x < (q+1)*d.
    let qd = q.checked_mul(d as u128).unwrap();
    assert!(qd <= x);
    assert!(x - qd < d as u128);
}

#[kani::proof]
#[kani::unwind(5)]
fn div_acc_scale_is_division() {
    let x: u128 = kani::any();
    let q = div_acc_scale(x);
    let qd = q.checked_mul(ACC_SCALE).unwrap();
    assert!(qd <= x && x - qd < ACC_SCALE);
}

#[kani::proof]
#[kani::unwind(65)]
fn div_u128_u64_is_division() {
    let (x, d): (u128, u64) = (kani::any(), kani::any());
    match div_u128_u64(x, d) {
        Some(q) => {
            assert!(d > 0);
            let qd = (q as u128) * (d as u128);
            assert!(qd <= x && x - qd < d as u128);
        }
        // Refused only for a zero divisor or a quotient past 64 bits.
        None => assert!(d == 0 || (x >> 64) as u64 >= d),
    }
}

// ---------------------------------------------------------------------------
// Earnings and weights

#[kani::proof]
#[kani::unwind(5)]
fn earnings_round_down_and_never_overpay() {
    let (acc, entry): (u128, u128) = (kani::any(), kani::any());
    kani::assume(acc >= entry && acc - entry <= MAX_ACCRUAL);
    let (units, scaled) = earnings(acc, entry);
    assert_eq!(scaled, units as u128 * ACC_SCALE);
    assert!(scaled <= acc - entry);
    assert!(acc - entry - scaled < ACC_SCALE);
}

#[kani::proof]
fn weight_is_positive_and_bounded() {
    let cfg = any_config();
    let value: u64 = kani::any();
    if let Ok(w) = weight_of(value, &cfg) {
        assert!(value >= cfg.min_value && value <= cfg.max_value);
        assert!(w > 0);
        assert!(w as u128 * value as u128 <= WEIGHT_SCALE);
        // At the $1 floor a weight is at most 10^12, so 16.7M collectibles (the
        // most the pages hold) sum under 2^64.
        assert!(w as u128 * (PAGE_CAP * MAX_PAGES) as u128 <= u64::MAX as u128);
    } else {
        assert!(value < cfg.min_value || value > cfg.max_value);
    }
}

// ---------------------------------------------------------------------------
// The depositors' premium

#[kani::proof]
#[kani::unwind(33)]
fn isqrt_is_the_floor_root() {
    // The roots the pool takes: values up to the cap.
    let n: u64 = kani::any();
    kani::assume(n <= PREMIUM_WEIGHT_CAP_VALUE);
    let x = isqrt_u64(n);
    assert!(x * x <= n);
    assert!((x + 1) * (x + 1) > n);
}

#[kani::proof]
#[kani::unwind(33)]
fn premium_weight_is_bounded() {
    // Every draw weight a value from the 1 USDC floor up gives.
    let w: u64 = kani::any();
    kani::assume(w >= 1 && w <= (WEIGHT_SCALE / ONE_USDC as u128) as u64);
    let bw = premium_weight_of(w);
    assert!((MIN_PREMIUM_WEIGHT..=MAX_PREMIUM_WEIGHT).contains(&bw));
}

// premium_earnings is sub_u128, then mul_u128_u64, then div_acc_scale, then
// div_u128_small. The subtraction and the two divisions are proven exact for
// every input above, and the multiplication never to overflow or panic over
// every gap and weight a position can see (below); that it equals the native
// product is the distributive law over its two halves, checked against `*` by
// the property tests (props.rs).
//
// What is left is arithmetic on those exact steps, with g the accumulator gap,
// w the premium weight, S = ACC_SCALE, owed = g*w, units = floor(owed / S) and
// consumed = ceil(units*S / w):
// - units*S <= owed < units*S + S: whole units, never more than owed, less
//   than one kept back; and owed < 2^64 * S, so units fits a u64;
// - consumed*w >= units*S: what moves the entry pays for those units;
// - consumed*w <= units*S + w - 1 <= owed + w - 1 < (g + 1)*w, so consumed <= g:
//   never past the gap;
// - (g - consumed)*w = owed - consumed*w <= owed - units*S: what stays is at
//   most the unpaid fraction.
// Solvers asked for it on 128-bit products of two unknowns run for hours, so
// it is checked by the property tests (premium earnings on random and edge gaps
// and weights), the pool simulation that pays out never more than came in,
// and the sequence fuzzer's independent model of every payout.

#[kani::proof]
fn mul_u128_u64_stays_in_range() {
    // An accumulator gap a position can see times a premium weight.
    let (a, b): (u128, u64) = (kani::any(), kani::any());
    kani::assume(a < 1 << 96 && b <= MAX_PREMIUM_WEIGHT);
    let p = mul_u128_u64(a, b);
    // Its high half stays under 2^64 (the function's own check), so nothing is lost.
    assert!(p >> 115 == 0);
}


// ---------------------------------------------------------------------------
// The pull price

#[kani::proof]
#[kani::unwind(65)]
fn the_pull_price_is_at_least_the_floor_and_its_fee_never_more_than_it() {
    let mut cfg = any_config();
    // Live collectibles, and their total weight as the weights of collectibles within the
    // pool's bounds can make it: between n weights at max_value and n at
    // min_value.
    let n: u32 = kani::any();
    kani::assume(n >= 1 && n as usize <= PAGE_CAP * MAX_PAGES);
    let w_lo = (WEIGHT_SCALE / cfg.max_value as u128) as u64;
    let w_hi = (WEIGHT_SCALE / cfg.min_value as u128) as u64;
    let total: u64 = kani::any();
    kani::assume(total as u128 >= n as u128 * w_lo as u128 && total as u128 <= n as u128 * w_hi as u128);
    cfg.active_count = n;
    cfg.total_weight = total;

    let price = cfg.pull_price().unwrap();
    let fee = cfg.fee_of(price);
    // The harmonic mean of the live values.
    let h = n as u128 * WEIGHT_SCALE / total as u128;
    assert!(h >= cfg.min_value as u128);
    assert!(price as u128 >= h);
    assert!(fee <= price);
    // What the depositors share is the mean less at most one unit.
    assert!((price - fee) as u128 + 1 >= h);
}

// ---------------------------------------------------------------------------
// The draw tree

// Four leaves. The tree's code is the same for any power of two, eight symbolic
// 64-bit weights summed through it make a proof too large to finish, and the
// property tests run it up to 4,096 leaves.
const LEAVES: usize = 4;

#[kani::proof]
#[kani::unwind(10)]
fn fenwick_reads_back_and_finds() {
    let mut tree = [0u64; LEAVES + 1];
    let mut w = [0u64; LEAVES];
    for leaf in 0..LEAVES {
        let x: u64 = kani::any();
        kani::assume(x < 1 << 60);
        w[leaf] = x;
        fw_update(&mut tree, LEAVES, leaf, x, true).unwrap();
    }
    let total: u64 = w.iter().sum();
    assert_eq!(fw_prefix(&tree, LEAVES), total);
    let leaf: usize = kani::any();
    kani::assume(leaf < LEAVES);
    assert_eq!(fw_point(&tree, leaf), w[leaf]);

    let target: u64 = kani::any();
    kani::assume(target < total);
    let (pos, residual) = fw_find(&tree, LEAVES, target);
    assert!(pos < LEAVES);
    let before = fw_prefix(&tree, pos);
    assert!(before <= target && target < before + w[pos]);
    assert_eq!(residual, target - before);
}

#[kani::proof]
#[kani::unwind(10)]
fn fenwick_removal_leaves_the_rest() {
    let mut tree = [0u64; LEAVES + 1];
    let mut w = [0u64; LEAVES];
    for leaf in 0..LEAVES {
        let x: u64 = kani::any();
        kani::assume(x < 1 << 60);
        w[leaf] = x;
        fw_update(&mut tree, LEAVES, leaf, x, true).unwrap();
    }
    let gone: usize = kani::any();
    kani::assume(gone < LEAVES);
    fw_update(&mut tree, LEAVES, gone, w[gone], false).unwrap();
    let other: usize = kani::any();
    kani::assume(other < LEAVES);
    assert_eq!(fw_point(&tree, other), if other == gone { 0 } else { w[other] });
    // An update past the leaves, or taking more than a leaf holds, is refused.
    let extra: u64 = kani::any();
    kani::assume(extra > 0);
    assert!(fw_update(&mut tree, LEAVES, gone, extra, false).is_err());
    assert!(fw_update(&mut tree, LEAVES, LEAVES, 1, true).is_err());
}

// ---------------------------------------------------------------------------
// The beacon

/// A clock and a pull at any moment a chain can reach.
fn any_waiting_pull() -> (PullRequest, Clock, i64) {
    let mut req: PullRequest = unsafe { core::mem::zeroed() };
    req.requested_at = kani::any();
    req.requested_slot = kani::any();
    req.fallback_slot = kani::any();
    let timeout: i64 = kani::any();
    kani::assume(req.requested_at >= 0 && req.requested_at < 1 << 40);
    kani::assume(timeout >= 60 && timeout <= MAX_FULFILL_TIMEOUT_SECS);
    kani::assume(req.fallback_slot > req.requested_slot);
    let clock = Clock { slot: kani::any(), unix_timestamp: kani::any(), ..Clock::default() };
    (req, clock, timeout)
}

#[kani::proof]
fn a_pulls_round_is_due_once_no_proof_is_taken() {
    let (req, clock, timeout) = any_waiting_pull();
    kani::assume(req.requested_at >= beacon::BEACON_GENESIS);
    let round = beacon_round(req.requested_at, timeout);
    let due = beacon::due_at(round);
    assert_eq!(due, beacon::BEACON_GENESIS + (round as i64 - 1) * beacon::BEACON_PERIOD_SECS);
    let timed_out = req.requested_at + timeout;
    assert!(due >= timed_out && due < timed_out + beacon::BEACON_PERIOD_SECS);
    // By the clock, a proof is taken to the second the round is due and never from then on.
    kani::assume(clock.slot < req.fallback_slot);
    assert_eq!(req.can_be_proven(timeout, &clock), clock.unix_timestamp < due);
}

#[kani::proof]
fn a_pull_has_one_way_to_be_drawn_until_the_beacons_hour_is_over() {
    let (req, clock, timeout) = any_waiting_pull();
    let settled = beacon_draws(req.requested_slot, kani::any());
    let frozen_until: i64 = kani::any();
    kani::assume(frozen_until >= 0 && frozen_until < 1 << 40);
    let proof = req.can_be_proven(timeout, &clock);
    let beacon = !proof && settled;
    // fallback_seed refuses any slot up to the pull's fallback slot.
    let fallback = clock.unix_timestamp >= fallback_opens_at(req.requested_at, timeout, frozen_until, settled) && clock.slot > req.fallback_slot;
    assert!(!(proof && (beacon || fallback)));
    if beacon && fallback {
        // The beacon had its hour, a freeze's time not counted.
        assert!(clock.unix_timestamp - BEACON_GRACE_SECS >= (req.requested_at + timeout).max(frozen_until));
    }
    // And never none for good: past every deadline one of them draws it.
    if clock.slot > req.fallback_slot && clock.unix_timestamp >= (req.requested_at + timeout).max(frozen_until) + BEACON_GRACE_SECS {
        assert!(fallback);
    }
}

#[kani::proof]
fn a_restart_keeps_the_beacon_off_the_pulls_around_it() {
    let (paid, restart): (u64, u64) = (kani::any(), kani::any());
    let draws = beacon_draws(paid, restart);
    if restart == 0 {
        assert!(draws);
    } else {
        assert_eq!(draws, paid >= restart && paid - restart >= RESTART_SETTLE_SLOTS);
    }
}

fn any_field_element() -> beacon::Fp {
    let x = beacon::Fp(kani::any());
    kani::assume(beacon::under_prime(&x.0));
    x
}

/// a + b, a - b and their undoing, all under the prime.
#[kani::proof]
fn the_beacons_sums_stay_in_the_field_and_undo_each_other() {
    let (a, b) = (any_field_element(), any_field_element());
    let (sum, difference) = (a.add(&b), a.sub(&b));
    assert!(beacon::under_prime(&sum.0) && beacon::under_prime(&difference.0));
    assert!(sum.sub(&b) == a && difference.add(&b) == a);
    assert!(a.add(&b) == b.add(&a));
}

/// Dividing by two, as the inversion does to each side, undone by doubling.
#[kani::proof]
#[kani::unwind(33)]
fn the_beacons_halving_is_undone_by_doubling() {
    let a = any_field_element();
    let (mut u, mut half) = ([2, 0, 0, 0], a.0);
    beacon::halve_while_even(&mut u, &mut half);
    assert!(u == [1, 0, 0, 0] && beacon::under_prime(&half));
    let half = beacon::Fp(half);
    assert!(half.add(&half) == a);
}

// ---------------------------------------------------------------------------
// SlotHashes and the fallback seed

/// The most SlotHashes entries the harnesses take.
const ENTRIES: usize = 5;

/// SlotHashes bytes with `len` entries, newest first (strictly decreasing
/// slots under 2^62), each hash starting with its slot's bytes.
fn any_slot_hashes(len: usize) -> ([u8; 8 + ENTRIES * SLOT_HASH_ENTRY], [u64; ENTRIES]) {
    let mut data = [0u8; 8 + ENTRIES * SLOT_HASH_ENTRY];
    data[..8].copy_from_slice(&(len as u64).to_le_bytes());
    let mut slots = [0u64; ENTRIES];
    let mut prev: u64 = 1 << 62;
    for i in 0..ENTRIES {
        let s: u64 = kani::any();
        kani::assume(s < prev);
        slots[i] = s;
        prev = s;
        let at = 8 + i * SLOT_HASH_ENTRY;
        data[at..at + 8].copy_from_slice(&s.to_le_bytes());
        data[at + 8..at + 16].copy_from_slice(&s.to_le_bytes());
    }
    (data, slots)
}

/// The first `len` entries' bytes.
fn entries(data: &[u8], len: usize) -> &[u8] {
    &data[..8 + len * SLOT_HASH_ENTRY]
}

#[kani::proof]
#[kani::unwind(7)]
fn slot_hash_lookup_is_exact() {
    let len: usize = kani::any();
    kani::assume(len <= ENTRIES);
    let (data, slots) = any_slot_hashes(len);
    let slot: u64 = kani::any();
    kani::assume(slot < 1 << 62);
    let got = slot_hash_in(entries(&data, len), slot);
    let present = (0..len).any(|i| slots[i] == slot);
    assert_eq!(got.is_some(), present);
    if let Some(h) = got {
        // As a number, not a byte compare (a memcmp loop past the unwind bound).
        assert_eq!(u64::from_le_bytes(h[..8].try_into().unwrap()), slot);
    }
    // Too few bytes for the count it claims: refused.
    if len > 0 {
        assert!(slot_hash_in(&data[..8 + len * SLOT_HASH_ENTRY - 1], slot).is_none());
    }
}

#[kani::proof]
#[kani::unwind(7)]
fn fallback_seed_is_the_windows_earliest_hash() {
    let len: usize = kani::any();
    kani::assume(len <= ENTRIES);
    let (data, slots) = any_slot_hashes(len);
    let (first, now): (u64, u64) = (kani::any(), kani::any());
    kani::assume(first < 1 << 61 && now < 1 << 62);
    // The window the pull stored (the entries it saw), any length.
    let stored: u64 = kani::any();
    match fallback_seed_within(entries(&data, len), first, now, stored) {
        Ok((slot, hash)) => {
            assert!(now > first && len > 0);
            // Windows of the stored length, or of the sysvar's when it holds fewer.
            let w = (len as u64).min(stored.max(1));
            let start = fallback_window_start(first, now, w);
            // The window: at or after `first`, on its grid, the last one begun.
            assert!(start >= first && (start - first) % w == 0);
            assert!(start < now && now - start <= w);
            // The earliest entry at or after the start, and its own hash.
            assert!(slot >= start);
            assert!(!(0..len).any(|i| slots[i] >= start && slots[i] < slot));
            assert!((0..len).any(|i| slots[i] == slot));
            assert_eq!(u64::from_le_bytes(hash[..8].try_into().unwrap()), slot);
            // Any moment later in the same window draws the same seed.
            let later: u64 = kani::any();
            kani::assume(later > now && later <= start + w);
            assert_eq!(fallback_seed_within(entries(&data, len), first, later, stored).unwrap().0, slot);
        }
        Err(_) => {
            let ready = now > first && len > 0 && {
                let start = fallback_window_start(first, now, (len as u64).min(stored.max(1)));
                (0..len).any(|i| slots[i] >= start)
            };
            assert!(!ready);
        }
    }
}

/// A window never starts before the sysvar's oldest entry, whatever the chain
/// skips. SlotHashes holds `w` entries, each a distinct slot before `now`,
/// so its oldest is at most now - w, and the window's start is at least that.
/// The earliest hash from the start therefore stays in the sysvar for the
/// whole window, and nobody can change the seed by waiting.
#[kani::proof]
fn a_fallback_window_never_starts_before_the_oldest_entry() {
    let (first, now, w): (u64, u64, u64) = (kani::any(), kani::any(), kani::any());
    kani::assume(first < 1 << 62 && now < 1 << 62 && now > first && w > 0 && w <= 1 << 20);
    let start = fallback_window_start(first, now, w);
    assert!(start >= first && start < now);
    // `w` distinct slots all before `now`, so the oldest is at most now - w.
    kani::assume(now >= w);
    assert!(start >= now - w);
}

#[kani::proof]
fn sweep_keeps_the_reserve_and_sends_the_rest() {
    let (owed, reserve): (u64, u64) = (kani::any(), kani::any());
    let (sent, kept) = sweep_split(owed, reserve);
    assert!(sent.checked_add(kept) == Some(owed));
    assert!(kept <= reserve && kept <= owed);
    // All of it goes when no reserve is kept, and nothing while the reserve covers it all.
    if reserve == 0 { assert!(sent == owed); }
    if reserve >= owed { assert!(sent == 0); }
}

#[kani::proof]
fn a_refill_never_pays_more_than_asked_capped_or_owed() {
    let (asked, allowance, owed): (u64, u64, u64) = (kani::any(), kani::any(), kani::any());
    let paid = refill_amount(asked, allowance, owed);
    assert!(paid <= asked && paid <= allowance && paid <= owed);
    // And it pays all it may: the least of the three.
    assert!(paid == asked || paid == allowance || paid == owed);
}

#[kani::proof]
fn the_rent_surplus_never_touches_the_reserve_nor_passes_what_is_asked() {
    let (asked, fund, reserve): (u64, u64, u64) = (kani::any(), kani::any(), kani::any());
    let paid = rent_surplus(asked, fund, reserve);
    assert!(paid <= asked);
    // What the fund holds after is never under the reserve (when it held more), never negative.
    let left = fund.checked_sub(paid);
    assert!(left.is_some());
    if fund >= reserve { assert!(left.unwrap() >= reserve); } else { assert!(paid == 0); }
    // And it pays all it may: what was asked, or the whole surplus.
    assert!(paid == asked || paid == fund.saturating_sub(reserve));
}

#[kani::proof]
fn a_never_used_slot_is_taken_only_with_every_used_one_occupied() {
    let (pages, slots, last, active): (u32, u32, u16, u32) = (kani::any(), kani::any(), kani::any(), kani::any());
    kani::assume(pages >= 1 && pages <= 4096 && slots >= 1 && slots <= 4096 && (last as u32) <= slots);
    let used = (pages as u64 - 1) * slots as u64 + last as u64;
    // Allowed exactly when no slot ever used is free now.
    assert!(no_freed_slot_left(pages, slots, last, active) == (used <= active as u64));
}

#[kani::proof]
fn the_keepers_floor_is_a_page_and_its_margin_and_never_under_the_cushion() {
    let (page_rent, margin): (u64, u64) = (kani::any(), kani::any());
    kani::assume(margin <= MAX_KEEPER_MARGIN);
    let floor = refill_floor(page_rent, margin);
    // Never under the cushion, whatever the rent and the margin.
    assert!(floor >= KEEPER_CUSHION);
    // Exactly a page's rent plus the margin whenever that is at least the cushion.
    match page_rent.checked_add(margin) {
        Some(sum) if sum >= KEEPER_CUSHION => assert!(floor == sum),
        Some(_) => assert!(floor == KEEPER_CUSHION),
        None => assert!(floor == u64::MAX),
    }
}

#[kani::proof]
fn the_keepers_allowance_takes_its_share_and_never_passes_its_max() {
    let (allowance, fee, max): (u64, u64, u64) = (kani::any(), kani::any(), kani::any());
    let share_bps: u16 = kani::any();
    kani::assume(share_bps <= MAX_KEEPER_SHARE_BPS);
    kani::assume(allowance <= max);
    let after = allowance_after(allowance, fee, share_bps, max);
    assert!(after <= max);
    assert!(after >= allowance);
    // Never more than its share of the fee (rounded down).
    assert!((after - allowance) as u128 * 10_000 <= fee as u128 * share_bps as u128);
}

// ---------------------------------------------------------------------------
// Relisted first: the parked collectibles' count and the rule pulls follow

/// The count follows the collectibles parked and unparked, each counted once
/// and taken off once (one not counted, its waiting_since 0, takes nothing
/// off), and the run's time is its first collectible's, cleared with its last.
#[kani::proof]
#[kani::unwind(6)]
fn the_parked_count_follows_the_parked_collectibles() {
    let mut cfg = any_config();
    let mut ps: [Position; 4] = core::array::from_fn(|_| zeroed_position());
    let n: usize = kani::any();
    kani::assume(n <= 4);
    let t0: i64 = kani::any();
    kani::assume(t0 >= 0 && t0 < i64::MAX - 16);
    let mut first = 0i64;
    let mut i = 0;
    while i < n {
        let gap: u8 = kani::any();
        kani::assume(gap <= 3);
        let t = t0 + i as i64 + gap as i64;
        if i == 0 { first = t; }
        parked_started(&mut cfg, &mut ps[i], t);
        assert!(ps[i].waiting_since > 0);
        i += 1;
    }
    assert_eq!(cfg.parked_count, n as u32);
    assert_eq!(cfg.parked_since, first);
    // An uncounted one leaving changes nothing.
    let mut stray = zeroed_position();
    parked_ended(&mut cfg, &mut stray);
    assert_eq!(cfg.parked_count, n as u32);
    let mut j = 0;
    while j < n {
        parked_ended(&mut cfg, &mut ps[j]);
        assert_eq!(ps[j].waiting_since, 0);
        // Taken off once: a second time takes nothing.
        parked_ended(&mut cfg, &mut ps[j]);
        assert_eq!(cfg.parked_count, (n - j - 1) as u32);
        j += 1;
    }
    assert_eq!((cfg.parked_count, cfg.parked_since), (0, 0));
}

/// Pulls never wait with nothing queued (withdrawals or parked collectibles);
/// with a run queued since `since`, they join for exactly QUEUE_GRACE_SECS and
/// wait from then on (times as a clock gives them: within 2^62 seconds of each
/// other); a clock gone back never makes them wait.
#[kani::proof]
fn pulls_wait_for_a_queue_only_past_the_grace() {
    let count: u32 = kani::any();
    let since: i64 = kani::any();
    let now: i64 = kani::any();
    kani::assume(since >= 0 && since < 1 << 62);
    kani::assume(now >= 0 && now < 1 << 62);
    assert_eq!(queue_first(count, since, now), count > 0 && now - since >= QUEUE_GRACE_SECS);
}

/// Pulls wait for withdrawals past the grace, as for any queue, and with no
/// pull pending also within the run's first EXIT_PRIORITY_SECS; never with
/// nothing leaving, and a clock gone back never makes them wait.
#[kani::proof]
fn pulls_wait_for_withdrawals_only_in_their_priority_or_past_the_grace() {
    let mut cfg = any_config();
    cfg.leaving_count = kani::any();
    cfg.leaving_since = kani::any();
    cfg.pending_requests = kani::any();
    let now: i64 = kani::any();
    kani::assume(cfg.leaving_since >= 0 && cfg.leaving_since < 1 << 62);
    kani::assume(now >= 0 && now < 1 << 62);
    let waited = now - cfg.leaving_since;
    let expected = cfg.leaving_count > 0
        && ((cfg.pending_requests == 0 && (0..EXIT_PRIORITY_SECS).contains(&waited)) || waited >= QUEUE_GRACE_SECS);
    assert_eq!(exits_first(&cfg, now), expected);
}

/// The guardian's freeze is never renewed while it holds, nor within the open
/// window after it ends, for every end and every time (no wrap at the clock's ends).
#[kani::proof]
fn the_freeze_is_never_renewed_early() {
    let (until, now): (i64, i64) = (kani::any(), kani::any());
    if may_freeze_at(until, now) {
        assert!(!frozen_at(until, now));
        assert!(now as i128 - until as i128 >= crate::FREEZE_OPEN_SECS as i128 || until > i64::MAX - crate::FREEZE_OPEN_SECS);
    }
}

/// Pulls never wait with no reprice window open; with one opened at `since`,
/// they join for exactly REPRICE_GRACE_SECS, wait until REPRICE_HOLD_SECS
/// and join again from then (times as a clock gives them: within 2^62 seconds
/// of each other); a clock gone back never makes them wait.
#[kani::proof]
fn pulls_wait_for_reprices_only_inside_the_window() {
    let (since, now): (i64, i64) = (kani::any(), kani::any());
    kani::assume(since >= 0 && since < 1 << 62);
    kani::assume(now >= 0 && now < 1 << 62);
    let waits = reprices_first(since, now);
    assert_eq!(waits, since != 0 && now - since >= crate::REPRICE_GRACE_SECS && now - since < crate::REPRICE_HOLD_SECS);
}

/// A reprice window never opens while pulls wait for one, nor within
/// REPRICE_COOLDOWN_SECS of the last one's end, for every start, end and time
/// (no wrap at the clock's ends). With a stolen price key, pulls still get
/// REPRICE_COOLDOWN_SECS open between two windows.
#[kani::proof]
fn a_reprice_window_is_never_reopened_early() {
    let (since, ended, now): (i64, i64, i64) = (kani::any(), kani::any(), kani::any());
    if may_open_reprice_at(since, ended, now) {
        assert!(!reprices_first(since, now));
        assert!(now as i128 >= reprice_window_end(since, ended) + crate::REPRICE_COOLDOWN_SECS as i128);
        if since != 0 { assert!(now as i128 - since as i128 >= (crate::REPRICE_HOLD_SECS + crate::REPRICE_COOLDOWN_SECS) as i128); }
    }
}

// ---------------------------------------------------------------------------
// The books: the pool is solvent after every sequence of instructions
//
// The harnesses above prove the arithmetic one function at a time. These prove
// what that arithmetic is for: whatever instructions run, in whatever order,
// with whatever values, the vault always holds every USDC the pool owes, so
// every payout the program makes is covered.
//
// It is an inductive invariant. An empty pool is solvent, and each harness
// below takes any solvent pool, applies one instruction's effect, and proves
// it solvent after (and, where USDC leaves, that the vault held it). So no
// sequence of instructions, of any length, reaches an insolvent pool.
//
// The pool owes two kinds of things. In whole USDC base units: pulls paid in
// and not yet drawn, refunds not yet paid, fees owed, and earnings held for
// depositors whose accounts could not take them (`Ledger`). In accumulator
// units (base units times ACC_SCALE), so the fractions rounding keeps back are
// counted exactly: what every position in the draw has earned and not been
// paid, and what each drawn collectible not yet settled earned up to its draw
// (`Earnings`). Solvent means the vault covers the first, and what is left
// over (the surplus) covers the second:
//
//   vault >= pending + fees_owed + owed_total
//   (vault - pending - fees_owed - owed_total) * ACC_SCALE >= live + drawn
//
// Instructions that move only whole units leave the surplus as it was; those
// that touch the earnings change it by an amount in whole units, carried in
// accumulator units. Those amounts are taken as any value the facts about them
// allow (a payout's whole units times ACC_SCALE as any value up to what it
// uses), not as products: a superset of the real states, so what holds for it
// holds for them, and no harness asks a solver to reason about a 128-bit
// product (bit-vector solvers take hours on that), which is arithmetic, not
// the program.
//
// Every way USDC enters or leaves the vault, and every way what is owed changes,
// is one harness (`every_vault_payout_is_one_the_solvency_proof_covers` in
// props.rs fails if a new one appears in lib.rs or helpers.rs):
//
//   instruction                                   harness
//   request_pull                                  a_paid_pull_leaves_the_surplus_as_it_was
//   refund_pull                                   a_refund_is_covered_and_leaves_the_surplus_as_it_was
//   sweep_fees, refill_keeper                     fee_payouts_are_covered_and_leave_the_surplus_as_it_was
//   claim_owed                                    an_owed_claim_is_covered_and_leaves_the_surplus_as_it_was
//   deposit, set_value from PRICING,              entering_the_draw_owes_nothing
//     reload_parked (reset_earnings)
//   set_value in the draw (bank_premium)          a_reprice_never_owes_more
//   claim, claim_many (take_earnings)             a_claim_is_covered_and_keeps_the_pool_solvent
//   finish_withdraw, strand_leaving,              leaving_is_covered_and_keeps_the_pool_solvent
//     evict_blocked, rest, settle
//     (earnings_on_leaving, then paid or owed)
//   fulfill_pull, fulfill_beacon,                 a_draw_is_paid_for_and_keeps_the_pool_solvent,
//     fulfill_fallback (draw_request)             a_draws_price_splits_without_going_under_zero,
//                                                 a_draws_shares_never_add_up_to_more_than_it_brought_in
//
// USDC sent to the vault by anyone else only adds to the surplus.
//
// What the harnesses take as given, each checked elsewhere:
// - `earnings` pays whole units and uses up exactly that many times ACC_SCALE,
//   never more than the gap (earnings_round_down_and_never_overpay, above).
// - A premium payout: `units` whole base units and the owed premium it uses up
//   (consumed times the premium weight), with units*S <= used <= owed. It is
//   argued above mul_u128_u64_stays_in_range and checked by the property tests;
//   solvers do not finish on 128-bit products of two unknowns.
// - A draw adds the same step on each accumulator to every position in the
//   draw, so what they are owed grows by the step times active_count and the
//   premium step times total_premium_weight. That those totals are the real
//   ones is checked after every instruction of the sequence fuzzer
//   (tests/fuzz_sequences/); that the step times the total is never more
//   than the draw brought in is proven here.
// - Each instruction's effect is the one in the table, read from lib.rs. The
//   sequence fuzzer checks the same solvency on the compiled program after
//   every step, so a handler that drifted from its harness would show there.

/// What the pool owes in whole USDC base units, and what its vault holds.
#[derive(Clone, Copy)]
struct Ledger {
    vault: u64,
    /// Pulls paid in and not yet drawn, and refunds not yet paid.
    pending: u128,
    /// Fees owed to the treasury and the keeper.
    fees_owed: u64,
    /// Earnings held for depositors whose accounts could not take them.
    owed_total: u64,
}

impl Ledger {
    /// What the vault holds beyond what it owes in whole units, if it covers it.
    fn surplus(&self) -> Option<u128> {
        (self.vault as u128).checked_sub(self.pending + self.fees_owed as u128 + self.owed_total as u128)
    }
}

fn any_covered_ledger() -> Ledger {
    let l = Ledger { vault: kani::any(), pending: kani::any(), fees_owed: kani::any(), owed_total: kani::any() };
    kani::assume(l.pending <= u64::MAX as u128);
    kani::assume(l.surplus().is_some());
    l
}

/// What the pool owes in accumulator units, and the surplus that covers it.
#[derive(Clone, Copy)]
struct Earnings {
    /// The vault's surplus over the ledger, times ACC_SCALE.
    surplus: u128,
    /// Every position in the draw (LIVE or LEAVING): its gap on the expected-price
    /// accumulator, plus its premium gap times its premium weight, plus its carried
    /// premium times ACC_SCALE.
    live: u128,
    /// The same for each drawn collectible not yet settled, at its draw's accumulators.
    drawn: u128,
}

impl Earnings {
    /// The surplus covers everything owed. What is owed can't exceed the surplus,
    /// so a sum that overflows u128 is never solvent.
    fn solvent(&self) -> bool {
        self.live.checked_add(self.drawn).is_some_and(|owed| self.surplus >= owed)
    }
}

/// Any solvent earnings, within what a vault can hold.
fn any_solvent_earnings() -> Earnings {
    let e = Earnings { surplus: kani::any(), live: kani::any(), drawn: kani::any() };
    kani::assume(e.surplus <= MAX_ACCRUAL);
    kani::assume(e.solvent());
    e
}

/// What a position in the draw (or a drawn one) is owed and is paid, in
/// accumulator units.
struct Payout {
    /// What the position is owed: its expected-price gap, plus its owed premium,
    /// plus its carried premium.
    claim: u128,
    /// What it is paid, times ACC_SCALE: its whole base units, its whole premium
    /// units and its carried premium.
    paid: u128,
    /// What paying takes off its claim.
    used: u128,
}

/// Any amount in accumulator units a vault's USDC can stand for.
fn any_acc() -> u128 {
    let x: u128 = kani::any();
    kani::assume(x <= MAX_ACCRUAL);
    x
}

fn any_payout() -> Payout {
    // The expected-price part, as earnings_round_down_and_never_overpay proves
    // `earnings` pays it: whole units, using up exactly what it pays.
    let gap = any_acc();
    let consumed = any_acc();
    kani::assume(consumed <= gap);
    // The premium part, as premium_earnings pays it.
    let premium = any_acc();
    let (premium_paid, premium_used) = premium_payout(premium);
    // The carried premium, paid whole.
    let carry = any_acc();
    Payout {
        claim: gap + premium + carry,
        paid: consumed + premium_paid + carry,
        used: consumed + premium_used + carry,
    }
}

/// premium_earnings on a premium owed of `owed`: its whole units times ACC_SCALE,
/// and what moving the entry takes off the owed (consumed times the premium weight).
fn premium_payout(owed: u128) -> (u128, u128) {
    let (paid, used) = (any_acc(), any_acc());
    kani::assume(paid <= used && used <= owed);
    (paid, used)
}

/// A pull paid in (request_pull): the vault and what it owes back grow alike.
#[kani::proof]
fn a_paid_pull_leaves_the_surplus_as_it_was() {
    let mut l = any_covered_ledger();
    let before = l.surplus();
    let price: u64 = kani::any();
    // The transfer into the vault fails past what a token account holds.
    let Some(vault) = l.vault.checked_add(price) else { return };
    l.vault = vault;
    l.pending += price as u128;
    assert_eq!(l.surplus(), before);
}

/// A refund (refund_pull): it was owed, so the vault holds it.
#[kani::proof]
fn a_refund_is_covered_and_leaves_the_surplus_as_it_was() {
    let mut l = any_covered_ledger();
    let before = l.surplus();
    let refund: u64 = kani::any();
    kani::assume(refund as u128 <= l.pending);
    assert!(refund <= l.vault);
    l.vault -= refund;
    l.pending -= refund as u128;
    assert_eq!(l.surplus(), before);
}

/// The fees paid out (sweep_fees to the treasury, refill_keeper to the keeper),
/// by the program's own split and cap: they were owed, so the vault holds them.
#[kani::proof]
fn fee_payouts_are_covered_and_leave_the_surplus_as_it_was() {
    let mut l = any_covered_ledger();
    let before = l.surplus();
    let amount = if kani::any() {
        let (amount, keep) = sweep_split(l.fees_owed, kani::any());
        l.fees_owed = keep;
        amount
    } else {
        let amount = refill_amount(kani::any(), kani::any(), l.fees_owed);
        l.fees_owed -= amount;
        amount
    };
    assert!(amount <= l.vault);
    l.vault -= amount;
    assert_eq!(l.surplus(), before);
}

/// A depositor's owed earnings claimed (claim_owed): its Owed balance is part of
/// owed_total (checked_sub, or it fails), so the vault holds it.
#[kani::proof]
fn an_owed_claim_is_covered_and_leaves_the_surplus_as_it_was() {
    let mut l = any_covered_ledger();
    let before = l.surplus();
    let amount: u64 = kani::any();
    let Some(left) = l.owed_total.checked_sub(amount) else { return };
    l.owed_total = left;
    assert!(amount <= l.vault);
    l.vault -= amount;
    assert_eq!(l.surplus(), before);
}

/// A position entering the draw (deposit or a value from PRICING, reload_parked)
/// starts at the pool's accumulators with nothing carried: it is owed nothing.
#[kani::proof]
fn entering_the_draw_owes_nothing() {
    let mut cfg = any_config();
    cfg.acc_per_position = kani::any();
    cfg.acc_per_premium_weight = kani::any();
    let mut pos = zeroed_position();
    pos.entry_acc = kani::any();
    pos.entry_premium_acc = kani::any();
    pos.premium_carry = kani::any();
    reset_earnings(&cfg, &mut pos);
    assert_eq!(pos.entry_acc, cfg.acc_per_position);
    assert_eq!(pos.entry_premium_acc, cfg.acc_per_premium_weight);
    assert_eq!(pos.premium_carry, 0);
}

/// A new value for a collectible in the draw (set_value, bank_premium): the premium
/// its old weight earned is carried, rounded down, and its premium gap starts
/// again, so what it is owed never grows.
#[kani::proof]
fn a_reprice_never_owes_more() {
    let mut e = any_solvent_earnings();
    let (premium, carry) = (any_acc(), any_acc());
    kani::assume(premium + carry <= e.live);
    let (carried, _) = premium_payout(premium);
    let before = premium + carry;
    let after = carry + carried;
    assert!(after <= before);
    e.live = e.live - before + after;
    assert!(e.solvent());
}

/// A claim (claim, claim_many, take_earnings): the surplus covers what it pays,
/// so the vault does, and the claim drops by at least that much.
#[kani::proof]
fn a_claim_is_covered_and_keeps_the_pool_solvent() {
    let mut e = any_solvent_earnings();
    let p = any_payout();
    kani::assume(p.claim <= e.live);
    assert!(p.paid <= p.used && p.used <= p.claim);
    assert!(p.paid <= e.surplus);
    e.surplus -= p.paid;
    e.live -= p.used;
    assert!(e.solvent());
}

/// A position leaving the draw (finish_withdraw, strand_leaving, evict_blocked,
/// rest: leave_draw) or a drawn one settled (settle, at its draw's
/// accumulators): its whole claim goes, and what it earned, which the surplus
/// covers, is paid from the vault or kept owed (pay_or_owe). Either way it
/// leaves the surplus.
#[kani::proof]
fn leaving_is_covered_and_keeps_the_pool_solvent() {
    let mut e = any_solvent_earnings();
    let p = any_payout();
    if kani::any() {
        kani::assume(p.claim <= e.drawn);
        e.drawn -= p.claim;
    } else {
        kani::assume(p.claim <= e.live);
        e.live -= p.claim;
    }
    assert!(p.paid <= p.claim);
    assert!(p.paid <= e.surplus);
    e.surplus -= p.paid;
    assert!(e.solvent());
}

/// One draw (draw_request, from fulfill_pull, fulfill_beacon or fulfill_fallback), charged from
/// what its pull paid in: the fee becomes owed to the treasury, the expected
/// price and the premium join the surplus, and the positions in the draw are
/// owed at most those two; the drawn collectible's claim moves from the draw to
/// the drawn, unchanged.
#[kani::proof]
fn a_draw_is_paid_for_and_keeps_the_pool_solvent() {
    let mut e = any_solvent_earnings();
    // The unit price leaves `pending`, the fee joins `fees_owed`: the surplus grows
    // by the rest, the expected price and the premium (a_draws_price_splits_without_going_under_zero).
    let (expected_price, premium) = (any_acc(), any_acc());
    e.surplus += expected_price + premium;
    // What the accumulator steps add to the positions' claims: never more than
    // what they split (a_draws_shares_never_add_up_to_more_than_it_brought_in).
    let (to_positions, to_premium): (u128, u128) = (kani::any(), kani::any());
    kani::assume(to_positions <= expected_price && to_premium <= premium);
    e.live += to_positions + to_premium;
    assert!(e.solvent());
    let claim: u128 = kani::any();
    kani::assume(claim <= e.live);
    e.live -= claim;
    e.drawn += claim;
    assert!(e.solvent());
}

/// A draw's price splits into its fee, its premium and the expected price without
/// going under zero, for every price and every premium and fee a pool can set.
#[kani::proof]
#[kani::unwind(5)]
fn a_draws_price_splits_without_going_under_zero() {
    let cfg = any_config();
    let unit: u64 = kani::any();
    let (fee, premium) = (cfg.fee_of(unit), cfg.premium_of(unit));
    assert!(fee as u128 + premium as u128 <= unit as u128);
}

/// The accumulator steps of a draw, as draw_request computes them, times the
/// positions (or premium weight) they go to, are never more than the part of the
/// price they share: for every price part and every count and premium weight a
/// full pool can have.
#[kani::proof]
fn a_draws_shares_never_add_up_to_more_than_it_brought_in() {
    let part: u64 = kani::any();
    let n: u64 = kani::any();
    // active_count (at most every slot of every page), or total_premium_weight
    // (at most MAX_PREMIUM_WEIGHT for each of them, premium_weight_is_bounded).
    kani::assume(n >= 1 && n as u128 <= (PAGE_CAP * MAX_PAGES) as u128 * MAX_PREMIUM_WEIGHT as u128);
    let step = part as u128 * ACC_SCALE / n as u128;
    assert!(step * n as u128 <= part as u128 * ACC_SCALE);
}
