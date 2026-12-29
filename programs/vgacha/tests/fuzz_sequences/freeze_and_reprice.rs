//! The price authority's reprice window and the guardian's freeze, case by case.

use super::*;

/// The price authority's reprice window, case by case:
///   - a collectible in the draw is not repriced while a pull waits (DrawPending);
///   - only the price authority opens or ends a window;
///   - pulls still join for REPRICE_GRACE_SECS, then are refused (RepricesFirst,
///     nothing charged, no number taken) until the window ends, so the queue
///     drains and the reprice lands; ending it opens pulls at once;
///   - no new window within REPRICE_COOLDOWN_SECS of the last end, to the second;
///   - left open, it ends by itself REPRICE_HOLD_SECS after it opened (pulls
///     join again), and the cooldown counts from that end, as ending it late records;
///   - while the guardian's freeze holds neither can be sent (Frozen), nor any
///     price; a window open when the freeze began has ended by itself after it.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn a_reprice_window_lets_prices_through_a_stream_of_pulls() {
    use vgacha::{REPRICE_COOLDOWN_SECS, REPRICE_GRACE_SECS, REPRICE_HOLD_SECS};
    const SEED: u64 = 0x9b05_688c_2b3e_6c1f;
    let fix = fixtures();
    let mut w = setup(&fix, SEED);
    let pricer = w.pricer.insecure_clone();
    let admin = w.admin.insecure_clone();
    let stranger = w.attacker.insecure_clone();
    let entry = w.config().min_entry_value;
    // Ten collectibles in the draw (more than the pulls below draw).
    let live: Vec<Pubkey> = w.core_in_wallets().into_iter().take(10).collect();
    assert_eq!(live.len(), 10, "ten collectibles in the draw");
    for (n, asset) in live.iter().enumerate() {
        w.deposit_held(*asset);
        let i = w.value_ix(*asset, (2 + n as u64) * entry, 0);
        assert!(w.send("set_value", vec![i], &[&pricer]), "first value: {}", w.last_err);
    }
    let players: Vec<Keypair> = w.actors.iter().take(3).map(|k| k.insecure_clone()).collect();
    let window = |w: &World, signer: &Pubkey, open: bool| w.reprice_window_ix(signer, open);
    // A collectible still in the draw (not drawn by the pulls so far), and a reprice of it by a quarter up.
    let in_draw = |w: &World| live.iter().copied().find(|a| w.position(a).is_some_and(|p| p.status == LIVE)).expect("a collectible in the draw");
    let reprice = |w: &mut World, asset: Pubkey| { let v = w.position(&asset).unwrap().value; (w.value_ix(asset, v + v / 4, v), v + v / 4) };

    // 1. A pull waits: a collectible in the draw cannot be repriced.
    assert!(w.pull(&players[0], 1), "a pull: {}", w.last_err);
    let t = in_draw(&w);
    let (i, _) = reprice(&mut w, t);
    w.fails_with("a reprice while a pull waits", vec![i], &[&pricer], E::DrawPending);

    // 2. Only the price authority opens or ends a window; none to end yet.
    for (k, open) in [(&stranger, true), (&admin, true), (&stranger, false)] {
        let i = window(&w, &k.pubkey(), open);
        w.fails_with("a reprice window by someone not the price authority", vec![i], &[k], E::NotPriceAuthority);
    }
    let i = window(&w, &pricer.pubkey(), false);
    w.fails_with("end a reprice window none opened", vec![i], &[&pricer], E::NoRepriceWindow);

    // 3. Opened at t0: pulls join for the grace, then wait.
    let i = window(&w, &pricer.pubkey(), true);
    assert!(w.send("open_reprice_window", vec![i], &[&pricer]), "open_reprice_window: {}", w.last_err);
    let t0 = w.now();
    assert_eq!(w.config().reprice_since, t0);
    let i = window(&w, &pricer.pubkey(), true);
    w.fails_with("a second window while one is open", vec![i], &[&pricer], E::RepriceWindowTooSoon);
    w.warp(REPRICE_GRACE_SECS - 1);
    assert!(w.pull(&players[1], 1), "a pull within the grace: {}", w.last_err);
    w.warp(1);
    assert!(!w.pull(&players[2], 1), "a pull went through past the grace");
    assert!(w.refused_with(E::RepricesFirst), "refused, but not RepricesFirst: {}", w.last_err);

    // 4. The queue drains; the reprice lands; ending the window opens pulls at once.
    w.draw_all_pending();
    assert_eq!(w.config().pending_requests, 0);
    assert!(w.now() < t0 + REPRICE_HOLD_SECS, "the queue took the whole window");
    assert!(!w.pull(&players[2], 1), "a pull went through inside the window");
    let target = in_draw(&w);
    let (i, v) = reprice(&mut w, target);
    assert!(w.send("set_value", vec![i], &[&pricer]), "the reprice inside the window: {}", w.last_err);
    assert_eq!(w.position(&target).unwrap().value, v);
    let i = window(&w, &stranger.pubkey(), false);
    w.fails_with("a stranger ends the window", vec![i], &[&stranger], E::NotPriceAuthority);
    let i = window(&w, &pricer.pubkey(), false);
    assert!(w.send("end_reprice_window", vec![i], &[&pricer]), "end_reprice_window: {}", w.last_err);
    let e1 = w.now();
    assert_eq!((w.config().reprice_since, w.config().reprice_ended), (0, e1));
    assert!(w.pull(&players[2], 1), "a pull right after the window ended: {}", w.last_err);
    w.draw_all_pending();

    // 5. The cooldown counts from the end, to the second.
    let i = window(&w, &pricer.pubkey(), true);
    w.fails_with("a window right after the last", vec![i], &[&pricer], E::RepriceWindowTooSoon);
    w.warp(e1 + REPRICE_COOLDOWN_SECS - 1 - w.now());
    let i = window(&w, &pricer.pubkey(), true);
    w.fails_with("a window a second before the cooldown is over", vec![i], &[&pricer], E::RepriceWindowTooSoon);
    w.warp(1);
    let i = window(&w, &pricer.pubkey(), true);
    assert!(w.send("open_reprice_window", vec![i], &[&pricer]), "a window after the cooldown: {}", w.last_err);
    let t1 = w.now();

    // 6. Left open, it ends by itself; the cooldown counts from that end.
    w.warp(REPRICE_HOLD_SECS - 1);
    assert!(!w.pull(&players[0], 1), "a pull went through a second before the window's end");
    w.warp(1);
    assert!(w.pull(&players[0], 1), "a pull once the window ran its course: {}", w.last_err);
    w.draw_all_pending();
    w.warp(t1 + REPRICE_HOLD_SECS + REPRICE_COOLDOWN_SECS - 1 - w.now());
    let i = window(&w, &pricer.pubkey(), true);
    w.fails_with("a window a second before the cooldown after one that ran its course", vec![i], &[&pricer], E::RepriceWindowTooSoon);
    // Ended late, it records its own end, not now.
    let i = window(&w, &pricer.pubkey(), false);
    assert!(w.send("end_reprice_window", vec![i], &[&pricer]), "ending a window that ran its course: {}", w.last_err);
    assert_eq!((w.config().reprice_since, w.config().reprice_ended), (0, t1 + REPRICE_HOLD_SECS));
    w.warp(1);
    let i = window(&w, &pricer.pubkey(), true);
    assert!(w.send("open_reprice_window", vec![i], &[&pricer]), "a window after the cooldown: {}", w.last_err);
    let t2 = w.now();

    // 7. The guardian freezes while it is open: neither instruction, nor a price, goes through.
    let guardian = players[1].insecure_clone();
    let i = w.admin_ix(&admin.pubkey(), args::SetGuardian { guardian: guardian.pubkey() });
    assert!(w.send("set_guardian", vec![i], &[&admin]), "set_guardian: {}", w.last_err);
    let i = w.guardian_ix(&guardian.pubkey(), args::GuardianFreeze {});
    assert!(w.send("guardian_freeze", vec![i], &[&guardian]), "guardian_freeze: {}", w.last_err);
    for open in [true, false] {
        let i = window(&w, &pricer.pubkey(), open);
        w.fails_with("a reprice window while frozen", vec![i], &[&pricer], E::Frozen);
    }
    let t = in_draw(&w);
    let (i, _) = reprice(&mut w, t);
    w.fails_with("a price while frozen", vec![i], &[&pricer], E::Frozen);
    assert_eq!(w.config().reprice_since, t2, "the freeze moved the window");
    // Lifted an hour later: the window has ended by itself; pulls go through once unpaused.
    w.warp(3_600);
    let fu = w.config().frozen_until;
    let i = w.lift_ix(&admin.pubkey(), fu);
    assert!(w.send("lift_freeze", vec![i], &[&admin]), "lift_freeze: {}", w.last_err);
    let i = w.set_params_ix(Params { paused: false, ..w.params() });
    assert!(w.send("set_params", vec![i], &[&admin]), "unpause: {}", w.last_err);
    assert!(w.pull(&players[2], 1), "a pull after the freeze, the window over: {}", w.last_err);
    w.draw_all_pending();
    let i = window(&w, &pricer.pubkey(), false);
    assert!(w.send("end_reprice_window", vec![i], &[&pricer]), "end_reprice_window: {}", w.last_err);
    assert_eq!(w.config().reprice_ended, t2 + REPRICE_HOLD_SECS);
    w.check(1);
    let dust = w.drain();
    w.check(2);
    eprintln!("reprice window: grace, hold, reprice, end, cooldown, auto-expiry and the freeze checked; drained ({dust} base units of rounding)");
}

/// The guardian's freeze, case by case:
///   - who may freeze: only the currently named guardian (nobody if none is named);
///   - its effect: frozen for exactly FREEZE_SECS, paused, older settings changes stale;
///   - every ordinary action is refused while it holds, paused or not, up to the second it ends;
///   - governance continues (settings, unpause, a new guardian, a release, the admin handover);
///   - it ends on its own and cannot be renewed before the pool has been open FREEZE_OPEN_SECS;
///   - only the admin can lift it, naming that freeze, and the open period then starts from the lift;
///   - afterwards every pull paid before it is drawn, every collectible withdrawn, and every invariant holds.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn the_guardians_freeze_stops_everything_and_ends_by_itself() {
    use vgacha::{FREEZE_OPEN_SECS, FREEZE_SECS};
    const SEED: u64 = 0x5bd1_e995_7f4a_7c15;
    let fix = fixtures();
    // Action kinds that reached the program while frozen (and were refused), across all seeds.
    let mut reached: BTreeMap<&'static str, u32> = BTreeMap::new();
    let mut names: BTreeSet<String> = BTreeSet::new();
    for seed in 1..=4u64 {
        let mut w = setup(&fix, SEED.wrapping_mul(seed) | 1);
        // A pool in use: collectibles in the draw, parked, held, leaving, and a pull waiting.
        for _ in 0..600 { random_step(&mut w); }
        let until = w.config().frozen_until;
        if w.now() < until + FREEZE_OPEN_SECS { w.warp(until + FREEZE_OPEN_SECS - w.now()); }
        // Unpause if the warm-up left it paused (a freeze also pauses), so a pull can be placed.
        if w.config().paused {
            let a = w.admin.insecure_clone();
            let i = w.set_params_ix(Params { paused: false, ..w.params() });
            assert!(w.send("set_params", vec![i], &[&a]), "unpause: {}", w.last_err);
        }
        // A drawn collectible left to settle, so Settle meets the freeze too.
        assert!(w.with_a_draw_to_settle() || seed > 2, "seed {seed}: no drawn collectible to freeze over");
        // Queued exits go through first (new pulls wait for them, ExitsFirst).
        for _ in 0..30 { w.finish_withdraw(); }
        let pending = w.with_a_pull_waiting();
        assert!(pending.is_some() || seed > 2, "seed {seed}: no pull waiting to freeze over");
        w.check(0);
        let admin = w.admin.insecure_clone();
        let stranger = w.attacker.insecure_clone();
        let (g1, g2) = (w.actors[0].insecure_clone(), w.actors[1].insecure_clone());
        let set_guardian = |w: &mut World, g: Pubkey| {
            let a = w.admin.insecure_clone();
            let i = w.admin_ix(&a.pubkey(), args::SetGuardian { guardian: g });
            assert!(w.send("set_guardian", vec![i], &[&a]), "set_guardian: {}", w.last_err);
        };
        let freeze = |w: &World, g: &Pubkey| w.guardian_ix(g, args::GuardianFreeze {});

        // No guardian named (default key): nobody can freeze.
        set_guardian(&mut w, Pubkey::default());
        for k in [&stranger, &admin, &g1] { let i = freeze(&w, &k.pubkey()); w.fails_with("no guardian: freeze", vec![i], &[k], E::NotGuardian); }
        // A guardian named: only it can freeze.
        set_guardian(&mut w, g1.pubkey());
        for k in [&stranger, &admin, &g2] { let i = freeze(&w, &k.pubkey()); w.fails_with("not the guardian: freeze", vec![i], &[k], E::NotGuardian); }
        // Nothing to lift yet.
        let fu = w.config().frozen_until;
        let i = w.lift_ix(&admin.pubkey(), fu);
        w.fails_with("lift with no freeze", vec![i], &[&admin], E::NotFrozen);

        // The freeze.
        let before = w.config();
        let stale = w.set_params_ix(Params { paused: false, ..w.params() });
        let t0 = w.now();
        let i = freeze(&w, &g1.pubkey());
        assert!(w.send("guardian_freeze", vec![i], &[&g1]), "guardian_freeze: {}", w.last_err);
        let cfg = w.config();
        assert_eq!(cfg.frozen_until, t0 + FREEZE_SECS);
        assert!(cfg.paused);
        assert_eq!(cfg.settings_version, before.settings_version.wrapping_add(1));
        w.fails_with("a proposal made before the freeze", vec![stale], &[&admin], E::StaleSettings);
        let i = freeze(&w, &g1.pubkey());
        w.fails_with("the guardian lengthens its freeze", vec![i], &[&g1], E::FreezeTooSoon);

        // Every ordinary action is refused while paused...
        let refused = |w: &World| w.noted("refused by the freeze");
        let r0 = refused(&w);
        for pick in 0..PROBES.len() { for _ in 0..4 { w.probe_frozen_with(pick); } }
        assert!(refused(&w) > r0, "no probe reached the program while frozen and paused");
        // ...and after the admin unpauses, because the freeze still holds.
        let i = w.set_params_ix(Params { paused: false, ..w.params() });
        assert!(w.send("set_params during the freeze", vec![i], &[&admin]), "set_params: {}", w.last_err);
        assert!(!w.config().paused);
        let r1 = refused(&w);
        for pick in 0..PROBES.len() { for _ in 0..4 { w.probe_frozen_with(pick); } }
        assert!(refused(&w) > r1, "no probe reached the program while frozen and unpaused");
        // In particular, withdrawals, claims, draws, pulls and deposits must each reach the program and be refused.
        // The random run may have left no collectible to deposit.
        if w.core_in_wallets().is_empty() {
            let owner = w.actors[0].pubkey();
            if let Some(spare) = w.spare_core(&fix).into_iter().next() { w.take_spare(spare, &owner); }
        }
        for (pick, what) in [(PROBE_WITHDRAW, "withdraw"), (PROBE_CLAIM, "claim"), (PROBE_CLAIM_MANY, "claim_many"), (PROBE_FULFILL_PULL, "fulfill_pull"),
                             (PROBE_REQUEST_PULL, "request_pull"), (PROBE_DEPOSIT, "deposit")] {
            let r = refused(&w);
            for _ in 0..400 { w.probe_frozen_with(pick); if refused(&w) > r { break; } }
            if refused(&w) > r { *reached.entry(what).or_default() += 1; }
        }

        // Instructions whose preconditions a probe may not hit (a full last page,
        // a parked collectible, a pull with a refund owed, rent to reclaim, an
        // Owed balance, a pNFT in a wallet), sent directly. The freeze check runs first, so each is
        // refused with Frozen whatever else would refuse it.
        {
            let payer = w.actors[2].insecure_clone();
            let last = *w.pages().last().unwrap();
            let (i, fresh) = w.add_page_ix(&payer.pubkey(), last);
            w.fails_with("add_page while frozen", vec![i], &[&payer, &fresh], E::Frozen);
            w.svm.set_account(fresh.pubkey(), Account::default()).unwrap();
            if let Some((asset, _)) = w.random_position(|_| true) {
                let i = w.strand_parked_ix(&stranger.pubkey(), asset);
                w.fails_with("strand_parked while frozen", vec![i], &[&stranger], E::Frozen);
            }
            if let Some((id, req)) = pending.and_then(|id| w.request(id).map(|r| (id, r))) {
                let i = w.refund_ix(&stranger.pubkey(), id, w.usdc_of[&req.player]);
                w.fails_with("refund_pull while frozen", vec![i], &[&stranger], E::Frozen);
            }
            let pages: Vec<AccountMeta> = w.pages().into_iter().map(|p| AccountMeta::new(p, false)).collect();
            let i = w.reclaim_rent_ix(w.rent_fund(), &pages);
            w.fails_with("reclaim_rent while frozen", vec![i], &[&stranger], E::Frozen);
            // An Owed balance for a depositor (created for the test if it has none).
            let d = w.actors[3].insecure_clone();
            // A USDC account the random run spoiled would be refused by its constraints first.
            w.mend_usdc_account_of(&d.pubkey());
            let owed = w.owed_key(&d.pubkey());
            let had = w.svm.get_account(&owed);
            if had.is_none() {
                let bump = Pubkey::find_program_address(&[b"owed", d.pubkey().as_ref()], &w.program).1;
                let mut data = Vec::new();
                anchor_lang::AccountSerialize::try_serialize(&Owed { depositor: d.pubkey(), amount: 1, bump, reserved: [0; 32] }, &mut data).unwrap();
                let lamports = w.svm.minimum_balance_for_rent_exemption(data.len());
                w.svm.set_account(owed, Account { lamports, data, owner: w.program, executable: false, rent_epoch: 0 }).unwrap();
            }
            let i = w.claim_owed_ix(d.pubkey(), owed, w.usdc_of[&d.pubkey()]);
            w.fails_with("claim_owed while frozen", vec![i], &[&d], E::Frozen);
            let pnft = w.collectibles.iter().filter(|c| c.kind == vgacha::KIND_PNFT && !c.taken && w.position(&c.asset).is_none())
                .find_map(|c| w.wallet(&w.holder(&c.asset)).map(|k| (c.asset, k.insecure_clone())));
            if let Some((mint, holder)) = pnft {
                let i = w.deposit_ix(&holder.pubkey(), mint, 0);
                w.fails_with("deposit_pnft while frozen", vec![i], &[&holder], E::Frozen);
            }
            if had.is_none() { w.svm.set_account(owed, Account::default()).unwrap(); }
        }

        // Governance continues: a new guardian (the old one loses its power, the new one cannot renew), a release, the admin handover.
        set_guardian(&mut w, g2.pubkey());
        let i = freeze(&w, &g1.pubkey());
        w.fails_with("the old guardian after its replacement", vec![i], &[&g1], E::NotGuardian);
        let i = freeze(&w, &g2.pubkey());
        w.fails_with("the new guardian renews the freeze", vec![i], &[&g2], E::FreezeTooSoon);
        let releases = w.config().release_count;
        w.record_release();
        assert!(w.config().release_count >= releases);
        let next = Keypair::new();
        w.svm.airdrop(&next.pubkey(), 1_000_000_000).unwrap();
        let i = w.admin_ix(&admin.pubkey(), args::ProposeAdmin { new_admin: next.pubkey() });
        assert!(w.send("propose_admin", vec![i], &[&admin]), "propose_admin: {}", w.last_err);
        let i = w.accept_admin_ix(&next.pubkey());
        assert!(w.send("accept_admin", vec![i], &[&next]), "accept_admin: {}", w.last_err);
        w.admin = next.insecure_clone();
        let admin = next;

        // One second before the end it is still frozen; a lift must name this freeze, and only the admin can lift.
        let fu = w.config().frozen_until;
        w.warp(fu - 1 - w.now());
        assert!(w.frozen());
        for pick in [PROBE_WITHDRAW, PROBE_CLAIM, PROBE_CLAIM_MANY, PROBE_FULFILL_PULL] { w.probe_frozen_with(pick); }
        for (k, arg) in [(&stranger, fu), (&g2, fu)] { let i = w.lift_ix(&k.pubkey(), arg); w.must_fail("a lift by someone not the admin", vec![i], &[k]); }
        for arg in [fu + 1, fu - 1, 0, i64::MAX] { let i = w.lift_ix(&admin.pubkey(), arg); w.fails_with("a lift for another freeze", vec![i], &[&admin], E::NotFrozen); }
        // It ends on its own.
        w.warp(1);
        assert_eq!(w.now(), fu);
        assert!(!w.frozen());
        let i = w.lift_ix(&admin.pubkey(), fu);
        w.fails_with("a lift once it ended", vec![i], &[&admin], E::NotFrozen);
        // Everything resumes: the pull paid before the freeze is drawn (by the beacon, as its proof is now late), claims and withdrawals succeed.
        if let Some(id) = pending {
            w.draw_all_pending();
            assert!(w.request(id).is_none_or(|r| r.status != REQ_AWAITING), "the pull paid before the freeze was not drawn after it");
        }
        for _ in 0..200 { match w.rng.below(4) { 0 => w.claim(), 1 => w.claim_many(), 2 => w.withdraw(false), _ => w.finish_withdraw() } }
        for must in ["claim", "withdraw"] { assert!(w.went_through(must) > 0, "{must} never went through after the freeze"); }
        w.check(1);

        // Cannot be renewed until the open period has passed, to the second.
        w.warp(fu + FREEZE_OPEN_SECS - 1 - w.now());
        let i = freeze(&w, &g2.pubkey());
        w.fails_with("a freeze a second before the open time is over", vec![i], &[&g2], E::FreezeTooSoon);
        w.warp(1);
        let t1 = w.now();
        let i = freeze(&w, &g2.pubkey());
        assert!(w.send("guardian_freeze", vec![i], &[&g2]), "the second freeze: {}", w.last_err);
        assert_eq!(w.config().frozen_until, t1 + FREEZE_SECS);

        // Lifted early by the admin: the pool reopens and the open period starts at the lift.
        w.warp(2 * 86_400);
        let fu = w.config().frozen_until;
        let i = w.lift_ix(&admin.pubkey(), fu);
        assert!(w.send("lift_freeze", vec![i], &[&admin]), "lift_freeze: {}", w.last_err);
        let t2 = w.now();
        assert_eq!(w.config().frozen_until, t2);
        assert!(!w.frozen());
        assert!(w.config().paused, "the lift unpaused the pool");
        for _ in 0..100 { match w.rng.below(3) { 0 => w.claim(), 1 => w.withdraw(false), _ => w.finish_withdraw() } }
        let i = freeze(&w, &g2.pubkey());
        w.fails_with("a freeze right after the lift", vec![i], &[&g2], E::FreezeTooSoon);
        w.warp(FREEZE_OPEN_SECS - 1);
        let i = freeze(&w, &g2.pubkey());
        w.fails_with("a freeze a second before the open time after the lift", vec![i], &[&g2], E::FreezeTooSoon);
        w.warp(1);
        let i = freeze(&w, &g2.pubkey());
        assert!(w.send("guardian_freeze", vec![i], &[&g2]), "a freeze after the open time: {}", w.last_err);
        w.check(2);

        // From any state, everything drains back to its owners.
        names.extend(w.frozen_refused.iter().cloned());
        let dust = w.drain();
        w.check(3);
        eprintln!("  freeze cases, seed {seed}: every case held; {} actions refused by the freeze; drained ({dust} base units of rounding)", refused(&w));
    }
    for what in ["withdraw", "claim", "claim_many", "fulfill_pull", "request_pull", "deposit"] {
        assert!(reached.get(what).is_some_and(|n| *n > 0), "{what} never reached the program while frozen, in any seed");
    }
    eprintln!("  each kind reached the program while frozen and was refused: {reached:?}");
    eprintln!("  instructions refused with Frozen ({}): {}", names.len(), names.iter().cloned().collect::<Vec<_>>().join(", "));
    // Every non-governance instruction must have been refused by the program with Frozen.
    let every = ["AddPage", "Claim", "ClaimMany", "ClaimOwed", "Deposit", "DepositPnft", "EvictBlocked", "FinishWithdraw", "FulfillBeacon", "FulfillFallback", "FulfillPull",
        "ReclaimRent", "RefillKeeper", "RefundPull", "Relist", "ReloadParked", "RequestPull", "SetValue", "Settle", "StrandLeaving", "StrandParked", "SweepFees",
        "TakeRentSurplus", "Withdraw", "OpenRepriceWindow", "EndRepriceWindow"];
    let missing: Vec<_> = every.iter().filter(|n| !names.contains(**n)).collect();
    assert!(missing.is_empty(), "never refused with Frozen: {missing:?}");
}

