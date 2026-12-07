//! The keeper's allowance and its floor.

use super::*;

/// The keeper's allowance: each draw adds the keeper's share of its fee while a
/// keeper is named, and nothing while none is. set_keeper keeps it when the same
/// keeper is named again with refills on, and clears it when refills are turned
/// off, the keeper changes, or it is cleared.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn the_keepers_allowance_follows_the_fees_and_its_terms() {
    const SEED: u64 = 0x5eed_0000_0000_0004;
    let fix = fixtures();
    let mut w = setup(&fix, SEED);
    let admin = w.admin.insecure_clone();
    let player = w.actors[0].insecure_clone();
    let kp = w.keeper.pubkey();
    w.pool_of(9, 100 * USD);
    // One pull of one, drawn: its fee.
    let draw = |w: &mut World| -> u64 {
        assert!(w.pull(&player, 1), "pull: {}", w.last_err);
        assert!(w.prove_next(), "draw: {}", w.last_err);
        let fee = w.request(w.config().next_fulfill_id - 1).unwrap().fee;
        assert!(fee > 0);
        fee
    };
    let share_of = |fee: u64| (fee as u128 * KEEPER_SHARE_BPS as u128 / BPS) as u64;
    let terms = |w: &mut World, keeper: Pubkey, share_bps: u16| {
        let i = w.set_keeper_ix(&admin.pubkey(), keeper, KEEPER_MARGIN, share_bps, KEEPER_ALLOWANCE_MAX);
        assert!(w.send("set_keeper", vec![i], &[&admin]), "set_keeper: {}", w.last_err);
        w.config().keeper_allowance
    };
    assert_eq!(w.config().keeper_allowance, 0);
    let fee = draw(&mut w);
    let first = w.config().keeper_allowance;
    assert!(share_of(fee) > 0 && share_of(fee) < KEEPER_ALLOWANCE_MAX);
    assert_eq!(first, share_of(fee), "the keeper's share of a draw's fee");
    // The same keeper on the same terms: kept.
    assert_eq!(terms(&mut w, kp, KEEPER_SHARE_BPS), first, "naming the same keeper again cleared its allowance");
    // Refills turned off for it: cleared.
    assert_eq!(terms(&mut w, kp, 0), 0, "turning refills off kept the allowance");
    // Back on, and another draw: its share again.
    assert_eq!(terms(&mut w, kp, KEEPER_SHARE_BPS), 0);
    let fee = draw(&mut w);
    assert_eq!(w.config().keeper_allowance, share_of(fee));
    // Another keeper: cleared.
    assert_eq!(terms(&mut w, Pubkey::new_unique(), KEEPER_SHARE_BPS), 0, "a new keeper inherited the allowance");
    // No keeper: cleared, and a draw adds nothing.
    assert_eq!(terms(&mut w, Pubkey::default(), KEEPER_SHARE_BPS), 0);
    draw(&mut w);
    assert_eq!(w.config().keeper_allowance, 0, "a draw with no keeper added to the allowance");
}

/// As rent falls the keeper's floor stops at KEEPER_CUSHION. At 696 lamports a
/// byte a page's rent plus a 0.2 SOL margin is 0.32 SOL, yet the keeper may be
/// refilled, from the rent fund's surplus or from the fees, up to just under 1 SOL
/// and no further. A take_rent_surplus brings it to the cushion plus one margin at
/// most, and nobody but the keeper is paid.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn the_keepers_floor_keeps_its_cushion_as_rent_falls() {
    const SEED: u64 = 0x6375_7368_696f_6e01;
    let fix = fixtures();
    let mut w = setup(&fix, SEED);
    let admin = w.admin.insecure_clone();
    let stranger = w.attacker.insecure_clone();
    let player = w.actors[0].insecure_clone();
    let kp = w.keeper.pubkey();
    let k_usdc = w.usdc_of[&kp];
    w.pool_of(9, 100 * USD);
    // A thin margin, so that only the cushion can lift the floor at low rent.
    let margin = 200_000_000;
    let i = w.set_keeper_ix(&admin.pubkey(), kp, margin, KEEPER_SHARE_BPS, KEEPER_ALLOWANCE_MAX);
    assert!(w.send("set_keeper", vec![i], &[&admin]), "set_keeper: {}", w.last_err);
    // A fee for the allowance and the fees owed.
    assert!(w.pull(&player, 1), "pull: {}", w.last_err);
    assert!(w.prove_next(), "draw: {}", w.last_err);
    // Rent at SIMD-0437's last step.
    w.set_rent(696);
    let r = w.svm.get_sysvar::<Rent>();
    let page_rent = r.minimum_balance(Page::SPACE);
    assert!(page_rent + margin < vgacha::KEEPER_CUSHION, "the page and its margin should be under the cushion at 696");
    let fund_key = w.rent_fund();
    let set_lamports = |w: &mut World, k: &Pubkey, to: u64| {
        let mut a = w.svm.get_account(k).unwrap();
        a.lamports = to;
        w.svm.set_account(*k, a).unwrap();
    };
    let cfg = w.config();
    let reserve = rent_fund_reserve(&cfg, &r);
    let take = |w: &mut World| w.rent_surplus_ix(kp, w.rent_fund(), u64::MAX);

    // 1. The rent surplus. Over the old floor (page and margin) but under the cushion, the keeper takes it.
    set_lamports(&mut w, &fund_key, reserve + 5_000_000_000);
    set_lamports(&mut w, &kp, 500_000_000);
    let i = take(&mut w);
    assert!(w.send("take_rent_surplus under the cushion", vec![i], &[&stranger]), "refused under the cushion: {}", w.last_err);
    assert_eq!(w.lamports(&kp), vgacha::KEEPER_CUSHION + margin, "the keeper should reach the cushion plus one margin, no more");
    assert_eq!(w.lamports(&fund_key), reserve + 5_000_000_000 - (vgacha::KEEPER_CUSHION + margin - 500_000_000), "the fund gave other than the keeper got");
    // At the cushion exactly, and a lamport over, nothing; a lamport under, a lamport's worth and one margin.
    for at in [vgacha::KEEPER_CUSHION, vgacha::KEEPER_CUSHION + 1] {
        set_lamports(&mut w, &kp, at);
        let i = take(&mut w);
        w.fails_with("take_rent_surplus at or over the cushion", vec![i], &[&stranger], E::KeeperNotLow);
    }
    set_lamports(&mut w, &kp, vgacha::KEEPER_CUSHION - 1);
    let i = take(&mut w);
    assert!(w.send("take_rent_surplus a lamport under the cushion", vec![i], &[&stranger]), "{}", w.last_err);
    assert_eq!(w.lamports(&kp), vgacha::KEEPER_CUSHION + margin);
    // Nobody else is paid, whoever asks.
    let i = w.rent_surplus_ix(stranger.pubkey(), fund_key, u64::MAX);
    w.must_fail("attack: the surplus to oneself at low rent", vec![i], &[&stranger]);

    // 2. The fees, once no surplus is left. Under the cushion a refill pays; at it, none.
    set_lamports(&mut w, &fund_key, reserve);
    let allowance = w.config().keeper_allowance;
    assert!(allowance > 0, "no allowance to refill from");
    set_lamports(&mut w, &kp, vgacha::KEEPER_CUSHION);
    let i = w.refill_ix(kp, k_usdc, u64::MAX);
    w.fails_with("refill_keeper at the cushion", vec![i], &[&stranger], E::KeeperNotLow);
    set_lamports(&mut w, &kp, 500_000_000);
    let before = w.balance(&k_usdc);
    let i = w.refill_ix(kp, k_usdc, u64::MAX);
    assert!(w.send("refill_keeper under the cushion", vec![i], &[&stranger]), "refused under the cushion: {}", w.last_err);
    assert_eq!(w.balance(&k_usdc) - before, allowance.min(cfg.fees_owed), "the refill paid other than its allowance or the fees owed");
    assert_eq!(w.config().keeper_allowance, allowance - allowance.min(cfg.fees_owed));

    // 3. Back at a rent where a page and its margin pass the cushion, the floor is theirs again.
    w.set_rent(5_080);
    let r = w.svm.get_sysvar::<Rent>();
    let floor = r.minimum_balance(Page::SPACE) + margin;
    assert!(floor > vgacha::KEEPER_CUSHION);
    set_lamports(&mut w, &fund_key, r.minimum_balance(Page::SPACE) * vgacha::RENT_FUND_RESERVE_PAGES + 10_000_000_000);
    set_lamports(&mut w, &kp, floor);
    let i = take(&mut w);
    w.fails_with("take_rent_surplus at a page and its margin", vec![i], &[&stranger], E::KeeperNotLow);
    set_lamports(&mut w, &kp, floor - 1);
    let i = take(&mut w);
    assert!(w.send("take_rent_surplus a lamport under a page and its margin", vec![i], &[&stranger]), "{}", w.last_err);
    assert_eq!(w.lamports(&kp), floor + margin);
    w.check(1);
}

