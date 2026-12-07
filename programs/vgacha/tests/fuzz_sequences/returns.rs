//! What depositors earn and what players pay, measured over long runs.

use super::*;

/// What depositors earn and what players pay, measured on the program: a pool
/// in use (collectibles valued once, on entry; pulls of 1 to 4 drawn by proof or
/// fallback; settlements, relists, claims, refunds), every draw recorded.
///
/// The pool's promise: a pull costs the pool's price plus the premium and the fee
/// (8% and 2% here), and is worth the pool's price on average, because a
/// collectible is drawn with odds inverse to its price; everything but the fee
/// goes to the collectibles in the draw, equally. So:
///   - players get back, in collectibles, 1 / 1.10 of what they are charged;
///   - depositors earn 1.08 for every 1 of their collectibles' value drawn,
///     whatever the price (counting what collectibles still in the draw at the
///     end have earned so far, so a finite run is not biased);
///   - everyone together loses exactly the fee;
///   - a user who pulls and relists what they draw loses about the fee's share.
///
/// The users' net results, added up, must match what the rules predict from
/// each user's own pulls and drawn collectibles.
///
/// The checks use the draw-by-draw identity (each draw is worth the pool's
/// price at that draw on average), so they hold in a run of any length.
/// YIELD_STEPS sets the length of each run.
///
/// Two pools: prices fixed from entry, and prices moving while collectibles are
/// in the pool (repriced up to 30% down or 40% up a day). With moving prices the
/// same holds, counting each collectible at its price when drawn.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn depositors_and_players_get_what_the_pool_says() {
    let fix = fixtures();
    measure_returns(&fix, 1..=4, false);
    measure_returns(&fix, 5..=8, true);
}

/// One pool per seed in `seeds`, prices fixed or `moving`, measured and checked together.
fn measure_returns(fix: &Path, seeds: std::ops::RangeInclusive<u64>, moving: bool) {
    const SEED: u64 = 0x2545_f491_4f6c_dd1d;
    eprintln!("  {}:", if moving { "prices moving while in the pool" } else { "prices fixed from entry" });
    let steps: usize = env_or("YIELD_STEPS", 12_000);
    let (mut premium, mut fee) = (0f64, 0f64);
    // Per draw: pool price (charged without premium and fee), value drawn, charged.
    let mut draws: Vec<(f64, f64, f64)> = Vec::new();
    // By price band: (earnings, value drawn).
    let bands = [("$50-$200", 0u64, 200 * USD), ("$200-$2,000", 200 * USD, 2_000 * USD), ("$2,000-$20,000", 2_000 * USD, u64::MAX)];
    let mut by_band = [(0f64, 0f64); 3];
    let band = |v: u64| bands.iter().position(|b| v >= b.1 && v < b.2).unwrap();
    // Per user: (charged, value received, earnings, own value drawn).
    let mut users: Vec<(f64, f64, f64, f64)> = Vec::new();
    let mut fees_total = 0f64;
    for seed in seeds {
        let mut w = setup(fix, SEED.wrapping_mul(seed) | 1);
        w.yields = Some(YieldLog { moving, ..Default::default() });
        let cfg = w.config();
        (premium, fee) = (cfg.premium_bps as f64 / BPS as f64, cfg.protocol_fee_bps as f64 / BPS as f64);
        for step in 0..steps {
            match w.rng.below(20) {
                0..=3 => w.deposit(),
                4..=6 => w.set_value(),
                7..=9 => w.request_pull(),
                10..=12 => { w.warp(1); w.fulfill_pull(); }
                13..=15 => for _ in 0..4 { w.settle() },
                16 => w.relist(),
                17 => if w.rng.chance(50) { w.claim() } else { w.refund_pull() },
                18 => w.reload_parked(),
                _ => { w.warp(30); w.fulfill_fallback(); }
            }
            if step % 2_000 == 0 { w.check(step); }
        }
        w.check(steps);
        let y = w.yields.take().unwrap();
        let mut per: BTreeMap<Pubkey, (f64, f64, f64, f64)> = BTreeMap::new();
        for d in &y.draws {
            let h = d.charged as f64 / (1.0 + premium + fee);
            draws.push((h, d.value as f64, d.charged as f64));
            fees_total += d.charged as f64 * fee / (1.0 + premium + fee);
            by_band[band(d.value)].1 += d.value as f64;
            per.entry(d.player).or_default().0 += d.charged as f64;
            per.entry(d.player).or_default().1 += d.value as f64;
            per.entry(d.depositor).or_default().3 += d.value as f64;
        }
        for (dep, v, e) in y.settled.iter().chain(&y.claimed) {
            by_band[band(*v)].0 += *e as f64;
            per.entry(*dep).or_default().2 += *e as f64;
        }
        // Drawn and not yet settled: earnings fixed at the draw.
        let now = w.config();
        let settled_n = y.settled.len();
        let mut unsettled = 0;
        let mut awaiting: BTreeSet<Pubkey> = BTreeSet::new();
        for id in w.open_requests.clone() {
            let Some(r) = w.request(id) else { continue };
            if r.status != REQ_DRAWN { continue; }
            for i in 0..r.count as usize {
                if r.draws[i].settled { continue; }
                awaiting.insert(r.draws[i].asset);
                let p = w.position(&r.draws[i].asset).unwrap();
                let e = earned(r.draw_acc[i], r.draw_premium_acc[i], &p) as f64;
                by_band[band(p.value)].0 += e;
                per.entry(p.depositor).or_default().2 += e;
                unsettled += 1;
            }
        }
        // Still in the draw: what they have earned so far (a drawn collectible
        // keeps its status until settled, so those are left out here).
        let assets: Vec<Pubkey> = w.collectibles.iter().map(|c| c.asset).collect();
        for asset in assets {
            if awaiting.contains(&asset) { continue; }
            let Some(p) = w.position(&asset) else { continue };
            if !in_draw(&p) { continue; }
            let e = earned(now.acc_per_position, now.acc_per_premium_weight, &p) as f64;
            by_band[band(p.value)].0 += e;
            per.entry(p.depositor).or_default().2 += e;
        }
        eprintln!("  seed {seed}: {} draws, {settled_n} settled, {unsettled} drawn awaiting settlement", y.draws.len());
        users.extend(per.into_values());
    }
    let n = draws.len() as f64;
    let (sum_h, sum_v, sum_c) = draws.iter().fold((0.0, 0.0, 0.0), |a, d| (a.0 + d.0, a.1 + d.1, a.2 + d.2));
    // Each draw's value less the pool's price at that draw has mean zero, and its
    // spread gives the standard error of the ratios below.
    let spread = draws.iter().map(|d| (d.1 - d.0).powi(2)).sum::<f64>().sqrt();
    let (got, want) = (sum_v / sum_c, 1.0 / (1.0 + premium + fee));
    let se = spread / sum_c;
    eprintln!("  players: {n} draws, charged ${:.0}, received ${:.0} in collectibles: {:.4} per $1 (expected {want:.4}, standard error {se:.4})", sum_c / USD as f64, sum_v / USD as f64, got);
    assert!(n >= 1_000.0, "too few draws to measure: {n}");
    assert!((got - want).abs() <= 4.0 * se, "players received {got:.4} per $1 charged, not {want:.4}");
    assert!((sum_v / sum_h - 1.0).abs() <= 4.0 * spread / sum_h, "a draw was not worth the pool's price on average");
    let (earned, drawn) = by_band.iter().fold((0.0, 0.0), |a, b| (a.0 + b.0, a.1 + b.1));
    let dep = earned / drawn;
    let dep_se = spread * (1.0 + premium) / drawn;
    eprintln!("  depositors: earned ${:.0} for ${:.0} of their collectibles drawn: {dep:.4} per $1 (expected {:.2}, standard error {dep_se:.4})", earned / USD as f64, drawn / USD as f64, 1.0 + premium);
    // By band only with fixed prices, because a moving collectible changes band.
    for (i, b) in bands.iter().enumerate().filter(|_| !moving) {
        if by_band[i].1 > 0.0 { eprintln!("    {:>15}: {:.4} per $1 drawn", b.0, by_band[i].0 / by_band[i].1); }
    }
    assert!((dep - (1.0 + premium)).abs() <= 4.0 * dep_se + 0.002, "depositors earned {dep:.4} per $1 drawn, not {:.2}", 1.0 + premium);
    // Everyone together: lost exactly the fee (and rounding).
    let net: f64 = users.iter().map(|u| -u.0 + u.1 + u.2 - u.3).sum();
    eprintln!("  everyone together: net ${:.2}, the fee ${:.2}", net / USD as f64, -fees_total / USD as f64);
    assert!((net + fees_total).abs() <= 0.000_01 * sum_c + 1_000.0, "users together lost {:.2}, not the fee {:.2}", -net, fees_total);
    // Each user (each pulls, relists or keeps what it draws, deposits, claims):
    // its net beside what the pool's rules predict from its own activity. A
    // pull returns 1 / (1 + premium + fee) of its charge in collectibles; a
    // collectible drawn from the user earned (1 + premium) times its price, so
    // the user is ahead by the premium on it. Collectibles still in the draw count
    // at their price plus what they have earned so far.
    let mut list: Vec<&(f64, f64, f64, f64)> = users.iter().filter(|u| u.0 > 0.0).collect();
    list.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap());
    eprintln!("  users (net = received + earned - charged - own collectibles drawn; predicted = -{:.1}% of charged + {:.0}% of own drawn):",
        (premium + fee) / (1.0 + premium + fee) * 100.0, premium * 100.0);
    for u in list.iter().take(10) {
        let net = -u.0 + u.1 + u.2 - u.3;
        let predicted = -u.0 * (premium + fee) / (1.0 + premium + fee) + premium * u.3;
        eprintln!("    charged ${:>6.0}, received ${:>6.0}, earned ${:>6.0}, own drawn ${:>6.0}: net {:>+7.1}% of charged (predicted {:>+6.1}%)",
            u.0 / USD as f64, u.1 / USD as f64, u.2 / USD as f64, u.3 / USD as f64, net / u.0 * 100.0, predicted / u.0 * 100.0);
    }
    // One user's luck over a few dozen pulls is wide; across users it averages out.
    let net_of = |u: &(f64, f64, f64, f64)| -u.0 + u.1 + u.2 - u.3;
    let predicted_of = |u: &(f64, f64, f64, f64)| -u.0 * (premium + fee) / (1.0 + premium + fee) + premium * u.3;
    let (net_pulled, pred_pulled, charged_all) = list.iter().fold((0.0, 0.0, 0.0), |a, u| (a.0 + net_of(u), a.1 + predicted_of(u), a.2 + u.0));
    eprintln!("  all {} users who pulled: net {:+.2}% of charged, predicted {:+.2}%", list.len(), net_pulled / charged_all * 100.0, pred_pulled / charged_all * 100.0);
    // Over every user, pullers and depositors alike, the net less the prediction is
    // the players' luck (value received less the pool's price) plus the
    // depositors' (earnings less 1 + premium times their value drawn), each held
    // above to four standard errors, the second with its 0.2% allowance.
    let (net_all, pred_all) = users.iter().fold((0.0, 0.0), |a, u| (a.0 + net_of(u), a.1 + predicted_of(u)));
    let bound = 4.0 * spread * (2.0 + premium) + 0.002 * sum_v + 1_000.0;
    eprintln!("  all {} users: net ${:.2}, predicted ${:.2}, apart by ${:.2} (bound ${:.2})", users.len(), net_all / USD as f64, pred_all / USD as f64,
        (net_all - pred_all).abs() / USD as f64, bound / USD as f64);
    assert!((net_all - pred_all).abs() <= bound, "the users' net results add up to {net_all:.0}, not the {pred_all:.0} their own activity predicts");
}

