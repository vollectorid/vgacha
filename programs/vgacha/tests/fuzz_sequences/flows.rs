//! Multi-step helpers the actions and the targeted tests share. They open a
//! page, draw every pending pull, make a plain pull or a deposit, make, close
//! and mend USDC accounts, and drive the pool to a state a test needs.

use super::*;

impl World {
    /// A page with room for a first value, which is the first with a freed slot,
    /// else the last page if it has a never-used slot, else a new page added by
    /// the actor at `payer_index`. On the way, an attacker tries to add that page without
    /// its signature, to be paid the rent of a page someone else made.
    pub fn roomy_page(&mut self, payer_index: usize) -> Option<Pubkey> {
        let pages = self.pages();
        if let Some(p) = pages.iter().find(|p| self.page(p).free_len > 0) {
            return Some(*p);
        }
        let last = *pages.last().unwrap();
        if (self.page(&last).next_unused as u32) < self.config().page_slots {
            return Some(last);
        }
        let payer = self.actors[payer_index].insecure_clone();
        let (i, fresh) = self.add_page_ix(&payer.pubkey(), last);
        let attacker = self.attacker.insecure_clone();
        let mut unsigned = i.clone();
        for m in unsigned.accounts.iter_mut().filter(|m| m.pubkey == fresh.pubkey()) { m.is_signer = false; }
        unsigned.accounts[0] = AccountMeta::new(attacker.pubkey(), true);
        self.must_fail("attack: add a page another made, without its key, to be paid its rent", vec![unsigned], &[&attacker]);
        self.send("add_page", vec![i], &[&payer, &fresh]).then_some(fresh.pubkey())
    }

    /// Draws every pending pull: by proof while one is accepted, otherwise by its
    /// beacon round, or the fallback where the beacon does not draw it.
    pub fn draw_all_pending(&mut self) {
        let attacker = self.attacker.insecure_clone();
        loop {
            let cfg = self.config();
            if cfg.next_fulfill_id >= cfg.next_request_id { break; }
            let id = cfg.next_fulfill_id;
            let req = self.request(id).unwrap();
            let i = self.fulfill_ix(&attacker.pubkey(), id, self.proof_of(id), true);
            if self.send("drain: fulfill_pull", vec![i], &[&attacker]) { continue; }
            // Proof refused (slot hash gone, or too late): wait for the beacon or the fallback.
            while !(self.drawable(&req).beacon || self.drawable(&req).fallback) { self.warp(1); }
            let (label, i) = if self.drawable(&req).beacon {
                ("drain: fulfill_beacon", self.fulfill_beacon_ix(&attacker.pubkey(), id, self.beacon_signature_of(&req)))
            } else {
                ("drain: fulfill_fallback", self.fulfill_fallback_ix(&attacker.pubkey(), id))
            };
            assert!(self.send(label, vec![i], &[&attacker]), "{label}: a pending pull could not be drawn: {}", self.last_err);
        }
    }

    /// Draws the oldest waiting pull by proof, a slot later so its slot hash is
    /// in SlotHashes; returns whether it went through.
    pub fn prove_next(&mut self) -> bool {
        self.warp(1);
        let id = self.config().next_fulfill_id;
        let submitter = self.attacker.insecure_clone();
        let i = self.fulfill_ix(&submitter.pubkey(), id, self.proof_of(id), true);
        self.send("fulfill_pull", vec![i], &[&submitter])
    }

    /// A pull of `count` collectibles by `player`, at twice the live price as its
    /// maximum, recorded as the random pulls are; returns whether it went through.
    pub fn pull(&mut self, player: &Keypair, count: u8) -> bool {
        let cfg = self.config();
        let nonce = self.next_nonce(&player.pubkey());
        let i = self.pull_ix(&player.pubkey(), count, cfg.pull_price().unwrap() * 2, nonce);
        let ok = self.send("request_pull", vec![i], &[player]);
        if ok {
            self.request_keys.insert(cfg.next_request_id, self.pull_address(&player.pubkey(), nonce));
            self.open_requests.insert(cfg.next_request_id);
        } else {
            assert_eq!(self.next_nonce(&player.pubkey()), nonce, "a refused pull took the wallet's number");
        }
        ok
    }

    /// `owner` deposits a Core collectible it holds.
    pub fn deposit_core(&mut self, asset: Pubkey, owner: &Keypair) {
        let i = self.deposit_ix(&owner.pubkey(), asset, 0);
        assert!(self.send("deposit", vec![i], &[owner]), "deposit: {}", self.last_err);
    }
    /// The holder of `asset` deposits it.
    pub fn deposit_held(&mut self, asset: Pubkey) {
        let owner = self.wallet(&self.holder(&asset)).expect("a collectible in a wallet of the run").insecure_clone();
        self.deposit_core(asset, &owner);
    }
    /// `n` Core collectibles from the actors' wallets deposited and valued at `value` each.
    pub fn pool_of(&mut self, n: usize, value: u64) -> Vec<Pubkey> {
        let pricer = self.pricer.insecure_clone();
        let assets: Vec<Pubkey> = self.core_in_wallets().into_iter().take(n).collect();
        assert_eq!(assets.len(), n, "too few Core collectibles in the wallets");
        for a in &assets {
            self.deposit_held(*a);
            let i = self.value_ix(*a, value, 0);
            assert!(self.send("set_value", vec![i], &[&pricer]), "set_value: {}", self.last_err);
        }
        assets
    }

    /// The admin admits every collection the run's collectibles come from.
    pub fn admit_every_collection(&mut self) {
        let admin = self.admin.insecure_clone();
        let cols: BTreeMap<Pubkey, u8> = self.collectibles.iter().map(|c| (c.collection, c.kind)).collect();
        for (col, kind) in cols {
            if self.data(&self.allowed_key(&col)).is_some() { continue; }
            let i = self.allow_collection_ix(&admin.pubkey(), col, kind);
            assert!(self.send("allow_collection", vec![i], &[&admin]), "allow_collection: {}", self.last_err);
        }
    }

    /// The price authority ends its reprice window, if one is recorded open.
    pub fn end_reprice_window_if_open(&mut self) {
        if self.config().reprice_since == 0 || self.frozen() { return; }
        let pricer = self.pricer.insecure_clone();
        let i = self.reprice_window_ix(&pricer.pubkey(), false);
        assert!(self.send("end_reprice_window", vec![i], &[&pricer]), "end_reprice_window: {}", self.last_err);
    }

    /// Drives the pool to a state with a drawn collectible not yet settled;
    /// returns whether it got there.
    pub fn with_a_draw_to_settle(&mut self) -> bool {
        let drawn = |w: &Self| w.open_requests.iter().any(|id| w.request(*id)
            .is_some_and(|r| r.status == REQ_DRAWN && r.draws[..r.count as usize].iter().any(|d| !d.settled)));
        for _ in 0..200 {
            self.settle_draws_on_their_way_out();
            if drawn(self) { return true; }
            self.deposit();
            self.set_value();
            // Parked collectibles go back in first (new pulls wait for them past the grace, ParkedFirst).
            self.reload_parked();
            // Queued exits first (new pulls wait for them, ExitsFirst).
            self.finish_withdraw();
            self.request_pull();
            // A slot later, so the pull's slot hash is in SlotHashes.
            self.warp(1);
            self.fulfill_pull();
            self.draw_late();
        }
        self.settle_draws_on_their_way_out();
        drawn(self)
    }

    /// Settles every drawn collectible whose depositor was withdrawing it, as the
    /// bot does within seconds. One left unsettled cannot leave (it is the
    /// player's once settled), so it would hold the exits queue, and every new
    /// pull behind it past the grace (ExitsFirst), for as long as a test keeps its draw open.
    pub fn settle_draws_on_their_way_out(&mut self) {
        let bot = self.attacker.insecure_clone();
        for id in self.open_requests.clone() {
            let Some(r) = self.request(id) else { continue };
            if r.status != REQ_DRAWN { continue; }
            for i in 0..r.count as usize {
                if r.draws[i].settled || !self.position(&r.draws[i].asset).is_some_and(|p| p.status == LEAVING) { continue; }
                let ix = self.settle_draw_ix(&bot.pubkey(), id, i);
                assert!(self.send("settle", vec![ix], &[&bot]), "settle a drawn collectible on its way out: {}", self.last_err);
            }
        }
    }

    /// Drives the pool to a random state with a pull awaiting its draw; returns its id.
    pub fn with_a_pull_waiting(&mut self) -> Option<u64> {
        // A reprice window left open by the random run would hold every pull back, so
        // the price authority ends it, as the bot does once its reprices are in.
        self.end_reprice_window_if_open();
        for _ in 0..400 {
            match self.rng.below(10) { 0..=3 => self.deposit(), 4..=6 => self.set_value(), 7 => self.reload_parked(), _ => self.request_pull() }
        }
        for _ in 0..50 {
            if self.config().next_fulfill_id < self.config().next_request_id { break; }
            self.deposit();
            self.set_value();
            self.request_pull();
        }
        let cfg = self.config();
        (cfg.next_fulfill_id < cfg.next_request_id).then_some(cfg.next_fulfill_id)
    }

    // USDC accounts.

    /// Creates the wallet's USDC account at its own cost, if missing.
    pub fn own_usdc_account(&mut self, owner: &Keypair) {
        self.usdc_account_for(owner, &owner.pubkey());
    }

    /// Creates `owner`'s USDC account, paid by `payer`, if missing (the keeper
    /// does this before a strand or an eviction).
    pub fn usdc_account_for(&mut self, payer: &Keypair, owner: &Pubkey) {
        let to = self.usdc_of[owner];
        if self.lamports(&to) > 0 { return; }
        let i = create_token_account_ix(&payer.pubkey(), &to, owner, &self.usdc);
        assert!(self.send("make a USDC account", vec![i], &[payer]), "a USDC account could not be made: {}", self.last_err);
    }

    /// Wallet `k` empties and closes its USDC account; from then on its USDC goes
    /// to its associated token account, made when needed.
    pub fn lose_usdc_account_of(&mut self, k: &Pubkey) {
        let k = *k;
        let old = self.usdc_of[&k];
        self.total_usdc -= self.balance(&old);
        self.svm.set_account(old, Account::default()).unwrap();
        let ata = vgacha::tm::ata(&k, &self.usdc);
        if old == ata { return; }
        if let Some(t) = self.svm.get_account(&ata).filter(|a| a.lamports > 0) {
            // That account already exists, so it closes too.
            self.total_usdc -= token_amount(&t.data);
            self.svm.set_account(ata, Account::default()).unwrap();
        }
        self.usdc_of.insert(k, ata);
        self.note("a wallet closed its USDC account");
    }

    /// Fixes a spoiled USDC account: thawed, or ownership returned.
    pub fn mend_usdc_account_of(&mut self, k: &Pubkey) {
        if !self.spoiled(k) { return; }
        let t = self.usdc_of[k];
        let mut a = self.svm.get_account(&t).unwrap();
        a.data[TOKEN_OWNER].copy_from_slice(k.as_ref());
        a.data[TOKEN_STATE] = TOKEN_INITIALIZED;
        self.svm.set_account(t, a).unwrap();
    }

    /// `w` claims everything its Owed account holds. It is paid in full, and a
    /// second claim is refused for having nothing.
    pub fn claim_owed_by(&mut self, w: &Keypair) {
        let k = w.pubkey();
        let (amount, before, total) = (self.owed_amount(&k), self.balance(&self.usdc_of[&k]), self.config().owed_total);
        let i = self.claim_owed_ix(k, self.owed_key(&k), self.usdc_of[&k]);
        assert!(self.send("claim_owed", vec![i], &[w]), "a wallet could not claim what it is owed: {}", self.last_err);
        assert_eq!((self.balance(&self.usdc_of[&k]), self.owed_amount(&k), self.config().owed_total), (before + amount, 0, total - amount),
            "claim_owed did not pay exactly what was owed");
        let i = self.claim_owed_ix(k, self.owed_key(&k), self.usdc_of[&k]);
        self.fails_with("claim_owed twice", vec![i], &[w], E::NothingOwed);
    }
}
