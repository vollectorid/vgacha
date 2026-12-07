//! Prices racing pulls, draws and relists, the resting line crossed in both
//! directions, parked collectibles and the value a price is built on.

use super::*;

/// The admin narrows the pool's bounds below a collectible already in the
/// draw. Its next valuation brings it back within them, regardless of the
/// daily factor.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn a_collectible_left_outside_new_bounds_can_be_repriced() {
    const SEED: u64 = 0x510e_527f_ade6_82d1;
    let fix = fixtures();
    let mut w = setup(&fix, SEED);
    let pricer = w.pricer.insecure_clone();
    let admin = w.admin.insecure_clone();
    let asset = w.core_in_wallets()[0];
    w.deposit_held(asset);
    let price = |w: &mut World, value: u64| {
        let i = w.value_ix(asset, value, w.position(&asset).unwrap().value);
        w.send("set_value", vec![i], &[&pricer])
    };
    assert!(price(&mut w, 5_000 * USD), "first price: {}", w.last_err);
    let mut p = w.params();
    p.max_value = 500 * USD;
    assert!(w.send("set_params", vec![w.set_params_ix(p)], &[&admin]), "set_params: {}", w.last_err);
    assert!(!price(&mut w, 2_000 * USD), "a price above the new bounds was taken");
    assert!(price(&mut w, 500 * USD), "the collectible could not be brought within the new bounds: {}", w.last_err);
    let pos = w.position(&asset).unwrap();
    assert_eq!((pos.value, pos.status), (500 * USD, LIVE), "the collectible is not in the draw at the new bound");
    w.check(1);
}

/// Prices and rests at the exact moments of a pull, and relists of what it drew,
/// case by case (a pool of three cheap collectibles and five dear ones, the entry
/// minimum then raised so the cheap ones are under the resting line):
///   - a price and a rest racing in one slot, both orders: a price over the line
///     first and the rest is refused (NotUnderRestLine); the rest first and a
///     price built before it, still under the line, lands on the resting
///     collectible, which stays resting;
///   - a pull paid and waiting: no collectible in the draw is repriced or rested
///     (DrawPending); a resting one is repriced (back exactly at the line it is
///     parked, its reload waiting for the pull); a parked one from resting carries
///     no ask, so it is priced between the line and the entry minimum; a resting
///     one is withdrawn at once, nothing more paid;
///   - drawn, not settled: its price and its rest are refused (PositionDrawn), its
///     value is what it had when the pull was paid; the others rest at once; the
///     parked one goes back in the draw at its value under the entry minimum;
///   - settled for the player and relisted: under the line it rests on its
///     reload (nothing earned, nothing paid); valued back between the line and the
///     entry minimum it is parked, and valued down under the line before its
///     reload, reload_parked rests it again (Rested, nothing earned); back at the
///     line it is parked and goes back in; over the line but under the entry
///     minimum, a relisted one goes back in the draw (the line is the only bar to
///     staying in).
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn prices_racing_pulls_draws_and_relists() {
    const SEED: u64 = 0x5eed_7ac3_0000_0000;
    let fix = fixtures();
    let (mut cheap_drawn, mut dear_drawn) = (0, 0);
    // A dear collectible is about one draw in five here (weight 1 / value), so
    // ten pools miss one about one time in ten: up to a hundred, stopping as
    // soon as both kinds were drawn (a miss is then under one in 10^10).
    for seed in 0..100u64 {
        match racing_round(&fix, SEED ^ seed) {
            Some(true) => cheap_drawn += 1,
            Some(false) => dear_drawn += 1,
            None => {}
        }
        if cheap_drawn >= 2 && dear_drawn >= 1 { break; }
    }
    eprintln!("racing prices: {cheap_drawn} rounds drew a cheap collectible, {dear_drawn} a dear one");
    assert!(cheap_drawn >= 1 && dear_drawn >= 1, "the rounds did not draw both kinds ({cheap_drawn} cheap, {dear_drawn} dear)");
}

/// One pool of the racing test; whether its pull drew a cheap collectible (None: not used).
fn racing_round(fix: &Path, seed: u64) -> Option<bool> {
    let mut w = setup(fix, seed);
    let pricer = w.pricer.insecure_clone();
    let admin = w.admin.insecure_clone();
    let stranger = w.attacker.insecure_clone();
    // Eight collectibles in the draw: three at $60, five from $300 to $1,100.
    let candidates: Vec<(Pubkey, Pubkey)> = w.collectibles.iter().filter(|c| c.kind != vgacha::KIND_PNFT && !c.frozen)
        .map(|c| (c.asset, w.holder(&c.asset))).collect();
    let mut all = Vec::new();
    for (asset, holder) in candidates {
        if all.len() == 8 { break; }
        let Some(owner) = w.wallet(&holder).map(|k| k.insecure_clone()) else { continue };
        if w.position(&asset).is_some() { continue; }
        w.deposit_core(asset, &owner);
        let value = if all.len() < 3 { 60 * USD } else { (300 + 200 * (all.len() as u64 - 3)) * USD };
        let i = w.value_ix(asset, value, 0);
        if !w.send("set_value", vec![i], &[&pricer]) { return None; }
        all.push(asset);
    }
    if all.len() < 8 { return None; }
    let (l1, l2, l3) = (all[0], all[1], all[2]);
    let rest = |w: &mut World, asset: Pubkey| {
        let depositor = w.position(&asset).unwrap().depositor;
        w.usdc_account_for(&stranger, &depositor);
        w.rest_ix(&stranger.pubkey(), asset, w.to_usdc(&depositor))
    };
    let reload = |w: &mut World, asset: Pubkey| {
        let page = w.roomy_page(0).expect("a page with room");
        w.reload_ix(&stranger.pubkey(), asset, page)
    };
    let status = |w: &World, a: &Pubkey| w.position(a).map(|p| p.status);
    let value = |w: &World, a: &Pubkey| w.position(a).unwrap().value;

    // The entry minimum raised to $122: the resting line is $61, the cheap three under it.
    let entry = 122 * USD;
    let i = w.set_params_ix(Params { min_entry_value: entry, ..w.params() });
    assert!(w.send("set_params", vec![i], &[&admin]), "set_params: {}", w.last_err);
    let line = rest_line(&w.config());

    // 1. A price and a rest in one slot. A price over the line first: the rest is refused.
    let up = w.value_ix(l2, line + USD, 60 * USD);
    let r = rest(&mut w, l2);
    assert!(w.send("set_value", vec![up], &[&pricer]), "a price over the line: {}", w.last_err);
    w.fails_with("a rest landing after a price over the line", vec![r], &[&stranger], E::NotUnderRestLine);
    assert_eq!((status(&w, &l2), value(&w, &l2)), (Some(LIVE), line + USD), "the rest moved a collectible priced over the line");
    // The rest first: a price built on the same value before it, still under the
    // line, lands on the resting collectible, which stays resting.
    let late = w.value_ix(l3, 55 * USD, 60 * USD);
    let r = rest(&mut w, l3);
    assert!(w.send("rest", vec![r], &[&stranger]), "rest: {}", w.last_err);
    assert!(w.send("set_value", vec![late], &[&pricer]), "a price built before the rest, landing after it: {}", w.last_err);
    assert_eq!((status(&w, &l3), value(&w, &l3)), (Some(RESTING), 55 * USD), "a resting collectible priced under the line left its rest");
    // l2 back under the line, left in the draw (as until the keeper's next round).
    let i = w.value_ix(l2, 60 * USD, line + USD);
    assert!(w.send("set_value", vec![i], &[&pricer]), "back under the line: {}", w.last_err);
    w.check(1);

    // 2. A day later, a pull paid and waiting.
    w.warp(vgacha::VALUE_BAND_SECS + 1);
    w.end_reprice_window_if_open();
    let player = w.actors.iter().find(|a| w.usdc_of.contains_key(&a.pubkey())).unwrap().insecure_clone();
    let paid_at: Vec<(Pubkey, u64)> = all.iter().map(|a| (*a, value(&w, a))).collect();
    if !w.pull(&player, 1) { return None; }
    assert_eq!(w.config().pending_requests, 1);
    let r = rest(&mut w, l1);
    w.fails_with("a rest while a pull waits", vec![r], &[&stranger], E::DrawPending);
    let i = w.value_ix(l1, 50 * USD, 60 * USD);
    w.fails_with("a price of a cheap collectible in the draw while a pull waits", vec![i], &[&pricer], E::DrawPending);
    let dear = all[5];
    let v = value(&w, &dear);
    let i = w.value_ix(dear, v / 2, v);
    w.fails_with("a price of a dear collectible in the draw while a pull waits", vec![i], &[&pricer], E::DrawPending);
    // A resting one is priced: back exactly at the line it is parked, with no ask;
    // its reload waits for the pull.
    let i = w.value_ix(l3, line, 55 * USD);
    assert!(w.send("set_value", vec![i], &[&pricer]), "a resting collectible priced at the line while a pull waits: {}", w.last_err);
    assert_eq!(w.position(&l3).map(|p| (p.status, p.accept_min)), Some((PARKED, 0)), "a resting collectible back at the line was not parked, ask-free");
    // No ask binds it, so priced between the line and the entry minimum it stays parked.
    let between = 100 * USD;
    let i = w.value_ix(l3, between, line);
    assert!(w.send("set_value", vec![i], &[&pricer]), "a parked collectible from its rest priced under the entry minimum: {}", w.last_err);
    assert_eq!(status(&w, &l3), Some(PARKED), "a parked collectible priced over the line left its park");
    let r = reload(&mut w, l3);
    w.fails_with("a reload while a pull waits", vec![r], &[&stranger], E::DrawPending);
    for (a, v) in &paid_at { assert_eq!(value(&w, a), if *a == l3 { between } else { *v }, "a collectible in the draw changed price while a pull waited"); }

    // 3. Drawn, not settled.
    assert!(w.prove_next(), "draw: {}", w.last_err);
    let id = w.config().next_fulfill_id - 1;
    let req = w.request(id).unwrap();
    let drawn = req.draws[0].asset;
    let cheap = drawn == l1 || drawn == l2;
    assert_eq!(value(&w, &drawn), paid_at.iter().find(|(a, _)| *a == drawn).unwrap().1, "the drawn collectible's price moved after the pull was paid");
    let v = value(&w, &drawn);
    let i = w.value_ix(drawn, v - v / 4, v);
    w.fails_with("a price of a drawn collectible not yet settled", vec![i], &[&pricer], E::PositionDrawn);
    if cheap {
        let r = rest(&mut w, drawn);
        w.fails_with("a rest of a drawn collectible not yet settled", vec![r], &[&stranger], E::PositionDrawn);
    }
    // The other cheap one rests at once (the pull is drawn, none waits).
    let other = if drawn == l1 { l2 } else { l1 };
    let before = w.config();
    let r = rest(&mut w, other);
    assert!(w.send("rest", vec![r], &[&stranger]), "a rest once the pull is drawn: {}", w.last_err);
    assert_eq!((status(&w, &other), w.config().active_count), (Some(RESTING), before.active_count - 1));
    // The parked one from its rest goes back in, at its value under the entry minimum.
    let r = reload(&mut w, l3);
    assert!(w.send("reload_parked", vec![r], &[&stranger]), "reload once the pull is drawn: {}", w.last_err);
    let back = w.position(&l3).unwrap();
    let c = w.config();
    assert_eq!((back.status, back.value, back.entry_acc, back.entry_premium_acc, back.premium_carry), (LIVE, between, c.acc_per_position, c.acc_per_premium_weight, 0),
        "back in the draw between the line and the entry minimum, earning from the next pull");
    w.check(2);

    // 4. Settled for the player.
    let depositor = w.position(&drawn).unwrap().depositor;
    let i = w.settle_ix(&stranger.pubkey(), id, 0, drawn, w.to_usdc(&depositor));
    assert!(w.send("settle", vec![i], &[&stranger]), "settle: {}", w.last_err);
    let held = w.position(&drawn).unwrap();
    assert_eq!((held.status, held.depositor), (HELD, req.player), "the drawn collectible is not held for the player");
    let relist = |w: &mut World| {
        let i = w.relist_ix(&player.pubkey(), drawn);
        assert!(w.send("relist", vec![i], &[&player]), "relist: {}", w.last_err);
        assert_eq!(status(w, &drawn), Some(PARKED), "a relisted collectible is not parked");
    };
    let player_had = w.balance(&w.usdc_of[&player.pubkey()]);
    if cheap {
        // Under the line: relisted, it rests on its reload, nothing earned or paid.
        relist(&mut w);
        let r = reload(&mut w, drawn);
        assert!(w.send("reload_parked", vec![r], &[&stranger]), "reload of a relisted cheap collectible: {}", w.last_err);
        assert_eq!(status(&w, &drawn), Some(RESTING), "a relisted collectible under the line went into the draw");
        assert_eq!(w.balance(&w.usdc_of[&player.pubkey()]), player_had, "a relisted collectible that rested paid its owner");
        // Priced past a day's band: refused (the entry minimum is over double today's value).
        let i = w.value_ix(drawn, entry, 60 * USD);
        w.fails_with("a resting collectible priced past the day's band", vec![i], &[&pricer], E::ValueChangeTooLarge);
        // Back between the line and the entry minimum: parked, with no ask.
        let i = w.value_ix(drawn, 100 * USD, 60 * USD);
        assert!(w.send("set_value", vec![i], &[&pricer]), "between the line and the entry minimum: {}", w.last_err);
        assert_eq!(w.position(&drawn).map(|p| (p.status, p.accept_min)), Some((PARKED, 0)), "a resting collectible back over the line was not parked, ask-free");
        // Down under the line again before its reload: reload_parked rests it again, nothing earned.
        let i = w.value_ix(drawn, 55 * USD, 100 * USD);
        assert!(w.send("set_value", vec![i], &[&pricer]), "a parked collectible priced under the line: {}", w.last_err);
        assert_eq!(status(&w, &drawn), Some(PARKED), "a parked collectible priced under the line left its park before its reload");
        let r = reload(&mut w, drawn);
        assert!(w.send("reload_parked", vec![r], &[&stranger]), "reload under the line: {}", w.last_err);
        assert_eq!(status(&w, &drawn), Some(RESTING), "a parked collectible under the line was not rested again by its reload");
        let rested: Vec<_> = events::<vgacha::Rested>(&w.last_logs).iter().map(|e| (e.asset, e.value, e.earned)).collect();
        assert_eq!(rested, vec![(drawn, 55 * USD, 0)], "its reload did not emit Rested at its value, with nothing earned");
        assert_eq!(w.balance(&w.usdc_of[&player.pubkey()]), player_had, "a collectible rested again on its reload paid its owner");
        // Back exactly at the line, a day later: parked, then in the draw as the player's.
        w.warp(vgacha::VALUE_BAND_SECS + 1);
        let i = w.value_ix(drawn, line, 55 * USD);
        assert!(w.send("set_value", vec![i], &[&pricer]), "back at the line: {}", w.last_err);
        assert_eq!(status(&w, &drawn), Some(PARKED), "back at the line, not parked");
        let r = reload(&mut w, drawn);
        assert!(w.send("reload_parked", vec![r], &[&stranger]), "reload: {}", w.last_err);
        assert_eq!((status(&w, &drawn), value(&w, &drawn), w.position(&drawn).unwrap().depositor), (Some(LIVE), line, player.pubkey()), "not back in the draw at the line as the player's");
    } else {
        // A dear one priced between the line and the entry minimum, relisted: it goes back in.
        let v = value(&w, &drawn);
        let target = (v / 2).max(line + USD).min(entry - USD);
        if target * 2 >= v {
            let i = w.value_ix(drawn, target, v);
            assert!(w.send("set_value", vec![i], &[&pricer]), "a held collectible repriced: {}", w.last_err);
        }
        relist(&mut w);
        let r = reload(&mut w, drawn);
        assert!(w.send("reload_parked", vec![r], &[&stranger]), "reload of a relisted dear collectible: {}", w.last_err);
        assert_eq!(status(&w, &drawn), Some(LIVE), "a relisted collectible over the line stayed out of the draw");
        assert_eq!(w.balance(&w.usdc_of[&player.pubkey()]), player_had);
    }
    w.check(3);

    // 5. A resting collectible withdrawn while a pull waits: at once, nothing more paid.
    if !w.pull(&player, 1) { return Some(cheap); }
    let owner = w.wallet(&w.position(&other).unwrap().depositor).map(|k| k.insecure_clone()).unwrap();
    let had = w.balance(&w.usdc_of[&owner.pubkey()]);
    let total = w.config().total_value;
    let v = value(&w, &other);
    let i = w.withdraw_ix(&owner.pubkey(), other);
    assert!(w.send("withdraw", vec![i], &[&owner]), "withdraw of a resting collectible while a pull waits: {}", w.last_err);
    assert!(w.position(&other).is_none() && w.holder(&other) == owner.pubkey(), "a resting collectible did not go straight back to its owner");
    assert_eq!(w.balance(&w.usdc_of[&owner.pubkey()]), had, "a resting collectible's withdrawal paid earnings twice");
    assert_eq!(w.config().total_value, total - v, "the pool's total kept a withdrawn collectible");
    w.draw_all_pending();
    w.check(4);
    Some(cheap)
}

/// A collectible whose price falls under the resting line (REST_BELOW_BPS of
/// the entry minimum) leaves the draw. Anyone may rest it, its earnings go to its
/// depositor at once, it earns nothing while out and holds no pull back, and its
/// depositor can take it home at any moment. Valued lower, still under the
/// line, it stays out; valued back at the line itself (not under it) it is parked, with no ask, and goes back in. A price that falls
/// only to the line keeps it in.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn a_collectible_under_the_resting_line_rests_and_comes_back() {
    const SEED: u64 = 0x9b05_688c_2b3e_6c1f;
    let fix = fixtures();
    // A pool in use first; then the collectible goes in. Pulls may draw it before it can
    // rest (they pick by its odds), and the case is then run again from another pool.
    let completed = (1..=8u64).any(|k| resting_cycle(&fix, SEED.wrapping_mul(k) | 1));
    assert!(completed, "no pool let a collectible go the whole resting cycle undrawn");
}

/// One run of the resting cycle; false when the collectible was drawn before the end.
fn resting_cycle(fix: &Path, seed: u64) -> bool {
    let mut w = setup(fix, seed);
    for _ in 0..300 { random_step(&mut w); }
    if w.config().paused {
        let a = w.admin.insecure_clone();
        let i = w.set_params_ix(Params { paused: false, ..w.params() });
        assert!(w.send("set_params: unpause", vec![i], &[&a]), "unpause: {}", w.last_err);
    }
    // A pool with depth: the random steps can leave only a handful in the draw, where
    // the pulls below would draw this collectible before it could rest. (A guardian
    // freeze the random steps left is waited out first, since nothing is valued during one.)
    let until = w.config().frozen_until;
    if w.now() < until { w.warp(until - w.now() + 1); }
    for _ in 0..400 {
        if w.config().active_count >= 16 { break; }
        w.deposit();
        w.set_value();
    }
    w.end_reprice_window_if_open();
    let pricer = w.pricer.insecure_clone();
    let attacker = w.attacker.insecure_clone();
    let Some(&asset) = w.core_in_wallets().first() else { eprintln!("resting: no collectible free"); return false };
    let owner = w.wallet(&w.holder(&asset)).unwrap().insecure_clone();
    let i = w.deposit_ix(&owner.pubkey(), asset, 0);
    if !w.send("deposit", vec![i], &[&owner]) { eprintln!("resting: pool {seed:#x} not used (step 1): {}", w.last_err); return false; }
    let price = |w: &mut World, value: u64| {
        let i = w.value_ix(asset, value, w.position(&asset).unwrap().value);
        w.send("set_value", vec![i], &[&pricer])
    };
    let rest = |w: &mut World| {
        let depositor = w.position(&asset).unwrap().depositor;
        w.usdc_account_for(&attacker, &depositor);
        let i = w.rest_ix(&attacker.pubkey(), asset, w.to_usdc(&depositor));
        w.send("rest", vec![i], &[&attacker])
    };
    // Draws pending are settled first (a valuation in the draw waits for them).
    let drain = |w: &mut World| { for _ in 0..60 { if w.config().pending_requests == 0 { break; } w.fulfill_pull(); w.fulfill_fallback(); w.warp(30); } };
    // Still in the draw: LIVE, and in its slot. A drawn collectible stays LIVE until
    // its pull is settled, but its slot is cleared at the draw (the program then
    // refuses it as drawn, PositionDrawn), in which case this pool is not the one.
    let live_in_slot = |w: &World| w.position(&asset).is_some_and(|p| p.status == LIVE && w.in_slot(&asset, &p));
    let entry = w.config().min_entry_value;
    let line = rest_line(&w.config());
    drain(&mut w);
    if !price(&mut w, entry) { eprintln!("resting: pool {seed:#x} not used (step 2)"); return false; }
    if !live_in_slot(&w) { drain(&mut w); w.reload_parked(); }
    if !live_in_slot(&w) { eprintln!("resting: pool {seed:#x} not used (step 3)"); return false; }
    assert!(!rest(&mut w), "a collectible at the entry minimum was rested");
    // Pulls for a while, so it earns (and may be drawn, in which case this pool is not the one).
    let earned_now = |w: &World| { let c = w.config(); w.position(&asset).map_or(0, |p| earned(c.acc_per_position, c.acc_per_premium_weight, &p)) };
    for _ in 0..40 {
        if earned_now(&w) >= 1 || !live_in_slot(&w) { break; }
        w.reload_parked();
        w.finish_withdraw();
        w.request_pull();
        w.warp(1);
        w.fulfill_pull();
        for _ in 0..4 { w.settle(); }
    }
    drain(&mut w);
    let in_draw = |w: &World| live_in_slot(w) && w.config().pending_requests == 0;
    if !in_draw(&w) { eprintln!("resting: pool {seed:#x} not used (step 4): {:?} {}", w.position(&asset).map(|p| p.status), w.config().pending_requests); return false; }
    // Down to the line itself: stays in the draw.
    w.warp(vgacha::VALUE_BAND_SECS + 1);
    let at_line = line.max(w.config().min_value);
    if !price(&mut w, at_line) { eprintln!("resting: pool {seed:#x} not used (step 5): {}", w.last_err); return false; }
    assert!(!rest(&mut w), "a collectible at the resting line was rested");
    // One unit under the line, a day later: it rests, its earnings paid at once.
    w.warp(vgacha::VALUE_BAND_SECS + 1);
    drain(&mut w);
    if !in_draw(&w) { eprintln!("resting: pool {seed:#x} not used (step 6)"); return false; }
    assert!(price(&mut w, line - 1), "price under the line: {}", w.last_err);
    let cfg = w.config();
    let earned = earned(cfg.acc_per_position, cfg.acc_per_premium_weight, &w.position(&asset).unwrap());
    let before = w.balance(&w.usdc_of[&owner.pubkey()]);
    if earned == 0 { eprintln!("resting: pool {seed:#x} not used (step 7)"); return false; }
    assert!(rest(&mut w), "a collectible under the resting line could not rest: {}", w.last_err);
    let pos = w.position(&asset).unwrap();
    assert_eq!((pos.status, pos.value), (RESTING, line - 1), "not RESTING at its value");
    assert_eq!(w.balance(&w.usdc_of[&owner.pubkey()]), before + earned, "its earnings were not paid to its depositor at once");
    assert_eq!(w.config().active_count, cfg.active_count - 1, "still counted in the draw");
    assert!(!rest(&mut w), "a resting collectible was rested again");
    w.check(2);
    // Pulls go on while it rests; it is never drawn.
    for _ in 0..15 { w.request_pull(); w.warp(1); w.fulfill_pull(); w.settle(); }
    drain(&mut w);
    assert_eq!(w.position(&asset).unwrap().status, RESTING, "a resting collectible moved without a price");
    w.check(3);
    // Valued lower, still under the line: still resting.
    w.warp(vgacha::VALUE_BAND_SECS + 1);
    assert!(price(&mut w, line - 2), "price further under the line: {}", w.last_err);
    assert_eq!(w.position(&asset).unwrap().status, RESTING, "a resting collectible valued under the line left its rest");
    // Exactly at the line (which is not under it): parked, with no ask, then
    // back in the draw, with nothing carried over from its rest.
    w.warp(vgacha::VALUE_BAND_SECS + 1);
    let at = line;
    assert!(!rests(at, &w.config()), "the line itself counts as under it");
    assert!(price(&mut w, at), "price back at the resting line: {}", w.last_err);
    assert_eq!(w.position(&asset).map(|p| (p.status, p.accept_min)), Some((PARKED, 0)), "a resting collectible valued at the line was not parked, ask-free");
    drain(&mut w);
    let page = w.roomy_page(0).expect("no page with room");
    let i = w.reload_ix(&attacker.pubkey(), asset, page);
    assert!(w.send("reload_parked", vec![i], &[&attacker]), "reload: {}", w.last_err);
    let pos = w.position(&asset).unwrap();
    assert_eq!((pos.status, pos.value), (LIVE, at), "a parked collectible at the resting line did not go back in the draw");
    let c = w.config();
    assert_eq!((pos.entry_acc, pos.entry_premium_acc, pos.premium_carry), (c.acc_per_position, c.acc_per_premium_weight, 0), "it carried earnings from while it rested");
    w.check(4);
    eprintln!("resting: the whole cycle on pool {seed:#x}, {earned} base units paid when it rested");
    true
}

/// Parked collectibles take priority, but never block pulls indefinitely. A
/// collectible valued while a pull waits is parked and counted; once parked
/// collectibles have waited past the grace period, pulls wait for them. If one
/// cannot re-enter the draw (here, its collection was disallowed),
/// reload_parked returns it to its owner, and strand_parked does so without
/// reading anything once it has waited STRAND_AFTER_SECS. A parked
/// collectible's later value never goes below its depositor's minimum, and a
/// disallowed collection's collectible never gets a first value.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn parked_collectibles_never_hold_pulls_back_for_good() {
    const SEED: u64 = 0x9a4c_ed00_f1e5_7a11;
    let fix = fixtures();
    let mut w = setup(&fix, SEED);
    let admin = w.admin.insecure_clone();
    let pricer = w.pricer.insecure_clone();
    let caller = w.attacker.insecure_clone();
    // Core collectibles in wallets, from two collections, kept out of the
    // random setup run (which would otherwise deposit them).
    let free = w.core_in_wallets();
    // Two collections with two such collectibles each: one to disallow (b, c), one that stays allowed (a, e).
    let mut by_col: BTreeMap<Pubkey, Vec<Pubkey>> = BTreeMap::new();
    for x in &free { by_col.entry(w.collectible(x).collection).or_default().push(*x); }
    let pairs: Vec<Vec<Pubkey>> = by_col.into_iter()
        .filter(|(col, v)| v.len() >= 2 && w.lamports(&w.allowed_key(col)) > 0)
        .map(|(_, v)| v).collect();
    assert!(pairs.len() >= 2, "two collections with two Core collectibles in wallets each");
    let deposit = |w: &mut World, asset: Pubkey, accept_min: u64| {
        let owner = w.wallet(&w.holder(&asset)).unwrap().insecure_clone();
        let i = w.deposit_ix(&owner.pubkey(), asset, accept_min);
        assert!(w.send("deposit", vec![i], &[&owner]), "deposit: {}", w.last_err);
    };
    // With a pull waiting, a value names no page and the collectible is parked.
    let value_ix = |w: &World, asset: Pubkey, value: u64| w.set_value_ix(&w.pricer.pubkey(), asset, None, value, w.position(&asset).unwrap().value);
    let parked = |w: &World, asset: &Pubkey| w.position(asset).map(|p| p.status) == Some(PARKED);

    // 1. Valued while a pull waits: parked and counted, never below the depositor's minimum.
    let (a, e, b, c) = (pairs[0][0], pairs[0][1], pairs[1][0], pairs[1][1]);
    let mine = [a, e, b, c];
    let (kept, rest): (Vec<_>, Vec<_>) = std::mem::take(&mut w.collectibles).into_iter().partition(|x| mine.contains(&x.asset));
    w.collectibles = rest;
    assert!(w.with_a_pull_waiting().is_some(), "no pull waiting");
    w.collectibles.extend(kept);
    // Collectibles already parked by the setup run (auto-relist pulls) are counted too.
    let before = w.config().parked_count;
    deposit(&mut w, a, 120 * USD);
    deposit(&mut w, b, 0);
    // c awaits its first value while its collection is disallowed (step 3).
    deposit(&mut w, c, 0);
    let i = value_ix(&w, a, 150 * USD);
    assert!(w.send("set_value", vec![i], &[&pricer]), "set_value: {}", w.last_err);
    assert!(parked(&w, &a), "valued while a pull waits, it is not parked");
    assert_eq!(w.config().parked_count, before + 1, "the parked collectible is not counted");
    let i = value_ix(&w, a, 90 * USD);
    w.fails_with("attack: a parked collectible valued under what its depositor accepted", vec![i], &[&pricer], E::BelowAsk);
    let i = value_ix(&w, b, 100 * USD);
    assert!(w.send("set_value", vec![i], &[&pricer]), "set_value: {}", w.last_err);
    assert_eq!(w.config().parked_count, before + 2);

    // 2. Past the grace period, pulls wait for them (request_pull asserts this itself).
    w.warp(vgacha::QUEUE_GRACE_SECS + 1);
    let refused = w.noted("pull refused: relisted first");
    for _ in 0..5 { w.request_pull(); }
    assert!(w.noted("pull refused: relisted first") > refused, "no pull was refused while parked collectibles waited past the grace");

    // 3. Disallow b's collection; a's stays allowed.
    let col_b = w.collectible(&b).collection;
    let i = w.disallow_collection_ix(&admin.pubkey(), &col_b);
    assert!(w.send("disallow_collection", vec![i], &[&admin]), "disallow: {}", w.last_err);

    // 4. Draw the pending pulls; parked collectibles re-enter the draw or return to their owners.
    w.draw_all_pending();
    assert_eq!(w.config().pending_requests, 0, "pulls are still pending");
    let all_parked: Vec<Pubkey> = w.collectibles.iter().map(|x| x.asset).filter(|x| parked(&w, x)).collect();
    for asset in all_parked {
        let page = w.roomy_page(0).expect("a page with room");
        let i = w.reload_ix(&caller.pubkey(), asset, page);
        assert!(w.send("reload_parked", vec![i], &[&caller]), "reload_parked refused: {}", w.last_err);
    }
    assert_eq!(w.position(&b).unwrap().status, HELD, "the collectible of a disallowed collection did not go back to its owner, held");
    assert_eq!(w.position(&a).unwrap().status, LIVE, "the admitted parked collectible did not go back in the draw");
    assert_eq!((w.config().parked_count, w.config().parked_since), (0, 0), "the count did not come back to zero");
    // A first value for a disallowed collection's collectible is refused.
    assert_eq!(w.position(&c).map(|p| p.status), Some(PRICING), "c is not waiting for its value");
    let i = value_ix(&w, c, 100 * USD);
    w.fails_with("attack: a first value for a collectible of a disallowed collection", vec![i], &[&pricer], E::NotAllowedCollection);

    // 5. A collectible parked too long is returned to its owner (strand_parked), but not before.
    let (kept, rest): (Vec<_>, Vec<_>) = std::mem::take(&mut w.collectibles).into_iter().partition(|x| x.asset == e);
    w.collectibles = rest;
    assert!(w.with_a_pull_waiting().is_some(), "no pull waiting");
    w.collectibles.extend(kept);
    deposit(&mut w, e, 0);
    let i = value_ix(&w, e, 100 * USD);
    assert!(w.send("set_value", vec![i], &[&pricer]), "set_value: {}", w.last_err);
    assert!(parked(&w, &e), "valued while a pull waits, e is not parked");
    let strand = |w: &World| w.strand_parked_ix(&w.attacker.pubkey(), e);
    let i = strand(&w);
    w.fails_with("attack: strand a parked collectible before it has waited", vec![i], &[&caller], E::TooSoonToStrand);
    // Paused past the wait: the moment the pause is lifted, a stranger cannot
    // strand it (bundled with the unpause, before the bot reloads it).
    let mut p = w.params();
    p.paused = true;
    let i = w.set_params_ix(p.clone());
    assert!(w.send("set_params", vec![i], &[&admin]), "pause: {}", w.last_err);
    w.warp(vgacha::STRAND_AFTER_SECS * 2);
    let i = strand(&w);
    w.fails_with("strand a parked collectible while paused", vec![i], &[&caller], E::Paused);
    p.paused = false;
    let unpause = w.set_params_ix(p);
    let i = strand(&w);
    w.fails_with("attack: strand a parked collectible in the unpause's own transaction", vec![unpause.clone(), i], &[&admin, &caller], E::TooSoonToStrand);
    assert!(w.send("set_params", vec![unpause], &[&admin]), "unpause: {}", w.last_err);
    assert_eq!(w.config().resumed_at, w.now(), "the unpause was not recorded");
    let i = strand(&w);
    w.fails_with("attack: strand a parked collectible right after the pause ends", vec![i], &[&caller], E::TooSoonToStrand);
    w.warp(vgacha::STRAND_AFTER_SECS - 1);
    let i = strand(&w);
    w.fails_with("attack: strand a parked collectible a second before its running wait ends", vec![i], &[&caller], E::TooSoonToStrand);
    w.warp(1);
    let i = strand(&w);
    assert!(w.send("strand_parked", vec![i], &[&caller]), "strand_parked: {}", w.last_err);
    assert_eq!(w.position(&e).unwrap().status, HELD, "the stranded collectible is not held for its owner");
    w.check(0);
}

/// A price names the value it was built on (`expected_value`, 0 for a first
/// value) and lands only on that value:
///   - a first value built on anything but 0 is refused; on 0 it goes through;
///   - two reprices signed in turn on the same value (an older feed, then a
///     newer one) landing in the other order: the newer lands, the older is
///     refused (StaleValue) and changes nothing; one built on the newer lands;
///   - a reprice built for one deposit never lands on the next deposit of the
///     same collectible by another depositor: not while it waits for its first
///     value, nor once that is set.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn a_price_lands_only_on_the_value_it_was_built_on() {
    const SEED: u64 = 0x1f83_d9ab_fb41_bd6b;
    let fix = fixtures();
    let mut w = setup(&fix, SEED);
    let pricer = w.pricer.insecure_clone();
    let caller = w.attacker.insecure_clone();
    let asset = w.core_in_wallets()[0];
    let d1 = w.wallet(&w.holder(&asset)).unwrap().insecure_clone();
    let d2 = w.actors.iter().find(|a| a.pubkey() != d1.pubkey()).unwrap().insecure_clone();
    let entry = w.config().min_entry_value;
    let value = |w: &World| w.position(&asset).unwrap().value;

    // 1. A first value: only on 0.
    w.deposit_core(asset, &d1);
    let i = w.value_ix(asset, 2 * entry, 2 * entry);
    w.fails_with("a first value built on a value it never had", vec![i], &[&pricer], E::StaleValue);
    assert_eq!((value(&w), w.position(&asset).unwrap().status), (0, PRICING), "a refused first value changed the collectible");
    let i = w.value_ix(asset, 2 * entry, 0);
    assert!(w.send("set_value", vec![i], &[&pricer]), "a first value built on 0: {}", w.last_err);
    assert_eq!((value(&w), w.position(&asset).unwrap().status), (2 * entry, LIVE), "the first value did not put the collectible in the draw");

    // 2. Reprices A (an older feed) and B (a newer one), both built on the same
    // value, land B then A: A is refused and B's value stays.
    let a = w.value_ix(asset, 3 * entry, 2 * entry);
    let b = w.value_ix(asset, 3 * entry + entry / 2, 2 * entry);
    assert!(w.send("set_value", vec![b], &[&pricer]), "the newer reprice: {}", w.last_err);
    w.fails_with("an older reprice landing after a newer one", vec![a], &[&pricer], E::StaleValue);
    assert_eq!(value(&w), 3 * entry + entry / 2, "the older reprice overwrote the newer");
    let i = w.value_ix(asset, 3 * entry, 3 * entry + entry / 2);
    assert!(w.send("set_value", vec![i], &[&pricer]), "a reprice built on the value now: {}", w.last_err);
    assert_eq!(value(&w), 3 * entry);

    // 3. A reprice built for D1's deposit, still in flight when D1 withdraws and
    // D2 deposits the same collectible.
    let late = w.value_ix(asset, 4 * entry, 3 * entry);
    let i = w.withdraw_ix(&d1.pubkey(), asset);
    assert!(w.send("withdraw", vec![i], &[&d1]), "withdraw: {}", w.last_err);
    if w.position(&asset).is_some() {
        let i = w.finish_withdraw_ix(&caller.pubkey(), asset, w.to_usdc(&d1.pubkey()));
        assert!(w.send("finish_withdraw", vec![i], &[&caller]), "finish_withdraw: {}", w.last_err);
    }
    assert!(w.position(&asset).is_none() && w.holder(&asset) == d1.pubkey(), "the collectible did not go back to D1");
    // D1 hands it to D2 (Core's owner field, as a transfer leaves it), who deposits it.
    let mut acct = w.svm.get_account(&asset).unwrap();
    acct.data[CORE_OWNER].copy_from_slice(d2.pubkey().as_ref());
    w.svm.set_account(asset, acct).unwrap();
    w.deposit_core(asset, &d2);
    assert_eq!(w.position(&asset).unwrap().depositor, d2.pubkey());
    w.fails_with("D1's reprice on D2's deposit, waiting for its first value", vec![late.clone()], &[&pricer], E::StaleValue);
    assert_eq!((value(&w), w.position(&asset).unwrap().status), (0, PRICING), "D1's reprice priced D2's deposit");
    let i = w.value_ix(asset, 2 * entry, 0);
    assert!(w.send("set_value", vec![i], &[&pricer]), "D2's first value: {}", w.last_err);
    w.fails_with("D1's reprice on D2's deposit, once valued", vec![late], &[&pricer], E::StaleValue);
    assert_eq!(value(&w), 2 * entry, "D1's reprice changed D2's value");
    w.check(1);
    eprintln!("stale prices: a first value only on 0, an older reprice after a newer, a reprice for an earlier deposit: all refused");
}

