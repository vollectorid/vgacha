//! Edge cases the random runs rarely reach, such as a treasury that cannot
//! receive, the timeout under a waiting pull, accounts left short by an upgrade,
//! the pool's capacity at its exact edges, what deposit_pnft takes, each refusal
//! by name, a release of no code, a withdrawal's own wait and a disallowed
//! collection.

use super::*;

/// The treasury account may be closed by its owner, frozen by Circle or
/// misconfigured by the admin. None of this may block a draw (or the
/// withdrawals queued behind it). The fee stays in the vault as owed; only
/// the sweep waits for a treasury that can receive it.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn nothing_the_treasury_does_can_stop_a_draw() {
    const SEED: u64 = 0x3c6e_f372_fe94_f82b;
    let fix = fixtures();
    let mut checked = 0;
    for s in 0..4u64 {
        let mut w = setup(&fix, SEED.wrapping_mul(s + 1) | 1);
        if w.with_a_pull_waiting().is_none() { continue; }
        let attacker = w.attacker.insecure_clone();
        let treasury = w.treasury;
        let saved = w.svm.get_account(&treasury).unwrap();
        // Closed by its owner (its balance removed from the test's USDC accounting).
        w.total_usdc -= w.balance(&treasury);
        w.svm.set_account(treasury, Account::default()).unwrap();
        let owed = w.config().fees_owed;
        assert!(w.prove_next(), "a draw failed with the treasury's account closed: {}", w.last_err);
        assert!(w.config().fees_owed > owed, "the draw's fee is not owed to the treasury");
        w.check(1);
        let i = w.sweep_ix(treasury);
        w.must_fail("sweep to a closed treasury", vec![i], &[&attacker]);
        // Frozen by Circle, with the same result. Its balance is already out of the accounting.
        let mut frozen = saved.clone();
        frozen.data[TOKEN_AMOUNT].copy_from_slice(&0u64.to_le_bytes());
        frozen.data[TOKEN_STATE] = TOKEN_FROZEN;
        w.svm.set_account(treasury, frozen).unwrap();
        let waiting = |w: &World| w.config().next_fulfill_id < w.config().next_request_id;
        if waiting(&w) || { w.request_pull(); waiting(&w) } {
            assert!(w.prove_next(), "a draw failed with the treasury's account frozen: {}", w.last_err);
        }
        // Restore a working treasury: everything owed is swept there, once.
        let mut fresh = saved.clone();
        fresh.data[TOKEN_AMOUNT].copy_from_slice(&0u64.to_le_bytes());
        w.svm.set_account(treasury, fresh).unwrap();
        w.sweep_fees();
        w.check(2);
        let dust = w.drain();
        w.check(3);
        eprintln!("  seed {s}: drawn past a closed and a frozen treasury, every fee swept after, drained ({dust} base units)");
        checked += 1;
    }
    assert!(checked >= 2, "too few runs reached a waiting pull");
}

/// A pull's deadlines come from the timeout in force when it was paid. The
/// admin cannot move them while it waits (so cannot reopen the proof window
/// once its beacon round is out, or make another round draw it).
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn the_timeout_never_moves_under_a_waiting_pull() {
    const SEED: u64 = 0xa54f_f53a_5f1d_36f1;
    /// The shortest timeout the program accepts.
    const MIN_TIMEOUT_SECS: i64 = 60;
    let fix = fixtures();
    let mut w = setup(&fix, SEED);
    assert!(w.with_a_pull_waiting().is_some(), "no pull waiting");
    let admin = w.admin.insecure_clone();
    let longest = Params { fulfill_timeout_secs: vgacha::MAX_FULFILL_TIMEOUT_SECS, ..w.params() };
    let i = w.set_params_ix(longest.clone());
    w.fails_with("attack: the timeout moved under a waiting pull", vec![i], &[&admin], E::DrawPending);
    // Nor the premium and fee that a waiting pull's collectibles will be charged.
    let i = w.set_params_ix(Params { premium_bps: 900, ..w.params() });
    w.fails_with("attack: the premium moved under a waiting pull", vec![i], &[&admin], E::DrawPending);
    let i = w.set_params_ix(Params { protocol_fee_bps: 250, ..w.params() });
    w.fails_with("attack: the fee moved under a waiting pull", vec![i], &[&admin], E::DrawPending);
    // Other parameters (e.g. the bounds for future valuations) may still change.
    let same = w.params();
    let i = w.set_params_ix(Params { max_value: same.max_value - 1, ..same });
    assert!(w.send("set_params", vec![i], &[&admin]), "set_params refused with what a waiting pull is charged unchanged: {}", w.last_err);
    let i = w.set_params_ix(Params { fulfill_timeout_secs: vgacha::MAX_FULFILL_TIMEOUT_SECS + 1, ..w.params() });
    w.fails_with("attack: a timeout past the paying slot's hash in SlotHashes", vec![i], &[&admin], E::ParamOutOfRange);
    // Once the queue is drawn, the timeout can change.
    while w.config().next_fulfill_id < w.config().next_request_id { assert!(w.prove_next(), "draw: {}", w.last_err); }
    // With no pull waiting, only the parameter bounds can refuse; check each one.
    let base = w.params();
    let bad: [(&'static str, Params); 5] = [
        ("attack: set_params with a timeout past MAX_FULFILL_TIMEOUT_SECS", Params { fulfill_timeout_secs: vgacha::MAX_FULFILL_TIMEOUT_SECS + 1, ..base.clone() }),
        ("attack: set_params with a timeout under a minute", Params { fulfill_timeout_secs: MIN_TIMEOUT_SECS - 1, ..base.clone() }),
        ("attack: set_params with a premium past MAX_PREMIUM_BPS", Params { premium_bps: vgacha::MAX_PREMIUM_BPS + 1, ..base.clone() }),
        ("attack: set_params with a fee past MAX_PROTOCOL_FEE_BPS", Params { protocol_fee_bps: vgacha::MAX_PROTOCOL_FEE_BPS + 1, ..base.clone() }),
        ("attack: set_params with a minimum value above the maximum", Params { min_value: base.max_value + 1, ..base.clone() }),
    ];
    for (what, params) in bad {
        let i = w.set_params_ix(params);
        w.fails_with(what, vec![i], &[&admin], E::ParamOutOfRange);
    }
    let i = w.set_params_ix(longest);
    assert!(w.send("set_params", vec![i], &[&admin]), "set_params refused with no pull waiting: {}", w.last_err);
    assert_eq!(w.config().fulfill_timeout_secs, vgacha::MAX_FULFILL_TIMEOUT_SECS);
}

/// An upgrade that appends fields to the program's accounts leaves existing
/// accounts shorter than the new code expects (simulated here by truncating a
/// waiting pull and the config by their trailing reserved bytes, and a
/// position by its newest, zero field). They cannot be read or used until
/// anyone grows them (grow_account). Zero-filled to their type's size, with
/// the payer covering the added rent, they read exactly as before and the
/// pool continues without a pause. Growing a full-size account, a draw-tree
/// page or another program's account is refused.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn an_account_left_short_by_an_upgrade_grows_back() {
    const SEED: u64 = 0x6a09_e667_f3bc_c908;
    let fix = fixtures();
    let mut w = setup(&fix, SEED);
    let id = w.with_a_pull_waiting().expect("no pull waiting");
    let request = w.pull_key(id);
    let position = {
        let req = w.request(id).unwrap();
        // A position whose last field (accept_min, the newest) is zero, as if created before that field existed.
        let live = w.collectibles.iter().map(|c| w.position_key(&c.asset)).find(|p| w.svm.get_account(p).is_some_and(|a| a.owner == w.program && a.data[a.data.len() - 8..].iter().all(|b| *b == 0)) && !req.draws.iter().any(|d| w.position_key(&d.asset) == *p));
        live.expect("no position")
    };
    let config = w.cfg_key();
    let attacker = w.attacker.insecure_clone();
    let grow = |w: &World, target: Pubkey| w.grow_ix(&attacker.pubkey(), target);
    // Already full size: nothing to grow.
    w.fails_with("attack: grow a position already its kind's size", vec![grow(&w, position)], &[&attacker], E::NothingToGrow);
    w.fails_with("attack: grow a page of the draw tree", vec![grow(&w, w.pages()[0])], &[&attacker], E::NothingToGrow);
    w.must_fail("attack: grow another program's account", vec![grow(&w, w.usdc_of[&attacker.pubkey()])], &[&attacker]);
    // Truncate each by trailing zero bytes (the pull's and the config's reserved
    // tails, the position's accept_min), as an older version would have created it.
    let mut saved = Vec::new();
    for (key, cut) in [(request, 64usize), (position, 8), (config, 2)] {
        let mut a = w.svm.get_account(&key).unwrap();
        let full = a.data.clone();
        assert!(full[full.len() - cut..].iter().all(|b| *b == 0), "the trailing bytes are not zero");
        a.data.truncate(full.len() - cut);
        w.svm.set_account(key, a).unwrap();
        saved.push((key, full));
    }
    // Short accounts cannot be deserialized, on chain or off, so anything reading the config fails.
    assert!(w.svm.get_account(&config).map(|a| Config::try_deserialize(&mut a.data.as_slice()).is_err()).unwrap(), "a short config still reads");
    let sweep = w.sweep_ix(w.treasury);
    assert!(!w.send("sweep_fees (short config)", vec![sweep], &[&attacker]) && w.last_err.contains("AccountDidNotDeserialize"), "a short config was read: {}", w.last_err);
    // Anyone can grow them back: identical bytes, rent-exempt at the full size.
    for (key, full) in &saved {
        let before = w.lamports(&attacker.pubkey());
        assert!(w.send("grow_account", vec![grow(&w, *key)], &[&attacker]), "grow_account refused: {}", w.last_err);
        let a = w.svm.get_account(key).unwrap();
        assert_eq!(&a.data, full, "a grown account does not read as it did");
        assert!(a.lamports >= w.svm.minimum_balance_for_rent_exemption(a.data.len()), "a grown account is not rent-exempt");
        assert!(w.lamports(&attacker.pubkey()) < before, "the added rent was not the payer's");
        w.fails_with("attack: grow an account twice", vec![grow(&w, *key)], &[&attacker], E::NothingToGrow);
    }
    // The pool continues: the pull is drawn and everything drains.
    assert!(w.prove_next(), "a grown pull could not be drawn: {}", w.last_err);
    w.check(1);
    w.drain();
    w.check(2);
}

/// The pool's capacity at its exact edges, on pages of 8 slots:
///   - add_page is refused while the last page has a never-used slot (PageNotFull),
///     empty or with one slot left;
///   - the last page's eighth slot fills it; a first value into it then finds no
///     slot (PageFull);
///   - add_page needs the rent fund to hold a page's rent plus its own minimum: a
///     lamport short it is refused (RentFundShort), at exactly that it goes
///     through and the fund pays the page's rent and nothing more;
///   - a never-used slot is taken only once no freed slot is left (FreedSlotFirst):
///     not the new page's while page 0 has a freed one. add_page itself reads only
///     the last page, so it may open a page while a freed slot is left on an
///     earlier one; that page's slots then wait for the freed ones;
///   - with the root at the most pages it indexes (MAX_PAGES), add_page is refused (PoolFull).
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn a_page_fills_and_the_next_opens_at_the_exact_edges() {
    const SEED: u64 = 0x9a6e_ed6e_5107_0001;
    /// Where the root keeps its page count, after the account's discriminator.
    const ROOT_PAGE_COUNT: Range<usize> = 8..12;
    let fix = fixtures();
    pages_of_8();
    let mut w = setup(&fix, SEED);
    assert_eq!(w.config().page_slots, 8, "the targeted tests' page size");
    let pricer = w.pricer.insecure_clone();
    let payer = w.actors[0].insecure_clone();
    let stranger = w.attacker.insecure_clone();
    let value = 100 * USD;
    let mut wallets = w.core_in_wallets().into_iter();
    let mut next = |w: &mut World| { let a = wallets.next().expect("enough Core collectibles in wallets"); w.deposit_held(a); a };
    let page_rent = w.svm.minimum_balance_for_rent_exemption(Page::SPACE);
    let empty_rent = w.svm.minimum_balance_for_rent_exemption(0);
    let fund_key = w.rent_fund();
    let page0 = w.pages()[0];
    let price = |w: &mut World, a: Pubkey, page: Pubkey| {
        let i = w.first_value_into(a, page, value);
        assert!(w.send("set_value", vec![i], &[&pricer]), "a first value into a page with room: {}", w.last_err);
        assert_eq!(w.position(&a).map(|p| (p.status, w.pages()[p.page as usize])), Some((LIVE, page)), "not in the draw on the page given");
    };
    // Its depositor withdraws `out`, and a stranger finishes the withdrawal, freeing its slot.
    let leave = |w: &mut World, out: Pubkey| {
        let owner = w.wallet(&w.position(&out).unwrap().depositor).unwrap().insecure_clone();
        let i = w.withdraw_ix(&owner.pubkey(), out);
        assert!(w.send("withdraw", vec![i], &[&owner]), "withdraw: {}", w.last_err);
        let i = w.finish_withdraw_ix(&stranger.pubkey(), out, w.to_usdc(&owner.pubkey()));
        assert!(w.send("finish_withdraw", vec![i], &[&stranger]), "finish_withdraw: {}", w.last_err);
    };

    // 1. The last page has room: no new page, empty or with one slot left.
    let (i, fresh) = w.add_page_ix(&payer.pubkey(), page0);
    w.fails_with("add_page with the last page empty", vec![i], &[&payer, &fresh], E::PageNotFull);
    let mut on0 = Vec::new();
    for _ in 0..7 { let a = next(&mut w); price(&mut w, a, page0); on0.push(a); }
    let (i, fresh) = w.add_page_ix(&payer.pubkey(), page0);
    w.fails_with("add_page with one slot left on the last page", vec![i], &[&payer, &fresh], E::PageNotFull);

    // 2. The eighth fills it; a ninth finds no slot there.
    let a = next(&mut w);
    price(&mut w, a, page0);
    on0.push(a);
    assert_eq!((w.page(&page0).next_unused, w.page(&page0).free_len), (8, 0), "page 0 is not full");
    let ninth = next(&mut w);
    let i = w.first_value_into(ninth, page0, value);
    w.fails_with("a first value into the full last page", vec![i], &[&pricer], E::PageFull);
    assert_eq!(w.position(&ninth).map(|p| p.status), Some(PRICING), "refused, yet no longer waiting for its value");

    // 3. A new page only once the rent fund holds its rent and its own minimum.
    let had = w.svm.get_account(&fund_key).unwrap();
    assert!(had.lamports >= page_rent + empty_rent, "nine deposits' shares do not cover a page");
    w.svm.set_account(fund_key, Account { lamports: page_rent + empty_rent - 1, ..had.clone() }).unwrap();
    let (i, fresh) = w.add_page_ix(&payer.pubkey(), page0);
    w.fails_with("add_page with the rent fund a lamport short", vec![i], &[&payer, &fresh], E::RentFundShort);
    w.svm.set_account(fund_key, Account { lamports: page_rent + empty_rent, ..had.clone() }).unwrap();
    let (i, fresh) = w.add_page_ix(&payer.pubkey(), page0);
    let payer_had = w.lamports(&payer.pubkey());
    assert!(w.send("add_page", vec![i], &[&payer, &fresh]), "add_page with the fund holding exactly a page and its minimum: {}", w.last_err);
    assert_eq!(w.lamports(&fund_key), empty_rent, "the fund paid other than the page's rent");
    // The payer paid for two signatures, its own and the new page's.
    assert_eq!(w.lamports(&payer.pubkey()) + 2 * SIGNATURE_FEE, payer_had + page_rent, "the payer was not paid back the page's rent");
    // The fund as it would be had it paid from what it held.
    w.svm.set_account(fund_key, Account { lamports: had.lamports - page_rent, ..had }).unwrap();
    let page1 = fresh.pubkey();
    assert_eq!(w.pages(), vec![page0, page1]);
    price(&mut w, ninth, page1);

    // 4. A slot freed on page 0: the last page's never-used slots wait for it.
    leave(&mut w, on0.remove(0));
    assert_eq!(w.page(&page0).free_len, 1, "the withdrawal did not free its slot");
    let tenth = next(&mut w);
    let i = w.first_value_into(tenth, page1, value);
    w.fails_with("a never-used slot of the last page while page 0 has a freed one", vec![i], &[&pricer], E::FreedSlotFirst);
    price(&mut w, tenth, page0);
    on0.push(tenth);

    // 5. Page 1 full, and a slot freed on page 0 again. add_page reads only the
    // last page, so the next page opens, but none of its slots is taken while
    // the freed one is left.
    for _ in 0..7 { let a = next(&mut w); price(&mut w, a, page1); }
    assert_eq!(w.page(&page1).next_unused, 8, "page 1 is not full");
    leave(&mut w, on0.remove(0));
    let (i, fresh) = w.add_page_ix(&payer.pubkey(), page1);
    assert!(w.send("add_page", vec![i], &[&payer, &fresh]), "add_page after a full last page, with a freed slot on page 0: {}", w.last_err);
    let page2 = fresh.pubkey();
    let a = next(&mut w);
    let i = w.first_value_into(a, page2, value);
    w.fails_with("the new page's first slot while page 0 has a freed one", vec![i], &[&pricer], E::FreedSlotFirst);
    price(&mut w, a, page0);
    let a = next(&mut w);
    price(&mut w, a, page2);

    // 6. The root at the most pages it indexes: no page more.
    let saved = w.svm.get_account(&w.root).unwrap();
    let mut full = saved.clone();
    full.data[ROOT_PAGE_COUNT].copy_from_slice(&(vgacha::MAX_PAGES as u32).to_le_bytes());
    w.svm.set_account(w.root, full).unwrap();
    let (i, fresh) = w.add_page_ix(&payer.pubkey(), page2);
    w.fails_with("add_page with the root at MAX_PAGES", vec![i], &[&payer, &fresh], E::PoolFull);
    w.svm.set_account(w.root, saved).unwrap();
    w.check(1);
    eprintln!("page edges: PageNotFull, PageFull, RentFundShort (a lamport short; exact goes through), FreedSlotFirst (twice), PoolFull checked");
}

/// Where the token standard's value sits in a Token Metadata account (MetadataV1,
/// as the program's tm::read_metadata reads it): after the key, update authority,
/// mint, name, symbol, uri, seller fee, creators, primary sale, mutability and
/// edition nonce, and the token standard's own Some tag.
fn token_standard_at(d: &[u8]) -> usize {
    let len = |at: usize| u32::from_le_bytes(d[at..at + 4].try_into().unwrap()) as usize;
    let mut at = 1 + 32 + 32;
    for _ in 0..3 { at += 4 + len(at); }
    at += 2;
    at += if d[at] == 1 { 1 + 4 + len(at + 1) * 34 } else { 1 };
    at += 2;
    at += if d[at] == 1 { 2 } else { 1 };
    assert_eq!(d[at], 1, "a pNFT's metadata without a token standard");
    at + 1
}

/// deposit_pnft takes only a one-of-one programmable NFT. The Token Metadata
/// accounts of a real Collector Crypt pNFT (an admitted collection), altered
/// one way at a time, are refused with NotAPnft, and the collectible stays in
/// its owner's wallet:
///   - a programmable print edition (token standard ProgrammableNonFungibleEdition,
///     its edition account an Edition, not a MasterEdition);
///   - a pNFT whose edition account is a print's Edition;
///   - a pNFT with no master edition account at all;
///   - a legacy NFT (token standard NonFungible).
///
/// Restored, the same pNFT is deposited.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn deposit_pnft_takes_only_a_one_of_one_pnft() {
    use vgacha::tm;
    const SEED: u64 = 0x6e01_ed17_1000_0001;
    // Token Metadata's account keys and token standards.
    const EDITION_V1: u8 = 1;
    const MASTER_EDITION_V2: u8 = 6;
    const NON_FUNGIBLE: u8 = 0;
    const PROGRAMMABLE_EDITION: u8 = 5;
    let fix = fixtures();
    // Not run is not passed, so fixtures without Token Metadata (from before fuzz-prepare.sh dumped it) fail here.
    assert!(fix.join("token_metadata.so").exists(), "no Token Metadata in the fixtures: run scripts/vgacha/fuzz-prepare.sh again");
    let mut w = setup(&fix, SEED);
    let Some(mint) = w.collectibles.iter().find(|c| c.kind == vgacha::KIND_PNFT && w.wallet(&w.holder(&c.asset)).is_some()).map(|c| c.asset) else {
        panic!("no pNFT in a wallet of the run");
    };
    let collection = w.collectible(&mint).collection;
    assert!(w.data(&w.allowed_key(&collection)).is_some(), "the pNFT's collection is not admitted");
    let owner = w.wallet(&w.holder(&mint)).unwrap().insecure_clone();
    let (metadata, edition) = (tm::metadata_pda(&mint), tm::edition_pda(&mint));
    let (meta_saved, edition_saved) = (w.svm.get_account(&metadata).unwrap(), w.svm.get_account(&edition).unwrap());
    let ts = token_standard_at(&meta_saved.data);
    assert_eq!((meta_saved.data[ts], edition_saved.data[0]), (tm::TOKEN_STANDARD_PROGRAMMABLE, MASTER_EDITION_V2), "the fixture is not a pNFT with a master edition");
    // (what, the token standard to write, the edition account's key: None to remove it)
    type Case = (&'static str, Option<u8>, Option<Option<u8>>);
    let cases: [Case; 4] = [
        ("deposit_pnft: a programmable print edition", Some(PROGRAMMABLE_EDITION), Some(Some(EDITION_V1))),
        ("deposit_pnft: a pNFT whose edition account is a print's", None, Some(Some(EDITION_V1))),
        ("deposit_pnft: a pNFT with no master edition", None, Some(None)),
        ("deposit_pnft: a legacy NFT", Some(NON_FUNGIBLE), None),
    ];
    for (label, standard, edition_key) in cases {
        if let Some(s) = standard {
            let mut m = meta_saved.clone();
            m.data[ts] = s;
            w.svm.set_account(metadata, m).unwrap();
        }
        match edition_key {
            Some(Some(k)) => { let mut e = edition_saved.clone(); e.data[0] = k; w.svm.set_account(edition, e).unwrap(); }
            Some(None) => w.svm.set_account(edition, Account::default()).unwrap(),
            None => {}
        }
        let i = w.deposit_ix(&owner.pubkey(), mint, 0);
        w.fails_with(label, vec![i], &[&owner], E::NotAPnft);
        assert!(w.position(&mint).is_none() && w.holder(&mint) == owner.pubkey(), "{label}: refused, yet it moved");
        w.svm.set_account(metadata, meta_saved.clone()).unwrap();
        w.svm.set_account(edition, edition_saved.clone()).unwrap();
    }
    let i = w.deposit_ix(&owner.pubkey(), mint, 0);
    assert!(w.send("deposit_pnft", vec![i], &[&owner]), "the pNFT as it is: {}", w.last_err);
    assert_eq!((w.position(&mint).map(|p| p.status), w.holder(&mint)), (Some(PRICING), w.authority()), "the pNFT is not in custody, waiting for its value");
    w.check(1);
    eprintln!("deposit_pnft: a print edition, a print's edition account, no master edition and a legacy NFT refused with NotAPnft");
}

/// Refusals the random runs rarely reach, each named: a pull asking for no
/// collectible or more than MAX_PULLS (BadCount), priced past its maximum
/// (PriceMoved), for more than the free collectibles (NotEnoughCollectibles) or with fewer
/// free than the pool's minimum (PoolTooSmall); a waiting pull refunded
/// (NothingToRefund), settled (BadRequestState), drawn by the beacon or the
/// fallback within its timeout (FallbackNotReady), by its proof in its own slot (SeedNotReady) or
/// without its pages (MissingPage); the keeper's refills with refills turned
/// off (KeeperNotSet), with the keeper over its floor (KeeperNotLow), from fees
/// while the rent fund has a surplus (RentSurplusFirst), from the fund with
/// none (NoRentSurplus), with no fee owed (NoFeesOwed); a live collectible
/// relisted (NotHeld), reloaded or stranded as parked (NotParked), stranded as
/// leaving (NotLeaving), or priced against another page (WrongPage).
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn each_refusal_names_its_reason() {
    const SEED: u64 = 0x4e41_4d45_0000_0001;
    const SOL: u64 = 1_000_000_000;
    let fix = fixtures();
    pages_of_8();
    let mut w = setup(&fix, SEED);
    let pricer = w.pricer.insecure_clone();
    let admin = w.admin.insecure_clone();
    let stranger = w.attacker.insecure_clone();
    let keeper = w.keeper.insecure_clone();
    let player = w.actors[0].insecure_clone();
    // Nine collectibles in the draw: page 0 full, one on page 1.
    let assets = w.pool_of(9, 100 * USD);
    assert_eq!((w.config().active_count, w.pages().len()), (9, 2));

    // The keeper's refills.
    let (kp, k_usdc, fund_key) = (keeper.pubkey(), w.usdc_of[&keeper.pubkey()], w.rent_fund());
    // Well over its floor (a page's rent, the margin, and what the fund lacks for the next page).
    w.svm.airdrop(&kp, 5 * SOL).unwrap();
    let i = w.refill_ix(kp, k_usdc, USD);
    w.fails_with("refill_keeper over the keeper's floor", vec![i], &[&stranger], E::KeeperNotLow);
    let i = w.rent_surplus_ix(kp, fund_key, u64::MAX);
    w.fails_with("take_rent_surplus over the keeper's floor", vec![i], &[&stranger], E::KeeperNotLow);
    let i = w.set_keeper_ix(&admin.pubkey(), kp, KEEPER_MARGIN, 0, KEEPER_ALLOWANCE_MAX);
    assert!(w.send("set_keeper", vec![i], &[&admin]), "set_keeper: {}", w.last_err);
    let i = w.refill_ix(kp, k_usdc, USD);
    w.fails_with("refill_keeper with refills turned off", vec![i], &[&stranger], E::KeeperNotSet);
    let i = w.rent_surplus_ix(kp, fund_key, u64::MAX);
    w.fails_with("take_rent_surplus with refills turned off", vec![i], &[&stranger], E::KeeperNotSet);
    let i = w.set_keeper_ix(&admin.pubkey(), kp, KEEPER_MARGIN, KEEPER_SHARE_BPS, KEEPER_ALLOWANCE_MAX);
    assert!(w.send("set_keeper", vec![i], &[&admin]), "set_keeper: {}", w.last_err);
    // The keeper spends down to a tenth of a SOL; the fund gets a surplus of a thousandth.
    let spend = w.lamports(&kp) - SOL / 10;
    assert!(w.send("keeper spends", vec![sol_transfer(&kp, &stranger.pubkey(), spend)], &[&keeper]), "{}", w.last_err);
    let surplus = rent_fund_reserve(&w.config(), &w.svm.get_sysvar::<Rent>()) + SOL / 1_000;
    let have = w.lamports(&fund_key);
    if have < surplus {
        assert!(w.send("feed the rent fund", vec![sol_transfer(&stranger.pubkey(), &fund_key, surplus - have)], &[&stranger]), "{}", w.last_err);
    }
    let i = w.refill_ix(kp, k_usdc, USD);
    w.fails_with("refill_keeper from fees while the rent fund has a surplus", vec![i], &[&stranger], E::RentSurplusFirst);
    let i = w.rent_surplus_ix(kp, fund_key, u64::MAX);
    assert!(w.send("take_rent_surplus", vec![i], &[&stranger]), "take_rent_surplus: {}", w.last_err);
    let i = w.rent_surplus_ix(kp, fund_key, u64::MAX);
    w.fails_with("take_rent_surplus with the fund at its reserve", vec![i], &[&stranger], E::NoRentSurplus);
    let i = w.refill_ix(kp, k_usdc, USD);
    w.fails_with("refill_keeper with no fee owed", vec![i], &[&stranger], E::NoFeesOwed);

    // Pulls that cannot be made.
    let price = w.config().pull_price().unwrap();
    let nonce = w.next_nonce(&player.pubkey());
    for count in [0u8, vgacha::MAX_PULLS as u8 + 1] {
        let i = w.pull_ix(&player.pubkey(), count, 2 * price, nonce);
        w.fails_with("a pull of no collectible, or of more than MAX_PULLS", vec![i], &[&player], E::BadCount);
    }
    let i = w.pull_ix(&player.pubkey(), 1, price - 1, nonce);
    w.fails_with("a pull priced a unit past its maximum", vec![i], &[&player], E::PriceMoved);
    let i = w.pull_ix(&player.pubkey(), 10, 2 * price, nonce);
    w.fails_with("a pull of more collectibles than are free", vec![i], &[&player], E::NotEnoughCollectibles);
    let i = w.set_params_ix(Params { min_free_collectibles: 10, ..w.params() });
    assert!(w.send("set_params", vec![i], &[&admin]), "set_params: {}", w.last_err);
    let i = w.pull_ix(&player.pubkey(), 1, 2 * price, nonce);
    w.fails_with("a pull with fewer free collectibles than the pool's minimum", vec![i], &[&player], E::PoolTooSmall);
    let i = w.set_params_ix(Params { min_free_collectibles: 1, ..w.params() });
    assert!(w.send("set_params", vec![i], &[&admin]), "set_params: {}", w.last_err);
    assert_eq!(w.next_nonce(&player.pubkey()), nonce, "a refused pull took the wallet's number");

    // A pull waiting, in its own slot.
    assert!(w.pull(&player, 1), "pull: {}", w.last_err);
    let id = w.config().next_fulfill_id;
    let i = w.refund_ix(&stranger.pubkey(), id, w.usdc_of[&player.pubkey()]);
    w.fails_with("a refund of a pull not drawn yet", vec![i], &[&stranger], E::NothingToRefund);
    let some = assets[0];
    let i = w.settle_ix(&stranger.pubkey(), id, 0, some, w.to_usdc(&w.position(&some).unwrap().depositor));
    w.fails_with("a settlement of a pull not drawn yet", vec![i], &[&stranger], E::BadRequestState);
    let i = w.fulfill_fallback_ix(&stranger.pubkey(), id);
    w.fails_with("the fallback before the pull's fallback slot", vec![i], &[&stranger], E::FallbackNotReady);
    let i = w.fulfill_beacon_ix(&stranger.pubkey(), id, w.beacon_signature_of(&w.request(id).unwrap()));
    w.fails_with("the beacon while the pull can still be proven", vec![i], &[&stranger], E::FallbackNotReady);
    let i = w.fulfill_ix(&stranger.pubkey(), id, w.proof_of(id), true);
    w.fails_with("a proof in the pull's own slot, its hash not yet in SlotHashes", vec![i], &[&stranger], E::SeedNotReady);
    w.warp(1);
    let i = w.fulfill_ix(&stranger.pubkey(), id, w.proof_of(id), false);
    w.fails_with("a proof without the pages its draw lands on", vec![i], &[&stranger], E::MissingPage);
    assert!(w.prove_next(), "draw: {}", w.last_err);

    // A live collectible, in its slot: not held, not parked, not leaving, not on another page.
    let live = assets.iter().copied().find(|a| w.position(a).is_some_and(|p| p.status == LIVE && w.in_slot(a, &p))).unwrap();
    let pos = w.position(&live).unwrap();
    let owner = w.wallet(&pos.depositor).unwrap().insecure_clone();
    let i = w.relist_ix(&owner.pubkey(), live);
    w.fails_with("relist a collectible in the draw", vec![i], &[&owner], E::NotHeld);
    let i = w.reload_ix(&stranger.pubkey(), live, w.pages()[pos.page as usize]);
    w.fails_with("reload a collectible in the draw", vec![i], &[&stranger], E::NotParked);
    let i = w.strand_parked_ix(&stranger.pubkey(), live);
    w.fails_with("strand a collectible in the draw as parked", vec![i], &[&stranger], E::NotParked);
    let i = w.strand_leaving_ix(&stranger.pubkey(), live, w.to_usdc(&pos.depositor));
    w.fails_with("strand a collectible in the draw as leaving", vec![i], &[&stranger], E::NotLeaving);
    let other = w.pages()[(pos.page as usize + 1) % 2];
    let i = w.set_value_ix(&pricer.pubkey(), live, Some(other), pos.value, pos.value);
    w.fails_with("a price in the draw against another page", vec![i], &[&pricer], E::WrongPage);
    w.check(1);
    w.drain();
    w.check(2);
}

/// A release recorded from a buffer of nothing but zeros (its code empty once
/// the zeroed tail is cut) records the hash of no code. The cut stops at the
/// buffer's header, even when the header's last byte (the last byte of the
/// authority's key) is zero too.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn a_release_from_a_buffer_of_zeros_records_the_hash_of_no_code() {
    const SEED: u64 = 0x5eed_0000_0000_0002;
    let fix = fixtures();
    let mut w = setup(&fix, SEED);
    // An upgrade authority whose key ends in a zero byte.
    let upgrader = loop {
        let k = w.keys.keypair();
        if k.pubkey().to_bytes()[31] == 0 { break k; }
    };
    w.svm.airdrop(&upgrader.pubkey(), 10_000_000_000).unwrap();
    let program_data = w.program_data();
    let mut pd = w.svm.get_account(&program_data).unwrap();
    let header = bincode::serialize(&UpgradeableLoaderState::ProgramData { slot: 0, upgrade_authority_address: Some(upgrader.pubkey()) }).unwrap();
    pd.data[..header.len()].copy_from_slice(&header);
    w.svm.set_account(program_data, pd).unwrap();
    // Its buffer: the header (tag, authority), then only zeros.
    let mut data = bincode::serialize(&UpgradeableLoaderState::Buffer { authority_address: Some(upgrader.pubkey()) }).unwrap();
    assert_eq!(data[data.len() - 1], 0);
    data.extend([0u8; 256]);
    let buffer = Pubkey::new_unique();
    let lamports = w.svm.minimum_balance_for_rent_exemption(data.len());
    w.svm.set_account(buffer, Account { lamports, data, owner: bpf_loader_upgradeable::ID, executable: false, rent_epoch: 0 }).unwrap();
    let no_code = solana_sha256_hasher::hashv(&[&[]]).to_bytes();
    let index = w.config().release_count;
    let release = w.release_key(index);
    let mut version = [0u8; 16];
    version[..5].copy_from_slice(b"1.0.2");
    let i = w.record_release_ix(&upgrader.pubkey(), buffer,
        args::RecordRelease { version, commit: [7u8; 20], binary_hash: no_code, notes: "Nothing deployed: a buffer never written.".to_string() });
    assert!(w.send("record_release", vec![i], &[&upgrader]), "record_release of a buffer of zeros: {}", w.last_err);
    let r: Release = w.anchor(&release).unwrap();
    assert_eq!((r.index, r.binary_hash, r.buffer), (index, no_code, buffer));
}

/// A withdrawal waits STRAND_AFTER_SECS from its own start (waiting_since) before
/// anyone but the keeper may set it aside (strand_leaving), not from the start of
/// the oldest one waiting.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn a_withdrawal_is_set_aside_only_after_its_own_wait() {
    const SEED: u64 = 0x5eed_0000_0000_0005;
    let fix = fixtures();
    let mut w = setup(&fix, SEED);
    let player = w.actors[0].insecure_clone();
    let stranger = w.attacker.insecure_clone();
    let assets = w.pool_of(9, 100 * USD);
    // A pull waits; one withdrawal now, two more 20 seconds later (before the pull's proof is due).
    assert!(w.pull(&player, 1), "pull: {}", w.last_err);
    let withdraw = |w: &mut World, a: Pubkey| {
        let owner = w.wallet(&w.position(&a).unwrap().depositor).unwrap().insecure_clone();
        let i = w.withdraw_ix(&owner.pubkey(), a);
        assert!(w.send("withdraw", vec![i], &[&owner]), "withdraw: {}", w.last_err);
        assert_eq!(w.position(&a).unwrap().status, LEAVING, "not LEAVING");
    };
    withdraw(&mut w, assets[0]);
    let t0 = w.now();
    w.warp(20);
    withdraw(&mut w, assets[1]);
    withdraw(&mut w, assets[2]);
    let t1 = w.now();
    assert!(w.prove_next(), "draw: {}", w.last_err);
    assert_eq!(w.config().leaving_since, t0);
    // The draw took at most one of them. A later one always remains, and the first one unless it was drawn.
    let drawn = w.request(w.config().next_fulfill_id - 1).unwrap().draws[0].asset;
    let leaving: Vec<Pubkey> = assets[..3].iter().copied().filter(|a| *a != drawn).collect();
    assert!(leaving.len() >= 2 && leaving.iter().all(|a| w.position(a).unwrap().status == LEAVING));
    let first = leaving.iter().copied().find(|a| w.position(a).unwrap().waiting_since == t0);
    let late = *leaving.iter().find(|a| w.position(a).unwrap().waiting_since == t1).unwrap();
    let strand = |w: &World, a: Pubkey| w.strand_leaving_ix(&stranger.pubkey(), a, w.to_usdc(&w.position(&a).unwrap().depositor));
    // A second before the oldest has waited its time: neither.
    w.warp(t0 + vgacha::STRAND_AFTER_SECS - 1 - w.now());
    if let Some(first) = first {
        let i = strand(&w, first);
        w.fails_with("strand the first withdrawal a second before its wait is over", vec![i], &[&stranger], E::TooSoonToStrand);
    }
    let i = strand(&w, late);
    w.fails_with("strand a later withdrawal before the oldest has waited", vec![i], &[&stranger], E::TooSoonToStrand);
    // Once the first has waited its time it goes; the later one waits its own time.
    w.warp(1);
    if let Some(first) = first {
        let i = strand(&w, first);
        assert!(w.send("strand_leaving", vec![i], &[&stranger]), "strand_leaving after its own wait: {}", w.last_err);
        assert_eq!(w.position(&first).unwrap().status, STUCK);
    }
    let i = strand(&w, late);
    w.fails_with("strand a later withdrawal on the oldest's wait", vec![i], &[&stranger], E::TooSoonToStrand);
    w.warp(t1 + vgacha::STRAND_AFTER_SECS - 1 - w.now());
    let i = strand(&w, late);
    w.fails_with("strand a later withdrawal a second before its own wait is over", vec![i], &[&stranger], E::TooSoonToStrand);
    w.warp(1);
    let i = strand(&w, late);
    assert!(w.send("strand_leaving", vec![i], &[&stranger]), "strand_leaving after its own wait: {}", w.last_err);
    assert_eq!(w.position(&late).unwrap().status, STUCK);
    w.check(1);
}

/// A collectible its issuer froze, out of the draw, stays its depositor's: it
/// cannot leave while it is frozen, says so, and leaves once it is thawed,
/// with no other count of the pool touched.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn a_frozen_collectible_leaves_once_its_issuer_thaws_it() {
    const SEED: u64 = 0x5eed_0000_0000_0006;
    let fix = fixtures();
    let mut w = setup(&fix, SEED);
    let stranger = w.attacker.insecure_clone();
    let assets = w.pool_of(9, 100 * USD);
    let asset = *assets.iter().find(|a| w.issuer_freezes(**a)).expect("a collection with a frozen collectible in the fixtures");
    let pos = w.position(&asset).unwrap();
    let owner = w.wallet(&pos.depositor).unwrap().insecure_clone();
    let i = w.evict_ix(&stranger.pubkey(), asset, w.to_usdc(&pos.depositor));
    assert!(w.send("evict_blocked", vec![i], &[&stranger]), "evict_blocked: {}", w.last_err);
    assert_eq!(w.position(&asset).unwrap().status, STUCK);
    let i = w.withdraw_ix(&owner.pubkey(), asset);
    w.fails_with("withdraw a collectible still frozen", vec![i], &[&owner], E::StillFrozen);
    let counts = |w: &World| { let c = w.config(); (c.active_count, c.pricing_count, c.held_count, c.resting_count, c.leaving_count, c.pending_collectibles) };
    let before = counts(&w);
    let c = w.collectibles.iter_mut().find(|c| c.asset == asset).unwrap();
    let thawed = c.saved.take().unwrap();
    let mut acct = w.svm.get_account(&asset).unwrap();
    acct.data = thawed;
    w.svm.set_account(asset, acct).unwrap();
    let i = w.withdraw_ix(&owner.pubkey(), asset);
    assert!(w.send("withdraw", vec![i], &[&owner]), "withdraw once thawed: {}", w.last_err);
    assert_eq!((w.holder(&asset), w.position(&asset).is_none(), counts(&w)), (owner.pubkey(), true, before));
    w.check(1);
}

/// Whoever settles a draw is repaid for the USDC account it makes the
/// depositor out of that collectible's own rent, and the depositor gets
/// exactly the rest, with more of the pull still to settle or none.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn a_settler_is_repaid_from_the_collectibles_own_rent() {
    const SEED: u64 = 0x5eed_0000_0000_0007;
    let fix = fixtures();
    let mut w = setup(&fix, SEED);
    let player = w.actors[0].insecure_clone();
    // Each collectible from a wallet with no USDC account yet.
    let spares: Vec<_> = w.spare_core(&fix).into_iter().take(6).collect();
    assert_eq!(spares.len(), 6, "too few spare collectibles in the fixtures");
    let pricer = w.pricer.insecure_clone();
    for spare in spares {
        let owner = w.new_wallet();
        let asset = w.take_spare(spare, &owner.pubkey());
        w.admit_every_collection();
        w.deposit_held(asset);
        let i = w.value_ix(asset, 100 * USD, 0);
        assert!(w.send("set_value", vec![i], &[&pricer]), "set_value: {}", w.last_err);
    }
    assert!(w.pull(&player, 3), "pull: {}", w.last_err);
    w.warp(1);
    assert!(w.prove_next(), "draw: {}", w.last_err);
    // `settle` checks, to the lamport, what the settler spent and the depositor got.
    for _ in 0..3 { w.settle(); }
    assert_eq!(w.noted("settle: made the depositor's USDC account"), 3);
    w.check(1);
}

/// disallow_collection announces what it closed (CollectionDisallowed, which
/// the SDK's event reader decodes) as it closes the admission.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn disallowing_a_collection_is_announced() {
    const SEED: u64 = 0x5eed_0000_0000_0006;
    let fix = fixtures();
    let mut w = setup(&fix, SEED);
    let admin = w.admin.insecure_clone();
    let collection = w.collectibles[0].collection;
    let i = w.disallow_collection_ix(&admin.pubkey(), &collection);
    assert!(w.send("disallow_collection", vec![i], &[&admin]), "disallow_collection: {}", w.last_err);
    let announced: Vec<Pubkey> = events::<vgacha::CollectionDisallowed>(&w.last_logs).iter().map(|e| e.collection).collect();
    assert_eq!(announced, vec![collection]);
    assert!(w.data(&w.allowed_key(&collection)).is_none(), "the admission is still open");
}
