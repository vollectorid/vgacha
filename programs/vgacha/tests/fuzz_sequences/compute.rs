//! What a draw and what a person signs cost in compute, measured across ages
//! and states, and the bot's largest transactions kept within the log limit.

use super::*;

/// A draw costs the same compute however many slots have passed since its
/// seed's slot, because the SlotHashes lookup takes the same steps wherever the entry
/// sits. So a client that sets the compute limit from a simulation gets the
/// exact cost when the transaction lands a few slots later, with no margin needed.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn a_draw_costs_the_same_however_old_its_seed() {
    const SEED: u64 = 0x2545_f491_4f6c_dd1d;
    let fix = fixtures();
    let mut checked = 0;
    for s in 0..6u64 {
        let mut w = setup(&fix, SEED.wrapping_mul(s + 1) | 1);
        // A pool in a random state, with a pull waiting to be drawn.
        for _ in 0..400 {
            match w.rng.below(10) { 0..=3 => w.deposit(), 4..=6 => w.set_value(), 7 => w.reload_parked(), _ => w.request_pull() }
        }
        for _ in 0..20 { if w.config().next_fulfill_id < w.config().next_request_id { break; } w.request_pull(); }
        let cfg = w.config();
        if cfg.next_fulfill_id >= cfg.next_request_id { continue; }
        let id = cfg.next_fulfill_id;
        let req = w.request(id).unwrap();
        let base = w.svm.clone();
        let attacker = w.attacker.insecure_clone();
        let fulfill = w.fulfill_ix(&attacker.pubkey(), id, w.proof_of(id), true);
        let expire = w.fulfill_fallback_ix(&attacker.pubkey(), id);
        let by_beacon = w.fulfill_beacon_ix(&attacker.pubkey(), id, w.beacon_signature_of(&req));
        // Compute used by an instruction at a given slot and time, from the same pool state.
        let mut cost = |ix: &Instruction, slot: u64, time: i64| -> Option<u64> {
            w.svm = base.clone();
            let mut c = w.svm.get_sysvar::<Clock>();
            c.slot = slot;
            c.unix_timestamp = time;
            w.svm.set_sysvar(&c);
            w.svm.set_sysvar(&slot_hashes_at(slot));
            w.svm.expire_blockhash();
            let tx = Transaction::new_signed_with_payer(&[compute_limit_ix(MAX_COMPUTE), ix.clone()], Some(&attacker.pubkey()), &[&attacker], w.svm.latest_blockhash());
            w.svm.send_transaction(tx).ok().map(|m| m.compute_units_consumed)
        };
        // Proof: from the slot after the pull's until its time to be proven ends.
        let first = req.fallback_slot;
        let proven: BTreeSet<u64> = (req.requested_slot + 1..first).step_by(7)
            .map(|slot| cost(&fulfill, slot, req.requested_at + 1).expect("a valid, timely proof was refused")).collect();
        // Fallback: across one window (one seed), with the seed ever further back.
        let late = req.requested_at + cfg.fulfill_timeout_secs + vgacha::BEACON_GRACE_SECS;
        let fallback: BTreeSet<u64> = (first + 2..first + 450).step_by(7)
            .map(|slot| cost(&expire, slot, late).expect("a pull an hour past its timeout could not be drawn by the fallback")).collect();
        // Beacon: at any slot past the timeout.
        let beacon: BTreeSet<u64> = (first..first + 2_000).step_by(97)
            .map(|slot| cost(&by_beacon, slot, late).expect("a pull past its timeout could not be drawn by its beacon round")).collect();
        eprintln!("  seed {s}: pull {id} of {} collectibles, proof {proven:?} CU, beacon {beacon:?} CU, fallback {fallback:?} CU", req.count);
        assert_eq!(proven.len(), 1, "a proven draw's compute changed with its seed's age: {proven:?}");
        assert_eq!(fallback.len(), 1, "a fallback draw's compute changed with its seed's age: {fallback:?}");
        assert_eq!(beacon.len(), 1, "a beacon draw's compute changed with its age: {beacon:?}");
        checked += 1;
    }
    assert!(checked >= 3, "too few pools had a pull to draw ({checked})");
}

/// What a user signs (a pull, a claim, a multi-collectible claim, a withdrawal)
/// costs exactly the same compute whatever others do between measurement and
/// landing: the same instruction on the same accounts, measured across a few
/// hundred states left by other users' pulls, draws, settlements, deposits,
/// valuations, reloads and withdrawals. So a limit measured just before
/// signing is exact, and nobody has to sign twice.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn what_a_person_signs_costs_the_same_whatever_others_do() {
    const SEED: u64 = 0x6a09_e667_f3bc_c909;
    let fix = fixtures();
    let mut checked = 0;
    for s in 0..env_or("SPREAD_SEEDS", 6u64) {
        let mut w = setup(&fix, SEED.wrapping_mul(s + 1) | 1);
        for _ in 0..400 { match w.rng.below(10) { 0..=4 => w.deposit(), 5..=8 => w.set_value(), _ => w.reload_parked() } }
        // Two live collectibles of one depositor (for claim_many), and a player.
        let live: Vec<(Pubkey, Position)> = w.positions().into_iter().filter(|(_, p)| p.status == LIVE).collect();
        let Some(((a1, p1), (a2, _))) = live.iter().find_map(|x| live.iter().find(|y| y.0 != x.0 && y.1.depositor == x.1.depositor).map(|y| (x.clone(), y.clone()))) else { continue };
        let Some(dep) = w.wallet(&p1.depositor).map(|k| k.insecure_clone()) else { continue };
        // A player no other action uses (so its nonce stays fixed), whose pull
        // counter is created by one initial pull.
        let player = w.attacker.insecure_clone();
        if w.config().pull_price().is_ok() { w.pull(&player, 1); }
        let mut costs: BTreeMap<&'static str, BTreeMap<u64, u32>> = BTreeMap::new();
        for _ in 0..env_or("SPREAD_STATES", 120) {
            // Other users: pulls drawn and settled, won collectibles relisted, deposits, valuations, reloads, withdrawals.
            for _ in 0..6 {
                // Three mixes, by seed: without relists, with them, and with
                // withdrawals waiting at every age of their run. Without relists the
                // pool reaches states where the claim's 128-bit addition carries
                // into the high half, which must not change the cost (helpers::add_u128).
                match w.rng.below([6, 7, 9][s as usize % 3]) {
                    0 => w.deposit(), 1 => w.set_value(), 2 => w.reload_parked(), 6 => { for _ in 0..4 { w.relist(); } w.reload_parked(); }
                    7 => { w.withdraw(false); for _ in 0..w.rng.below(20) { w.warp(1); } }
                    8 => w.finish_withdraw(),
                    _ => { w.request_pull(); for _ in 0..3 { w.warp(1); w.fulfill_pull(); } for _ in 0..6 { w.settle(); } w.reload_parked(); }
                }
            }
            let (Some(n1), Some(n2)) = (w.position(&a1), w.position(&a2)) else { break };
            if n1.status != LIVE || n2.status != LIVE { break; }
            let base = w.svm.clone();
            let cfg = w.config();
            let Ok(price) = cfg.pull_price() else { continue };
            // The player's current next nonce.
            let pull = w.pull_ix(&player.pubkey(), 1, price * 2, w.next_nonce(&player.pubkey()));
            let claim = w.claim_ix(&dep.pubkey(), a1);
            let many = w.claim_many_ix(&dep.pubkey(), [w.claim_pair(&a1, &n1), w.claim_pair(&a2, &n2)].concat());
            let withdraw = w.withdraw_ix(&dep.pubkey(), a1);
            // A wallet's first pull also creates its pull counter, a one-time cost
            // unaffected by others, so it is measured separately.
            let first = w.anchor::<PlayerState>(&w.player_state_key(&player.pubkey())).is_none();
            let pull_name = if first { "request_pull (first)" } else { "request_pull" };
            // Nothing earned to pay: claim and withdraw skip the transfer (pay_from_vault), a
            // cheaper path the signed limit covers anyway. Only states with something to pay are compared.
            let earnings = |p: &Position| earned(cfg.acc_per_position, cfg.acc_per_premium_weight, p);
            let (o1, o2) = (earnings(&n1), earnings(&n2));
            for (name, ix, who) in [(pull_name, &pull, &player), ("claim", &claim, &dep), ("claim_many", &many, &dep), ("withdraw", &withdraw, &dep)] {
                if (o1 == 0 && (name == "claim" || name == "withdraw")) || (o1 + o2 == 0 && name == "claim_many") { continue; }
                w.svm = base.clone();
                w.svm.expire_blockhash();
                let tx = Transaction::new_signed_with_payer(std::slice::from_ref(ix), Some(&who.pubkey()), &[who], w.svm.latest_blockhash());
                // Refusals (e.g. exits first, no free collectible) are not costs to compare.
                match w.svm.send_transaction(tx) {
                    Ok(m) => { *costs.entry(name).or_default().entry(m.compute_units_consumed).or_default() += 1; }
                    Err(f) => if std::env::var_os("SPREAD_WHY").is_some() { eprintln!("    {name} refused: {:?}", f.err) },
                }
            }
            w.svm = base;
        }
        for (name, seen) in &costs {
            let total: u32 = seen.values().sum();
            eprintln!("  seed {s}: {name:<13} {:?} over {total} states", seen.keys().collect::<Vec<_>>());
            assert_eq!(seen.len(), 1, "{name}'s compute changed with other people's actions: {seen:?}");
        }
        if ["claim", "claim_many", "withdraw"].iter().all(|n| costs.get(n).is_some_and(|m| m.values().sum::<u32>() >= 5))
            && costs.iter().filter(|(n, _)| n.starts_with("request_pull")).map(|(_, m)| m.values().sum::<u32>()).sum::<u32>() >= 5 { checked += 1; }
    }
    assert!(checked >= 2, "too few runs measured every instruction ({checked})");
}

/// The runtime cuts a transaction's logs past this many bytes ("Log truncated"),
/// and the indexer loses every event past the cut.
const LOG_LIMIT: usize = 10_000;
/// The operator bot's own bound: a batch whose simulated logs pass it is
/// shrunk before it is sent.
const BOT_LOG_BUDGET: usize = 9_000;
// The bot's log bound sits under the runtime's.
const _: () = assert!(BOT_LOG_BUDGET < LOG_LIMIT);
/// The most bytes a transaction may take on the wire (the runtime's packet size).
const MAX_TX_BYTES: usize = 1_232;

/// Bytes a transaction's logs count against the runtime's limit (each line's text).
fn log_bytes(logs: &[String]) -> usize { logs.iter().map(|l| l.len()).sum() }

/// The bot's largest transactions keep their logs whole: under the runtime's
/// 10,000 bytes, with no "Log truncated" (past it the indexer loses the events).
/// Draw batches are sized as the bot sizes them: the most pulls whose
/// simulated logs stay within its 9,000-byte bound (more would be cut).
/// Each is built as the bot builds it (compute-unit limit, loaded-data limit,
/// priority price and a tip, then the program's instructions) on a pool of 120
/// real Core collectibles on pages of 8:
///   - draws: up to the bot's default of 8 pulls per transaction,
///     each of MAX_PULLS (10) draws, each followed by its refund; as many as fit
///     the 1.4M compute limit, the most first;
///   - settlements: packed while the transaction fits 1,232
///     bytes with no lookup table; those that create the depositor's USDC
///     account, those that create its Owed account, then a mix;
///   - claim_many over MAX_CLAIM_BATCH (32) positions.
///
/// The measured bytes are printed for each.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn the_bots_largest_transactions_keep_their_logs_whole() {
    const SEED: u64 = 0x5a1e_70c5_0b06_0001;
    let fix = fixtures();
    let mut w = setup(&fix, SEED);
    let tip = Pubkey::new_unique();
    w.svm.airdrop(&tip, 1_000_000_000).unwrap();
    let pricer = w.pricer.insecure_clone();
    let bot = w.attacker.insecure_clone();
    // More real collectibles: 34 in one collector's wallet (claim_many), the rest
    // one per new wallet with no USDC account (each settlement makes one); half
    // of those wallets' USDC accounts are frozen by the issuer (each settlement
    // makes the depositor's Owed instead).
    let collector = w.new_wallet();
    let mut singles: Vec<Pubkey> = Vec::new();
    for (n, s) in w.spare_core(&fix).into_iter().enumerate() {
        let owner = if n < 34 { collector.pubkey() } else { let k = w.new_wallet().pubkey(); singles.push(k); k };
        w.take_spare(s, &owner);
    }
    assert!(singles.len() >= 20, "too few spare Core collectibles in the fixtures ({})", singles.len());
    w.admit_every_collection();
    for k in singles.iter().step_by(2) {
        let mut t = token_account(&w.svm, &w.usdc, k, 0);
        t.data[TOKEN_STATE] = TOKEN_FROZEN;
        w.svm.set_account(w.usdc_of[k], t).unwrap();
    }
    let assets = w.core_in_wallets();
    for a in &assets {
        w.deposit_held(*a);
        let i = w.value_ix(*a, 100 * USD, 0);
        assert!(w.send("set_value", vec![i], &[&pricer]), "set_value: {}", w.last_err);
    }
    eprintln!("log budget: {} collectibles in the draw over {} pages", w.config().active_count, w.pages().len());
    let mut measured: Vec<(String, usize, usize, bool)> = Vec::new();

    // claim_many over 32 positions, with earnings from one pull drawn and settled.
    assert!(w.pull(&w.actors[0].insecure_clone(), 1), "pull: {}", w.last_err);
    assert!(w.prove_next(), "draw: {}", w.last_err);
    w.settle();
    w.refund_pull();
    w.own_usdc_account(&collector);
    let mine: Vec<(Pubkey, Position)> = w.positions().into_iter()
        .filter(|(a, p)| p.status == LIVE && p.depositor == collector.pubkey() && w.in_slot(a, p))
        .take(vgacha::MAX_CLAIM_BATCH).collect();
    assert_eq!(mine.len(), vgacha::MAX_CLAIM_BATCH, "the collector has too few collectibles in the draw");
    let pairs = mine.iter().flat_map(|(a, p)| w.claim_pair(a, p)).collect();
    let c = w.config();
    let due: u64 = mine.iter().map(|(_, p)| earned(c.acc_per_position, c.acc_per_premium_weight, p)).sum();
    let before = w.balance(&w.usdc_of[&collector.pubkey()]);
    let i = w.claim_many_ix(&collector.pubkey(), pairs);
    let (ok, logs, cut) = w.send_as_bot("claim_many", &[i], &[&collector], tip);
    assert!(ok, "claim_many of 32: {}", w.last_err);
    assert_eq!(w.balance(&w.usdc_of[&collector.pubkey()]) - before, due, "claim_many paid other than the 32 positions' earnings");
    measured.push(("claim_many, 32 positions".into(), log_bytes(&logs), logs.len(), cut));

    // Eight pulls of ten, drawn together with their refunds, as many as fit.
    for r in 1..=8 {
        let player = w.actors[r].insecure_clone();
        assert!(w.pull(&player, vgacha::MAX_PULLS as u8), "pull of ten: {}", w.last_err);
    }
    w.warp(1);
    let first = w.config().next_fulfill_id;
    // First, each batch size on a copy of the chain: its compute and its logs in full.
    let batch = |w: &World, k: u64| {
        let mut ixs: Vec<Instruction> = (first..first + k).map(|id| w.fulfill_ix(&bot.pubkey(), id, w.proof_of(id), true)).collect();
        // Each refund reads what its own draw left owed: built now, sent after the draws.
        ixs.extend((first..first + k).map(|id| w.refund_ix(&bot.pubkey(), id, w.usdc_of[&w.request(id).unwrap().player])));
        ixs
    };
    let mut within_logs = 0;
    // The batch sizes the bot would send: through in simulation, logs within its bound.
    let mut bot_sends = [false; 9];
    for k in 1..=8u64 {
        let mut copy = w.svm.clone().with_log_bytes_limit(None);
        let tx = w.bot_tx(&batch(&w, k), &[&bot], tip);
        let (ok, cu, logs) = match copy.send_transaction(tx) { Ok(m) => (true, m.compute_units_consumed, m.logs), Err(f) => (false, f.meta.compute_units_consumed, f.meta.logs) };
        eprintln!("log budget: {k} pull(s) of ten with refunds: {}, {cu} compute units, {} log bytes", if ok { "goes through" } else { "refused" }, log_bytes(&logs));
        if ok && log_bytes(&logs) < LOG_LIMIT { within_logs = k; }
        bot_sends[k as usize] = ok && log_bytes(&logs) <= BOT_LOG_BUDGET;
    }
    eprintln!("log budget: the most pulls of ten (with refunds) one transaction draws within the log limit: {within_logs}");
    let mut drawn = 0u64;
    for k in (1..=8u64).rev() {
        // A batch past the bot's log bound is never sent. The bot shrinks it.
        if !bot_sends[k as usize] { continue; }
        let ixs = batch(&w, k);
        let (ok, logs, cut) = w.send_as_bot("fulfill_pull batch", &ixs, &[&bot], tip);
        if ok {
            for id in first..first + k { assert_eq!(w.request(id).map(|r| (r.status, r.count, r.refund)), Some((REQ_DRAWN, vgacha::MAX_PULLS as u8, 0)), "pull {id} not drawn ten times and refunded"); }
            measured.push((format!("{k} fulfill_pull of 10 draws, each with its refund_pull"), log_bytes(&logs), logs.len(), cut));
            drawn = k;
            break;
        }
        let tail = logs.iter().rev().take(8).rev().cloned().collect::<Vec<_>>().join("\n    ");
        let spent = logs.iter().any(|l| l.contains("exceeded CUs") || l.contains("exceeded maximum compute"));
        assert!(w.last_err.contains("ComputationalBudgetExceeded") || spent, "a batch of {k} draws refused other than for compute: {}\n  in full:\n    {tail}", w.last_err);
        eprintln!("log budget: {k} pulls of ten do not fit 1.4M compute units ({} log bytes when cut off)", log_bytes(&logs));
    }
    assert!(drawn > 0, "not even one pull of ten could be drawn with its refund");
    w.draw_all_pending();

    // Settlements packed as the keeper packs them: those creating a USDC account,
    // those creating an Owed account, then a mix.
    let mut todo: Vec<(u64, usize, Pubkey)> = Vec::new();
    for id in first..first + 8 {
        let req = w.request(id).unwrap();
        for i in 0..req.count as usize { todo.push((id, i, w.position(&req.draws[i].asset).unwrap().depositor)); }
    }
    let makes_usdc = |w: &World, d: &Pubkey| singles.contains(d) && !w.spoiled(d) && w.lamports(&w.usdc_of[d]) == 0;
    let makes_owed = |w: &World, d: &Pubkey| singles.contains(d) && w.spoiled(d) && w.svm.get_account(&w.owed_key(d)).is_none_or(|a| a.owner != w.program);
    for (k, kind) in ["settle, each creating the depositor's USDC account", "settle, each creating the depositor's Owed account", "settle, creating USDC and Owed accounts in turn"].into_iter().enumerate() {
        let mut pick: Vec<(u64, usize, Pubkey)> = match k {
            0 => todo.iter().copied().filter(|t| makes_usdc(&w, &t.2)).collect(),
            1 => todo.iter().copied().filter(|t| makes_owed(&w, &t.2)).collect(),
            _ => {
                let (u, o): (Vec<_>, Vec<_>) = todo.iter().copied().filter(|t| makes_usdc(&w, &t.2) || makes_owed(&w, &t.2)).partition(|t| makes_usdc(&w, &t.2));
                u.into_iter().zip(o).flat_map(|(a, b)| [a, b]).collect()
            }
        };
        let mut batch: Vec<Instruction> = Vec::new();
        let mut used = Vec::new();
        for t in pick.drain(..) {
            let i = w.settle_draw_ix(&bot.pubkey(), t.0, t.1);
            let mut next = batch.clone();
            next.push(i);
            if w.bot_tx_size(&next, &[&bot], tip) > MAX_TX_BYTES { break; }
            batch = next;
            used.push(t);
        }
        if batch.len() < 2 { eprintln!("log budget: too few settlements left for \"{kind}\" ({})", batch.len()); continue; }
        let (ok, logs, cut) = w.send_as_bot("settle batch", &batch, &[&bot], tip);
        assert!(ok, "{kind}: {}", w.last_err);
        measured.push((format!("{} {kind}", batch.len()), log_bytes(&logs), logs.len(), cut));
        todo.retain(|t| !used.contains(t));
    }
    w.check(1);

    eprintln!("log budget (the runtime cuts at {LOG_LIMIT} bytes; the bot shrinks a batch past {BOT_LOG_BUDGET}):");
    for (what, bytes, lines, cut) in &measured { eprintln!("  {bytes:>6} bytes, {lines:>4} lines{}: {what}", if *cut { ", CUT" } else { "" }); }
    for (what, bytes, _, cut) in &measured {
        assert!(!cut && *bytes < LOG_LIMIT, "{what}: {bytes} bytes of logs{}, past the runtime's {LOG_LIMIT}", if *cut { " (\"Log truncated\")" } else { "" });
    }
    w.drain();
    w.check(2);
}

