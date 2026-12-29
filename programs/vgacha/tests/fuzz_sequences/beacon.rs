//! Pulls drawn by drand's beacon, on the compiled program: one draw per pull
//! whoever sends it and whenever, each deadline to the second, the pulls a
//! cluster restart sends to the fallback, a long queue left by the bot, and the
//! network's own signatures on the binary untouched.

use super::*;

/// How long after its timeout only the beacon draws a pull.
const GRACE: i64 = vgacha::BEACON_GRACE_SECS;

impl World {
    /// Sets the chain's clock to `time` and its slot to `slot`.
    fn at(&mut self, slot: u64, time: i64) {
        let mut c = self.svm.get_sysvar::<Clock>();
        (c.slot, c.unix_timestamp) = (slot, time);
        self.svm.set_sysvar(&c);
        self.svm.set_sysvar(&slot_hashes_at(slot));
    }

    /// The oldest pull's id, account and the signature that draws it.
    fn waiting(&self) -> (u64, PullRequest, [u8; 64]) {
        let id = self.config().next_fulfill_id;
        let req = self.request(id).expect("no pull waiting");
        let signature = self.beacon_signature_of(&req);
        (id, req, signature)
    }

    /// What pull `id` drew.
    fn drawn(&self, id: u64) -> Vec<Pubkey> {
        let req = self.request(id).unwrap();
        assert_eq!(req.status, REQ_DRAWN);
        req.draws[..req.count as usize].iter().map(|d| d.asset).collect()
    }
}

/// The draw a pull gets from its beacon round is the same from any sender at
/// any time, minutes or months after it was paid. The fallback's, as its windows
/// pass, is not: the reason it opens only once the beacon had its hour.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn a_pull_has_one_draw_by_the_beacon_whoever_sends_it_and_whenever() {
    const SEED: u64 = 0x1f83_d9ab_fb41_bd6b;
    let fix = fixtures();
    let mut redrawn = 0;
    for s in 1..=4u64 {
        let mut w = setup(&fix, SEED.wrapping_mul(s) | 1);
        assert!(w.with_a_pull_waiting().is_some(), "no pull waiting");
        let (id, req, signature) = w.waiting();
        let timeout = w.config().fulfill_timeout_secs;
        let base = w.svm.clone();
        let senders = [w.attacker.insecure_clone(), w.actors[0].insecure_clone(), w.admin.insecure_clone()];
        let (mut by_beacon, mut by_fallback) = (BTreeSet::new(), BTreeSet::new());
        for (k, late) in [2, 60, GRACE - 1, GRACE, 86_400, 200 * 86_400].into_iter().enumerate() {
            for windows in [0u64, 1, 7] {
                w.svm = base.clone();
                w.at(req.fallback_slot + 2 + windows * req.fallback_window, req.requested_at + timeout + late);
                let sender = &senders[(k + windows as usize) % senders.len()];
                let i = w.fulfill_beacon_ix(&sender.pubkey(), id, signature);
                assert!(w.send("fulfill_beacon", vec![i], &[sender]), "{late} s late: {}", w.last_err);
                by_beacon.insert(w.drawn(id));
                if late >= GRACE {
                    w.svm = base.clone();
                    w.at(req.fallback_slot + 2 + windows * req.fallback_window, req.requested_at + timeout + late);
                    let i = w.fulfill_fallback_ix(&sender.pubkey(), id);
                    assert!(w.send("fulfill_fallback", vec![i], &[sender]), "{late} s late: {}", w.last_err);
                    by_fallback.insert(w.drawn(id));
                }
            }
        }
        assert_eq!(by_beacon.len(), 1, "the beacon drew pull {id} in more than one way");
        redrawn += (by_fallback.len() > 1) as u32;
        eprintln!("  seed {s}: one draw by the beacon at 18 moments, {} by the fallback over 3 windows", by_fallback.len());
    }
    assert!(redrawn > 0, "the fallback's windows never changed a draw, so this shows nothing");
}

/// Every deadline of a pull not proven, to the second and the slot: the proof
/// until its beacon round is due by the clock, or its slots are over, the beacon
/// from that very moment, the fallback an hour after the timeout. Whatever is not the round's
/// one signature is refused at any time.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn a_late_pulls_deadlines_hold_to_the_second() {
    const SEED: u64 = 0x5be0_cd19_137e_2179;
    let fix = fixtures();
    let mut w = setup(&fix, SEED);
    assert!(w.with_a_pull_waiting().is_some(), "no pull waiting");
    let (id, req, signature) = w.waiting();
    let round = beacon_round(req.requested_at, w.config().fulfill_timeout_secs);
    let (timed_out, ends) = (req.requested_at + w.config().fulfill_timeout_secs, round_due(round));
    assert!(ends >= timed_out && ends < timed_out + 3 && round_due(round - 1) < timed_out);
    let sender = w.attacker.insecure_clone();
    let me = sender.pubkey();
    let base = w.svm.clone();
    let (proof, beacon, fallback) = (w.fulfill_ix(&me, id, w.proof_of(id), true), w.fulfill_beacon_ix(&me, id, signature), w.fulfill_fallback_ix(&me, id));
    let open = |w: &mut World, slot: u64, time: i64| {
        let mut tried = |i: &Instruction, refusal: E| {
            w.svm = base.clone();
            w.at(slot, time);
            let ok = w.send("deadline", vec![i.clone()], &[&sender]);
            assert!(ok || w.last_err.contains(&code(refusal)), "slot {slot}, time {time}: {}", w.last_err);
            ok
        };
        (tried(&proof, E::ProofTooLate), tried(&beacon, E::FallbackNotReady), tried(&fallback, E::FallbackNotReady))
    };
    let (first, last) = (req.requested_slot + 1, req.fallback_slot - 1);
    // Until its round is due, to the last second and the last slot: the proof alone.
    for (slot, time) in [(first, req.requested_at), (first, ends - 1), (last, ends - 1)] {
        assert_eq!(open(&mut w, slot, time), (true, false, false), "slot {slot}, time {time}");
    }
    // From then on by the clock, by slots or by both: the beacon alone, until an hour after the timeout.
    for (slot, time) in [(first, ends), (last, ends), (last + 1, ends - 1), (last + 2, ends), (last + 2, timed_out + GRACE - 1)] {
        assert_eq!(open(&mut w, slot, time), (false, true, false), "slot {slot}, time {time}");
    }
    // Then the fallback too, once the chain holds a hash from its slot on (one slot in nine has none).
    assert_eq!(open(&mut w, last + 1, timed_out + GRACE), (false, true, false));
    assert_eq!(open(&mut w, last + 3, timed_out + GRACE), (false, true, true));

    // Not the round's signature: another round's, the point negated, a coordinate past the prime, no point at all.
    let mut unsigned = signature;
    unsigned[63] ^= 1;
    for (what, bad) in [("the round before", beacon_signature(round - 1)), ("the round after", beacon_signature(round + 1)), ("a tampered one", unsigned), ("zeros", [0; 64]), ("ones", [0xff; 64])] {
        w.svm = base.clone();
        w.at(last + 2, ends + GRACE);
        let i = w.fulfill_beacon_ix(&me, id, bad);
        eprintln!("  refused: {what}");
        w.fails_with("attack: a beacon signature that is not the round's", vec![i], &[&sender], E::BadBeacon);
    }
    // Nor out of order, nor twice.
    w.svm = base.clone();
    if w.config().next_request_id == id + 1 { assert!(w.with_a_pull_waiting().is_some()); w.request_pull(); }
    w.warp(ends - w.now() + 60);
    if let Some(next) = w.request(id + 1) {
        let i = w.fulfill_beacon_ix(&me, id + 1, w.beacon_signature_of(&next));
        w.fails_with("attack: a later pull drawn first by the beacon", vec![i], &[&sender], E::OutOfOrder);
    }
    assert!(w.send("fulfill_beacon", vec![beacon.clone()], &[&sender]), "{}", w.last_err);
    w.svm.expire_blockhash();
    w.fails_with("attack: a pull drawn twice by the beacon", vec![beacon.clone()], &[&sender], E::OutOfOrder);
}

/// After a halt the chain's clock lags the world's, so a pull paid soon after a
/// restart could have its round already out. The beacon refuses those, and the
/// fallback, whose hash nobody knows yet, draws them with no hour to wait. So it
/// goes too for a pull that was waiting when the cluster restarted.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn a_pull_paid_soon_after_a_restart_skips_the_beacon() {
    const SEED: u64 = 0x510e_527f_ade6_82d1;
    let fix = fixtures();
    let mut w = setup(&fix, SEED);
    assert!(w.with_a_pull_waiting().is_some(), "no pull waiting");
    let (id, req, signature) = w.waiting();
    let ends = req.requested_at + w.config().fulfill_timeout_secs;
    let sender = w.attacker.insecure_clone();
    let (beacon, fallback) = (w.fulfill_beacon_ix(&sender.pubkey(), id, signature), w.fulfill_fallback_ix(&sender.pubkey(), id));
    // The pull's slot is moved, not the restart's, so both sides of the day of slots can be reached.
    let key = w.pull_key(id);
    let paid_at = 1_000_000u64;
    let mut account = w.svm.get_account(&key).unwrap();
    let mut data = req.clone();
    (data.requested_slot, data.fallback_slot) = (paid_at, paid_at + 120);
    let mut bytes = Vec::new();
    anchor_lang::AccountSerialize::try_serialize(&data, &mut bytes).unwrap();
    account.data[..bytes.len()].copy_from_slice(&bytes);
    w.svm.set_account(key, account).unwrap();
    w.at(paid_at + 200, ends + 60);
    let base = w.svm.clone();
    let settle = vgacha::RESTART_SETTLE_SLOTS;
    for (restart, by_beacon) in [(0, true), (1, true), (paid_at - settle, true), (paid_at - settle + 1, false), (paid_at - 1, false), (paid_at, false), (paid_at + 1, false), (paid_at + 150, false)] {
        for (i, ok, refusal) in [(&beacon, by_beacon, E::BeaconUnsettled), (&fallback, !by_beacon, E::FallbackNotReady)] {
            w.svm = base.clone();
            w.svm.set_sysvar(&LastRestartSlot { last_restart_slot: restart });
            let went = w.send("after a restart", vec![i.clone()], &[&sender]);
            assert_eq!(went, ok, "restart at {restart}, pull paid at {paid_at}: {}", w.last_err);
            assert!(went || w.last_err.contains(&code(refusal)), "restart at {restart}: {}", w.last_err);
        }
    }
}

/// A freeze longer than the beacon's hour keeps that hour: when it ends, by itself
/// or lifted, the beacon alone draws the pulls that waited through it. Were the
/// fallback open too, the first sender would pick between two draws.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn a_freezes_end_opens_the_beacon_alone() {
    const SEED: u64 = 0x1f83_d9ab_fb41_bd6c;
    let fix = fixtures();
    for lifted in [false, true] {
        let mut w = setup(&fix, SEED);
        assert!(w.with_a_pull_waiting().is_some(), "no pull waiting");
        let (id, _, signature) = w.waiting();
        let (admin, guardian) = (w.admin.insecure_clone(), w.actors[1].insecure_clone());
        let i = w.admin_ix(&admin.pubkey(), args::SetGuardian { guardian: guardian.pubkey() });
        assert!(w.send("set_guardian", vec![i], &[&admin]), "{}", w.last_err);
        let i = w.guardian_ix(&guardian.pubkey(), args::GuardianFreeze {});
        assert!(w.send("guardian_freeze", vec![i], &[&guardian]), "{}", w.last_err);
        let sender = w.attacker.insecure_clone();
        let (beacon, fallback) = (w.fulfill_beacon_ix(&sender.pubkey(), id, signature), w.fulfill_fallback_ix(&sender.pubkey(), id));
        w.warp(2 * GRACE);
        w.fails_with("the beacon during a freeze", vec![beacon.clone()], &[&sender], E::Frozen);
        if lifted {
            let i = w.lift_ix(&admin.pubkey(), w.config().frozen_until);
            assert!(w.send("lift_freeze", vec![i], &[&admin]), "{}", w.last_err);
        } else {
            w.warp(w.config().frozen_until - w.now());
        }
        let ended = w.config().frozen_until;
        assert!(w.now() >= ended && w.now() < ended + 60);
        let base = w.svm.clone();
        w.warp(ended + GRACE - 1 - w.now());
        w.fails_with("the fallback within an hour of a freeze's end", vec![fallback.clone()], &[&sender], E::FallbackNotReady);
        w.warp(9);
        assert!(w.send("fulfill_fallback", vec![fallback], &[&sender]), "{}", w.last_err);
        w.svm = base;
        assert!(w.send("fulfill_beacon", vec![beacon], &[&sender]), "{}", w.last_err);
    }
}

/// One proof missed does not cost the pulls behind it theirs. Its round is due as
/// its proof's time ends, with nothing in between, so whoever paid seconds later
/// is still proven once it is drawn.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn a_missed_proof_does_not_spread_down_the_queue() {
    const SEED: u64 = 0x5be0_cd19_137e_217a;
    let fix = fixtures();
    for (timeout, gap) in [(60, 3), (60, 20), (vgacha::MAX_FULFILL_TIMEOUT_SECS, 3), (vgacha::MAX_FULFILL_TIMEOUT_SECS, 10)] {
        let mut w = setup(&fix, SEED);
        // Mainnet's fastest: 200 ms slots, none skipped.
        w.slots_per_10s = 50;
        w.pool_of(45, 100 * USD);
        let admin = w.admin.insecure_clone();
        let i = w.set_params_ix(Params { fulfill_timeout_secs: timeout, ..w.params() });
        assert!(w.send("set_params", vec![i], &[&admin]), "{}", w.last_err);
        let sender = w.attacker.insecure_clone();
        let (first, players) = (w.config().next_request_id, w.actors.len());
        let (mut proven, mut by_beacon, mut last_paid, mut paid) = (0, 0, w.now() - gap, 0u64);
        // The bot misses the first pull's proof alone, and draws whatever it can every second.
        while w.config().next_fulfill_id < first + 30 {
            if paid < 30 && w.now() - last_paid >= gap {
                // A slot with a pull in it always has a hash (slot_hashes_at skips one in nine).
                while !slot_hashes_at(w.svm.get_sysvar::<Clock>().slot + 1).iter().any(|(s, _)| *s == w.svm.get_sysvar::<Clock>().slot) { w.warp(1); }
                let player = w.actors[paid as usize % players].insecure_clone();
                assert!(w.pull(&player, 1), "pull {paid}: {}", w.last_err);
                (last_paid, paid) = (w.now(), paid + 1);
            }
            w.warp(1);
            while w.config().next_fulfill_id < w.config().next_request_id {
                let req = w.request(w.config().next_fulfill_id).unwrap();
                let can = w.drawable(&req);
                if can.beacon {
                    let i = w.fulfill_beacon_ix(&sender.pubkey(), req.id, w.beacon_signature_of(&req));
                    assert!(w.send("fulfill_beacon", vec![i], &[&sender]), "{}", w.last_err);
                    by_beacon += 1;
                } else if can.proof && req.id != first {
                    assert!(w.prove_next(), "{}", w.last_err);
                    proven += 1;
                } else {
                    break;
                }
            }
        }
        eprintln!("  timeout {timeout} s, a pull every {gap} s: {proven} proven, {by_beacon} by the beacon");
        assert_eq!((proven, by_beacon), (29, 1), "a missed proof spread to the pulls behind it");
    }
}

/// The bot is gone and the queue is as long as the pool allows, with pulls of
/// every size. Anyone draws it all by the beacon, several pulls a transaction,
/// each pull's draw the one its round gives, and the pool opens again.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn a_long_queue_is_drawn_by_the_beacon() {
    const SEED: u64 = 0x9b05_688c_2b3e_6c1f;
    let fix = fixtures();
    let mut largest = 0u64;
    for (k, size) in [1u8, 3, 10].into_iter().enumerate() {
        let mut w = setup(&fix, SEED.wrapping_mul(k as u64 + 1) | 1);
        for _ in 0..1_500 { match w.rng.below(10) { 0..=4 => w.deposit(), 5..=8 => w.set_value(), _ => w.reload_parked() } }
        let players: Vec<Keypair> = w.actors.iter().map(|k| k.insecure_clone()).collect();
        let mut queued = 0u64;
        for p in players.iter().cycle() {
            let cfg = w.config();
            if cfg.active_count - cfg.pending_collectibles < size as u32 { break; }
            assert!(w.pull(p, size), "pull {queued} of {size}: {}", w.last_err);
            queued += 1;
        }
        assert!(queued >= [30, 10, 3][k], "a queue of only {queued} pulls of {size}");
        w.warp(w.config().fulfill_timeout_secs + 4);
        let first = w.config().next_fulfill_id;
        let sender = w.attacker.insecure_clone();
        let (mut transactions, mut cu) = (0u64, 0u64);
        // As many pulls a transaction as its compute takes, by the last one's use.
        let mut per_tx = 1u64;
        while w.config().next_fulfill_id < w.config().next_request_id {
            let cfg = w.config();
            let ids = cfg.next_fulfill_id..cfg.next_request_id.min(cfg.next_fulfill_id + per_tx);
            let n = ids.end - ids.start;
            let draws: Vec<Instruction> = ids.map(|id| w.fulfill_beacon_ix(&sender.pubkey(), id, w.beacon_signature_of(&w.request(id).unwrap()))).collect();
            assert!(w.send("queue: fulfill_beacon", draws, &[&sender]), "{n} pulls of {size} at once: {}", w.last_err);
            let used = std::mem::take(w.cu.get_mut("queue: fulfill_beacon").unwrap());
            (transactions, cu) = (transactions + 1, cu + used);
            largest = largest.max(used / n);
            per_tx = (MAX_COMPUTE as u64 * 9 / 10 / (used / n)).clamp(1, 6);
        }
        assert_eq!(w.config().next_fulfill_id, first + queued);
        assert_eq!((w.config().pending_requests, w.config().pending_collectibles), (0, 0), "pulls left counted after the queue was drawn");
        eprintln!("  {queued} pulls of {size}: {transactions} transactions, {} CU a pull", cu / queued);
        w.check(1);
        w.drain();
        w.check(2);
    }
    // Whatever a pull asks for, four fit a transaction.
    assert!(largest * 4 <= MAX_COMPUTE as u64, "a beacon draw used {largest} CU");
}

/// The binary as it is deployed, on the network's own rounds: pulls paid so that
/// a real round draws them are drawn by its real signature, and refused the next one's.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn drands_own_rounds_draw_on_the_untouched_binary() {
    const SEED: u64 = 0xcbbb_9d5d_c105_9ed8;
    let fix = fixtures();
    let rounds: serde_json::Value = serde_json::from_str(include_str!("../fixtures/beacon_rounds.json")).unwrap();
    let rounds: Vec<(u64, [u8; 64])> = rounds.as_array().unwrap().iter()
        .map(|r| (r["round"].as_u64().unwrap(), hex::decode(r["signature"].as_str().unwrap()).unwrap().try_into().unwrap())).collect();
    REAL_BEACON.with(|r| r.set(true));
    for (k, pair) in rounds[rounds.len() - 6..].windows(2).enumerate() {
        let ((round, signature), (_, other)) = (pair[0], pair[1]);
        // The chain begins a minute short of the payment whose timeout ends when the round is due.
        STARTS_AT.with(|s| s.set(round_due(round) - 60 - 60));
        let mut w = setup(&fix, SEED.wrapping_mul(k as u64 + 1) | 1);
        for _ in 0..200 { if w.rng.chance(50) { w.deposit() } else { w.set_value() } }
        w.warp(60);
        let player = w.actors[0].insecure_clone();
        assert!(w.pull(&player, 2), "pull: {}", w.last_err);
        let (id, req, _) = w.waiting();
        assert_eq!(beacon_round(req.requested_at, w.config().fulfill_timeout_secs), round);
        w.warp(60);
        let sender = w.attacker.insecure_clone();
        let i = w.fulfill_beacon_ix(&sender.pubkey(), id, other);
        w.fails_with("attack: a real signature of another round", vec![i], &[&sender], E::BadBeacon);
        let expected = w.first_draw(&beacon_seed(&req.alpha, round, &signature), &w.config());
        let i = w.fulfill_beacon_ix(&sender.pubkey(), id, signature);
        assert!(w.send("fulfill_beacon", vec![i], &[&sender]), "round {round}: {}", w.last_err);
        assert_eq!(w.drawn(id)[0], expected);
        eprintln!("  round {round} drew pull {id}, {} CU", w.cu["fulfill_beacon"]);
    }
}
