//! Unit tests of the helpers and accounts the handlers use, each rule at its
//! edges and against a plain model where one exists.

use super::*;
use crate::test_support::*;

/// The settings most tests start from, for values from 1 to 100,000 USDC with no premium or fee.
fn test_config() -> Config {
    config(ONE_USDC, 100_000 * ONE_USDC, 0, 0)
}

/// Whether `r` failed with the program's own error `e`.
fn failed_with<T>(r: &Result<T>, e: VGachaError) -> bool {
    matches!(r, Err(anchor_lang::error::Error::AnchorError(a)) if a.error_code_number == u32::from(e))
}

/// The SlotHashes account as the runtime hands it to an instruction.
fn with_sysvar<R>(key: Pubkey, data: &mut [u8], f: impl FnOnce(&UncheckedAccount) -> R) -> R {
    let owner = Pubkey::default(); // the sysvar owner; not read here
    let mut lamports = 1u64;
    let info = AccountInfo::new(&key, false, false, &mut lamports, data, &owner, false);
    f(&UncheckedAccount::try_from(&info))
}

/// The keeper's refill floor follows a page's rent down to KEEPER_CUSHION and
/// no further, at each rent SIMD-0437 steps through.
#[test]
fn the_keepers_floor_keeps_its_cushion_as_rent_falls() {
    let margin = 200_000_000;
    for (per_byte, above_cushion) in [(6_960u64, true), (5_080, true), (2_575, false), (1_322, false), (696, false)] {
        let page_rent = (Page::SPACE as u64 + 128) * per_byte;
        let floor = refill_floor(page_rent, margin);
        if above_cushion {
            assert_eq!(floor, page_rent + margin, "at {per_byte} lamports a byte the page and its margin pass the cushion");
        } else {
            assert_eq!(floor, KEEPER_CUSHION, "at {per_byte} lamports a byte the cushion holds");
        }
    }
    // A margin alone over the cushion, and the largest values, stay exact or saturate.
    assert_eq!(refill_floor(0, 2_000_000_000), 2_000_000_000);
    assert_eq!(refill_floor(0, 0), KEEPER_CUSHION);
    assert_eq!(refill_floor(u64::MAX, MAX_KEEPER_MARGIN), u64::MAX);
}

/// A never-used slot only once no freed one is left: the slots ever used
/// (full pages, then the last up to its next unused) against those occupied.
#[test]
fn a_never_used_slot_waits_for_the_freed_ones() {
    // Two pages of 8: the first full, 3 used on the second, 11 used in all.
    assert!(no_freed_slot_left(2, 8, 3, 11));
    assert!(!no_freed_slot_left(2, 8, 3, 10));
    assert!(!no_freed_slot_left(2, 8, 3, 0));
    // One page: what is used of it.
    assert!(no_freed_slot_left(1, 4096, 0, 0));
    assert!(no_freed_slot_left(1, 4096, 5, 5));
    assert!(!no_freed_slot_left(1, 4096, 5, 4));
    // The edges: the largest pool, and no page at all.
    assert!(no_freed_slot_left(4096, 4096, 4096, u32::MAX));
    assert!(no_freed_slot_left(0, 4096, 0, 0));
}

/// The rent fund's surplus: what is asked, at most what lies above the
/// reserve, never any of the reserve (the cases at its edges).
#[test]
fn the_rent_surplus_is_what_lies_above_the_reserve() {
    assert_eq!(rent_surplus(5, 100, 90), 5);
    assert_eq!(rent_surplus(50, 100, 90), 10);
    assert_eq!(rent_surplus(50, 90, 90), 0);
    assert_eq!(rent_surplus(50, 80, 90), 0);
    assert_eq!(rent_surplus(0, 1_000, 0), 0);
    assert_eq!(rent_surplus(u64::MAX, u64::MAX, 0), u64::MAX);
    assert_eq!(rent_surplus(u64::MAX, 7, u64::MAX), 0);
    // The reserve the program keeps: two pages' rent and the fund's own minimum, at today's rent.
    let rent = Rent::default();
    let reserve = rent.minimum_balance(Page::SPACE) * RENT_FUND_RESERVE_PAGES + rent.minimum_balance(0);
    let fund = reserve + 1_234;
    assert_eq!(rent_surplus(u64::MAX, fund, reserve), 1_234);
}

/// reclaim_rent: each account gives up exactly what it holds above its
/// minimum at the current rent, and is never left under it; the fund gets
/// every lamport. Over random balances, sizes and rents (a rent cut, a
/// rise, none), then a page is taken only if it is the root's own.
#[test]
fn reclaiming_rent_leaves_every_account_at_its_minimum() {
    let mut rng = Rng(0x6c62_272e_07bb_0142);
    for case in 0..20_000 {
        // From a twentieth of 6,960 lamports a byte to about twice it (SIMD-0437 ends at 696).
        let rent = Rent { lamports_per_byte: 348 + rng.next() % 13_000, ..Rent::default() };
        let size = [0usize, 165, Page::SPACE, Root::SPACE][rng.below(4)];
        let minimum = rent.minimum_balance(size);
        let start = match rng.next() % 4 { 0 => minimum, 1 => minimum.saturating_sub(rng.next() % (minimum + 1)), _ => minimum + rng.next() % (10 * minimum + 1) };
        let fund_start = rng.next() % 1_000_000_000;
        let (key, fund_key) = (Pubkey::new_unique(), Pubkey::new_unique());
        let (mut lamports, mut fund_lamports) = (start, fund_start);
        let (mut data, mut none) = (vec![0u8; size], vec![]);
        let system = system_program::ID;
        let account = AccountInfo::new(&key, false, true, &mut lamports, &mut data, &crate::ID, false);
        let fund = AccountInfo::new(&fund_key, false, true, &mut fund_lamports, &mut none, &system, false);
        let moved = reclaim_excess(&account, &fund, &rent).unwrap();
        assert_eq!(moved, start.saturating_sub(minimum), "case {case}: other than the excess moved");
        // At its minimum if it held more; untouched (a rise left it short) if not.
        assert_eq!(account.lamports(), start.min(minimum), "case {case}: left other than at its minimum");
        assert_eq!(fund.lamports(), fund_start + moved, "case {case}: the fund got other than what moved");
        // Again: nothing more.
        assert_eq!(reclaim_excess(&account, &fund, &rent).unwrap(), 0);
    }
    // A page is the root's own: writable, this program's, a Page, listed at its index.
    let (k0, k1, other) = (Pubkey::new_unique(), Pubkey::new_unique(), Pubkey::new_unique());
    let pages = [k0.to_bytes(), k1.to_bytes(), [0u8; 32]];
    let page_bytes = |index: u32, disc: &[u8]| {
        let mut d = vec![0u8; 64];
        d[..8].copy_from_slice(disc);
        d[8..12].copy_from_slice(&index.to_le_bytes());
        d
    };
    let check = |key: Pubkey, owner: Pubkey, writable: bool, mut data: Vec<u8>, count: u32| {
        let mut lamports = 1u64;
        let info = AccountInfo::new(&key, false, writable, &mut lamports, &mut data, &owner, false);
        page_of_root(&info, &pages, count).is_ok()
    };
    assert!(check(k0, crate::ID, true, page_bytes(0, Page::DISCRIMINATOR), 2));
    assert!(check(k1, crate::ID, true, page_bytes(1, Page::DISCRIMINATOR), 2));
    // At another index than the root lists it, or past the page count.
    assert!(!check(k1, crate::ID, true, page_bytes(0, Page::DISCRIMINATOR), 2));
    assert!(!check(k1, crate::ID, true, page_bytes(1, Page::DISCRIMINATOR), 1));
    // Not listed at all; another kind of account (the root, a config); zeroed; another owner; read-only; too short.
    assert!(!check(other, crate::ID, true, page_bytes(0, Page::DISCRIMINATOR), 2));
    assert!(!check(k0, crate::ID, true, page_bytes(0, Root::DISCRIMINATOR), 2));
    assert!(!check(k0, crate::ID, true, page_bytes(0, Config::DISCRIMINATOR), 2));
    assert!(!check(k0, crate::ID, true, page_bytes(0, &[0u8; 8]), 2));
    assert!(!check(k0, system_program::ID, true, page_bytes(0, Page::DISCRIMINATOR), 2));
    assert!(!check(k0, crate::ID, false, page_bytes(0, Page::DISCRIMINATOR), 2));
    assert!(!check(k0, crate::ID, true, Page::DISCRIMINATOR.to_vec(), 2));
}

/// A collection's admission is read from its AllowedCollection account
/// (this program's, of that collection and kind); not admitted only when
/// the account given is the collection's own address, so nobody can make
/// an admitted collectible look disallowed with another account.
#[test]
fn admitted_reads_the_collections_own_account_and_nothing_else() {
    let collection = Pubkey::new_unique();
    let kind = KIND_CORE;
    let mut pos = zeroed_position();
    pos.collection = collection;
    pos.kind = kind;
    let (own, bump) = Pubkey::find_program_address(&[ALLOWED_SEED, collection.as_ref()], &crate::ID);
    let bytes = |collection: Pubkey, kind: u8| {
        let mut v = Vec::new();
        AllowedCollection { collection, kind, bump, reserved: [0; 32] }.try_serialize(&mut v).unwrap();
        v
    };
    let system = system_program::ID;
    let check = |key: Pubkey, owner: Pubkey, mut data: Vec<u8>| {
        let mut lamports = 1u64;
        let info = AccountInfo::new(&key, false, false, &mut lamports, &mut data, &owner, false);
        admitted(&info, &pos).ok()
    };
    // Admitted: the program's account, of this collection and kind.
    assert_eq!(check(own, crate::ID, bytes(collection, kind)), Some(true));
    // Closed (disallowed): the collection's own address, empty and the system's.
    assert_eq!(check(own, system, vec![]), Some(false));
    // Of another kind or another collection: not this one's admission.
    assert_eq!(check(own, crate::ID, bytes(collection, KIND_PNFT)), Some(false));
    assert_eq!(check(own, crate::ID, bytes(Pubkey::new_unique(), kind)), Some(false));
    // The right bytes under another owner are not an admission.
    assert_eq!(check(own, system, bytes(collection, kind)), Some(false));
    // Any other account, to pass an admitted collectible off as disallowed: refused.
    let other = Pubkey::new_unique();
    assert_eq!(check(other, system, vec![]), None);
    assert_eq!(check(other, crate::ID, bytes(Pubkey::new_unique(), kind)), None);
    // Another program's account of the same bytes, at another address: refused too.
    assert_eq!(check(other, Pubkey::new_unique(), bytes(collection, kind)), None);
}

#[test]
fn parked_collectibles_are_counted_and_pulls_wait_for_them_past_the_grace() {
    let mut cfg = zeroed_config();
    let mut ps: Vec<Position> = (0..4).map(|_| zeroed_position()).collect();
    assert!(!queue_first(cfg.parked_count, cfg.parked_since, 1_000_000), "nothing parked: pulls never wait");
    // A run of three, the first at t=1000: its time is the run's, each keeps its own.
    for (i, t) in [1_000, 1_010, 1_030].into_iter().enumerate() { parked_started(&mut cfg, &mut ps[i], t); }
    assert_eq!((cfg.parked_count, cfg.parked_since), (3, 1_000));
    assert_eq!((ps[0].waiting_since, ps[2].waiting_since), (1_000, 1_030));
    // Pulls join for the grace from the first, then wait.
    assert!(!queue_first(cfg.parked_count, cfg.parked_since, 1_000 + QUEUE_GRACE_SECS - 1));
    assert!(queue_first(cfg.parked_count, cfg.parked_since, 1_000 + QUEUE_GRACE_SECS));
    // A clock gone back never makes them wait.
    assert!(!queue_first(cfg.parked_count, cfg.parked_since, 900));
    // Out one by one: the run ends with the last.
    parked_ended(&mut cfg, &mut ps[0]);
    parked_ended(&mut cfg, &mut ps[1]);
    assert_eq!((cfg.parked_count, cfg.parked_since, ps[0].waiting_since), (1, 1_000, 0));
    parked_ended(&mut cfg, &mut ps[2]);
    assert_eq!((cfg.parked_count, cfg.parked_since), (0, 0));
    assert!(!queue_first(cfg.parked_count, cfg.parked_since, 1 << 40));
    // One not counted (never parked, or taken off already) takes nothing off it.
    parked_started(&mut cfg, &mut ps[0], 5_000);
    parked_ended(&mut cfg, &mut ps[3]);
    parked_ended(&mut cfg, &mut ps[1]);
    assert_eq!((cfg.parked_count, cfg.parked_since), (1, 5_000));
    parked_ended(&mut cfg, &mut ps[0]);
    assert_eq!((cfg.parked_count, cfg.parked_since), (0, 0));
    // A clock at 0 still marks a position as counted.
    parked_started(&mut cfg, &mut ps[1], 0);
    assert!(ps[1].waiting_since > 0);
    parked_ended(&mut cfg, &mut ps[1]);
    assert_eq!(cfg.parked_count, 0);
}

#[test]
fn withdrawals_are_counted_and_pulls_wait_for_them_past_the_grace() {
    let mut cfg = zeroed_config();
    // A run of two keeps the first one's time.
    leaving_started(&mut cfg, 1_000);
    leaving_started(&mut cfg, 1_040);
    assert_eq!((cfg.leaving_count, cfg.leaving_since), (2, 1_000));
    // With no pull pending, pulls wait for the priority from the first, join
    // until the grace, then wait again; with pulls pending only the grace holds.
    for (pending, early) in [(0, true), (2, false)] {
        cfg.pending_requests = pending;
        assert_eq!(exits_first(&cfg, 1_000), early);
        assert_eq!(exits_first(&cfg, 1_000 + EXIT_PRIORITY_SECS - 1), early);
        assert!(!exits_first(&cfg, 1_000 + EXIT_PRIORITY_SECS));
        assert!(!exits_first(&cfg, 1_000 + QUEUE_GRACE_SECS - 1));
        assert!(exits_first(&cfg, 1_000 + QUEUE_GRACE_SECS));
        // A clock gone back never makes them wait.
        assert!(!exits_first(&cfg, 900));
    }
    cfg.pending_requests = 0;
    // The run ends with the last; the next one starts its own.
    leaving_ended(&mut cfg);
    assert_eq!((cfg.leaving_count, cfg.leaving_since), (1, 1_000));
    leaving_ended(&mut cfg);
    assert_eq!((cfg.leaving_count, cfg.leaving_since), (0, 0));
    assert!(!exits_first(&cfg, 1 << 40));
    // The next run has its own priority and grace.
    leaving_started(&mut cfg, 2_000);
    assert!(exits_first(&cfg, 2_000));
    assert!(!exits_first(&cfg, 2_000 + QUEUE_GRACE_SECS - 1));
}

#[test]
fn a_reprice_window_holds_pulls_only_past_its_grace_and_ends_by_itself() {
    // No window: pulls never wait, whatever the time (a clock at 0 included).
    for now in [0, 1, REPRICE_GRACE_SECS, REPRICE_HOLD_SECS, 1 << 40, i64::MAX] { assert!(!reprices_first(0, now)); }
    // Opened at t: pulls join for the grace, wait from then until the window's end, then join again.
    let t = 1_700_000_000;
    assert!(!reprices_first(t, t));
    assert!(!reprices_first(t, t + REPRICE_GRACE_SECS - 1));
    assert!(reprices_first(t, t + REPRICE_GRACE_SECS));
    assert!(reprices_first(t, t + REPRICE_HOLD_SECS - 1));
    assert!(!reprices_first(t, t + REPRICE_HOLD_SECS));
    // A clock gone back never makes them wait.
    assert!(!reprices_first(t, t - 1));
    assert!(!reprices_first(t, i64::MIN));
    // The first window may open at any real time (a clock past the cooldown from
    // zero); a window that ran its course ended at its end.
    assert!(may_open_reprice_at(0, 0, t) && may_open_reprice_at(0, 0, REPRICE_COOLDOWN_SECS));
    assert_eq!(reprice_window_end(t, 0), (t + REPRICE_HOLD_SECS) as i128);
    // A negative or zero start is no window (the program never stores one).
    assert!(!reprices_first(-5, 100) && !reprices_first(i64::MIN, i64::MIN + 100));
    // Never while one is open, nor within the cooldown after it ran its course.
    for k in [0, 1, REPRICE_HOLD_SECS, REPRICE_HOLD_SECS + REPRICE_COOLDOWN_SECS - 1] { assert!(!may_open_reprice_at(t, 0, t + k)); }
    assert!(may_open_reprice_at(t, 0, t + REPRICE_HOLD_SECS + REPRICE_COOLDOWN_SECS));
    // Ended early at e: the cooldown counts from e.
    let e = t + 45;
    assert!(!may_open_reprice_at(0, e, e + REPRICE_COOLDOWN_SECS - 1));
    assert!(may_open_reprice_at(0, e, e + REPRICE_COOLDOWN_SECS));
    // Near the clock's end nothing wraps into the past.
    assert!(!may_open_reprice_at(i64::MAX - 10, 0, i64::MAX - 5));
    assert!(!may_open_reprice_at(0, i64::MAX - 10, i64::MAX - 5));
}

#[test]
fn recent_slot_hash_is_the_newest_entry_and_how_many_there_are() {
    for slots in [vec![900u64, 899, 898], vec![77], (0..512u64).rev().map(|s| s + 1_000).collect::<Vec<_>>()] {
        let mut data = slot_hashes(&slots);
        let (hash, n) = with_sysvar(SLOT_HASHES_ID, &mut data, |a| recent_slot_hash(a).unwrap());
        assert_eq!(n, slots.len() as u64);
        assert_eq!(hash, slot_hash(slots[0]));
    }
    // An empty sysvar, a short one, or another account: refused.
    let mut empty = slot_hashes(&[]);
    assert!(with_sysvar(SLOT_HASHES_ID, &mut empty, |a| recent_slot_hash(a).is_err()));
    let mut short = slot_hashes(&[5, 4]);
    short.truncate(8 + SLOT_HASH_ENTRY + 10);
    assert!(with_sysvar(SLOT_HASHES_ID, &mut short, |a| recent_slot_hash(a).is_err()));
    let mut other = slot_hashes(&[5, 4]);
    assert!(with_sysvar(Pubkey::new_unique(), &mut other, |a| recent_slot_hash(a).is_err()));
}

#[test]
fn account_space_is_each_kinds_own_size_and_nothing_else() {
    let kinds: [(&[u8], usize); 7] = [
        (Config::DISCRIMINATOR, 8 + Config::INIT_SPACE),
        (Position::DISCRIMINATOR, 8 + Position::INIT_SPACE),
        (AllowedCollection::DISCRIMINATOR, 8 + AllowedCollection::INIT_SPACE),
        (PlayerState::DISCRIMINATOR, 8 + PlayerState::INIT_SPACE),
        (PullRequest::DISCRIMINATOR, 8 + PullRequest::INIT_SPACE),
        (Release::DISCRIMINATOR, 8 + Release::INIT_SPACE),
        (Owed::DISCRIMINATOR, 8 + Owed::INIT_SPACE),
    ];
    for (disc, size) in kinds {
        assert_eq!(account_space(disc), Some(size));
    }
    // The sizes differ, so a kind matched to another's size would show.
    let mut sizes: Vec<usize> = kinds.iter().map(|(_, n)| *n).collect();
    sizes.sort_unstable();
    sizes.dedup();
    assert_eq!(sizes.len(), kinds.len());
    // Any other bytes, or a discriminator cut short: nothing to grow.
    assert_eq!(account_space(&[0u8; 8]), None);
    assert_eq!(account_space(&Config::DISCRIMINATOR[..7]), None);
    assert_eq!(account_space(&[]), None);
}

#[test]
fn the_fallback_seed_is_one_per_window_whoever_calls_and_whenever() {
    // However many hashes the sysvar keeps (the window is that many slots).
    for keep in [512usize, 150, 3] {
        let w = keep as u64;
        let first = 10_000u64;
        // The chain as it is at `now`: the last `keep` slots it produced, some skipped.
        let chain = |now: u64| -> Vec<u8> {
            let slots: Vec<u64> = (now.saturating_sub(4 * w)..now).rev().filter(|s| s % 7 != 3).take(keep).collect();
            slot_hashes(&slots)
        };
        // Not yet: the first slot has not passed.
        assert!(fallback_seed_in(&chain(first), first, first).is_err());
        // Inside the first window, every call sees the same seed: the first
        // slot at or after `first` that has a hash (10_000 % 7 == 4, so no skip).
        let a = fallback_seed_in(&chain(first + 1), first, first + 1).unwrap();
        for now in (first + 2..=first + w).step_by(1 + keep / 7) {
            assert_eq!(fallback_seed_in(&chain(now), first, now).unwrap(), a, "a different seed at slot {now} in the same window of {w}");
        }
        assert_eq!(fallback_seed_in(&chain(first + w), first, first + w).unwrap(), a);
        assert_eq!(a.0, first);
        // A skipped first slot: the next one that has a hash.
        let skipped = (10_005u64..).find(|s| s % 7 == 3).unwrap();
        let b = fallback_seed_in(&chain(skipped + 2), skipped, skipped + 2).unwrap();
        assert_eq!(b.0, skipped + 1);
        // The next window: a new seed, again the same for every call in it.
        let w2 = first + w;
        let c = fallback_seed_in(&chain(w2 + 1), first, w2 + 1).unwrap();
        assert_ne!(c, a);
        assert_eq!(fallback_seed_in(&chain(w2 + w), first, w2 + w).unwrap(), c);
        // The window has just begun and its first slot has no hash yet: wait.
        let d = slot_hashes(&(w2 - w..w2).rev().collect::<Vec<_>>());
        assert!(fallback_seed_in(&d, first, w2 + 1).is_err());
        // Two draws from one seed are the same, and a different slot gives another.
        let alpha = [3u8; 32];
        assert_eq!(fallback_beta(&alpha, a.0, &a.1), fallback_beta(&alpha, a.0, &a.1));
        assert_ne!(fallback_beta(&alpha, a.0, &a.1), fallback_beta(&alpha, c.0, &c.1));
    }
}

#[test]
fn the_fallback_window_is_the_one_the_pull_saw() {
    // A young cluster: SlotHashes grows by one entry a slot. A pull paid
    // when it held 100 keeps windows of 100, however many it holds later,
    // so a window's seed never moves while the sysvar grows.
    let first = 1_000u64;
    let chain = |now: u64| -> Vec<u8> { slot_hashes(&(0..now).rev().take((now - 900) as usize).collect::<Vec<_>>()) };
    let a = fallback_seed_within(&chain(first + 1), first, first + 1, 100).unwrap();
    for now in [first + 2, first + 40, first + 99, first + 100] {
        assert_eq!(fallback_seed_within(&chain(now), first, now, 100).unwrap(), a, "the seed moved at {now} as the sysvar grew");
    }
    // The next window starts 100 slots on.
    assert_eq!(fallback_seed_within(&chain(first + 101), first, first + 101, 100).unwrap().0, first + 100);
    // Read with the sysvar's own length instead, the window would have moved with it.
    let grown = fallback_seed_in(&chain(first + 150), first, first + 150).unwrap();
    assert_eq!(grown.0, first, "the sysvar's 250 entries: one window from the first slot");
    // Fewer entries than the pull saw (a sysvar that shrank): windows as long as it holds.
    let short = slot_hashes(&(first + 30..first + 60).rev().collect::<Vec<_>>());
    assert_eq!(fallback_seed_within(&short, first, first + 60, 100).unwrap().0, first + 30);
}

#[test]
fn a_payout_never_leaves_a_wallet_rent_paying() {
    let min = 890_880;
    // Empty: redirected unless the amount makes it rent-exempt.
    assert!(short_of_rent(0, 1, min) && short_of_rent(0, min - 1, min) && !short_of_rent(0, min, min));
    // Left short by a rise in rent (it held the old minimum): redirected until the credit covers the new
    // one. SIMD-0392 would now let such a wallet take it; the stricter rule is kept (wallet_or).
    assert!(short_of_rent(500_000, 300_000, min) && !short_of_rent(500_000, 390_880, min));
    // Already rent-exempt: any credit is fine.
    assert!(!short_of_rent(min, 1, min) && !short_of_rent(5 * min, 0, min));
    // No overflow at the top.
    assert!(!short_of_rent(u64::MAX - 1, u64::MAX, min));
}

/// A pull not proven in time, by hand: its round is the first due once the
/// timeout is over, the fallback opens an hour after it (or after a freeze that
/// ended later), and a pull within a day of slots of a cluster restart, on
/// either side, skips the beacon and that hour.
#[test]
fn a_late_pulls_round_and_deadlines() {
    let paid = 1_798_546_392;
    // Due at paid + 90 = 1,798,546,482 or later: 71,025,407 s after the genesis, 23,675,135.67 periods.
    assert_eq!(beacon_round(paid, 90), 23_675_137);
    assert_eq!(beacon::due_at(23_675_137), paid + 91);
    assert_eq!(beacon_round(paid, 91), 23_675_137);
    assert_eq!(beacon_round(paid, 92), 23_675_138);
    assert_eq!(fallback_opens_at(paid, 90, 0, true), paid + 3_690);
    assert_eq!(fallback_opens_at(paid, 90, paid + 90, true), paid + 3_690);
    assert_eq!(fallback_opens_at(paid, 90, paid + 864_000, true), paid + 867_600);
    assert_eq!(fallback_opens_at(paid, 90, paid + 864_000, false), paid);
    for (requested, restart, draws) in [
        (0, 0, true), (1_000_000, 0, true), (1_000_000, 568_000, true), (1_000_000, 568_001, false),
        (1_000_000, 1_000_000, false), (1_000_000, 1_000_001, false), (u64::MAX, 1, true), (1, u64::MAX, false),
    ] {
        assert_eq!(beacon_draws(requested, restart), draws, "paid at {requested}, restart at {restart}");
    }
}

/// The three ways to draw a pull never share a seed, whatever they are given.
#[test]
fn each_way_to_draw_has_its_own_seeds() {
    let (input, number) = ([7u8; 32], 77u64);
    let hash = [9u8; 32];
    let signature: [u8; 64] = core::array::from_fn(|i| hash[i % 32]);
    let seeds = [seeded_beta(&input, number, &hash), fallback_beta(&input, number, &hash), beacon_beta(&input, number, &signature)];
    for (i, a) in seeds.iter().enumerate() {
        assert_ne!(a[..32], a[32..]);
        for b in &seeds[i + 1..] { assert!(a != b); }
    }
    // Each part of the input counts.
    let base = beacon_beta(&input, number, &signature);
    let mut other = signature;
    other[63] ^= 1;
    assert!(base != beacon_beta(&[8; 32], number, &signature) && base != beacon_beta(&input, number + 1, &signature) && base != beacon_beta(&input, number, &other));
}

#[test]
fn two_level_draw_is_the_flat_draw() {
    // A root over pages plus a tree per page must pick exactly what one
    // flat tree over every slot would.
    let (pages, per) = (8usize, 16usize);
    let mut root = vec![0u64; MAX_PAGES + 1];
    let mut page_trees = vec![vec![0u64; PAGE_CAP + 1]; pages];
    let mut flat = vec![0u64; pages * per];
    let mut rng = Rng(42);
    for p in 0..pages {
        for s in 0..per {
            if !rng.next().is_multiple_of(3) {
                let x = 1 + rng.next() % 1_000_000;
                fw_update(&mut page_trees[p], per, s, x, true).unwrap();
                fw_update(&mut root, MAX_PAGES, p, x, true).unwrap();
                flat[p * per + s] = x;
            }
        }
    }
    let total: u64 = flat.iter().sum();
    for _ in 0..5_000 {
        let t = rng.next() % total;
        let (p, rest) = fw_find(&root, MAX_PAGES, t);
        let (s, _) = fw_find(&page_trees[p], per, rest);
        let mut acc = 0u64;
        let expect = flat.iter().position(|x| { acc += x; acc > t }).unwrap();
        assert_eq!(p * per + s, expect);
    }
}

#[test]
fn removing_more_than_a_leaf_holds_fails() {
    let mut tree = vec![0u64; PAGE_CAP + 1];
    fw_update(&mut tree, 16, 3, 5, true).unwrap();
    assert!(fw_update(&mut tree, 16, 3, 6, false).is_err());
    assert!(fw_update(&mut tree, 16, 16, 1, true).is_err(), "leaf past the logical size");
}

#[test]
fn page_slots_are_reused_before_fresh_ones() {
    let mut p = zeroed_box::<Page>();
    for i in 0..16u16 {
        assert_eq!(p.allocate(16).unwrap(), (i, true));
    }
    assert!(p.allocate(16).is_err());
    p.release(5).unwrap();
    assert_eq!(p.allocate(16).unwrap(), (5, false));
}

#[test]
fn draw_frequencies_follow_inverse_value() {
    let mut tree = vec![0u64; PAGE_CAP + 1];
    let values = [10_000_000u64, 20_000_000, 40_000_000];
    let cfg = test_config();
    let mut total = 0u64;
    for (i, v) in values.iter().enumerate() {
        let w = weight_of(*v, &cfg).unwrap();
        fw_update(&mut tree, 8, i, w, true).unwrap();
        total += w;
    }
    let mut hits = [0u32; 3];
    let mut rng = Rng(7);
    let n = 70_000;
    for _ in 0..n {
        hits[fw_find(&tree, 8, rng.next() % total).0] += 1;
    }
    for (i, expect) in [4.0, 2.0, 1.0].iter().enumerate() {
        let share = hits[i] as f64 / n as f64;
        assert!((share - expect / 7.0).abs() < 0.01, "slot {i}: {share}");
    }
}

#[test]
fn price_is_the_harmonic_mean_plus_the_premium_and_fee() {
    let mut cfg = test_config();
    cfg.premium_bps = 800;
    cfg.protocol_fee_bps = 200;
    cfg.active_count = 2;
    cfg.total_weight = weight_of(10_000_000, &cfg).unwrap() + weight_of(40_000_000, &cfg).unwrap();
    // h = 16, plus 10%.
    assert_eq!(cfg.pull_price().unwrap(), 17_600_000);
    // The fee is 2 of the 110, so the depositors keep h plus their 8%.
    assert_eq!(cfg.fee_of(17_600_000), 320_000);
}

#[test]
fn values_stay_within_the_pool_bounds() {
    let cfg = test_config();
    assert!(weight_of(999_999, &cfg).is_err());
    assert!(weight_of(cfg.max_value + 1, &cfg).is_err());
    assert!(weight_of(cfg.max_value, &cfg).is_ok());
}

#[test]
fn earnings_never_pay_a_fraction_twice() {
    let acc = 2 * ACC_SCALE + ACC_SCALE / 3;
    let (paid, consumed) = earnings(acc, 0);
    assert_eq!(paid, 2);
    assert_eq!(earnings(acc, consumed).0, 0);
}

#[test]
fn account_sizes_fit_the_runtime() {
    // Created with SystemProgram.createAccount, which allows up to 10 MiB.
    const { assert!(Root::SPACE < 10 * 1024 * 1024 && Page::SPACE < 10 * 1024 * 1024) };
    assert_eq!(core::mem::size_of::<Page>() % 8, 0);
    assert_eq!(core::mem::size_of::<Root>() % 8, 0);
}

/// The draw tree's accounts have the sizes they are created at (by the
/// integration tests and the launch). The root's tree has a node for every page
/// and one more, a page's for every slot and one more (Fenwick trees are
/// 1-indexed), so a page of PAGE_CAP slots can weigh its last slot.
#[test]
fn the_draw_trees_accounts_have_the_sizes_they_are_created_at() {
    assert_eq!(Root::SPACE, 8 + 8 + 8 * (MAX_PAGES + 1) + 32 * MAX_PAGES);
    assert_eq!(Page::SPACE, 8 + 8 + 8 * (PAGE_CAP + 1) + 32 * PAGE_CAP + 2 * PAGE_CAP);
    let mut page = zeroed_box::<Page>();
    for slot in [0, PAGE_CAP / 2, PAGE_CAP - 1] {
        fw_update(&mut page.tree, PAGE_CAP, slot, 3, true).unwrap();
    }
    assert_eq!(fw_prefix(&page.tree, PAGE_CAP), 9);
    assert_eq!(fw_point(&page.tree, PAGE_CAP - 1), 3);
    assert_eq!(fw_find(&page.tree, PAGE_CAP, 8), (PAGE_CAP - 1, 2));
}

/// The keeper's allowance after a fee: its share of the fee (rounded down)
/// added, never past the most it may hold.
#[test]
fn the_keepers_allowance_grows_by_its_share_of_each_fee_up_to_its_cap() {
    // 10% of a 3.20 USDC fee: 0.32 USDC.
    assert_eq!(allowance_after(0, 3_200_000, 1_000, 100_000_000), 320_000);
    assert_eq!(allowance_after(5_000_000, 3_200_000, 1_000, 100_000_000), 5_320_000);
    // Half of it at the highest share.
    assert_eq!(allowance_after(0, 3_200_000, MAX_KEEPER_SHARE_BPS, 100_000_000), 1_600_000);
    // Rounded down: 10% of 9 base units is nothing.
    assert_eq!(allowance_after(7, 9, 1_000, 100), 7);
    // A share of 0 adds nothing.
    assert_eq!(allowance_after(42, 3_200_000, 0, u64::MAX), 42);
    // Capped: up to the most it may hold, and an allowance over it comes down to it.
    assert_eq!(allowance_after(99_900_000, 3_200_000, 1_000, 100_000_000), 100_000_000);
    assert_eq!(allowance_after(150_000_000, 0, 1_000, 100_000_000), 100_000_000);
    // No overflow at the extremes.
    assert_eq!(allowance_after(u64::MAX - 1, u64::MAX, MAX_KEEPER_SHARE_BPS, u64::MAX), u64::MAX);
}

/// After a pNFT leaves, the pool closes its emptied token account only when
/// SPL Token lets it: SPL Token's, the pool's, empty, initialized and not
/// frozen, with no close authority or the pool as it. Anything else is left
/// as it is, so the close never stops a collectible leaving.
#[test]
fn the_pools_emptied_token_account_is_closed_only_when_spl_token_allows_it() {
    let pool = Pubkey::new_unique();
    let closable = |owner: Pubkey, mut data: Vec<u8>| {
        let key = Pubkey::new_unique();
        let mut lamports = 2_039_280u64;
        let info = AccountInfo::new(&key, false, true, &mut lamports, &mut data, &owner, false);
        pool_token_account_closable(&info, &pool)
    };
    // SPL Token's account layout: mint, owner, amount (64..72), delegate,
    // state (108: 1 initialized, 2 frozen), is_native, delegated amount, close
    // authority (a COption at 129..165).
    let empty = {
        let mut d = vec![0u8; 165];
        d[..32].copy_from_slice(&[4u8; 32]);
        d[32..64].copy_from_slice(&pool.to_bytes());
        d[108] = 1;
        d
    };
    let with = |f: &dyn Fn(&mut Vec<u8>)| {
        let mut d = empty.clone();
        f(&mut d);
        d
    };
    let spl = tm::SPL_TOKEN_ID;
    assert!(closable(spl, empty.clone()));
    // The pool as its close authority: closed; anyone else as it: left.
    assert!(closable(spl, with(&|d| { d[129] = 1; d[133..165].copy_from_slice(&pool.to_bytes()); })));
    assert!(!closable(spl, with(&|d| { d[129] = 1; d[133..165].copy_from_slice(&[6u8; 32]); })));
    // Still holding something, frozen, uninitialized, or another owner's: left.
    assert!(!closable(spl, with(&|d| d[64] = 1)));
    assert!(!closable(spl, with(&|d| d[71] = 1)));
    assert!(!closable(spl, with(&|d| d[108] = 2)));
    assert!(!closable(spl, with(&|d| d[108] = 0)));
    assert!(!closable(spl, with(&|d| d[32..64].copy_from_slice(&[6u8; 32]))));
    // Not SPL Token's, or shorter than a token account: left.
    assert!(!closable(Pubkey::new_unique(), empty.clone()));
    assert!(!closable(spl, empty[..164].to_vec()));
    assert!(!closable(spl, empty[..120].to_vec()));
}

/// A pNFT is the pool's while the pool's associated token account for it
/// holds its one unit: of its mint, owned by the pool, an amount of 1 (the
/// first 72 bytes). Emptied, closed or handed to another owner, it is not;
/// any other account than that associated one is refused.
#[test]
fn the_pool_holds_a_pnft_while_its_token_account_holds_the_unit() {
    let (pool, mint) = (Pubkey::new_unique(), Pubkey::new_unique());
    let ata = tm::ata(&pool, &mint);
    let holds = |key: Pubkey, owner: Pubkey, mut data: Vec<u8>| {
        let mut lamports = 2_039_280u64;
        let info = AccountInfo::new(&key, false, false, &mut lamports, &mut data, &owner, false);
        tm::pool_holds(&info, &mint, &pool)
    };
    let account = |m: Pubkey, o: Pubkey, amount: u64| {
        let mut d = vec![0u8; 165];
        d[..32].copy_from_slice(&m.to_bytes());
        d[32..64].copy_from_slice(&o.to_bytes());
        d[64..72].copy_from_slice(&amount.to_le_bytes());
        d[108] = 1;
        d
    };
    let spl = tm::SPL_TOKEN_ID;
    assert!(holds(ata, spl, account(mint, pool, 1)).unwrap());
    assert!(!holds(ata, spl, account(mint, pool, 0)).unwrap());
    assert!(!holds(ata, system_program::ID, vec![]).unwrap());
    assert!(!holds(ata, spl, account(mint, Pubkey::new_unique(), 1)).unwrap());
    assert!(!holds(ata, spl, account(Pubkey::new_unique(), pool, 1)).unwrap());
    // Only mint, owner and amount are read, so 72 bytes are enough and fewer are not held.
    assert!(holds(ata, spl, account(mint, pool, 1)[..72].to_vec()).unwrap());
    assert!(!holds(ata, spl, account(mint, pool, 1)[..71].to_vec()).unwrap());
    assert!(!holds(ata, spl, vec![1u8; 40]).unwrap());
    assert!(holds(Pubkey::new_unique(), spl, account(mint, pool, 1)).is_err());
}

/// Token Metadata accounts written before its later fields existed end
/// early. One that ends after the collection, after uses or after the
/// collection details reads as having none of what follows (no rule set),
/// not as malformed. One cut inside a field is malformed.
#[test]
fn older_metadata_ends_cleanly_before_its_later_fields() {
    let (mint, collection, rule_set) = (Pubkey::new_unique(), Pubkey::new_unique(), Pubkey::new_unique());
    // MetadataV1 (key 4): update authority, mint, empty name, symbol and uri,
    // seller fee, no creators, primary sale and is mutable, no edition nonce,
    // token standard Some(4) (programmable), collection Some(verified, key).
    let mut d = vec![4u8];
    d.extend([3u8; 32]);
    d.extend(mint.to_bytes());
    d.extend([0u8; 12 + 2]);
    d.push(0);
    d.extend([0, 1]);
    d.push(0);
    d.extend([1, 4]);
    d.extend([1, 1]);
    d.extend(collection.to_bytes());
    let to_collection = d.clone();
    d.push(0); // uses: None
    let to_uses = d.clone();
    d.push(0); // collection details: None
    let to_details = d.clone();
    d.extend([1, 0, 1]); // programmable config: Some(V1 { rule_set: Some(..) })
    d.extend(rule_set.to_bytes());
    for older in [&to_collection, &to_uses, &to_details] {
        let m = tm::read_metadata(older, &mint).unwrap();
        assert_eq!((m.verified_collection, m.token_standard, m.rule_set), (Some(collection), Some(4), None), "{} bytes", older.len());
    }
    assert_eq!(tm::read_metadata(&d, &mint).unwrap().rule_set, Some(rule_set));
    assert!(tm::read_metadata(&d[..d.len() - 1], &mint).is_err());
    assert!(tm::read_metadata(&to_collection[..to_collection.len() - 1], &mint).is_err());
}

/// What became of a Core collectible the pool holds is read with its
/// current collection, whose freeze counts: frozen by a frozen collection,
/// held under a thawed one, refused without the collection it names. One
/// in no collection (its update authority an address) is read alone.
#[test]
fn a_core_collectible_is_read_with_its_current_collection() {
    let (pool, asset_key, collection) = (Pubkey::new_unique(), Pubkey::new_unique(), Pubkey::new_unique());
    let mut pos = zeroed_position();
    pos.asset = asset_key;
    pos.kind = KIND_CORE;
    let state = |asset_owner: Pubkey, asset: &[u8], col: Option<&[u8]>| {
        let (mut al, mut cl) = (1u64, 1u64);
        let (mut ad, mut cd) = (asset.to_vec(), col.map(<[u8]>::to_vec).unwrap_or_default());
        let core = MPL_CORE_ID;
        let ai = AccountInfo::new(&asset_key, false, false, &mut al, &mut ad, &asset_owner, false);
        let ci = AccountInfo::new(&collection, false, false, &mut cl, &mut cd, &core, false);
        let (a, c) = (UncheckedAccount::try_from(&ai), UncheckedAccount::try_from(&ci));
        collectible_of(&a, col.map(|_| &c), &pos, &pool, &[])
    };
    // AssetV1 (key 1): owner, update authority, empty name and uri, no seq, no plugins.
    let asset = |owner: Pubkey, update_authority: &[u8]| [&[1u8][..], &owner.to_bytes(), update_authority, &[0u8; 9]].concat();
    let in_collection = [&[2u8][..], &collection.to_bytes()].concat();
    let by_address = [&[1u8][..], &[8u8; 32]].concat();
    // CollectionV1 (key 5): update authority, empty name and uri, counts, then
    // its plugins: a PermanentFreezeDelegate (5), frozen or not.
    let collection_with = |frozen: bool| {
        let mut d = vec![5u8];
        d.extend([9u8; 32]);
        d.extend([0u8; 16]);
        let header = d.len() as u64;
        d.push(3);
        d.extend((header + 11).to_le_bytes()); // the registry, past the plugin's two bytes
        d.extend([5, frozen as u8]);
        d.push(4);
        d.extend(1u32.to_le_bytes());
        d.extend([5, 2]); // the plugin's type and authority (its update authority)
        d.extend((header + 9).to_le_bytes());
        d.extend(0u32.to_le_bytes());
        d
    };
    let core = MPL_CORE_ID;
    let held = asset(pool, &in_collection);
    assert_eq!(state(core, &held, Some(&collection_with(true))).unwrap(), CollectibleState::Frozen);
    assert_eq!(state(core, &held, Some(&collection_with(false))).unwrap(), CollectibleState::Movable);
    assert!(state(core, &held, None).is_err(), "read without the collection it names");
    assert_eq!(state(core, &asset(pool, &by_address), None).unwrap(), CollectibleState::Movable);
    // Moved to another owner, or no longer Core's: gone.
    assert_eq!(state(core, &asset(Pubkey::new_unique(), &in_collection), Some(&collection_with(true))).unwrap(), CollectibleState::Gone);
    assert_eq!(state(system_program::ID, &held, None).unwrap(), CollectibleState::Gone);
}

#[test]
fn a_collectible_rests_only_under_half_the_entry_minimum() {
    let mut cfg = test_config();
    cfg.min_entry_value = 100_000_000;
    // The line is $50: one unit under rests, $50 itself and anything up to the minimum stays.
    assert!(rests(49_999_999, &cfg));
    assert!(!rests(50_000_000, &cfg));
    assert!(!rests(99_999_999, &cfg));
    assert!(!rests(100_000_000, &cfg));
    assert!(rests(1, &cfg));
    // An entry minimum of zero: nothing rests.
    cfg.min_entry_value = 0;
    assert!(!rests(0, &cfg) && !rests(1, &cfg));
    // No overflow at the extremes.
    cfg.min_entry_value = u64::MAX;
    assert!(rests(u64::MAX / 2, &cfg));
    assert!(!rests(u64::MAX, &cfg));
}

/// No upper cap, as at launch: `max_value` at the program's highest
/// (just under WEIGHT_SCALE) is accepted, a value there weighs 1 (never 0),
/// and the pull price of a pool holding only such collectibles fits a u64.
#[test]
fn no_upper_cap_at_launch_still_prices_every_value() {
    let highest = 999_999_999_999u64 * 1_000_000;
    assert!((highest as u128) < WEIGHT_SCALE && (highest as u128 + 1_000_000) >= WEIGHT_SCALE);
    let ok = Params { treasury: Pubkey::new_unique(), price_authority: Pubkey::new_unique(), premium_bps: MAX_PREMIUM_BPS,
        protocol_fee_bps: MAX_PROTOCOL_FEE_BPS, min_value: 10_000_000, max_value: highest, fulfill_timeout_secs: 60, paused: false,
        min_free_collectibles: 1, min_entry_value: 100_000_000 };
    assert!(ok.validate().is_ok(), "the launch's highest max_value is refused");
    assert!(Params { max_value: WEIGHT_SCALE as u64, ..ok.clone() }.validate().is_err(), "a max_value at the weight scale is accepted");
    let mut cfg = test_config();
    cfg.max_value = highest;
    assert_eq!(weight_of(highest, &cfg).unwrap(), 1);
    assert_eq!(weight_of(10_000_000, &cfg).unwrap(), (WEIGHT_SCALE / 10_000_000) as u64);
    cfg.premium_bps = MAX_PREMIUM_BPS;
    cfg.protocol_fee_bps = MAX_PROTOCOL_FEE_BPS;
    cfg.active_count = 1;
    cfg.total_weight = 1;
    let price = cfg.pull_price().unwrap();
    assert!(price as u128 >= WEIGHT_SCALE, "{price}");
    // The same collectible beside a $10 one: the price is near the harmonic mean, no overflow.
    cfg.active_count = 2;
    cfg.total_weight = 1 + (WEIGHT_SCALE / 10_000_000) as u64;
    assert!(cfg.pull_price().unwrap() < 30_000_000);
}

/// A strand's wait counts only the pool's running time: from the latest of
/// its start, the last unpause and the end of the last freeze, never sooner,
/// and never overflowing at the extremes.
#[test]
fn a_strand_waits_only_while_the_pool_runs() {
    let w = STRAND_AFTER_SECS;
    // Plain wait.
    assert!(!strand_due(1_000, 0, 0, 1_000 + w - 1));
    assert!(strand_due(1_000, 0, 0, 1_000 + w));
    // Paused across the wait: counted from the unpause.
    assert!(!strand_due(1_000, 5_000, 0, 5_000));
    assert!(!strand_due(1_000, 5_000, 0, 5_000 + w - 1));
    assert!(strand_due(1_000, 5_000, 0, 5_000 + w));
    // Frozen across the wait (or lifted early): counted from its end.
    assert!(!strand_due(1_000, 0, 9_000, 9_000 + w - 1));
    assert!(strand_due(1_000, 0, 9_000, 9_000 + w));
    // An unpause or freeze before the wait began changes nothing.
    assert!(strand_due(10_000, 2_000, 3_000, 10_000 + w));
    // Extremes: no overflow, and a clock before the start is never due.
    assert!(!strand_due(i64::MAX, 0, 0, i64::MAX));
    assert!(!strand_due(0, 0, 0, i64::MIN));
    assert!(strand_due(i64::MIN, i64::MIN, i64::MIN, 0));
    let mut r = Rng(0x5eed_57a1);
    for _ in 0..100_000 {
        let t = |r: &mut Rng| (r.next() % 1_000_000) as i64;
        let (since, resumed, frozen, now) = (t(&mut r), t(&mut r), t(&mut r), t(&mut r));
        assert_eq!(strand_due(since, resumed, frozen, now), now - since.max(resumed).max(frozen) >= w);
    }
}

/// take_out, shared by every removal and by the draw: the slot's weight
/// leaves the page's tree and the root's, the slot is freed, and the pool's
/// totals follow (the premium weight too). Totals under what leaves (never, while
/// they agree with the tree) are refused with TotalsMismatch, not an
/// arithmetic panic.
#[test]
fn taking_a_collectible_out_frees_its_slot_and_follows_the_totals() {
    let setup_with = |total_weight: u64, active_count: u32, total_premium_weight: u64| {
        let mut cfg = test_config();
        cfg.page_slots = PAGE_CAP as u32;
        cfg.total_weight = total_weight;
        cfg.active_count = active_count;
        cfg.total_premium_weight = total_premium_weight;
        let mut root = zeroed_box::<Root>();
        let mut page = zeroed_box::<Page>();
        fw_update(&mut page.tree, PAGE_CAP, 7, 5, true).unwrap();
        fw_update(&mut root.tree, MAX_PAGES, 2, 5, true).unwrap();
        page.occupant[7] = [9u8; 32];
        (cfg, root, page)
    };
    let setup = |total_weight: u64, active_count: u32| setup_with(total_weight, active_count, premium_weight_of(5));
    let (mut cfg, mut root, mut page) = setup(5, 1);
    take_out(&mut cfg, &mut root, &mut page, 2, 7, 5).unwrap();
    assert_eq!((cfg.total_weight, cfg.active_count, cfg.total_premium_weight), (0, 0, 0));
    assert_eq!(fw_point(&page.tree, 7), 0);
    assert_eq!(fw_point(&root.tree, 2), 0);
    assert_eq!(page.occupant[7], [0u8; 32]);
    let mismatch = |r: Result<()>| assert!(failed_with(&r, VGachaError::TotalsMismatch), "{r:?}");
    // A weight the totals do not hold, or no live collectible counted.
    let (mut cfg, mut root, mut page) = setup(4, 1);
    mismatch(take_out(&mut cfg, &mut root, &mut page, 2, 7, 5));
    let (mut cfg, mut root, mut page) = setup(5, 0);
    mismatch(take_out(&mut cfg, &mut root, &mut page, 2, 7, 5));
    // A premium weight the total does not hold.
    let (mut cfg, mut root, mut page) = setup_with(5, 1, premium_weight_of(5) - 1);
    mismatch(take_out(&mut cfg, &mut root, &mut page, 2, 7, 5));
}

/// A position made STUCK is out of the draw, valued at nothing, its wait over.
#[test]
fn a_stuck_position_is_valued_at_nothing_and_waits_no_more() {
    let mut pos = zeroed_position();
    pos.status = LEAVING;
    pos.value = 42;
    pos.waiting_since = 1_700_000_000;
    pos.make_stuck();
    assert_eq!((pos.status, pos.value, pos.waiting_since), (STUCK, 0, 0));
}

/// The Core transfer refuses any program but Metaplex Core, whatever the
/// caller hands in, with its own error.
#[test]
fn the_core_transfer_refuses_another_program() {
    let keys: Vec<Pubkey> = (0..6).map(|_| Pubkey::new_unique()).collect();
    let owner = Pubkey::default();
    let mut lamports = [0u64; 6];
    let mut data: Vec<Vec<u8>> = vec![vec![]; 6];
    let mut infos = Vec::new();
    for ((k, l), d) in keys.iter().zip(lamports.iter_mut()).zip(data.iter_mut()) {
        infos.push(AccountInfo::new(k, false, true, l, d, &owner, false));
    }
    let r = transfer_core(&infos[0], &infos[1], None, &infos[2], &infos[3], &infos[4], &infos[5], None);
    assert!(failed_with(&r, VGachaError::NotCoreProgram), "{r:?}");
}

/// The upgrade authority read by hand is the one the loader's own type reads: for the
/// real accounts, and for every byte of theirs changed, cut short or under another owner.
#[test]
fn the_upgrade_authority_is_the_loaders() {
    use solana_loader_v3_interface::state::UpgradeableLoaderState as State;
    let (data_key, authority) = (Pubkey::new_unique(), Pubkey::new_unique());
    let program_key = crate::ID;
    let mut program = bincode::serialize(&State::Program { programdata_address: data_key }).unwrap();
    program.resize(36, 0);
    let programdata = |authority: Option<Pubkey>| {
        let mut d = bincode::serialize(&State::ProgramData { slot: 7, upgrade_authority_address: authority }).unwrap();
        d.resize(45 + 100, 0x5a);
        d
    };
    let read = |p: &[u8], d: &[u8], owners: (Pubkey, Pubkey)| {
        let (mut p, mut d, mut l1, mut l2) = (p.to_vec(), d.to_vec(), 1u64, 1u64);
        let p = AccountInfo::new(&program_key, false, false, &mut l1, &mut p, &owners.0, true);
        let d = AccountInfo::new(&data_key, false, false, &mut l2, &mut d, &owners.1, false);
        upgrade_authority(&p, &d).unwrap()
    };
    let loader = (UPGRADEABLE_LOADER_ID, UPGRADEABLE_LOADER_ID);
    // As Anchor's Program::programdata_address and ProgramData read them.
    let model = |p: &[u8], d: &[u8]| match (bincode::deserialize(p), bincode::deserialize(d)) {
        (Ok(State::Program { programdata_address }), Ok(State::ProgramData { upgrade_authority_address, .. })) if programdata_address == data_key => upgrade_authority_address,
        _ => None,
    };
    let d = programdata(Some(authority));
    assert_eq!(read(&program, &d, loader), Some(authority));
    assert_eq!(read(&program, &programdata(None), loader), None);
    for other in [(system_program::ID, loader.1), (loader.0, crate::ID)] { assert_eq!(read(&program, &d, other), None); }
    let mut agreed = 0;
    for i in 0..36 { for x in [1u8, 2, 3, 0x80] {
        let mut p = program.clone(); p[i] ^= x;
        assert_eq!(read(&p, &d, loader), model(&p, &d)); agreed += 1;
    } }
    for i in 0..60 { for x in [1u8, 2, 3, 0x80] {
        let mut e = d.clone(); e[i] ^= x;
        assert_eq!(read(&program, &e, loader), model(&program, &e)); agreed += 1;
    } }
    for n in 0..45 { assert_eq!(read(&program, &d[..n], loader), None); assert_eq!(model(&program, &d[..n]), None); }
    for n in 0..36 { assert_eq!(read(&program[..n], &d, loader), None); }
    assert!(agreed > 300);
}
