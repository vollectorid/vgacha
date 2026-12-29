//! Rent and USDC accounts. Who pays for the accounts a payout creates, the
//! rent fund's reserve and top-ups, a rent cut returned to the fund, and the
//! rent set aside by pulls and paid for growing accounts.

use super::*;

/// Rent-drain attack: a depositor withdraws a collectible, closes its USDC
/// account, and lets whoever completes the withdrawal (the keeper) pay for a
/// new one, then closes it to collect the rent, cycle after cycle. The program
/// creates that account itself and repays the caller from the position's
/// rent, so completing a withdrawal costs the caller only its transaction fee
/// and the depositor ends every cycle with less SOL, not more.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn closing_a_usdc_account_never_drains_whoever_completes_withdrawals() {
    const SEED: u64 = 0x6a09_e667_f3bc_c909;
    let fix = fixtures();
    let mut w = setup(&fix, SEED);
    let caller = w.attacker.insecure_clone();
    let pricer = w.pricer.insecure_clone();
    let asset = w.core_in_wallets()[0];
    let owner = w.wallet(&w.holder(&asset)).unwrap().insecure_clone();
    let sol = |w: &World, k: &Pubkey| w.lamports(k) as i128;
    let mut caller_lost = 0i128;
    for cycle in 0..6 {
        let owner_start = sol(&w, &owner.pubkey());
        if cycle > 0 { w.own_usdc_account(&owner); }
        w.deposit_core(asset, &owner);
        let i = w.value_ix(asset, 100 * USD, 0);
        assert!(w.send("set_value", vec![i], &[&pricer]), "set_value: {}", w.last_err);
        assert_eq!(w.position(&asset).unwrap().status, LIVE, "the collectible is not live");
        let i = w.withdraw_ix(&owner.pubkey(), asset);
        assert!(w.send("withdraw", vec![i], &[&owner]), "withdraw: {}", w.last_err);
        // The depositor empties and closes its USDC account (no earnings: no pulls).
        w.lose_usdc_account_of(&owner.pubkey());
        let ata = w.usdc_of[&owner.pubkey()];
        let before = sol(&w, &caller.pubkey());
        let finish = w.finish_withdraw_ix(&caller.pubkey(), asset, w.to_usdc(&owner.pubkey()));
        let mut fee = SIGNATURE_FEE as i128;
        if !w.send("finish_withdraw", vec![finish.clone()], &[&caller]) {
            // If the program refuses (a build without account creation, via FUZZ_PROGRAM), the caller creates the account first.
            fee += SIGNATURE_FEE as i128;
            w.usdc_account_for(&caller, &owner.pubkey());
            assert!(w.send("finish_withdraw", vec![finish], &[&caller]), "finish_withdraw: {}", w.last_err);
        }
        let lost = before - sol(&w, &caller.pubkey()) - fee;
        caller_lost += lost;
        assert_eq!(w.holder(&asset), owner.pubkey(), "the collectible did not come back");
        // The depositor closes the account it was given and collects its rent.
        let close = close_token_account_ix(&ata, &owner.pubkey(), &owner.pubkey());
        assert!(w.send("close its USDC account", vec![close], &[&owner]), "close: {}", w.last_err);
        let gained = sol(&w, &owner.pubkey()) - owner_start;
        eprintln!("  cycle {cycle}: the caller lost {lost} lamports past its fee, the depositor's SOL moved by {gained}");
        assert!(gained < 0, "the depositor ended a cycle with more SOL than it started ({gained})");
    }
    assert_eq!(caller_lost, 0, "completing withdrawals cost the caller {caller_lost} lamports past its fees");
}

impl World {
    /// `owner` closes its USDC account and sends every lamport it holds to `to`.
    fn empty_wallet(&mut self, owner: &Keypair, to: &Pubkey) {
        self.lose_usdc_account_of(&owner.pubkey());
        let left = self.lamports(&owner.pubkey());
        let i = sol_transfer(&owner.pubkey(), to, left - SIGNATURE_FEE);
        assert!(self.send("empty the wallet", vec![i], &[owner]), "empty the wallet: {}", self.last_err);
        assert_eq!(self.lamports(&owner.pubkey()), 0, "the wallet is not empty");
    }
}

/// A depositor with an empty wallet (0 lamports) and no USDC account:
/// completing its withdrawal creates that account from the position's rent and
/// repays the caller, and the remaining rent (below a wallet's rent-exempt
/// minimum) cannot be sent to an empty wallet. This must never make the
/// withdrawal impossible to complete.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn an_empty_depositor_wallet_never_blocks_its_withdrawal() {
    const SEED: u64 = 0x510e_527f_ade6_82d1;
    let fix = fixtures();
    let mut w = setup(&fix, SEED);
    let caller = w.attacker.insecure_clone();
    let pricer = w.pricer.insecure_clone();
    let asset = w.core_in_wallets()[0];
    let owner = w.wallet(&w.holder(&asset)).unwrap().insecure_clone();
    w.deposit_core(asset, &owner);
    let i = w.value_ix(asset, 100 * USD, 0);
    assert!(w.send("set_value", vec![i], &[&pricer]), "set_value: {}", w.last_err);
    let i = w.withdraw_ix(&owner.pubkey(), asset);
    assert!(w.send("withdraw", vec![i], &[&owner]), "withdraw: {}", w.last_err);
    w.empty_wallet(&owner, &caller.pubkey());
    let before = w.lamports(&caller.pubkey());
    let finish = w.finish_withdraw_ix(&caller.pubkey(), asset, w.to_usdc(&owner.pubkey()));
    assert!(w.send("finish_withdraw", vec![finish], &[&caller]), "the withdrawal of an empty wallet could not be completed: {}", w.last_err);
    assert_eq!(w.holder(&asset), owner.pubkey(), "the collectible did not come back");
    assert!(w.lamports(&caller.pubkey()) + SIGNATURE_FEE >= before, "completing it cost the caller more than its fee");
}

/// The same for a drawn collectible whose depositor has an empty wallet and no
/// USDC account: settlement must still succeed, or the pull's request could
/// never close (and, if the collectible was leaving, no new pull could join).
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn an_empty_depositor_wallet_never_blocks_a_settlement() {
    const SEED: u64 = 0x9b05_688c_2b3e_6c1f;
    let fix = fixtures();
    let mut tried = 0;
    for seed in 0..12u64 {
        let mut w = setup(&fix, SEED ^ seed);
        let Some(id) = w.with_a_pull_waiting() else { continue };
        assert!(w.prove_next(), "draw: {}", w.last_err);
        let req = w.request(id).unwrap();
        let caller = w.attacker.insecure_clone();
        // A drawn collectible whose depositor is neither the player nor the caller, and whose wallet the test controls.
        let Some(index) = (0..req.count as usize).find(|i| {
            let d = w.position(&req.draws[*i].asset).unwrap().depositor;
            d != req.player && d != caller.pubkey() && w.wallet(&d).is_some()
        }) else { continue };
        let asset = req.draws[index].asset;
        let depositor = w.position(&asset).unwrap().depositor;
        let owner = w.wallet(&depositor).unwrap().insecure_clone();
        w.empty_wallet(&owner, &caller.pubkey());
        let before = w.lamports(&caller.pubkey());
        let i = w.settle_ix(&caller.pubkey(), id, index, asset, w.to_usdc(&depositor));
        assert!(w.send("settle", vec![i], &[&caller]), "the settlement of an empty wallet's collectible could not go through: {}", w.last_err);
        assert!(w.request(id).is_none_or(|r| r.draws[index].settled), "the collectible was not settled");
        assert!(w.lamports(&caller.pubkey()) + SIGNATURE_FEE >= before, "settling it cost the caller more than its fee");
        tried += 1;
    }
    assert!(tried > 0, "no seed drew a collectible of a third depositor");
}

/// RESTING collectibles come back into the draw whatever the rent fund gave
/// away while they rested. Many collectibles rest, eight at a time, each group
/// valued at $60 while the entry minimum is $50 and resting once it is raised to
/// $122 (its resting line $61); each next group enters the slots the last freed, so
/// the pool keeps one page. The keeper then takes the rent fund's surplus down to
/// its reserve (take_rent_surplus, as often as it goes). The resting ones are
/// valued back at the resting line (which parks them), and reloaded with no
/// pull pending, each into a page with room, opened by add_page when needed.
/// Every one must re-enter, without a rent error.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn resting_collectibles_come_back_whatever_the_rent_fund_gave_away() {
    const SEED: u64 = 0x2e57_1a6b_0c0e_0001;
    let fix = fixtures();
    let mut w = setup(&fix, SEED);
    let pricer = w.pricer.insecure_clone();
    let admin = w.admin.insecure_clone();
    let stranger = w.attacker.insecure_clone();
    let keeper = w.keeper.insecure_clone();
    let (low, high, value) = (50 * USD, 122 * USD, 60 * USD);
    let set_entry = |w: &mut World, v: u64| {
        let i = w.set_params_ix(Params { min_entry_value: v, ..w.params() });
        assert!(w.send("set_params", vec![i], &[&admin]), "set_params: {}", w.last_err);
    };
    let assets = w.core_in_wallets();
    assert!(assets.len() >= 32, "too few Core collectibles in wallets ({})", assets.len());
    for group in assets.chunks(8) {
        set_entry(&mut w, low);
        for a in group {
            w.deposit_held(*a);
            let i = w.value_ix(*a, value, 0);
            assert!(w.send("set_value", vec![i], &[&pricer]), "a first value: {}", w.last_err);
            assert_eq!(w.position(a).unwrap().status, LIVE, "not in the draw");
        }
        set_entry(&mut w, high);
        for a in group {
            let i = w.rest_ix(&stranger.pubkey(), *a, w.to_usdc(&w.position(a).unwrap().depositor));
            assert!(w.send("rest", vec![i], &[&stranger]), "rest: {}", w.last_err);
            assert_eq!(w.position(a).unwrap().status, RESTING, "not RESTING");
        }
    }
    w.check(1);
    let cfg = w.config();
    let rent = w.svm.get_sysvar::<Rent>();
    let (page_rent, empty_rent) = (rent.minimum_balance(Page::SPACE), rent.minimum_balance(0));
    let fund = |w: &World| w.lamports(&w.rent_fund());
    let freed: u64 = w.pages().iter().map(|p| w.page(p).free_len as u64).sum();
    eprintln!("resting: {} collectibles resting, {} page(s), {freed} freed slot(s); the fund holds {} lamports (a page's rent is {page_rent})",
        assets.len(), w.pages().len(), fund(&w));

    // The keeper takes the fund's surplus, refill after refill (spending its SOL in between), down to the reserve.
    let mut taken = 0u64;
    loop {
        let spend = w.lamports(&keeper.pubkey()) - 100_000_000;
        let i = sol_transfer(&keeper.pubkey(), &stranger.pubkey(), spend);
        assert!(w.send("keeper spends", vec![i], &[&keeper]), "{}", w.last_err);
        let before = fund(&w);
        let i = w.rent_surplus_ix(keeper.pubkey(), w.rent_fund(), u64::MAX);
        if !w.send("take_rent_surplus", vec![i], &[&stranger]) {
            assert!(w.refused_with(E::NoRentSurplus), "take_rent_surplus refused, but not for want of a surplus: {}", w.last_err);
            break;
        }
        taken += before - fund(&w);
    }
    let reserve = rent_fund_reserve(&cfg, &rent);
    // The fund pays out only above its reserve: down to it exactly when there was a
    // surplus, nothing when it held no more than the reserve to begin with.
    if taken > 0 { assert_eq!(fund(&w), reserve, "the surplus taken left other than the reserve"); }
    else { assert!(fund(&w) <= reserve, "a surplus was left untaken: {} over {reserve}", fund(&w)); }
    eprintln!("resting: the keeper took {taken} lamports; the fund keeps its reserve, {reserve} ({} pages' rent and its minimum)", vgacha::RENT_FUND_RESERVE_PAGES);

    // Valued back at the resting line (not under it): parked.
    let at_line = rest_line(&w.config());
    for a in &assets {
        let i = w.value_ix(*a, at_line, value);
        assert!(w.send("set_value", vec![i], &[&pricer]), "a resting collectible valued back at the line: {}", w.last_err);
        assert_eq!(w.position(a).unwrap().status, PARKED, "back at the resting line, not parked");
    }

    // Every one back in the draw, no pull pending.
    assert_eq!(w.config().pending_requests, 0);
    let mut back = 0usize;
    let mut refused: Vec<String> = Vec::new();
    for a in &assets {
        let Some(page) = w.roomy_page(0) else {
            refused.push(format!("no page: add_page refused with the fund at {} lamports, a page {page_rent} and the fund's minimum {empty_rent}: {}", fund(&w), w.last_err.lines().next().unwrap_or("")));
            continue;
        };
        let i = w.reload_ix(&stranger.pubkey(), *a, page);
        if w.send("reload_parked", vec![i], &[&stranger]) && w.position(a).is_some_and(|p| p.status == LIVE) {
            back += 1;
        } else {
            refused.push(format!("reload_parked: {}", w.last_err.lines().next().unwrap_or("")));
        }
    }
    eprintln!("resting: {back} of {} back in the draw, over {} page(s); {} could not come back{}", assets.len(), w.pages().len(), refused.len(),
        refused.first().map(|r| format!(" (first: {r})")).unwrap_or_default());
    for why in [E::RentFundShort, E::PageFull] {
        assert!(!refused.iter().any(|r| r.contains(&code(why))), "a resting collectible could not re-enter for lack of rent: {} of {} back; {}", back, assets.len(), refused[0]);
    }
    assert!(refused.is_empty(), "resting collectibles did not all come back ({back} of {}): {}", assets.len(), refused[0]);
    w.check(2);
}

/// A rent cut (SIMD-0437: from 6,960 lamports a byte to 696, in steps; 5,080
/// now) leaves the root and every page holding more than their new minimum.
/// `reclaim_rent` returns exactly that to the rent fund, step by step, leaving
/// each at its minimum; again it finds nothing (NothingToReclaim); it runs
/// while paused and not while frozen; the fund's surplus then pays the keeper
/// (`take_rent_surplus`). Rent rising again leaves the pages under their
/// minimum, and the pool goes on (a pull drawn and settled). Last, its
/// compute: the root plus 1 to 58 pages (pages planted on a copy of the pool).
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn a_rent_cut_comes_back_to_the_rent_fund() {
    const SEED: u64 = 0x3c6e_f372_fe94_f82b;
    let fix = fixtures();
    pages_of_8();
    let mut w = setup(&fix, SEED);
    let pricer = w.pricer.insecure_clone();
    let admin = w.admin.insecure_clone();
    let stranger = w.attacker.insecure_clone();
    let keeper = w.keeper.insecure_clone();
    // A pool over several pages of 8.
    for a in w.core_in_wallets().into_iter().take(36) {
        w.deposit_held(a);
        let i = w.value_ix(a, 60 * USD, 0);
        assert!(w.send("set_value", vec![i], &[&pricer]), "a first value: {}", w.last_err);
    }
    w.check(1);
    let pages = w.pages();
    assert!(pages.len() >= 4, "too few pages ({})", pages.len());
    let all: Vec<Pubkey> = std::iter::once(w.root).chain(pages.iter().copied()).collect();
    let metas = |keys: &[Pubkey]| keys.iter().map(|k| AccountMeta::new(*k, false)).collect::<Vec<_>>();
    let fund_key = w.rent_fund();
    // Nothing above the minimum yet.
    let i = w.reclaim_rent_ix(fund_key, &metas(&pages));
    w.fails_with("reclaim_rent before any cut", vec![i], &[&stranger], E::NothingToReclaim);
    // The cut, in two steps; each time the root and the pages in two transactions.
    let mut reclaimed = 0u64;
    for per_byte in [5_080u64, 696] {
        // A step at or above the chain's rent now (the fixtures may start at 5,080) is no cut.
        if per_byte >= w.svm.get_sysvar::<Rent>().lamports_per_byte { continue; }
        w.set_rent(per_byte);
        let rent = w.svm.get_sysvar::<Rent>();
        let before: Vec<u64> = all.iter().map(|k| w.lamports(k)).collect();
        let excess: u64 = all.iter().zip(&before).map(|(k, l)| l - rent.minimum_balance(w.svm.get_account(k).unwrap().data.len()).min(*l)).sum();
        let fund_before = w.lamports(&fund_key);
        let (first, rest) = pages.split_at(pages.len() / 2);
        let i = w.reclaim_rent_ix(fund_key, &metas(first));
        assert!(w.send("reclaim_rent", vec![i], &[&stranger]), "reclaim_rent: {}", w.last_err);
        let i = w.reclaim_rent_ix(fund_key, &metas(rest));
        assert!(w.send("reclaim_rent", vec![i], &[&stranger]), "reclaim_rent: {}", w.last_err);
        for k in &all {
            let a = w.svm.get_account(k).unwrap();
            assert_eq!(a.lamports, rent.minimum_balance(a.data.len()), "{k} not left at its minimum after the cut to {per_byte}");
        }
        assert_eq!(w.lamports(&fund_key) - fund_before, excess, "the fund gained other than the excess");
        reclaimed += excess;
        w.check(2);
        eprintln!("rent reclaim: at {} lamports a byte, {excess} lamports back from the root and {} pages (a page's minimum now {})",
            rent.lamports_per_byte, pages.len(), rent.minimum_balance(Page::SPACE));
    }
    // Again: nothing.
    let i = w.reclaim_rent_ix(fund_key, &metas(&pages));
    w.fails_with("reclaim_rent with nothing above the minimum", vec![i], &[&stranger], E::NothingToReclaim);
    // Paused: it runs (lamports given to a page stand in for another cut).
    let give = |w: &mut World, to: Pubkey, n: u64| {
        assert!(w.send("give a page lamports", vec![sol_transfer(&stranger.pubkey(), &to, n)], &[&stranger]), "{}", w.last_err);
    };
    let i = w.set_params_ix(Params { paused: true, ..w.params() });
    assert!(w.send("set_params: pause", vec![i], &[&admin]), "pause: {}", w.last_err);
    give(&mut w, pages[1], 777);
    let fund_before = w.lamports(&fund_key);
    let i = w.reclaim_rent_ix(fund_key, &metas(&pages[1..2]));
    assert!(w.send("reclaim_rent", vec![i], &[&stranger]), "reclaim_rent while paused: {}", w.last_err);
    assert_eq!(w.lamports(&fund_key) - fund_before, 777);
    let i = w.set_params_ix(Params { paused: false, ..w.params() });
    assert!(w.send("set_params: unpause", vec![i], &[&admin]), "unpause: {}", w.last_err);
    // Frozen: refused, nothing moves.
    give(&mut w, pages[0], 555);
    let guardian = w.actors[0].insecure_clone();
    let i = w.admin_ix(&admin.pubkey(), args::SetGuardian { guardian: guardian.pubkey() });
    assert!(w.send("set_guardian", vec![i], &[&admin]), "set_guardian: {}", w.last_err);
    let i = w.guardian_ix(&guardian.pubkey(), args::GuardianFreeze {});
    assert!(w.send("guardian_freeze", vec![i], &[&guardian]), "freeze: {}", w.last_err);
    let held = w.lamports(&pages[0]);
    let i = w.reclaim_rent_ix(fund_key, &metas(&pages[..1]));
    w.fails_with("reclaim_rent while frozen", vec![i], &[&stranger], E::Frozen);
    assert_eq!(w.lamports(&pages[0]), held, "a page gave lamports while frozen");
    let frozen_until = w.config().frozen_until;
    let i = w.lift_ix(&admin.pubkey(), frozen_until);
    assert!(w.send("lift_freeze", vec![i], &[&admin]), "lift_freeze: {}", w.last_err);
    let i = w.set_params_ix(Params { paused: false, ..w.params() });
    assert!(w.send("set_params: unpause", vec![i], &[&admin]), "unpause: {}", w.last_err);
    let i = w.reclaim_rent_ix(fund_key, &metas(&pages[..1]));
    assert!(w.send("reclaim_rent", vec![i], &[&stranger]), "reclaim_rent after the freeze: {}", w.last_err);
    // The fund's surplus, the reclaimed rent in it, pays the keeper.
    let i = sol_transfer(&keeper.pubkey(), &stranger.pubkey(), w.lamports(&keeper.pubkey()) - 1_000_000);
    assert!(w.send("keeper spends", vec![i], &[&keeper]), "{}", w.last_err);
    let before = w.lamports(&keeper.pubkey());
    let i = w.rent_surplus_ix(keeper.pubkey(), fund_key, u64::MAX);
    assert!(w.send("take_rent_surplus", vec![i], &[&stranger]), "take_rent_surplus: {}", w.last_err);
    let got = w.lamports(&keeper.pubkey()) - before;
    assert!(got > 0, "the keeper got nothing of the reclaimed rent");
    w.check(3);
    eprintln!("rent reclaim: {reclaimed} lamports reclaimed in all; the keeper then took {got} from the fund's surplus");
    // Rent rises again: the pages stay under their new minimum, and the pool goes on.
    let rent0 = w.rent0;
    w.set_rent(rent0);
    assert!(w.with_a_draw_to_settle(), "no pull drawn after rent rose again");
    for _ in 0..12 { w.settle(); }
    w.check(4);
    let rent = w.svm.get_sysvar::<Rent>();
    assert!(w.lamports(&pages[2]) < rent.minimum_balance(Page::SPACE), "page 2 is not under its minimum after the rise");
    let i = w.reclaim_rent_ix(fund_key, &metas(&pages[2..]));
    w.fails_with("reclaim_rent with every account under its minimum", vec![i], &[&stranger], E::NothingToReclaim);

    // Compute: the root and 1 to 58 pages, each with lamports above its minimum
    // (pages planted as copies of page 0 at the next indexes, on a copy of the pool).
    let base = w.svm.clone();
    let template = w.svm.get_account(&pages[0]).unwrap();
    let mut root_acc = w.svm.get_account(&w.root).unwrap();
    // After its discriminator the root holds page_count (a u32), padding, the
    // tree (MAX_PAGES + 1 u64s) and the pages' keys. A page's own index sits
    // at the same offset as page_count.
    const PAGE_COUNT: Range<usize> = 8..12;
    let count = u32::from_le_bytes(root_acc.data[PAGE_COUNT].try_into().unwrap()) as usize;
    let pages_at = PAGE_COUNT.end + 4 + 8 * (vgacha::MAX_PAGES + 1);
    let mut planted = Vec::new();
    for i in count..count + 60 {
        let key = Pubkey::new_unique();
        let mut a = template.clone();
        a.lamports = rent.minimum_balance(Page::SPACE) + 1_000_000;
        a.data[PAGE_COUNT].copy_from_slice(&(i as u32).to_le_bytes());
        w.svm.set_account(key, a).unwrap();
        root_acc.data[pages_at + 32 * i..pages_at + 32 * (i + 1)].copy_from_slice(key.as_ref());
        planted.push(key);
    }
    root_acc.data[PAGE_COUNT].copy_from_slice(&((count + 60) as u32).to_le_bytes());
    w.svm.set_account(w.root, root_acc).unwrap();
    let snapshot = w.svm.clone();
    let mut costs = Vec::new();
    // 58 pages at most, because a transaction locks 64 accounts (the payer, the program, the
    // compute budget program, the config, the root and the fund besides).
    for n in [1usize, 8, 16, 32, 58] {
        w.svm = snapshot.clone();
        w.svm.expire_blockhash();
        let i = w.reclaim_rent_ix(fund_key, &metas(&planted[..n]));
        let tx = Transaction::new_signed_with_payer(&[compute_limit_ix(MAX_COMPUTE), i], Some(&stranger.pubkey()), &[&stranger], w.svm.latest_blockhash());
        let m = w.svm.send_transaction(tx).unwrap_or_else(|f| panic!("reclaim_rent over {n} pages: {:?}", f.err));
        costs.push((n, m.compute_units_consumed));
    }
    w.svm = base;
    eprintln!("rent reclaim compute (pages, units): {costs:?}");
    let (_, most) = *costs.last().unwrap();
    assert!(most < 200_000, "reclaim_rent over 58 pages used {most} compute units");
}

/// initialize tops the rent fund up to exactly its rent-exempt minimum from
/// whatever it already holds (anyone can send lamports to its address before
/// the pool exists), and leaves a fund already at or over it as it is.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn initialize_tops_the_rent_fund_up_to_its_minimum() {
    const SEED: u64 = 0x5eed_0000_0000_0001;
    let fix = fixtures();
    for case in 0..3 {
        let mut w = setup(&fix, SEED);
        let minimum = w.svm.minimum_balance_for_rent_exemption(0);
        let held = [1_000, minimum, minimum + 10_000_000][case];
        // The pool as it was before initialize: no config and no vault, its root and
        // first page zero-filled, and `held` lamports at the rent fund's address.
        let (params, page_slots, page0) = (w.params(), w.config().page_slots, w.pages()[0]);
        for k in [w.cfg_key(), w.vault()] {
            w.svm.set_account(k, Account::default()).unwrap();
        }
        for k in [w.root, page0] {
            let mut a = w.svm.get_account(&k).unwrap();
            a.data.fill(0);
            w.svm.set_account(k, a).unwrap();
        }
        w.svm.set_account(w.rent_fund(), Account { lamports: held, ..Account::default() }).unwrap();
        let vrf_public_key = ed25519_dalek::SigningKey::from_bytes(&w.vrf_sk).verifying_key().to_bytes();
        let admin = w.admin.insecure_clone();
        let i = w.initialize_ix(page0, w.usdc, args::Initialize { params, vrf_public_key, page_slots, vrf_key_proof: key_proof(&w.vrf_sk, &w.program) });
        assert!(w.send("initialize", vec![i], &[&admin]), "initialize: {}", w.last_err);
        assert_eq!(w.lamports(&w.rent_fund()), held.max(minimum), "the rent fund holds other than its minimum, or what it held");
    }
}

/// grow_account makes the payer pay the rent of the bytes it adds, so an account
/// left short holding exactly its old minimum ends holding exactly the new one.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn growing_an_account_charges_the_payer_the_added_rent() {
    const SEED: u64 = 0x5eed_0000_0000_0003;
    let fix = fixtures();
    let mut w = setup(&fix, SEED);
    let config = w.cfg_key();
    let mut a = w.svm.get_account(&config).unwrap();
    let full = a.data.clone();
    assert!(full[full.len() - 2..].iter().all(|b| *b == 0), "the trailing bytes are not zero");
    a.data.truncate(full.len() - 2);
    a.lamports = w.svm.minimum_balance_for_rent_exemption(a.data.len());
    w.svm.set_account(config, a).unwrap();
    let added = w.svm.minimum_balance_for_rent_exemption(full.len()) - w.svm.minimum_balance_for_rent_exemption(full.len() - 2);
    assert!(added > 0);
    let payer = w.attacker.insecure_clone();
    let before = w.lamports(&payer.pubkey());
    let i = w.grow_ix(&payer.pubkey(), config);
    assert!(w.send("grow_account", vec![i], &[&payer]), "grow_account: {}", w.last_err);
    let a = w.svm.get_account(&config).unwrap();
    assert_eq!(a.data, full);
    assert_eq!(a.lamports, w.svm.minimum_balance_for_rent_exemption(full.len()), "the grown account does not hold its new minimum");
    // The added rent and the one signature's fee.
    assert_eq!(before - w.lamports(&payer.pubkey()), added + SIGNATURE_FEE, "the payer paid other than the added rent");
}

/// A pull sets aside in its request account, on top of the request's own rent,
/// exactly each draw's position rent (the depositor's at settlement) and its tip.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn a_pull_sets_aside_each_draws_position_rent_and_its_tip() {
    const SEED: u64 = 0x5eed_0000_0000_0007;
    let fix = fixtures();
    let mut w = setup(&fix, SEED);
    let player = w.actors[0].insecure_clone();
    w.pool_of(9, 100 * USD);
    let nonce = w.next_nonce(&player.pubkey());
    assert!(w.pull(&player, 3), "pull: {}", w.last_err);
    let request = w.svm.get_account(&w.pull_address(&player.pubkey(), nonce)).unwrap();
    let rent = |n: usize| w.svm.minimum_balance_for_rent_exemption(n);
    assert_eq!(request.lamports, rent(request.data.len()) + 3 * rent(8 + Position::INIT_SPACE) + PULL_TIP);
}

