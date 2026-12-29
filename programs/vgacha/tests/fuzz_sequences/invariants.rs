//! What holds after every step (`check`), and the exit every run ends with
//! (`drain`): from whatever state the run left, everyone gets out.

use super::*;

impl World {
    /// The pool's invariants, checked against the chain after every step: USDC
    /// neither created nor destroyed, every counter equal to what the positions
    /// and requests add up to, custody matching the positions, the draw's trees
    /// consistent, the vault holding at least everything it owes, and the root and
    /// pages at or above their rent-exempt minimum.
    pub fn check(&self, step: usize) {
        let cfg = self.config();
        let at = |what: &str| format!("step {step}: {what}");
        // USDC conservation.
        let mut total = self.balance(&self.vault()) + self.balance(&self.treasury);
        for t in self.usdc_of.values().chain(&self.old_treasuries) { total += self.balance(t); }
        assert_eq!(total, self.total_usdc, "{}", at("USDC created or destroyed"));
        assert!(cfg.keeper_allowance <= cfg.keeper_allowance_max, "{}", at("the keeper's allowance over its max"));
        // Requests.
        let mut drawn_acc: BTreeMap<Pubkey, (u128, u128)> = BTreeMap::new();
        let (mut awaiting, mut awaiting_collectibles, mut pending_price) = (0u32, 0u32, 0u64);
        for id in &self.open_requests {
            let Some(r) = self.request(*id) else { continue };
            if r.status == REQ_AWAITING { awaiting += 1; awaiting_collectibles += r.count as u32; pending_price += r.price; }
            else {
                // Each unsettled collectible owes its depositor its earnings up to its draw.
                for (i, d) in r.draws.iter().enumerate().take(r.count as usize) { if !d.settled { drawn_acc.insert(d.asset, (r.draw_acc[i], r.draw_premium_acc[i])); } }
                // What the pull paid but was not charged is owed to the player.
                pending_price += r.refund;
            }
        }
        assert_eq!(cfg.pending_requests, awaiting, "{}", at("pending_requests"));
        assert_eq!(cfg.pending_collectibles, awaiting_collectibles, "{}", at("pending_collectibles"));
        // Positions, the draw tree and custody.
        let root = self.root();
        let pages = self.pages();
        let (mut value, mut liabilities, mut weight, mut premium_weights, mut live) = (0u64, 0u128, 0u64, 0u64, 0u32);
        let mut by_status = [0u32; 7];
        for c in &self.collectibles {
            let pos = self.position(&c.asset);
            let held = self.holder(&c.asset) == self.authority();
            if c.taken {
                assert!(!held, "{}", at("a collectible its issuer took is still in custody"));
            } else {
                assert_eq!(held, pos.is_some(), "{}", at(&format!("custody of {} without the matching position", c.asset)));
            }
            let Some(p) = pos else { continue };
            value += p.value;
            by_status[p.status as usize] += 1;
            if p.status == RESTING {
                let page = self.page(&pages[p.page as usize]);
                assert_ne!(page.occupant[p.slot as usize], c.asset.to_bytes(), "{}", at("a resting collectible still holds a slot"));
            }
            if p.status == PRICING || p.status == STUCK {
                assert_eq!(p.value, 0, "{}", at("a collectible waiting for its value, or stuck, carries one"));
            }
            if in_draw(&p) {
                let (acc, premium_acc) = drawn_acc.get(&c.asset).copied().unwrap_or((cfg.acc_per_position, cfg.acc_per_premium_weight));
                liabilities += earned(acc, premium_acc, &p) as u128;
                let page = self.page(&pages[p.page as usize]);
                if page.occupant[p.slot as usize] == c.asset.to_bytes() {
                    weight += p.weight;
                    premium_weights += premium_weight(p.weight);
                    live += 1;
                }
            } else {
                assert_eq!(p.premium_carry, 0, "{}", at("a collectible out of the draw carries premium"));
            }
        }
        assert_eq!(cfg.total_value, value, "{}", at("total_value"));
        assert_eq!(cfg.pricing_count, by_status[PRICING as usize], "{}", at("pricing_count against the collectibles waiting for a value"));
        let leaving = by_status[LEAVING as usize];
        assert_eq!(cfg.leaving_count, leaving, "{}", at("leaving_count against the positions leaving"));
        assert_eq!(cfg.leaving_since == 0, leaving == 0, "{}", at("leaving_since set exactly while a position is leaving"));
        let parked = by_status[PARKED as usize];
        assert_eq!(cfg.parked_count, parked, "{}", at("parked_count against the positions parked"));
        assert_eq!(cfg.parked_since == 0, parked == 0, "{}", at("parked_since set exactly while a position is parked"));
        assert_eq!(cfg.held_count, by_status[HELD as usize], "{}", at("held_count against the positions held"));
        assert_eq!(cfg.resting_count, by_status[RESTING as usize], "{}", at("resting_count against the positions resting"));
        // Freed-slot bookkeeping: slots ever used (every page but the last in
        // full, the last up to next_unused) minus occupied slots must equal the
        // freed slots recorded on the pages.
        let last = pages.last().map(|k| self.page(k).next_unused).unwrap_or(0) as u64;
        let used = (pages.len() as u64 - 1) * cfg.page_slots as u64 + last;
        let freed_on_pages: u64 = pages.iter().map(|k| self.page(k).free_len as u64).sum();
        assert_eq!(used - cfg.active_count as u64, freed_on_pages, "{}", at("the freed slots counted from the pages against the slots used less those occupied"));
        assert_eq!(cfg.total_weight, weight, "{}", at("total_weight against the live positions"));
        assert_eq!(cfg.total_premium_weight, premium_weights, "{}", at("total_premium_weight against the live positions"));
        assert_eq!(cfg.active_count, live, "{}", at("active_count"));
        let fw_total = |tree: &[u64], n: usize| { let (mut i, mut s) = (n, 0u64); while i > 0 { s += tree[i]; i -= i & i.wrapping_neg(); } s };
        assert_eq!(fw_total(&root.tree, vgacha::MAX_PAGES), cfg.total_weight, "{}", at("root tree total"));
        for (i, p) in pages.iter().enumerate() {
            let page = self.page(p);
            let leaf = fw_total(&root.tree, i + 1) - fw_total(&root.tree, i);
            assert_eq!(fw_total(&page.tree, cfg.page_slots as usize), leaf, "{}", at(&format!("page {i} total against its root leaf")));
        }
        liabilities += pending_price as u128;
        // Fees not yet swept are also held by the vault.
        liabilities += cfg.fees_owed as u128;
        // As are earnings owed to wallets whose accounts could not receive them.
        let in_owed: u64 = self.actors.iter().chain([&self.attacker]).map(|a| self.owed_amount(&a.pubkey())).sum();
        assert_eq!(cfg.owed_total, in_owed, "{}", at("owed_total against the Owed accounts"));
        liabilities += cfg.owed_total as u128;
        assert!(self.balance(&self.vault()) as u128 >= liabilities, "{}", at(&format!("insolvent: vault {} < liabilities {liabilities}", self.balance(&self.vault()))));
        // The root and every page hold at least their rent-exempt minimum: at the
        // current rent while it has never fallen, else at the lowest it has been
        // (reclaim_rent takes them down to the minimum of its moment, never under).
        let mut low = self.svm.get_sysvar::<Rent>();
        low.lamports_per_byte = low.lamports_per_byte.min(self.rent_low);
        for k in std::iter::once(self.root).chain(pages.iter().copied()) {
            let a = self.svm.get_account(&k).unwrap();
            assert!(a.lamports >= low.minimum_balance(a.data.len()), "{}", at(&format!("{k} holds {} lamports, under its minimum {}", a.lamports, low.minimum_balance(a.data.len()))));
        }
    }

    /// Ends every run: no new pulls, every pending pull drawn (by proof while
    /// accepted, otherwise by the beacon or the fallback), every drawn collectible settled,
    /// every position withdrawn by its owner. From any state the run left,
    /// everyone must be able to exit: every collectible back in a wallet, every
    /// count at zero, and only rounding dust left in the vault. A state nobody
    /// can exit fails here. Returns that dust.
    pub fn drain(&mut self) -> u64 {
        let attacker = self.attacker.insecure_clone();
        // A freeze expires on its own; start the drain after it does.
        let until = self.config().frozen_until;
        if self.now() < until { self.warp(until - self.now()); }
        // 1. Draw every pending pull.
        self.draw_all_pending();
        // 2. Settle every drawn collectible.
        for id in self.open_requests.clone() {
            let Some(req) = self.request(id) else { self.open_requests.remove(&id); continue };
            if req.status != REQ_DRAWN { continue; }
            for index in 0..req.count as usize {
                if req.draws[index].settled { continue; }
                let asset = req.draws[index].asset;
                let to = self.pay_to(&self.position(&asset).unwrap().depositor);
                let i = self.settle_ix(&attacker.pubkey(), id, index, asset, to);
                assert!(self.send("drain: settle", vec![i], &[&attacker]), "a drawn collectible could not be settled");
            }
            // Refund what was paid but not charged; the request then closes.
            if let Some(req) = self.request(id).filter(|r| r.refund > 0) {
                // A player without a USDC account creates one first (the refund waits for it).
                if let Some(k) = self.wallet(&req.player).map(|k| k.insecure_clone()) { self.mend_usdc_account_of(&k.pubkey()); self.own_usdc_account(&k); }
                let i = self.refund_ix(&attacker.pubkey(), id, self.usdc_of[&req.player]);
                assert!(self.send("drain: refund_pull", vec![i], &[&attacker]), "a drawn pull's refund could not be paid");
            }
            assert!(self.request(id).is_none(), "a fully settled and refunded pull did not close");
            self.open_requests.remove(&id);
        }
        // Issuers thaw what they froze, so STUCK collectibles can be withdrawn.
        for i in 0..self.collectibles.len() {
            if let Some(d) = self.collectibles[i].saved.take() {
                let asset = self.collectibles[i].asset;
                let mut acct = self.svm.get_account(&asset).unwrap();
                acct.data = d;
                self.svm.set_account(asset, acct).unwrap();
            }
        }
        // 3. Every owner withdraws every position: one in the draw is requested
        //    on the first pass and completed (finish_withdraw) on the next.
        // Owners first fix their spoiled USDC accounts (a wallet withdrawing its
        // own collectible chooses a working account).
        let everyone: Vec<Keypair> = self.actors.iter().chain([&self.attacker]).map(|a| a.insecure_clone()).collect();
        for k in &everyone { self.mend_usdc_account_of(&k.pubkey()); }
        for _ in 0..3 {
            let held = self.positions();
            if held.is_empty() { break; }
            for (asset, pos) in held {
                let owner = self.wallet(&pos.depositor).expect("a position whose owner the run does not know").insecure_clone();
                if pos.status == LEAVING {
                    // Already requested: anyone completes it; collectible and funds go to the owner.
                    let to = self.pay_to(&pos.depositor);
                    let f = self.finish_withdraw_ix(&attacker.pubkey(), asset, to);
                    assert!(self.send("drain: finish_withdraw", vec![f], &[&attacker]), "a withdrawal could not be completed");
                } else {
                    // A wallet without a USDC account creates one at its own cost before withdrawing.
                    self.own_usdc_account(&owner);
                    let i = self.withdraw_ix(&owner.pubkey(), asset);
                    assert!(self.send("drain: withdraw", vec![i], &[&owner]), "a position could not be taken out by its owner (status {})", pos.status);
                }
                if self.position(&asset).is_none() && !self.collectible(&asset).taken {
                    assert_eq!(self.holder(&asset), owner.pubkey(), "a collectible taken out did not reach its owner");
                }
            }
        }
        // Everyone has exited.
        for c in &self.collectibles {
            assert!(self.position(&c.asset).is_none(), "a position is left after everyone took theirs out");
            assert_ne!(self.holder(&c.asset), self.authority(), "a collectible is left in the pool's custody");
        }
        // Each owner claims what is owed (fixing accounts spoiled during the
        // completions above first).
        for k in &everyone {
            self.mend_usdc_account_of(&k.pubkey());
            self.own_usdc_account(k);
            if self.owed_amount(&k.pubkey()) > 0 { self.claim_owed_by(k); }
        }
        assert_eq!(self.config().owed_total, 0, "earnings still owed after every owner claimed");
        let cfg = self.config();
        assert_eq!((cfg.active_count, cfg.total_weight, cfg.total_value), (0, 0, 0), "the draw is not empty after everyone left");
        assert_eq!((cfg.pending_requests, cfg.pending_collectibles, cfg.pricing_count, cfg.leaving_count, cfg.parked_count), (0, 0, 0, 0, 0), "a count is not back at zero");
        // Sweep fees to the treasury. The admin first unsets the keeper, so the
        // sweep keeps no allowance in reserve.
        let admin = self.admin.insecure_clone();
        let i = self.set_keeper_ix(&admin.pubkey(), Pubkey::default(), 0, 0, 0);
        assert!(self.send("set_keeper", vec![i], &[&admin]), "turning the keeper off: {}", self.last_err);
        self.sweep_fees();
        assert_eq!(self.config().fees_owed, 0, "fees still owed after the last sweep, with no keeper");
        // Only rounding dust remains, since each payout rounds down by less than one base unit.
        let dust = self.balance(&self.vault());
        assert!(dust < 10_000, "the vault kept {dust} base units after everyone was paid out (more than rounding)");
        dust
    }
}
