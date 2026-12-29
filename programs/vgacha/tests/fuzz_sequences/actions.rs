//! The random actions, which are what depositors, players, the price authority,
//! the admin, the guardian, the keeper, issuers, attackers and the chain itself do.
//! Each sends its transactions, together with the attacks that must fail
//! around it, and checks the outcome against the model.

use super::*;

impl World {
    pub fn deposit(&mut self) {
        let c = &self.collectibles[self.rng.below(self.collectibles.len())];
        let (asset, frozen, kind) = (c.asset, c.frozen, c.kind);
        let owner = self.holder(&asset);
        let Some(w) = self.wallet(&owner).map(|k| k.insecure_clone()) else { return };
        let fund = self.lamports(&self.rent_fund());
        // Most deposits accept any value; some set a minimum (accept_min).
        let accept_min: u64 = if self.rng.chance(25) { (10 + self.rng.below(300) as u64) * USD } else { 0 };
        let i = self.deposit_ix(&owner, asset, accept_min);
        let ok = self.send(if kind == vgacha::KIND_PNFT { "deposit_pnft" } else { "deposit" }, vec![i], &[&w]);
        assert!(!(ok && frozen), "an issuer-frozen collectible entered the pool");
        if !ok { return; }
        assert_eq!(self.holder(&asset), self.authority(), "a deposited collectible is not in the pool's custody");
        let p = self.position(&asset).unwrap();
        assert!(p.status == PRICING && p.value == 0 && p.weight == 0, "a deposit did not wait for its value");
        let paid = self.lamports(&self.rent_fund()) - fund;
        assert!(paid > 0, "a deposit did not pay its slot's share");
        if !self.rent_drifts {
            let share = slot_share(&self.svm.get_sysvar::<Rent>(), self.config().page_slots);
            assert_eq!(paid, share, "a deposit paid other than its slot's share of a page's rent");
        }
    }

    /// The price authority values a collectible: in range, at and past the
    /// bounds, and beyond the daily factor. A stranger doing the same must fail.
    pub fn set_value(&mut self) {
        let yield_mode = self.yields.is_some();
        // With moving prices, half the valuations reprice a collectible already
        // in, up to 30% down or 40% up from the day's base, within the pool's bounds.
        let moving = self.yields.as_ref().is_some_and(|y| y.moving) && self.rng.chance(50);
        let Some((asset, pos)) = self.random_position(|p| if moving { p.status != STUCK && p.status != PRICING } else if yield_mode { p.status == PRICING } else { p.status != STUCK }) else { return };
        let cfg = self.config();
        let now = self.now();
        let value = if moving {
            (day_base(&pos, now) / 100 * (70 + self.rng.below(71) as u64)).clamp(cfg.min_value, cfg.max_value)
        } else if yield_mode {
            // A first value only, log-uniform from the entry minimum to $20,000
            // (cheap collectibles far more common, as in a real pool).
            let (lo, hi) = ((cfg.min_entry_value / USD) as f64, 20_000f64);
            let u = self.rng.below(1_000_000) as f64 / 1_000_000.0;
            ((lo.ln() + u * (hi.ln() - lo.ln())).exp() * USD as f64) as u64
        } else { match self.rng.below(17) {
            0 => cfg.min_value - 1,
            1 => cfg.min_value,
            2 => cfg.max_value + 1,
            3 => (5_000 + self.rng.below(20_000) as u64) * USD,
            // Past the daily factor (unless the day is over).
            4 if pos.value > 0 => pos.value * 2 + 1,
            5 if pos.value > 0 => (pos.value / 2).saturating_sub(1).max(cfg.min_value),
            6 if pos.value > 0 => pos.value * (50 + self.rng.below(150) as u64) / 100,
            // At the entry minimum and one unit below: refused for a first
            // valuation, allowed for a collectible already in the pool.
            12 => cfg.min_entry_value - 1,
            13 => cfg.min_entry_value,
            // Toward the resting line: as far down as the day's band allows, so a
            // falling price crosses it over a few days, as a market's would; and
            // the line itself, which stays.
            14 | 15 => {
                let under = rest_line(&cfg).saturating_sub(1).max(cfg.min_value);
                under.max(day_base(&pos, now).clamp(cfg.min_value, cfg.max_value).div_ceil(2))
            }
            16 => rest_line(&cfg).max(cfg.min_value),
            _ => (10 + self.rng.below(400) as u64) * USD,
        } };
        let page = self.price_page(&pos);
        let attacker = self.attacker.insecure_clone();
        let i = self.set_value_ix(&attacker.pubkey(), asset, page, value, pos.value);
        self.fails_with("attack: a stranger values a collectible", vec![i], &[&attacker], E::NotPriceAuthority);
        let pricer = self.pricer.insecure_clone();
        // Every price names the value it was built on (0 for a first value). One
        // built on another value (signed before a newer one landed, or for an
        // earlier deposit of the collectible) is refused, whatever it sets.
        if self.rng.chance(20) {
            let wrong = match self.rng.below(3) {
                0 => pos.value.wrapping_add(1 + self.rng.below(1_000) as u64),
                1 => pos.value.wrapping_sub(1),
                _ => if pos.value == 0 { (10 + self.rng.below(400) as u64) * USD } else { 0 },
            };
            let i = self.set_value_ix(&pricer.pubkey(), asset, page, value, wrong);
            self.fails_with("attack: a price built on a value the collectible no longer has", vec![i], &[&pricer], E::StaleValue);
        }
        let i = self.set_value_ix(&pricer.pubkey(), asset, page, value, pos.value);
        let ok = self.send("set_value", vec![i], &[&pricer]);
        assert!(ok || !self.refused_with(E::StaleValue), "a price built on the current value was refused as stale: {}", self.last_err);
        // A value outside the pool's bounds is refused for that reason first, whatever
        // the collectible's state; a first value inside them but under the entry
        // minimum, for that one (the collection still admitted).
        let first = pos.status == PRICING;
        if value < cfg.min_value {
            assert!(!ok && self.refused_with(E::ValueTooLow), "a value under the pool's minimum not refused as ValueTooLow: {}", self.last_err);
        } else if value > cfg.max_value {
            assert!(!ok && self.refused_with(E::ValueTooHigh), "a value over the pool's maximum not refused as ValueTooHigh: {}", self.last_err);
        } else if first && value < cfg.min_entry_value && self.data(&self.allowed_key(&pos.collection)).is_some() {
            assert!(!ok && self.refused_with(E::BelowEntryMinimum), "a first value under the entry minimum not refused as BelowEntryMinimum: {}", self.last_err);
        }
        if !ok { return; }
        assert!(value >= cfg.min_value && value <= cfg.max_value, "a value outside the pool's bounds was accepted");
        assert!(!first || value >= cfg.min_entry_value, "a collectible from a wallet entered under the entry minimum");
        assert!(!first || value >= pos.accept_min, "a collectible entered under the least its depositor accepted");
        if !first {
            // The entry minimum does not apply to revaluations.
            if value < cfg.min_entry_value { self.note("in the pool, revalued under the entry minimum"); }
            // The day's base, clamped to the bounds as they are now (governance may have moved them).
            let base = day_base(&pos, now).clamp(cfg.min_value, cfg.max_value);
            assert!(value <= base * 2 && value * 2 >= base, "a value moved past the day's factor: {base} -> {value}");
            assert!(!(cfg.pending_requests > 0 && in_draw(&pos)), "a collectible in the draw was revalued during a draw");
        }
        let after = self.position(&asset).unwrap();
        assert_eq!(after.value, value, "the value was not set");
        if first {
            assert_eq!(after.status, if cfg.pending_requests > 0 { PARKED } else { LIVE }, "a first value did not put the collectible in (or park it during a draw)");
        }
        if pos.status == RESTING {
            // Back at the resting line or above it: parked, with no ask binding it
            // any more (it entered once).
            let back = !rests(value, &cfg);
            assert_eq!(after.status, if back { PARKED } else { RESTING }, "a resting collectible valued back at or above the resting line was not parked (or one under it was)");
            if back {
                assert_eq!(after.accept_min, 0, "a resting collectible parked on its return still carries an ask");
                self.note("resting, valued back at or above the resting line: parked");
                if value < cfg.min_entry_value { self.note("resting, valued back between the line and the entry minimum: parked"); }
            }
        }
        // An older price, built on the value this one replaced, landing after it
        // (or this one resent) is refused once the value moved.
        if value != pos.value && self.rng.chance(30) {
            let i = self.set_value_ix(&pricer.pubkey(), asset, page, value, pos.value);
            self.fails_with("attack: an older price lands after a newer one", vec![i], &[&pricer], E::StaleValue);
            assert_eq!(self.position(&asset).unwrap().value, value, "an older price overwrote a newer one");
        }
    }

    /// The price authority's reprice window. Only it may open or end one; a
    /// window opens only REPRICE_COOLDOWN_SECS after the last one ended (by
    /// itself REPRICE_HOLD_SECS after it opened, or early), and ends only
    /// while recorded open. request_pull checks that no pull joins from its
    /// grace to its end.
    pub fn reprice_window(&mut self) {
        use vgacha::{REPRICE_COOLDOWN_SECS, REPRICE_HOLD_SECS};
        let pricer = self.pricer.insecure_clone();
        let stranger = self.attacker.insecure_clone();
        let admin = self.admin.insecure_clone();
        let open = self.rng.chance(60);
        let i = self.reprice_window_ix(&stranger.pubkey(), open);
        self.fails_with("attack: a stranger opens or ends a reprice window", vec![i], &[&stranger], E::NotPriceAuthority);
        if admin.pubkey() != pricer.pubkey() {
            let i = self.reprice_window_ix(&admin.pubkey(), open);
            self.fails_with("attack: the admin opens or ends a reprice window", vec![i], &[&admin], E::NotPriceAuthority);
        }
        let cfg = self.config();
        let now = self.now();
        let i = self.reprice_window_ix(&pricer.pubkey(), open);
        let ok = self.send(if open { "open_reprice_window" } else { "end_reprice_window" }, vec![i], &[&pricer]);
        let after = self.config();
        if open {
            let last_end = if cfg.reprice_since != 0 { cfg.reprice_since as i128 + REPRICE_HOLD_SECS as i128 } else { cfg.reprice_ended as i128 };
            let may = now as i128 >= last_end + REPRICE_COOLDOWN_SECS as i128;
            assert_eq!(ok, may, "a reprice window opened against its rule (since {}, ended {}, now {now}): {}", cfg.reprice_since, cfg.reprice_ended, self.last_err);
            if ok {
                assert_eq!(after.reprice_since, now.max(1), "the window does not start now");
            } else {
                assert!(self.refused_with(E::RepriceWindowTooSoon), "refused, but not as too soon: {}", self.last_err);
                assert_eq!((after.reprice_since, after.reprice_ended), (cfg.reprice_since, cfg.reprice_ended));
            }
        } else {
            assert_eq!(ok, cfg.reprice_since != 0, "a reprice window ended against its rule (since {}): {}", cfg.reprice_since, self.last_err);
            if ok {
                assert_eq!((after.reprice_since, after.reprice_ended), (0, now.min(cfg.reprice_since + REPRICE_HOLD_SECS)),
                    "the window did not end now (or at its own end, if it ran its course)");
            } else {
                assert!(self.refused_with(E::NoRepriceWindow), "refused, but not as no window: {}", self.last_err);
            }
        }
    }

    pub fn withdraw(&mut self, by_attacker: bool) {
        let Some((asset, pos)) = self.random_position(|_| true) else { return };
        let signer = if by_attacker { self.attacker.insecure_clone() } else {
            match self.wallet(&pos.depositor) { Some(k) => k.insecure_clone(), None => return }
        };
        let i = self.withdraw_ix(&signer.pubkey(), asset);
        if by_attacker && pos.depositor != signer.pubkey() {
            self.must_fail("attack: withdraw someone else's collectible", vec![i], &[&signer]);
        } else if self.send("withdraw", vec![i], &[&signer]) && in_draw(&pos) {
            // Withdrawing a collectible in the draw always waits for finish_withdraw, pull pending or not.
            assert_eq!(self.position(&asset).map(|p| p.status), Some(LEAVING), "a withdrawal of a collectible in the draw did not wait for finish_withdraw");
        }
    }

    /// Anyone completes a pending withdrawal once no draw is pending: the
    /// collectible and the funds go to the depositor, never the sender.
    pub fn finish_withdraw(&mut self) {
        let leaving = self.random_position(|p| p.status == LEAVING);
        let target = leaving.or_else(|| self.random_position(|p| p.status != LEAVING));
        let Some((asset, pos)) = target else { return };
        let caller = self.attacker.insecure_clone();
        let to = self.pay_to(&pos.depositor);
        if pos.status != LEAVING {
            let i = self.finish_withdraw_ix(&caller.pubkey(), asset, to);
            self.fails_with("attack: finish a withdrawal nobody asked for", vec![i], &[&caller], E::NotLeaving);
            return;
        }
        if pos.depositor != caller.pubkey() {
            // The funds must go to the depositor's account, not the sender's.
            let i = self.finish_withdraw_ix(&caller.pubkey(), asset, PayTo { usdc: self.usdc_of[&caller.pubkey()], ..to });
            self.must_fail("attack: finish a withdrawal into one's own account", vec![i], &[&caller]);
        }
        let pending = self.config().pending_requests > 0;
        let before = self.balance(&to.usdc);
        let owed_before = self.owed_amount(&pos.depositor);
        let made = self.lamports(&to.usdc) == 0;
        let caller_sol = self.lamports(&caller.pubkey());
        // Accounts the collectible's transfer must create for the depositor (a
        // pNFT's token account and record), if missing.
        let tail_new = pos.kind == vgacha::KIND_PNFT
            && self.out_tail(&asset, &pos.depositor).iter().any(|m| m.is_writable && self.lamports(&m.pubkey) == 0);
        let i = self.finish_withdraw_ix(&caller.pubkey(), asset, to);
        if pending {
            self.fails_with("attack: finish a withdrawal while a draw is pending", vec![i], &[&caller], E::DrawPending);
            return;
        }
        if !self.send("finish_withdraw", vec![i], &[&caller]) { return; }
        // Signed difference: a caller completing its own withdrawal receives the position's rent.
        let spent = caller_sol as i128 - self.lamports(&caller.pubkey()) as i128;
        if made { self.note("finish_withdraw: made the depositor's USDC account"); }
        // Completing someone else's withdrawal costs the caller only its fee, because
        // accounts created for the depositor are paid back from the position's
        // rent. Checked for Core only (one USDC account costs less than that
        // rent); a pNFT with every account missing can cost more.
        if pos.depositor != caller.pubkey() && self.position(&asset).is_none() && pos.kind != vgacha::KIND_PNFT && !self.rent_drifts {
            assert_eq!(spent, SIGNATURE_FEE as i128, "completing a withdrawal cost the caller more than its fee (made an account: {made})");
        }
        if tail_new { self.note("finish_withdraw: pNFT accounts made for the depositor"); }
        assert!(self.balance(&to.usdc) >= before, "a finished withdrawal took from the depositor");
        if self.owed_amount(&pos.depositor) > owed_before { self.note("finish_withdraw: earnings owed, the account spoiled"); }
        if self.position(&asset).is_none() && !self.collectible(&asset).taken {
            assert_eq!(self.holder(&asset), pos.depositor, "a finished withdrawal sent the collectible elsewhere");
        }
    }

    pub fn request_pull(&mut self) {
        let cfg = self.config();
        if cfg.total_weight == 0 { return; }
        let ri = self.rng.below(self.actors.len());
        let player = self.actors[ri].insecure_clone();
        let most = env_or("FUZZ_MAX_PULL", 4usize).clamp(1, vgacha::MAX_PULLS);
        let count = 1 + self.rng.below(most) as u8;
        let id = cfg.next_request_id;
        let price = cfg.pull_price().unwrap();
        // The player's maximum: mostly the live price, often slightly off either
        // way (a moving pool), sometimes far off, and occasionally one unit below
        // (the tightest refusal).
        let bps: i64 = match self.rng.below(10) { 0 => -400, 1 => 600, 2 => -300, 3 => 500, 4 | 5 => self.rng.below(800) as i64 - 300, _ => 0 };
        let max_unit_price = if self.rng.chance(5) { price - 1 } else { ((price as i128 * (BPS as i128 + bps as i128)) / BPS as i128) as u64 };
        let in_band = max_unit_price >= price;
        // Half the pulls carry an auto-relist order.
        let auto_relist_max = if self.rng.chance(50) { 0 } else { (10 + self.rng.below(200) as u64) * USD };
        // The tip for a draw without a proof, chosen by the player's client (occasionally none).
        let tip = if self.rng.chance(10) { 0 } else { 5_000 + self.rng.below(50_000) as u64 };
        let build = |w: &Self, request: Pubkey, nonce: u64| w.request_pull_ix(&player.pubkey(), request,
            args::RequestPull { count, max_unit_price, nonce, auto_relist_max, tip });
        // Address attacks: an address derived for another player, and a nonce
        // already used by one of this player's open requests.
        if self.rng.chance(5) {
            let other = self.actors[(ri + 1) % self.actors.len()].pubkey();
            let nonce = self.rng.next();
            let i = build(self, self.pull_address(&other, nonce), nonce);
            self.must_fail("attack: a pull into another player's address", vec![i], &[&player]);
        }
        let reuse = self.open_requests.iter().filter_map(|r| self.request(*r)).find(|r| r.player == player.pubkey()).map(|r| r.nonce);
        if let Some(nonce) = reuse.filter(|_| self.rng.chance(20)) {
            let i = build(self, self.pull_address(&player.pubkey(), nonce), nonce);
            self.must_fail("attack: reuse an open request's nonce", vec![i], &[&player]);
        }
        // Only the wallet's next nonce is accepted, so a used one (request open or
        // closed, as a resend would be) or one ahead is refused.
        let nonce = self.next_nonce(&player.pubkey());
        // The account checks pass with a USDC account the player's own and its pull
        // counter rent-exempt at the rent now (a rise in rent leaves an existing
        // counter short). Then a number other than the wallet's next is refused as
        // StaleNonce, unless its request is still open (its address is then taken).
        let counter_exempt = self.svm.get_account(&self.player_state_key(&player.pubkey()))
            .is_none_or(|a| a.lamports == 0 || a.lamports >= self.svm.minimum_balance_for_rent_exemption(a.data.len()));
        let own_usdc = counter_exempt && self.lamports(&self.usdc_of[&player.pubkey()]) > 0 && !self.spoiled(&player.pubkey());
        if nonce > 0 && self.rng.chance(15) {
            let old = self.rng.next() % nonce;
            let address = self.pull_address(&player.pubkey(), old);
            let i = build(self, address, old);
            let open = self.svm.get_account(&address).is_some_and(|a| a.owner == self.program && a.lamports > 0);
            self.fails_if_known("attack: resend a pull already paid", vec![i], &[&player], (own_usdc && !open).then_some(E::StaleNonce));
        }
        if self.rng.chance(5) {
            let ahead = nonce + 1 + self.rng.next() % 5;
            let i = build(self, self.pull_address(&player.pubkey(), ahead), ahead);
            self.fails_if_known("attack: a pull skipping the wallet's next number", vec![i], &[&player], own_usdc.then_some(E::StaleNonce));
        }
        let key = self.pull_address(&player.pubkey(), nonce);
        let i = build(self, key, nonce);
        let before = self.balance(&self.usdc_of[&player.pubkey()]);
        let now = self.now();
        // Withdrawals or parked collectibles waiting past the grace period block every pull,
        // and withdrawals asked for with no pull pending also do within their priority.
        let waited = now - cfg.leaving_since;
        let exits_waiting = cfg.leaving_count > 0
            && ((cfg.pending_requests == 0 && (0..vgacha::EXIT_PRIORITY_SECS).contains(&waited)) || waited >= vgacha::QUEUE_GRACE_SECS);
        if exits_waiting { self.note("pull refused: withdrawals first"); }
        let parked_waiting = cfg.parked_count > 0 && now >= cfg.parked_since + vgacha::QUEUE_GRACE_SECS;
        if parked_waiting { self.note("pull refused: relisted first"); }
        // A reprice window past its grace and before its end blocks every pull.
        let waited = now - cfg.reprice_since;
        let reprices_waiting = cfg.reprice_since > 0 && (vgacha::REPRICE_GRACE_SECS..vgacha::REPRICE_HOLD_SECS).contains(&waited);
        if reprices_waiting { self.note("pull refused: reprices first"); }
        let clock = self.svm.get_sysvar::<Clock>();
        if !self.send("request_pull", vec![i], &[&player]) {
            // Past the account checks and the pause, the queue's rules refuse in this order.
            let why = if exits_waiting { Some(E::ExitsFirst) } else if parked_waiting { Some(E::ParkedFirst) } else if reprices_waiting { Some(E::RepricesFirst) } else { None };
            if let Some(why) = why.filter(|_| own_usdc && !cfg.paused) {
                assert!(self.refused_with(why), "a pull refused, but not with {why:?}: {}", self.last_err);
            }
            return;
        }
        assert!(!exits_waiting, "a pull joined the queue while a withdrawal had waited past the grace period");
        assert!(!parked_waiting, "a pull went through while parked collectibles had waited past the grace period");
        assert!(!reprices_waiting, "a pull went through inside a reprice window, past its grace");
        if cfg.reprice_since > 0 && waited < vgacha::REPRICE_HOLD_SECS { self.note("pull joined in a reprice window's grace"); }
        assert!(in_band, "a pull went through above the player's maximum ({bps} bps)");
        // Pays the maximum per collectible up front; each is charged its price at
        // its own draw and the rest is refunded (checked at the draw).
        assert_eq!(before - self.balance(&self.usdc_of[&player.pubkey()]), max_unit_price * count as u64, "a pull paid in other than its maximum per collectible");
        let req: PullRequest = self.anchor(&key).unwrap();
        assert_eq!((req.requested_count, req.max_unit_price, req.price, req.fee, req.refund), (count, max_unit_price, max_unit_price * count as u64, 0, 0), "a request not as paid");
        assert_eq!(self.config().next_request_id, id + 1, "a pull did not take the next id");
        self.request_keys.insert(id, key);
        self.open_requests.insert(id);
        assert_eq!(self.request(id).map(|r| (r.id, r.nonce)), Some((id, nonce)), "a request at the wrong address");
        // Rent for the drawn collectibles' positions is set aside in the request.
        let rent = self.svm.minimum_balance_for_rent_exemption(8 + Position::INIT_SPACE) * count as u64;
        let own = self.svm.minimum_balance_for_rent_exemption(8 + PullRequest::INIT_SPACE);
        assert!(self.lamports(&key) >= own + rent + tip, "a pull without its collectibles' rent and its tip set aside");
        assert_eq!(req.tip, tip, "a request without the tip it was paid with");
        assert_eq!(req.fallback_window, slot_hashes_len(), "a request without the SlotHashes entries it saw as its window");
        assert_eq!(req.fallback_slot, clock.slot + slot_hashes_len(), "a pull's fallback slot is not when its slot's hash may leave SlotHashes");
    }

    /// Checks a just-drawn pull: each collectible is charged the pool price at its
    /// own draw (after earlier draws left), never above the player's maximum, the
    /// draw stopping at the first collectible that would exceed it; each fee is
    /// owed to the treasury; the rest is owed back to the player.
    fn check_charged(&mut self, id: u64, before: &Config, treasury_before: u64) {
        let req = self.request(id).expect("a drawn pull closed at its draw");
        assert_eq!(req.status, REQ_DRAWN, "a pull not drawn after its draw went through");
        let mut c = before.clone();
        let (mut charged, mut fee) = (0u64, 0u64);
        for i in 0..req.count as usize {
            let price = c.pull_price().unwrap();
            assert!(price <= req.max_unit_price, "a collectible was charged past the player's maximum");
            charged += price;
            fee += fee_of(price, before);
            let pos = self.position(&req.draws[i].asset).expect("a drawn collectible without its position");
            if let Some(y) = self.yields.as_mut() { y.draws.push(DrawLog { player: req.player, depositor: pos.depositor, charged: price, value: pos.value }); }
            c.total_weight -= pos.weight;
            c.active_count -= 1;
        }
        assert!(req.count <= req.requested_count, "more collectibles drawn than asked for");
        if req.count < req.requested_count {
            // Stopped early: the next collectible's price exceeded the maximum.
            assert!(c.total_weight > 0 && c.pull_price().unwrap() > req.max_unit_price, "a pull drew fewer collectibles than asked for with its next collectible within its maximum");
            self.note("pull stopped: price past the player's maximum");
        }
        assert_eq!((req.price, req.fee), (charged, fee), "a pull not charged each collectible's price at its own draw");
        assert_eq!(req.refund, req.max_unit_price * req.requested_count as u64 - charged, "a pull's refund is not what it paid in less what it was charged");
        assert_eq!(self.config().fees_owed - before.fees_owed, fee, "the fee owed to the treasury did not grow by exactly the fee");
        assert_eq!(self.balance(&self.treasury), treasury_before, "a draw moved money to the treasury (the fee stays in the vault until swept)");
        if req.refund > 0 { self.note("pull drawn with a refund owed"); }
    }

    /// Anyone sends a drawn pull's refund: only to the player's own USDC account,
    /// exactly the amount owed, once.
    pub fn refund_pull(&mut self) {
        let Some(id) = self.open_requests.iter().copied().find(|id| self.request(*id).is_some_and(|r| r.status == REQ_DRAWN && r.refund > 0)) else { return };
        let req = self.request(id).unwrap();
        let signer = self.attacker.insecure_clone();
        if req.player != signer.pubkey() {
            let i = self.refund_ix(&signer.pubkey(), id, self.usdc_of[&signer.pubkey()]);
            self.must_fail("attack: a pull's refund paid to a stranger", vec![i], &[&signer]);
        }
        let to = self.usdc_of[&req.player];
        if self.lamports(&to) == 0 {
            // The player closed its USDC account: only the player recreates it, and
            // the refund waits meanwhile without blocking anything else.
            let i = self.refund_ix(&signer.pubkey(), id, to);
            assert!(!self.send("refund_pull: the player has no USDC account", vec![i], &[&signer]), "a refund went to an account that does not exist");
            let Some(k) = self.wallet(&req.player).map(|k| k.insecure_clone()) else { return };
            self.own_usdc_account(&k);
        }
        if self.spoiled(&req.player) {
            // A spoiled account cannot receive the refund, so it waits for the player
            // to fix the account, without blocking anything else.
            let i = self.refund_ix(&signer.pubkey(), id, to);
            self.must_fail("refund_pull to a spoiled account", vec![i], &[&signer]);
            self.mend_usdc_account_of(&req.player);
        }
        let before = self.balance(&to);
        let i = self.refund_ix(&signer.pubkey(), id, to);
        assert!(self.send("refund_pull", vec![i], &[&signer]), "a drawn pull's refund could not be paid: {}", self.last_err);
        assert_eq!(self.balance(&to) - before, req.refund, "a refund paid other than what was owed");
        match self.request(id) {
            Some(after) => {
                assert_eq!(after.refund, 0, "a refund paid and still owed");
                assert!(after.settled_count < after.count, "a pull settled and refunded did not close");
                let again = self.refund_ix(&signer.pubkey(), id, to);
                self.fails_with("attack: a refund paid twice", vec![again], &[&signer], E::NothingToRefund);
            }
            None => {
                assert_eq!(req.settled_count, req.count, "a pull closed with collectibles unsettled");
                self.open_requests.remove(&id);
            }
        }
    }

    /// Anyone sends the oldest pull's proof, sometimes tampered with. It is taken
    /// exactly when genuine, its slot hash still in SlotHashes and within the
    /// timeout, and its first draw is the one the model computes.
    pub fn fulfill_pull(&mut self) {
        let cfg = self.config();
        if cfg.next_fulfill_id >= cfg.next_request_id { return; }
        let id = cfg.next_fulfill_id;
        let req = self.request(id).unwrap();
        let genuine = self.proof_of(id);
        let mut proof = genuine;
        if self.rng.chance(5) {
            proof[self.rng.below(80)] ^= 1;
        }
        let real = proof == genuine;
        let attacker = self.attacker.insecure_clone();
        let i = self.fulfill_ix(&attacker.pubkey(), id, proof, true);
        let timely = self.drawable(&req).proof;
        let hashes = slot_hashes_at(self.svm.get_sysvar::<Clock>().slot);
        // The first collectible the program must draw: the VRF output mixed with
        // the paying slot's hash, walked down the trees as they stand before the draw.
        let expected = hashes.get(&req.requested_slot).filter(|_| real && timely)
            .map(|hash| self.first_draw(&draw_seed(&vrf_output(&self.vrf_sk, &req.alpha), req.requested_slot, hash), &cfg));
        let treasury_before = self.balance(&self.treasury);
        let ok = self.send("fulfill_pull", vec![i], &[&attacker]);
        if ok { self.check_charged(id, &cfg, treasury_before); }
        if let (true, Some(want)) = (ok, expected) {
            let after = self.request(id).unwrap();
            assert!(after.count == 0 || after.draws[0].asset == want, "the first collectible drawn is not the one the VRF output and the paying slot's hash select");
        }
        assert!(!(ok && !real), "a tampered proof was accepted");
        assert!(!(ok && !timely), "a proof was taken past its timeout, or without its pull's slot hash");
        assert!(!(real && timely) || ok, "a valid, timely proof was refused: {}", self.last_err);
    }

    /// Anyone settles a drawn collectible. It becomes the player's in custody, held
    /// (or parked, with an auto-relist order), and its depositor receives its
    /// earnings plus its rent back from the pull's set-aside.
    pub fn settle(&mut self) {
        let Some(id) = self.open_requests.iter().copied().find(|id| self.request(*id).is_some_and(|r| r.status == REQ_DRAWN)) else { return };
        let req = self.request(id).unwrap();
        let open: Vec<usize> = (0..req.count as usize).filter(|i| !req.draws[*i].settled).collect();
        if open.is_empty() { return; }
        let index = open[self.rng.below(open.len())];
        let asset = req.draws[index].asset;
        let pos = self.position(&asset).unwrap();
        let signer = self.attacker.insecure_clone();
        let to = self.pay_to(&pos.depositor);
        if self.spoiled(&pos.depositor) {
            // Spoiled account: settling without its Owed account, or with another wallet's, must fail.
            let i = self.settle_ix(&signer.pubkey(), id, index, asset, PayTo { owed: None, ..to });
            self.must_fail("a settlement to a spoiled account with no Owed account", vec![i], &[&signer]);
            let i = self.settle_ix(&signer.pubkey(), id, index, asset, PayTo { owed: Some(self.owed_key(&signer.pubkey())), ..to });
            self.must_fail("attack: a settlement owing the earnings into another wallet's Owed", vec![i], &[&signer]);
        }
        if pos.depositor != signer.pubkey() {
            let i = self.settle_ix(&signer.pubkey(), id, index, asset, PayTo { usdc: self.usdc_of[&signer.pubkey()], ..to });
            self.must_fail("attack: a settlement paying the depositor's earnings to a stranger", vec![i], &[&signer]);
        }
        if let Some(other) = open.iter().find(|j| **j != index) {
            let i = self.settle_ix(&signer.pubkey(), id, *other, asset, to);
            self.fails_with("attack: settle a draw against another collectible's position", vec![i], &[&signer], E::WrongPosition);
        }
        let ordered = req.auto_relist_max > 0 && pos.value <= req.auto_relist_max;
        let depositor_sol = self.lamports(&pos.depositor);
        let request_sol = self.lamports(&self.pull_key(id));
        let made = self.lamports(&to.usdc) == 0;
        let spoiled = self.spoiled(&pos.depositor);
        let (owed_cost, owed_before, usdc_before) = (self.owed_cost(&pos.depositor), self.owed_amount(&pos.depositor), self.balance(&to.usdc));
        let earnings = earned(req.draw_acc[index], req.draw_premium_acc[index], &pos);
        let settler_sol = self.lamports(&signer.pubkey());
        let i = self.settle_ix(&signer.pubkey(), id, index, asset, to);
        // A drawn collectible always settles, whatever lamports were sent to the position or request.
        assert!(self.send("settle", vec![i], &[&signer]), "a drawn collectible could not be settled: {}", self.last_err);
        // Settling costs the settler only its fee, even when it creates the
        // depositor's USDC account (repaid from the depositor's set-aside rent).
        let spent = settler_sol as i128 - self.lamports(&signer.pubkey()) as i128;
        if pos.depositor != signer.pubkey() && !self.rent_drifts { assert_eq!(spent, SIGNATURE_FEE as i128, "settling a collectible cost the settler more than its fee (made an account: {made})"); }
        if made { self.note("settle: made the depositor's USDC account"); }
        // Earnings go to the depositor's account or, if spoiled, to its Owed in full.
        let paid = (self.owed_amount(&pos.depositor), self.balance(&to.usdc));
        if spoiled {
            assert_eq!(paid, (owed_before + earnings, usdc_before), "a settlement to a spoiled account did not owe the earnings");
            if earnings > 0 { self.note("settle: earnings owed, the account spoiled"); }
        } else {
            assert_eq!(paid, (owed_before, usdc_before + earnings), "a settlement did not pay the earnings to the account");
        }
        if let Some(y) = self.yields.as_mut() { y.settled.push((pos.depositor, pos.value, earnings)); }
        let after = self.position(&asset).unwrap();
        assert!(after.depositor == req.player && after.value == pos.value, "a settled collectible is not the player's at its value");
        assert_eq!(after.status, if ordered { PARKED } else { HELD }, "a settled collectible is not held (or parked, when ordered relisted)");
        if !self.collectible(&asset).taken { assert_eq!(self.holder(&asset), self.authority(), "a settled collectible left custody"); }
        // Skipped when the player drew its own collectible, since it also receives the request's remainder on close.
        if pos.depositor != signer.pubkey() && pos.depositor != req.player {
            // The position's rent at the current rate, from the pull's set-aside,
            // never taking the request below its own rent-exempt minimum (rent
            // may change between pull and settlement, which must not then fail).
            // With unchanged rent, the full rent.
            let rent = self.svm.minimum_balance_for_rent_exemption(8 + Position::INIT_SPACE);
            let keep = self.svm.minimum_balance_for_rent_exemption(8 + PullRequest::INIT_SPACE);
            let due = rent.min(request_sol.saturating_sub(keep));
            // Minus the cost of the USDC account the settler created, if any
            // (or of the Owed account, if the USDC account is spoiled).
            let made_cost = if made { self.svm.minimum_balance_for_rent_exemption(TOKEN_ACCOUNT_LEN).min(due) }
                else if spoiled && earnings > 0 { owed_cost.min(due) } else { 0 };
            assert_eq!(self.lamports(&pos.depositor), depositor_sol + due - made_cost, "a settlement did not give the depositor its position's rent back");
            if !self.rent_drifts { assert_eq!(due, rent, "with an unchanged rent the set-aside holds every collectible's rent"); }
        }
        if self.request(id).is_none() {
            self.open_requests.remove(&id);
        }
    }

    /// Anyone sends lamports to a position or pull request. This must not change
    /// payouts: a drawn collectible still settles and the depositor gets exactly
    /// its rent back.
    pub fn donate(&mut self) {
        let target = if self.rng.chance(50) {
            let Some((asset, _)) = self.random_position(|_| true) else { return };
            self.position_key(&asset)
        } else {
            let Some(id) = self.open_requests.iter().copied().next() else { return };
            self.pull_key(id)
        };
        let lamports = 1 + self.rng.below(2_000_000) as u64;
        let attacker = self.attacker.insecure_clone();
        self.send("donate lamports", vec![sol_transfer(&attacker.pubkey(), &target, lamports)], &[&attacker]);
    }

    /// Random governance actions: the admin changing a parameter (including
    /// pause and unpause), naming a guardian who pauses, handing over the admin
    /// role, rotating the VRF key, disallowing and re-admitting a collection,
    /// setting the keeper's terms, and growing an account that is not short.
    /// Each with its attacks: a stranger signing, or a refused timing (rotating
    /// the key or changing the premium while a pull awaits its proof).
    pub fn governance(&mut self) {
        let admin = self.admin.insecure_clone();
        let stranger = self.attacker.insecure_clone();
        match self.rng.below(7) {
            // Change a parameter: pause/unpause, the entry minimum, the pool's
            // minimum size, the economics a pending pull depends on (premium, fee,
            // timeout), the value bounds, or rotate the treasury or the price
            // authority. Whether it must go through is computed here and checked.
            0 => {
                let mut p = self.params();
                let cfg = self.config();
                let (mut new_treasury, mut new_pricer) = (None, None);
                match self.rng.below(9) {
                    0 => p.paused = !p.paused,
                    1 => p.paused = false,
                    2 => p.min_entry_value = p.min_value.max([10, 25, 50, 100][self.rng.below(4)] * USD).min(p.max_value),
                    3 => p.min_free_collectibles = 1 + self.rng.below(4) as u32,
                    4 => {
                        p.premium_bps = [0, 800, vgacha::MAX_PREMIUM_BPS, self.rng.below(vgacha::MAX_PREMIUM_BPS as usize + 1) as u16][self.rng.below(4)];
                        p.protocol_fee_bps = [0, 200, vgacha::MAX_PROTOCOL_FEE_BPS, self.rng.below(vgacha::MAX_PROTOCOL_FEE_BPS as usize + 1) as u16][self.rng.below(4)];
                    }
                    5 => p.fulfill_timeout_secs = [60, 75, vgacha::MAX_FULFILL_TIMEOUT_SECS][self.rng.below(3)],
                    6 => {
                        p.min_value = [USD, 10 * USD, 25 * USD][self.rng.below(3)];
                        p.max_value = [50_000 * USD, 1_000_000 * USD, 100_000_000_000 * USD][self.rng.below(3)];
                        p.min_entry_value = p.min_entry_value.clamp(p.min_value, p.max_value);
                    }
                    7 => {
                        let t = Pubkey::new_unique();
                        let acct = token_account(&self.svm, &self.usdc, &Pubkey::new_unique(), 0);
                        self.svm.set_account(t, acct).unwrap();
                        p.treasury = t;
                        new_treasury = Some(t);
                    }
                    _ => {
                        let k = Keypair::new();
                        self.svm.airdrop(&k.pubkey(), 1_000_000_000).unwrap();
                        p.price_authority = k.pubkey();
                        new_pricer = Some(k);
                    }
                }
                let version = self.config().settings_version;
                let i = self.admin_ix(&stranger.pubkey(), args::SetParams { params: p.clone(), expected_version: version });
                self.must_fail("attack: set_params by a stranger", vec![i], &[&stranger]);
                // A change built on an outdated settings version is refused, whatever it contains.
                let back = 1 + self.rng.below(3) as u32;
                let stale = self.admin_ix(&admin.pubkey(), args::SetParams { params: p.clone(), expected_version: version.wrapping_sub(back) });
                self.fails_with("attack: set_params built on settings since changed", vec![stale], &[&admin], E::StaleSettings);
                // Refused only while a pull is pending and the change touches what
                // that pull's price or deadline depends on; anything else goes through.
                let touches = p.fulfill_timeout_secs != cfg.fulfill_timeout_secs || p.premium_bps != cfg.premium_bps || p.protocol_fee_bps != cfg.protocol_fee_bps;
                let i = self.set_params_ix(p.clone());
                let ok = self.send("set_params", vec![i], &[&admin]);
                if cfg.pending_requests > 0 && touches {
                    assert!(!ok && self.refused_with(E::DrawPending), "a change of the premium, fee or timeout under a pending pull was not refused with DrawPending: {}", self.last_err);
                    self.note("set_params refused: a pull pending");
                    return;
                }
                assert!(ok, "a valid set_params was refused: {}", self.last_err);
                let now = self.config();
                assert_eq!((now.premium_bps, now.protocol_fee_bps, now.fulfill_timeout_secs, now.min_value, now.max_value, now.min_entry_value, now.paused, now.treasury, now.price_authority),
                    (p.premium_bps, p.protocol_fee_bps, p.fulfill_timeout_secs, p.min_value, p.max_value, p.min_entry_value, p.paused, p.treasury, p.price_authority), "set_params did not apply what it was given");
                // Lifting a pause restarts the strands' wait; anything else leaves it.
                let resumed = if cfg.paused && !p.paused { self.now() } else { cfg.resumed_at };
                assert_eq!(now.resumed_at, resumed, "set_params did not record the end of a pause, or moved it otherwise");
                if cfg.paused && !p.paused { self.note("set_params: a pause lifted"); }
                if let Some(t) = new_treasury {
                    let old = std::mem::replace(&mut self.treasury, t);
                    self.old_treasuries.push(old);
                    self.note("treasury rotated");
                }
                if let Some(k) = new_pricer {
                    let old = std::mem::replace(&mut self.pricer, k);
                    // The old key can no longer value anything.
                    if let Some((asset, pos)) = self.random_position(|p| p.status != STUCK) {
                        let i = self.set_value_ix(&old.pubkey(), asset, self.draw_page(&pos), pos.value.max(self.config().min_entry_value), pos.value);
                        self.fails_with("attack: the price authority rotated out values a collectible", vec![i], &[&old], E::NotPriceAuthority);
                    }
                    self.note("price authority rotated");
                }
            }
            // Name a guardian, who can pause at once; nobody else can.
            1 => {
                let guardian = self.actors[self.rng.below(self.actors.len())].insecure_clone();
                let i = self.admin_ix(&admin.pubkey(), args::SetGuardian { guardian: guardian.pubkey() });
                assert!(self.send("set_guardian", vec![i], &[&admin]), "set_guardian: {}", self.last_err);
                let i = self.guardian_ix(&stranger.pubkey(), args::GuardianPause {});
                self.fails_with("attack: a pause by someone not the guardian", vec![i], &[&stranger], E::NotGuardian);
                if self.rng.chance(40) {
                    let i = self.guardian_ix(&guardian.pubkey(), args::GuardianPause {});
                    let proposal = self.set_params_ix(Params { paused: false, ..self.params() });
                    assert!(self.send("guardian_pause", vec![i], &[&guardian]), "guardian_pause: {}", self.last_err);
                    assert!(self.config().paused, "the guardian's pause did not pause");
                    // A change built before the pause and sent after it would unpause: refused.
                    self.fails_with("attack: a proposal made before the guardian's pause undoes it", vec![proposal], &[&admin], E::StaleSettings);
                    assert!(self.config().paused, "the guardian's pause was undone");
                }
            }
            // Hand over the admin role: propose, refuse anyone else's acceptance, accept.
            2 => {
                let next = Keypair::new();
                self.svm.airdrop(&next.pubkey(), 1_000_000_000).unwrap();
                let i = self.admin_ix(&admin.pubkey(), args::ProposeAdmin { new_admin: next.pubkey() });
                assert!(self.send("propose_admin", vec![i], &[&admin]), "propose_admin: {}", self.last_err);
                // Proposing no one cancels, so the proposed key can no longer accept.
                if self.rng.chance(25) {
                    let i = self.admin_ix(&admin.pubkey(), args::ProposeAdmin { new_admin: Pubkey::default() });
                    assert!(self.send("propose_admin: cancel", vec![i], &[&admin]), "cancel: {}", self.last_err);
                    let i = self.accept_admin_ix(&next.pubkey());
                    self.fails_with("attack: accept an admin role whose proposal was cancelled", vec![i], &[&next], E::NotPendingAdmin);
                    assert_eq!(self.config().admin, admin.pubkey(), "a cancelled proposal changed the admin");
                    return;
                }
                let i = self.accept_admin_ix(&stranger.pubkey());
                self.fails_with("attack: accept the admin role not proposed to you", vec![i], &[&stranger], E::NotPendingAdmin);
                let i = self.accept_admin_ix(&next.pubkey());
                assert!(self.send("accept_admin", vec![i], &[&next]), "accept_admin: {}", self.last_err);
                assert_eq!(self.config().admin, next.pubkey(), "the admin did not change");
                self.admin = next;
                // The old admin no longer has any power.
                let i = self.admin_ix(&admin.pubkey(), args::SetParams { params: self.params(), expected_version: self.config().settings_version });
                self.must_fail("attack: the old admin after the handover", vec![i], &[&admin]);
            }
            // Rotate the VRF key: never while a pull awaits its proof, never to a
            // weak key, never to a key its setter does not prove it holds.
            3 => {
                let rotate = |w: &Self, key: [u8; 32], proof: [u8; 80]| w.admin_ix(&admin.pubkey(), args::SetVrfKey { vrf_public_key: key, vrf_key_proof: proof });
                // The identity point, of small order.
                let weak = { let mut k = [0u8; 32]; k[0] = 1; k };
                let i = rotate(self, weak, [0u8; 80]);
                // A pull waiting is checked first; else the key itself is refused.
                let why = if self.config().pending_requests > 0 { E::DrawPending } else { E::BadVrfKey };
                self.fails_with("attack: rotate the VRF key to a small-order key", vec![i], &[&admin], why);
                let mut sk = [0u8; 32];
                for b in sk.iter_mut() { *b = self.rng.below(256) as u8; }
                let pk = ed25519_dalek::SigningKey::from_bytes(&sk).verifying_key().to_bytes();
                let program = self.program;
                if self.config().pending_requests == 0 {
                    // Unproven: no proof, the current key's proof for the new key, the new key's proof of a draw's message.
                    let by_current = vrf_prove(&self.vrf_sk, &key_message(&sk, &program));
                    let other_message = vrf_prove(&sk, &[0u8; 32]);
                    for (label, proof) in [("attack: rotate to a VRF key with no proof", [0u8; 80]), ("attack: rotate to a VRF key proven by the current key", by_current),
                                           ("attack: rotate to a VRF key with its proof of another message", other_message)] {
                        let i = rotate(self, pk, proof);
                        self.fails_with(label, vec![i], &[&admin], E::VrfKeyNotProven);
                    }
                }
                let i = rotate(self, pk, key_proof(&sk, &program));
                if self.config().pending_requests > 0 {
                    self.fails_with("attack: rotate the VRF key under a pull awaiting its proof", vec![i], &[&admin], E::DrawPending);
                } else {
                    assert!(self.send("set_vrf_key", vec![i], &[&admin]), "set_vrf_key: {}", self.last_err);
                    self.vrf_sk = sk;
                }
            }
            // Disallow a collection, or re-admit it.
            4 => {
                let cols: Vec<(Pubkey, u8)> = self.collectibles.iter().map(|c| (c.collection, c.kind)).collect::<BTreeSet<_>>().into_iter().collect();
                let (col, kind) = cols[self.rng.below(cols.len())];
                if self.data(&self.allowed_key(&col)).is_some() {
                    let i = self.disallow_collection_ix(&stranger.pubkey(), &col);
                    self.must_fail("attack: disallow a collection as a stranger", vec![i], &[&stranger]);
                    let i = self.disallow_collection_ix(&admin.pubkey(), &col);
                    assert!(self.send("disallow_collection", vec![i], &[&admin]), "disallow: {}", self.last_err);
                } else {
                    let i = self.allow_collection_ix(&admin.pubkey(), col, kind);
                    assert!(self.send("allow_collection", vec![i], &[&admin]), "allow_collection: {}", self.last_err);
                }
            }
            // Set the keeper's terms, within their bounds.
            5 => {
                let keeper = self.config().keeper;
                let share = [0u16, 500, 1_000, 2_500, 5_000][self.rng.below(5)];
                let margin = [0u64, 100_000_000, 300_000_000, 1_000_000_000][self.rng.below(4)];
                let max = [0u64, 10, 100, 1_000][self.rng.below(4)] * USD;
                let i = self.set_keeper_ix(&stranger.pubkey(), stranger.pubkey(), margin, share, max);
                self.must_fail("attack: set_keeper by a stranger", vec![i], &[&stranger]);
                let i = self.set_keeper_ix(&admin.pubkey(), keeper, margin, share, max);
                assert!(self.send("set_keeper", vec![i], &[&admin]), "set_keeper: {}", self.last_err);
            }
            // Growing an account that is already full size must fail.
            _ => {
                let target = if self.rng.chance(50) { self.cfg_key() } else {
                    match self.random_position(|_| true) { Some((asset, _)) => self.position_key(&asset), None => self.cfg_key() }
                };
                let i = self.grow_ix(&stranger.pubkey(), target);
                self.fails_with("attack: grow an account that is not short", vec![i], &[&stranger], E::NothingToGrow);
            }
        }
    }

    /// Records a release (record_release), as the code multisig does before an
    /// upgrade: only by the program's upgrade authority (read from ProgramData),
    /// from a loader buffer owned by that authority, with the hash of the code it
    /// holds. Attacks: a stranger, someone else's buffer, a wrong hash, empty
    /// notes or version, notes too long.
    pub fn record_release(&mut self) {
        let Some(UpgradeableLoaderState::ProgramData { upgrade_authority_address: Some(upgrader), .. }) =
            self.svm.get_account(&self.program_data()).and_then(|a| bincode::deserialize(&a.data).ok()) else { return };
        // Buffer code: random bytes ending in a non-zero byte.
        let mut code: Vec<u8> = (0..64 + self.rng.below(400)).map(|_| self.rng.below(256) as u8).collect();
        *code.last_mut().unwrap() = 1 + self.rng.below(255) as u8;
        let hash = solana_sha256_hasher::hashv(&[&code]).to_bytes();
        let buffer_of = |w: &mut Self, authority: Pubkey| {
            let mut data = bincode::serialize(&UpgradeableLoaderState::Buffer { authority_address: Some(authority) }).unwrap();
            data.extend_from_slice(&code);
            // A buffer's unused tail is zeroed.
            data.extend(std::iter::repeat_n(0u8, w.rng.below(64)));
            let key = Pubkey::new_unique();
            let lamports = w.svm.minimum_balance_for_rent_exemption(data.len());
            w.svm.set_account(key, Account { lamports, data, owner: bpf_loader_upgradeable::ID, executable: false, rent_epoch: 0 }).unwrap();
            key
        };
        let ours = buffer_of(self, upgrader);
        let theirs = buffer_of(self, self.attacker.pubkey());
        let index = self.config().release_count;
        let release = |version: [u8; 16], binary_hash: [u8; 32], notes: String| args::RecordRelease { version, commit: [7u8; 20], binary_hash, notes };
        let mut version = [0u8; 16];
        version[..5].copy_from_slice(b"1.0.1");
        let notes = "A release of the fuzzer's own: nothing changes for depositors or players.".to_string();
        let stranger = self.attacker.insecure_clone();
        let i = self.record_release_ix(&stranger.pubkey(), theirs, release(version, hash, notes.clone()));
        self.fails_with("attack: record a release as a stranger, with its own buffer", vec![i], &[&stranger], E::NotUpgradeAuthority);
        // The remaining checks need the upgrade authority's key, which the fuzzer holds only while the original admin is still admin.
        let signer = if self.admin.pubkey() == upgrader { self.admin.insecure_clone() } else { return };
        let mut bad = hash;
        bad[self.rng.below(32)] ^= 1 << self.rng.below(8);
        for (label, buffer, version, hash, notes) in [
            ("attack: a release whose hash is not the buffer's code", ours, version, bad, notes.clone()),
            ("attack: a release from a buffer of someone else's", theirs, version, hash, notes.clone()),
            ("attack: a release with no version", ours, [0u8; 16], hash, notes.clone()),
            ("attack: a release with no notes", ours, version, hash, String::new()),
            ("attack: a release with notes over the limit", ours, version, hash, "x".repeat(vgacha::MAX_RELEASE_NOTES + 1)),
        ] {
            let i = self.record_release_ix(&signer.pubkey(), buffer, release(version, hash, notes));
            self.fails_with(label, vec![i], &[&signer], E::BadRelease);
        }
        let i = self.record_release_ix(&signer.pubkey(), ours, release(version, hash, notes.clone()));
        assert!(self.send("record_release", vec![i], &[&signer]), "record_release: {}", self.last_err);
        let r: Release = self.anchor(&self.release_key(index)).unwrap();
        assert_eq!((r.index, r.binary_hash, r.buffer, r.notes.as_str()), (index, hash, ours, notes.as_str()), "the release recorded is not the one sent");
        assert_eq!(self.config().release_count, index + 1, "release_count did not move");
        // Recording at the same index again fails, because the account exists.
        let mut again = self.record_release_ix(&signer.pubkey(), ours, release(version, hash, notes));
        again.accounts[2].pubkey = self.release_key(index);
        self.must_fail("attack: record over a release already recorded", vec![again], &[&signer]);
    }

    /// Returns a parked collectible to its owner (strand_parked), only after it
    /// has waited STRAND_AFTER_SECS of the pool's running time.
    pub fn strand_parked(&mut self) {
        let Some((asset, pos)) = self.random_position(|p| p.status == PARKED) else { return };
        let caller = self.attacker.insecure_clone();
        let i = self.strand_parked_ix(&caller.pubkey(), asset);
        let due = pos.waiting_since > 0 && self.strand_due(pos.waiting_since);
        // The pause is checked first. Nothing can be reloaded while paused, so the wait does not count.
        let paused = self.config().paused;
        if !due {
            let why = if paused { E::Paused } else { E::TooSoonToStrand };
            self.fails_with("attack: strand a parked collectible before it has waited", vec![i], &[&caller], why);
            return;
        }
        if paused {
            self.fails_with("strand a parked collectible while paused", vec![i], &[&caller], E::Paused);
            return;
        }
        assert!(self.send("strand_parked", vec![i], &[&caller]), "strand_parked refused once due: {}", self.last_err);
        let after = self.position(&asset).unwrap();
        assert_eq!((after.status, after.depositor, after.waiting_since), (HELD, pos.depositor, 0), "a stranded collectible is not held for its owner");
    }

    /// Anyone sets aside a withdrawal, with no draw pending, once it has waited
    /// STRAND_AFTER_SECS of the pool's running time (never sooner; the pool's
    /// keeper at once). Earnings go to the depositor only, and the collectible
    /// becomes STUCK in custody, out of the draw.
    pub fn strand_leaving(&mut self) {
        let Some((asset, pos)) = self.random_position(|p| p.status == LEAVING).or_else(|| self.random_position(|p| p.status == LIVE)) else { return };
        let cfg = self.config();
        // The pool's keeper (the bot, after a failed finish_withdraw) may set a
        // withdrawal aside at once; anyone else only after STRAND_AFTER_SECS.
        // Not while probing a freeze, because the keeper's balance is part of what must not move.
        let by_keeper = !self.probe && self.rng.chance(40) && self.lamports(&self.keeper.pubkey()) >= 100_000_000;
        let caller = if by_keeper { self.keeper.insecure_clone() } else { self.attacker.insecure_clone() };
        let is_keeper = cfg.keeper != Pubkey::default() && cfg.keeper == caller.pubkey();
        let funder = self.attacker.insecure_clone();
        if self.rng.chance(80) { self.usdc_account_for(&funder, &pos.depositor); }
        let to = self.pay_to(&pos.depositor);
        if pos.depositor != caller.pubkey() {
            let i = self.strand_leaving_ix(&caller.pubkey(), asset, PayTo { usdc: self.usdc_of[&caller.pubkey()], ..to });
            self.must_fail("attack: set aside a withdrawal paying its earnings to a stranger", vec![i], &[&caller]);
        }
        let since = if pos.waiting_since > 0 { pos.waiting_since } else { cfg.leaving_since };
        let ready = pos.status == LEAVING && cfg.pending_requests == 0 && self.in_slot(&asset, &pos) && (is_keeper || self.strand_due(since));
        if ready && is_keeper && !self.strand_due(since) { self.note("strand_leaving: by the keeper at once"); }
        let before = self.balance(&to.usdc);
        // Owed instead of paid: the depositor's account is spoiled or closed.
        let owes = self.cannot_receive(&pos.depositor);
        let owed_before = self.owed_amount(&pos.depositor);
        let earnings = earned(cfg.acc_per_position, cfg.acc_per_premium_weight, &pos);
        let i = self.strand_leaving_ix(&caller.pubkey(), asset, to);
        let ok = self.send("strand_leaving", vec![i], &[&caller]);
        assert_eq!(ok, ready, "a withdrawal was set aside when it should not be, or refused when it should");
        if !ok { return; }
        let after = self.position(&asset).unwrap();
        assert_eq!((after.status, after.value, after.waiting_since), (STUCK, 0, 0), "a set-aside collectible is not STUCK, valueless, done leaving");
        if !self.collectible(&asset).taken { assert_eq!(self.holder(&asset), self.authority(), "a set-aside collectible left custody"); }
        if owes {
            assert_eq!(self.owed_amount(&pos.depositor), owed_before + earnings, "a set-aside withdrawal to a spoiled or missing account did not owe the earnings");
            if earnings > 0 { self.note("strand_leaving: earnings owed"); }
        } else if pos.depositor != caller.pubkey() {
            assert_eq!(self.balance(&to.usdc), before + earnings, "a set-aside withdrawal did not pay its earnings to its depositor");
        }
    }

    /// The issuer freezes a Core collectible in custody, its data replaced by a
    /// mainnet-frozen one's of the same collection. False when it is frozen
    /// already, or the fixtures hold none.
    pub fn issuer_freezes(&mut self, asset: Pubkey) -> bool {
        let authority = self.authority();
        let i = self.collectibles.iter().position(|c| c.asset == asset).unwrap();
        if self.collectibles[i].saved.is_some() { return false; }
        let col = self.collectibles[i].collection;
        let Some(t) = self.collectibles.iter().find(|c| c.frozen && c.collection == col).map(|c| c.asset) else { return false };
        let mut acct = self.svm.get_account(&asset).unwrap();
        let mut data = self.svm.get_account(&t).unwrap().data;
        data[CORE_OWNER].copy_from_slice(authority.as_ref());
        self.collectibles[i].saved = Some(std::mem::replace(&mut acct.data, data));
        acct.lamports = acct.lamports.max(self.svm.minimum_balance_for_rent_exemption(acct.data.len()));
        self.svm.set_account(asset, acct).unwrap();
        true
    }

    /// An issuer uses the powers all three issuers retain over collectibles in
    /// custody (permanent freeze, transfer and burn delegates on mainnet) on a
    /// Core collectible: freezes it (its data replaced by a mainnet-frozen
    /// collectible's from the same collection, still owned by the pool), thaws
    /// it, moves it to another owner, moves it to another collection, or burns
    /// it (Core leaves a single Uninitialized byte). The resulting account state
    /// is written directly.
    pub fn issuer_act(&mut self) {
        let authority = self.authority();
        // Mostly a collectible in the draw (where it matters most), else any in custody.
        let in_draw_only = self.rng.chance(70);
        let cands: Vec<usize> = (0..self.collectibles.len()).filter(|&i| {
            let c = &self.collectibles[i];
            c.kind == vgacha::KIND_CORE && !c.frozen && !c.taken && self.holder(&c.asset) == authority
                && (!in_draw_only || self.position(&c.asset).is_some_and(|p| in_draw(&p)))
        }).collect();
        if cands.is_empty() { self.note("issuer: nothing to act on"); return; }
        let i = cands[self.rng.below(cands.len())];
        let asset = self.collectibles[i].asset;
        let mut acct = self.svm.get_account(&asset).unwrap();
        match self.rng.below(5) {
            0 => {
                if self.issuer_freezes(asset) { self.note("issuer: acted"); }
                return;
            }
            1 => {
                let Some(d) = self.collectibles[i].saved.take() else { return };
                acct.data = d;
            }
            2 => {
                acct.data[CORE_OWNER].copy_from_slice(self.keys.keypair().pubkey().as_ref());
                self.collectibles[i].taken = true;
                self.collectibles[i].saved = None;
            }
            3 => {
                acct.data = vec![0];
                acct.lamports = self.svm.minimum_balance_for_rent_exemption(1);
                self.collectibles[i].taken = true;
                self.collectibles[i].saved = None;
            }
            _ => {
                // The collection authority moves it to another collection while in
                // custody. It must still withdraw, settle and be evicted, using
                // its current collection.
                if self.collectibles[i].saved.is_some() || acct.data.len() < CORE_COLLECTION.end || acct.data[CORE_UPDATE_KIND] != CORE_UPDATE_COLLECTION { return; }
                let from = self.collectibles[i].collection;
                let others: Vec<Pubkey> = self.collectibles.iter().filter(|c| c.kind == vgacha::KIND_CORE && !c.frozen && c.collection != from)
                    .map(|c| c.collection).collect::<BTreeSet<_>>().into_iter().collect();
                if others.is_empty() { return; }
                let to = others[self.rng.below(others.len())];
                acct.data[CORE_COLLECTION].copy_from_slice(to.as_ref());
                self.collectibles[i].collection = to;
                self.note("issuer: moved to another collection");
            }
        }
        self.svm.set_account(asset, acct).unwrap();
        self.note("issuer: acted");
    }

    /// Anyone evicts a collectible its issuer froze, moved or burned from the
    /// draw, exactly when it is blocked, still in its slot, and no draw is
    /// pending. Its earnings go to its depositor, never the sender.
    pub fn evict_blocked(&mut self) {
        // Often draw pending pulls first, as the keeper would (the tree is fixed while one waits).
        let blocked_in_draw = self.collectibles.iter().any(|c| (c.taken || c.saved.is_some())
            && self.position(&c.asset).is_some_and(|p| in_draw(&p)));
        if (blocked_in_draw && self.rng.chance(85)) || self.rng.chance(30) {
            for _ in 0..12 {
                if self.config().pending_requests == 0 { break; }
                // Advance a slot, because a pull's seed uses its slot's hash, which enters SlotHashes only once that slot has passed.
                self.warp(1);
                if self.rng.chance(80) { self.fulfill_pull() } else { self.draw_late() }
            }
        }
        // Mostly a blocked collectible (the keeper's case), else any in the draw (must be refused).
        let blocked: Vec<Pubkey> = self.collectibles.iter().filter(|c| c.taken || c.saved.is_some()).map(|c| c.asset).collect();
        let pick = if self.rng.chance(75) {
            self.random_position(|p| in_draw(p) && blocked.contains(&p.asset))
        } else { None };
        let Some((asset, pos)) = pick.or_else(|| self.random_position(in_draw)) else { return };
        let cfg = self.config();
        let caller = self.attacker.insecure_clone();
        if self.rng.chance(80) { self.usdc_account_for(&caller, &pos.depositor); }
        let to = self.pay_to(&pos.depositor);
        if pos.depositor != caller.pubkey() {
            let i = self.evict_ix(&caller.pubkey(), asset, PayTo { usdc: self.usdc_of[&caller.pubkey()], ..to });
            self.must_fail("attack: evict a collectible paying its earnings to a stranger", vec![i], &[&caller]);
        }
        let (taken, frozen) = { let c = self.collectible(&asset); (c.taken, c.saved.is_some()) };
        let in_slot = self.in_slot(&asset, &pos);
        let ready = (taken || frozen) && cfg.pending_requests == 0 && in_slot;
        self.note(if !(taken || frozen) { "evict case: collectible free" } else if cfg.pending_requests > 0 { "evict case: blocked, draw pending" }
            else if !in_slot { "evict case: blocked, drawn" } else { "evict case: blocked, ready" });
        let before = self.balance(&to.usdc);
        let owes = self.cannot_receive(&pos.depositor);
        let owed_before = self.owed_amount(&pos.depositor);
        let (caller_sol, owed_cost) = (self.lamports(&caller.pubkey()), self.owed_cost(&pos.depositor));
        let earnings = earned(cfg.acc_per_position, cfg.acc_per_premium_weight, &pos);
        let i = self.evict_ix(&caller.pubkey(), asset, to);
        let ok = self.send("evict_blocked", vec![i], &[&caller]);
        if !ready {
            assert!(!ok, "a collectible was evicted that can still move, is out of its slot, or during a draw");
            return;
        }
        assert!(ok, "a blocked collectible could not be taken out of the draw: {}", self.last_err);
        if taken {
            assert!(self.position(&asset).is_none(), "a collectible its issuer took kept its position");
        } else {
            let after = self.position(&asset).unwrap();
            assert_eq!((after.status, after.value, after.waiting_since), (STUCK, 0, 0), "a frozen collectible evicted is not STUCK, valueless, done leaving");
            assert_eq!(self.holder(&asset), self.authority(), "an evicted frozen collectible left custody");
        }
        if owes {
            assert_eq!(self.owed_amount(&pos.depositor), owed_before + earnings, "an eviction to a spoiled or missing account did not owe the earnings");
            if earnings > 0 { self.note("evict_blocked: earnings owed"); }
        } else if pos.depositor != caller.pubkey() {
            assert_eq!(self.balance(&to.usdc), before + earnings, "an evicted collectible's earnings did not go to its depositor");
        }
        // When the position closes, creating the Owed account costs the caller
        // only its fee (repaid from the depositor's position rent).
        if taken && pos.depositor != caller.pubkey() && !self.rent_drifts {
            let spent = caller_sol as i128 - self.lamports(&caller.pubkey()) as i128;
            assert_eq!(spent, SIGNATURE_FEE as i128, "evicting a gone collectible cost the caller more than its fee (Owed made: {})", owes && earnings > 0 && owed_cost > 0);
        }
    }

    /// A held collectible's owner relists it (parked, reloaded later); a stranger cannot.
    pub fn relist(&mut self) {
        let Some((asset, pos)) = self.random_position(|p| p.status == HELD || p.status == LIVE) else { return };
        let attacker = self.attacker.insecure_clone();
        if pos.depositor != attacker.pubkey() {
            let i = self.relist_ix(&attacker.pubkey(), asset);
            self.fails_with("attack: relist someone else's held collectible", vec![i], &[&attacker], E::WrongPosition);
        }
        let Some(w) = self.wallet(&pos.depositor).map(|k| k.insecure_clone()) else { return };
        let i = self.relist_ix(&w.pubkey(), asset);
        // A value the pool's current bounds no longer admit is refused, because it could
        // only come back held (the price authority brings it back in bounds first).
        let cfg = self.config();
        let in_bounds = pos.value >= cfg.min_value && pos.value <= cfg.max_value;
        let ok = self.send("relist", vec![i], &[&w]);
        assert_eq!(ok, pos.status == HELD && in_bounds, "relist went through for a collectible that was not held (or out of the pool's bounds), or failed for one that was");
        if pos.status == HELD && !in_bounds { self.note("relist refused: value outside new bounds"); }
        if ok { assert_eq!(self.position(&asset).unwrap().status, PARKED, "a relisted collectible is not parked"); }
    }

    /// Anyone draws the oldest pull with its beacon round's signature, sometimes
    /// another round's or a tampered one. It is taken exactly when it is the pull's
    /// own and its proof is too late, and its first draw is the one the model computes.
    pub fn fulfill_beacon(&mut self) {
        let Some((id, req)) = self.next_to_draw() else { return };
        let cfg = self.config();
        let round = beacon_round(req.requested_at, cfg.fulfill_timeout_secs);
        let genuine = beacon_signature(round);
        let signature = match self.rng.below(20) {
            0 => beacon_signature(round - 1),
            1 => beacon_signature(round + 1 + self.rng.next() % 1_000),
            2 => { let mut s = genuine; s[self.rng.below(64)] ^= 1; s }
            _ => genuine,
        };
        let real = signature == genuine;
        let ready = self.drawable(&req).beacon;
        let expected = self.first_draw(&beacon_seed(&req.alpha, round, &genuine), &cfg);
        let attacker = self.attacker.insecure_clone();
        let i = self.fulfill_beacon_ix(&attacker.pubkey(), id, signature);
        let ok = self.draw_without_proof("fulfill_beacon", i, id, &req, &cfg);
        assert!(!(ok && !real), "a signature that is not the round's was taken");
        assert!(!(ok && !ready), "a pull was drawn by the beacon before its time, or too soon after a restart");
        assert!(!(real && ready) || ok, "a pull past its timeout could not be drawn by its beacon round: {}", self.last_err);
        if ok {
            let after = self.request(id).unwrap();
            assert!(after.count == 0 || after.draws[0].asset == expected, "the first collectible drawn is not the one the round's signature selects");
        }
    }

    /// Anyone draws the oldest pull with the fallback. It must succeed exactly
    /// when the model says it is open, an hour past the beacon's time or at once
    /// near a cluster restart.
    pub fn fulfill_fallback(&mut self) {
        let Some((id, req)) = self.next_to_draw() else { return };
        let cfg = self.config();
        let ready = self.drawable(&req).fallback;
        let attacker = self.attacker.insecure_clone();
        let i = self.fulfill_fallback_ix(&attacker.pubkey(), id);
        let ok = self.draw_without_proof("fulfill_fallback", i, id, &req, &cfg);
        assert_eq!(ok, ready, "the fallback drew a pull before its time, or could not once open: {}", self.last_err);
    }

    /// Anyone draws the oldest pull whichever way needs no proof.
    pub fn draw_late(&mut self) {
        self.fulfill_beacon();
        self.fulfill_fallback();
    }

    /// The oldest pull still to be drawn.
    fn next_to_draw(&self) -> Option<(u64, PullRequest)> {
        let cfg = self.config();
        (cfg.next_fulfill_id < cfg.next_request_id).then(|| (cfg.next_fulfill_id, self.request(cfg.next_fulfill_id).unwrap()))
    }

    /// Sends `i`, the beacon's or the fallback's draw of pull `id`. One that goes
    /// through charges the pull as a proof would, moves the queue on and pays its
    /// sender the pull's tip.
    fn draw_without_proof(&mut self, label: &'static str, i: Instruction, id: u64, req: &PullRequest, cfg: &Config) -> bool {
        let treasury_before = self.balance(&self.treasury);
        let attacker = self.attacker.insecure_clone();
        let sol = self.lamports(&attacker.pubkey());
        if !self.send(label, vec![i], &[&attacker]) { return false; }
        self.check_charged(id, cfg, treasury_before);
        // The sender receives the pull's tip (less the signature fee).
        if !self.rent_drifts {
            assert_eq!(self.lamports(&attacker.pubkey()) + SIGNATURE_FEE, sol + req.tip, "{label}'s sender was not paid the pull's tip");
        }
        assert_eq!(self.request(id).unwrap().status, REQ_DRAWN, "a pull drawn by {label} is not drawn");
        assert_eq!(self.config().next_fulfill_id, id + 1, "{label} did not move the queue on");
        true
    }

    pub fn claim(&mut self) {
        let Some((asset, pos)) = self.random_position(|p| p.status == LIVE) else { return };
        let Some(w) = self.wallet(&pos.depositor).map(|k| k.insecure_clone()) else { return };
        let i = self.claim_ix(&w.pubkey(), asset);
        let cfg = self.config();
        let (due, before) = (earned(cfg.acc_per_position, cfg.acc_per_premium_weight, &pos), self.balance(&self.usdc_of[&w.pubkey()]));
        if self.send("claim", vec![i], &[&w]) {
            assert_eq!(self.balance(&self.usdc_of[&w.pubkey()]) - before, due, "claim paid other than what the collectible earned");
            let after = self.position(&asset).unwrap();
            assert_eq!((after.premium_carry, earned(cfg.acc_per_position, cfg.acc_per_premium_weight, &after)), (0, 0), "a claim left something earned unpaid");
            if let Some(y) = self.yields.as_mut() { y.claimed.push((pos.depositor, pos.value, due)); }
        }
    }

    /// claim_many over some of one depositor's live collectibles: pays exactly
    /// their combined earnings in one transfer. Then batch-specific attacks: a
    /// duplicated position, a stranger's position, the wrong page, a read-only
    /// position, an odd-length account list.
    pub fn claim_many(&mut self) {
        let Some((_, first)) = self.random_position(|p| p.status == LIVE) else { return };
        let Some(w) = self.wallet(&first.depositor).map(|k| k.insecure_clone()) else { return };
        let mine: Vec<(Pubkey, Position)> = self.positions().into_iter().filter(|(_, p)| p.status == LIVE && p.depositor == w.pubkey()).collect();
        let take = 1 + self.rng.below(mine.len().min(6));
        let chosen = &mine[..take];
        let pages = self.pages();
        let rest: Vec<AccountMeta> = chosen.iter().flat_map(|(a, p)| self.claim_pair(a, p)).collect();

        // Attacks first, so the honest claim below still has earnings to pay. Each
        // pair is checked in turn, so an attack is refused for its own reason once
        // the pairs before it pass (a drawn, unsettled collectible is LIVE but out of
        // its slot, so it is refused as PositionDrawn first).
        // The wallet's USDC account is read before any pair, so without one the account checks refuse first.
        let has_usdc = self.lamports(&self.usdc_of[&w.pubkey()]) > 0;
        let known = |e: E, pairs_pass: bool| (has_usdc && pairs_pass).then_some(e);
        let (a0, p0) = &chosen[0];
        let i = self.claim_many_ix(&w.pubkey(), [self.claim_pair(a0, p0), self.claim_pair(a0, p0)].concat());
        let why = known(E::BadBatch, self.in_slot(a0, p0));
        self.fails_if_known("attack: claim_many with the same position twice", vec![i], &[&w], why);
        if let Some((sa, sp)) = self.random_position(|p| p.status == LIVE && p.depositor != w.pubkey()) {
            let mut r = rest.clone();
            r.extend(self.claim_pair(&sa, &sp));
            let i = self.claim_many_ix(&w.pubkey(), r);
            let why = known(E::WrongPosition, chosen.iter().all(|(a, p)| self.in_slot(a, p)));
            self.fails_if_known("attack: claim_many with someone else's position", vec![i], &[&w], why);
        }
        if pages.len() > 1 {
            let mut r = self.claim_pair(a0, p0);
            r[0] = AccountMeta::new_readonly(pages[(p0.page as usize + 1) % pages.len()], false);
            let i = self.claim_many_ix(&w.pubkey(), r.to_vec());
            self.fails_if_known("attack: claim_many against the wrong page", vec![i], &[&w], known(E::WrongPage, true));
        }
        let mut r = self.claim_pair(a0, p0);
        r[1] = AccountMeta::new_readonly(self.position_key(a0), false);
        let i = self.claim_many_ix(&w.pubkey(), r.to_vec());
        self.fails_if_known("attack: claim_many with a read-only position", vec![i], &[&w], known(E::WrongPosition, true));
        let mut r = rest.clone();
        r.pop();
        let i = self.claim_many_ix(&w.pubkey(), r);
        self.fails_if_known("attack: claim_many with an odd account list", vec![i], &[&w], known(E::BadBatch, true));

        let cfg = self.config();
        let due: u64 = chosen.iter().map(|(a, _)| earned(cfg.acc_per_position, cfg.acc_per_premium_weight, &self.position(a).unwrap())).sum();
        let before = self.balance(&self.usdc_of[&w.pubkey()]);
        let i = self.claim_many_ix(&w.pubkey(), rest);
        if self.send("claim_many", vec![i], &[&w]) {
            assert_eq!(self.balance(&self.usdc_of[&w.pubkey()]) - before, due, "claim_many paid other than the collectibles' earnings");
        }
    }

    pub fn reload_parked(&mut self) {
        let Some((asset, pos)) = self.random_position(|p| p.status == PARKED) else { return };
        let attacker = self.attacker.insecure_clone();
        // An attack: reload into a never-used slot of the last page while another
        // page has a freed one (no deposit paid that slot's rent share).
        let pages = self.pages();
        let last = *pages.last().unwrap();
        let freed_elsewhere = pages.iter().any(|p| *p != last && self.page(p).free_len > 0);
        if freed_elsewhere && self.page(&last).free_len == 0 && (self.page(&last).next_unused as u32) < self.config().page_slots {
            let i = self.reload_ix(&attacker.pubkey(), asset, last);
            // It may go through only if no slot was used. A collectible that cannot
            // re-enter the draw is returned to its owner as held, and one under the
            // resting line rests.
            if self.send("attack: reload into a never-used slot while a freed one is left", vec![i], &[&attacker]) {
                let st = self.position(&asset).map(|p| p.status);
                assert!(st == Some(HELD) || st == Some(RESTING), "a reload took a never-used slot while a freed one was left");
                return;
            }
            self.note("attack: a never-used slot before a freed one");
        }
        let Some(page) = self.roomy_page(0) else { return };
        let i = self.reload_ix(&attacker.pubkey(), asset, page);
        let cfg = self.config();
        if !self.send("reload_parked", vec![i], &[&attacker]) { return; }
        // Nothing under the resting line goes back in. It rests instead. Between the
        // line and the entry minimum (a relisted collectible a little under it) it goes in.
        let after = self.position(&asset).map(|p| p.status);
        if rests(pos.value, &cfg) && after != Some(HELD) {
            assert_eq!(after, Some(RESTING), "a parked collectible under the resting line went back in the draw");
            self.note("reload under the resting line: rested");
        } else if after == Some(LIVE) {
            assert!(!rests(pos.value, &cfg), "a collectible went in the draw under the resting line");
            if pos.value < cfg.min_entry_value { self.note("reload under the minimum, above the line: in"); }
        }
    }

    /// A market falling over days: a live collectible is repriced to the bottom of
    /// each day's band, a day apart, until it is under the resting line, and then
    /// anyone may rest it. Only with no pull pending (a day passing would leave a
    /// pull's proof too late) and no reprice window open.
    pub fn fall(&mut self) {
        let cfg = self.config();
        if cfg.pending_requests > 0 || cfg.paused { return; }
        let Some((asset, _)) = self.random_position(|p| p.status == LIVE) else { return };
        let under = rest_line(&cfg).saturating_sub(1).max(cfg.min_value);
        let pricer = self.pricer.insecure_clone();
        for _ in 0..12 {
            let cfg = self.config();
            let Some(pos) = self.position(&asset) else { return };
            if pos.status != LIVE || cfg.pending_requests > 0 || rests(pos.value, &cfg) { break; }
            // A new day: its band opens at today's price.
            let wait = (pos.band_start + vgacha::VALUE_BAND_SECS + 1 - self.now()).max(1);
            self.warp(wait);
            self.end_reprice_window_if_open();
            let value = under.max(pos.value.div_ceil(2)).clamp(cfg.min_value, cfg.max_value);
            let i = self.set_value_ix(&pricer.pubkey(), asset, self.draw_page(&pos), value, pos.value);
            if !self.send("set_value", vec![i], &[&pricer]) { return; }
            assert_eq!(self.position(&asset).map(|p| (p.status, p.value)), Some((LIVE, value)), "a day's fall within the band was not applied in the draw");
            self.note("fall: a day down to the bottom of its band");
        }
        if self.position(&asset).is_some_and(|p| p.status == LIVE && rests(p.value, &self.config())) {
            self.note("fall: under the resting line");
            self.rest();
        }
    }

    /// Take a collectible valued under the resting line out of the draw
    /// (rest): refused for any other, or during a draw; its earnings
    /// go to its depositor (or its Owed), and it stays in custody, RESTING.
    pub fn rest(&mut self) {
        let cfg = self.config();
        let pick = if self.rng.chance(75) {
            self.random_position(|p| p.status == LIVE && rests(p.value, &cfg))
        } else { None };
        let Some((asset, pos)) = pick.or_else(|| self.random_position(|p| p.status != PRICING)) else { return };
        let caller = self.attacker.insecure_clone();
        if self.rng.chance(80) { self.usdc_account_for(&caller, &pos.depositor); }
        let to = self.pay_to(&pos.depositor);
        if pos.depositor != caller.pubkey() {
            let i = self.rest_ix(&caller.pubkey(), asset, PayTo { usdc: self.usdc_of[&caller.pubkey()], ..to });
            self.must_fail("attack: rest a collectible paying its earnings to a stranger", vec![i], &[&caller]);
        }
        let in_slot = self.in_slot(&asset, &pos);
        let ready = pos.status == LIVE && rests(pos.value, &cfg) && cfg.pending_requests == 0 && in_slot;
        self.note(if pos.status != LIVE { "rest case: not live" }
            else if !rests(pos.value, &cfg) { if pos.value < cfg.min_entry_value { "rest case: under the minimum, above the line" } else { "rest case: at or above the entry minimum" } }
            else if cfg.pending_requests > 0 { "rest case: under the line, draw pending" } else if !in_slot { "rest case: under the line, drawn" } else { "rest case: under the line, ready" });
        let before = self.balance(&to.usdc);
        let owes = self.cannot_receive(&pos.depositor);
        let owed_before = self.owed_amount(&pos.depositor);
        let earnings = earned(cfg.acc_per_position, cfg.acc_per_premium_weight, &pos);
        let page = self.draw_page(&pos);
        let i = self.rest_ix(&caller.pubkey(), asset, to);
        let ok = self.send("rest", vec![i], &[&caller]);
        if !ready {
            assert!(!ok, "a collectible was rested that is not live under the resting line in its slot, or during a draw");
            return;
        }
        assert!(ok, "a live collectible under the resting line could not rest: {}", self.last_err);
        let after = self.position(&asset).unwrap();
        assert_eq!((after.status, after.value), (RESTING, pos.value), "a rested collectible is not RESTING at its value");
        // One its issuer already took rests all the same. It leaves the draw, and its withdrawal closes it.
        if !self.collectible(&asset).taken { assert_eq!(self.holder(&asset), self.authority(), "a rested collectible left custody"); }
        let page = page.expect("a collectible rested from its slot names its page");
        assert_ne!(self.page(&page).occupant[pos.slot as usize], asset.to_bytes(), "a rested collectible is still in its slot");
        assert_eq!(self.config().active_count, cfg.active_count - 1, "a rested collectible is still counted in the draw");
        if owes {
            assert_eq!(self.owed_amount(&pos.depositor), owed_before + earnings, "a rest to a spoiled or missing account did not owe the earnings");
        } else if pos.depositor != caller.pubkey() {
            assert_eq!(self.balance(&to.usdc), before + earnings, "a rested collectible's earnings did not go to its depositor");
        }
    }

    /// Anyone sweeps accrued fees: exactly the amount owed, only to the treasury
    /// named in the config.
    pub fn sweep_fees(&mut self) {
        let caller = self.attacker.insecure_clone();
        let i = self.sweep_ix(self.usdc_of[&caller.pubkey()]);
        self.must_fail("attack: sweep the fees to one's own account", vec![i], &[&caller]);
        let cfg = self.config();
        // While a keeper is set, its allowance stays in the vault for its refills.
        let reserve = if cfg.keeper == Pubkey::default() { 0 } else { cfg.keeper_allowance };
        let keep = cfg.fees_owed.min(reserve);
        let before = self.balance(&self.treasury);
        let i = self.sweep_ix(self.treasury);
        assert!(self.send("sweep_fees", vec![i], &[&caller]), "the fees could not be swept: {}", self.last_err);
        assert_eq!(self.balance(&self.treasury) - before, cfg.fees_owed - keep, "a sweep paid the treasury other than the fees owed less the keeper's reserve");
        assert_eq!(self.config().fees_owed, keep, "a sweep left other than the keeper's reserve owed");
    }

    /// The bot spends SOL (fees, fronting a page's rent), so the keeper's balance
    /// drops, down to just above the rent-exempt minimum.
    pub fn keeper_spend(&mut self) {
        let k = self.keeper.insecure_clone();
        let have = self.lamports(&k.pubkey());
        // The rent-exempt minimum at the current rent (it changes in some runs)
        // plus a fee's worth, read from the chain rather than assumed.
        let keep = self.svm.get_sysvar::<Rent>().minimum_balance(0) + 10_000;
        if have <= keep { return; }
        let spend = 1 + self.rng.next() % (have - keep);
        let i = sol_transfer(&k.pubkey(), &self.attacker.pubkey(), spend);
        assert!(self.send("keeper spends", vec![i], &[&k]), "the keeper could not spend: {}", self.last_err);
    }

    /// Anyone requests a keeper refill of a random amount. It succeeds exactly
    /// when the keeper is below its floor (see below), the pool is not paused,
    /// and both fees and allowance remain; it pays the minimum of the amount,
    /// the allowance and the fees owed, only to the keeper. Attacks: another
    /// account as the keeper, or as its USDC account.
    pub fn refill_keeper(&mut self) {
        let caller = self.attacker.insecure_clone();
        let cfg = self.config();
        let kp = self.keeper.pubkey();
        let k_usdc = self.usdc_of[&kp];
        let a_usdc = self.usdc_of[&caller.pubkey()];
        let amount = [1, 1_000_000, 10 * USD, 25 * USD, u64::MAX][self.rng.below(5)];
        if cfg.keeper != Pubkey::default() {
            let i = self.refill_ix(caller.pubkey(), a_usdc, amount);
            self.must_fail("attack: refill oneself as the keeper", vec![i], &[&caller]);
            let i = self.refill_ix(kp, a_usdc, amount);
            self.must_fail("attack: the keeper's refill into one's own USDC account", vec![i], &[&caller]);
            // A USDC account owned by the keeper but not its associated one (the bot would never see it).
            let i = self.refill_ix(kp, self.keeper_decoy, amount);
            self.must_fail("attack: a refill into a decoy USDC account of the keeper's", vec![i], &[&caller]);
        }
        let lamports = self.lamports(&kp);
        // The floor follows the current rent, plus whatever the rent fund lacks for the next page.
        let rent = self.svm.get_sysvar::<Rent>();
        let fund = self.lamports(&self.rent_fund());
        let short = (rent.minimum_balance(Page::SPACE) + rent.minimum_balance(0)).saturating_sub(fund);
        let floor = keeper_floor(&cfg, &rent) + short;
        if cushion_sets_floor(&cfg, &rent) { self.note("refill_keeper: the cushion sets the floor"); }
        // The rent fund's surplus must be taken before any fee refill.
        let reserve = rent_fund_reserve(&cfg, &rent);
        let surplus = fund > reserve;
        // The keeper named, refills on, the pool open and the keeper under its floor.
        let low = !cfg.paused && cfg.keeper == kp && cfg.keeper_share_bps > 0 && lamports < floor;
        if low && surplus { self.note("refill_keeper: refused, the rent surplus first"); }
        let pay = amount.min(cfg.keeper_allowance).min(cfg.fees_owed);
        // What the bot does when the surplus alone does not reach the floor: take
        // all of it and refill the rest from fees, in one transaction.
        if low && surplus && lamports + (fund - reserve) < floor && pay > 0 && self.rng.chance(60) {
            let before = self.balance(&k_usdc);
            let both = vec![self.rent_surplus_ix(kp, self.rent_fund(), u64::MAX), self.refill_ix(kp, k_usdc, amount)];
            assert!(self.send("take_rent_surplus + refill_keeper", both, &[&caller]), "the surplus and a refill in one transaction were refused: {}", self.last_err);
            assert_eq!(self.lamports(&kp), lamports + (fund - reserve), "the keeper did not get the whole surplus");
            assert_eq!(self.balance(&k_usdc) - before, pay, "a refill after the surplus paid other than it should");
            return;
        }
        let before = self.balance(&k_usdc);
        let i = self.refill_ix(kp, k_usdc, amount);
        let ok = self.send("refill_keeper", vec![i], &[&caller]);
        assert_eq!(ok, low && !surplus && pay > 0, "refill_keeper went through when it should not have, or the reverse ({} SOL, paused {}, owed {}, allowance {}): {}",
            lamports as f64 / 1e9, cfg.paused, cfg.fees_owed, cfg.keeper_allowance, self.last_err);
        // Refused for the first reason that holds, in the program's order (the keeper
        // named, so the account checks pass).
        if !ok && cfg.keeper == kp {
            let (why, note) = if cfg.paused { (E::Paused, "refill_keeper refused: Paused") }
                else if cfg.keeper_share_bps == 0 { (E::KeeperNotSet, "refill_keeper refused: KeeperNotSet") }
                else if lamports >= floor { (E::KeeperNotLow, "refill_keeper refused: KeeperNotLow") }
                else if surplus { (E::RentSurplusFirst, "refill_keeper refused: RentSurplusFirst") }
                else { (E::NoFeesOwed, "refill_keeper refused: NoFeesOwed") };
            assert!(self.refused_with(why), "refill_keeper refused, but not with {why:?} ({}): {}", code(why), self.last_err);
            self.note(note);
        }
        if ok {
            let after = self.config();
            assert_eq!(self.balance(&k_usdc) - before, pay, "a refill paid the keeper other than the least of the amount, the allowance and the fees owed");
            assert_eq!(after.fees_owed, cfg.fees_owed - pay, "a refill took other than what it paid from the fees owed");
            assert_eq!(after.keeper_allowance, cfg.keeper_allowance - pay, "a refill took other than what it paid from the allowance");
        }
    }

    /// Anyone requests a SOL refill for the keeper from the rent fund
    /// (take_rent_surplus), of a random amount. It succeeds exactly when the
    /// keeper is below its floor (a new page's current rent plus the margin, never
    /// under KEEPER_CUSHION) and the pool is not paused, paying only the keeper the
    /// minimum of the amount and the fund's surplus over its reserve. The fund
    /// never drops below that reserve. Attacks: another account as the keeper, or
    /// as the rent fund.
    pub fn take_rent_surplus(&mut self) {
        let caller = self.attacker.insecure_clone();
        let cfg = self.config();
        let kp = self.keeper.pubkey();
        let fund = self.rent_fund();
        let rent = self.svm.get_sysvar::<Rent>();
        let page_rent = rent.minimum_balance(Page::SPACE);
        // Sometimes add a surplus to the fund, as deposits into freed slots do.
        if self.rng.chance(30) {
            let extra = 1 + self.rng.next() % (page_rent * 3);
            self.svm.airdrop(&caller.pubkey(), extra + 10_000_000).unwrap();
            assert!(self.send("feed the rent fund", vec![sol_transfer(&caller.pubkey(), &fund, extra)], &[&caller]), "{}", self.last_err);
        }
        let reserve = rent_fund_reserve(&cfg, &rent);
        let amount = [1, 1_000_000, page_rent / 3, page_rent, u64::MAX][self.rng.below(5)];
        if cfg.keeper != Pubkey::default() {
            let i = self.rent_surplus_ix(caller.pubkey(), fund, amount);
            self.must_fail("attack: the rent fund's surplus to oneself as the keeper", vec![i], &[&caller]);
            let i = self.rent_surplus_ix(kp, caller.pubkey(), amount);
            self.must_fail("attack: a rent surplus from an account that is not the fund", vec![i], &[&caller]);
        }
        let lamports = self.lamports(&kp);
        let fund_before = self.lamports(&fund);
        let floor = keeper_floor(&cfg, &rent);
        if cushion_sets_floor(&cfg, &rent) { self.note("take_rent_surplus: the cushion sets the floor"); }
        let low = !cfg.paused && cfg.keeper == kp && cfg.keeper != Pubkey::default() && cfg.keeper_share_bps > 0 && lamports < floor;
        // Capped at the floor plus one margin, and at the surplus.
        let pay = amount.min((floor + cfg.keeper_margin).saturating_sub(lamports)).min(fund_before.saturating_sub(reserve));
        let i = self.rent_surplus_ix(kp, fund, amount);
        let ok = self.send("take_rent_surplus", vec![i], &[&caller]);
        assert_eq!(ok, low && pay > 0, "take_rent_surplus went through when it should not have, or the reverse ({} SOL, paused {}, fund {} over a reserve of {}): {}",
            lamports as f64 / 1e9, cfg.paused, fund_before, reserve, self.last_err);
        // Refused for the first reason that holds, in the program's order (the keeper named).
        if !ok && cfg.keeper == kp && kp != Pubkey::default() {
            let (why, note) = if cfg.paused { (E::Paused, "take_rent_surplus refused: Paused") }
                else if cfg.keeper_share_bps == 0 { (E::KeeperNotSet, "take_rent_surplus refused: KeeperNotSet") }
                else if lamports >= floor { (E::KeeperNotLow, "take_rent_surplus refused: KeeperNotLow") }
                else { (E::NoRentSurplus, "take_rent_surplus refused: NoRentSurplus") };
            assert!(self.refused_with(why), "take_rent_surplus refused, but not with {why:?} ({}): {}", code(why), self.last_err);
            self.note(note);
        }
        let (fund_after, keeper_after) = (self.lamports(&fund), self.lamports(&kp));
        if ok {
            assert_eq!(keeper_after - lamports, pay, "the keeper got other than the least of the amount and the surplus");
            assert_eq!(fund_before - fund_after, pay, "the fund gave other than what the keeper got");
            assert!(fund_after >= reserve, "the fund went under the pages' rent it keeps");
        } else {
            assert_eq!(fund_after, fund_before, "a refused rent surplus moved the fund");
        }
    }

    /// Anyone returns what the root and some of the pages hold above their
    /// rent-exempt minimum to the rent fund (reclaim_rent). Half the time an
    /// account is first given lamports (what a rent cut leaves it, where the
    /// run's rent does not move). It goes through exactly when the root or a
    /// page given holds more than its minimum at the current rent, paused or
    /// not; then each is left at its minimum (one at or under it untouched) and
    /// the fund gains exactly the sum, else NothingToReclaim and nothing moves.
    /// Attacks, each WrongPage: a page twice, the root or the config as a page,
    /// a page read-only, a forged page (this program's, a Page at a listed
    /// index, but not the key the root lists); and another account as the fund.
    pub fn reclaim_rent(&mut self) {
        let caller = self.attacker.insecure_clone();
        let rent = self.svm.get_sysvar::<Rent>();
        let pages = self.pages();
        if !self.probe && self.rng.chance(50) {
            let target = if self.rng.chance(30) { self.root } else { pages[self.rng.below(pages.len())] };
            let extra = 1 + self.rng.next() % 50_000_000;
            self.svm.airdrop(&caller.pubkey(), extra + 10_000_000).unwrap();
            self.send("give the root or a page lamports", vec![sol_transfer(&caller.pubkey(), &target, extra)], &[&caller]);
        }
        let chosen: Vec<Pubkey> = pages.iter().copied().filter(|_| self.rng.chance(60)).collect();
        let metas = |keys: &[Pubkey]| keys.iter().map(|k| AccountMeta::new(*k, false)).collect::<Vec<_>>();
        let fund = self.rent_fund();
        if self.rng.chance(40) {
            let page = pages[self.rng.below(pages.len())];
            let i = self.reclaim_rent_ix(fund, &metas(&[page, page]));
            self.fails_with("attack: reclaim_rent with a page twice", vec![i], &[&caller], E::WrongPage);
            let not_page = [self.root, self.cfg_key()][self.rng.below(2)];
            let i = self.reclaim_rent_ix(fund, &metas(&[not_page]));
            self.fails_with("attack: reclaim_rent from the root or the config as a page", vec![i], &[&caller], E::WrongPage);
            let i = self.reclaim_rent_ix(fund, &[AccountMeta::new_readonly(page, false)]);
            self.fails_with("attack: reclaim_rent from a read-only page", vec![i], &[&caller], E::WrongPage);
            // A forged page: a copy of page 0 (this program's, its discriminator,
            // index 0) at another address, full of lamports.
            let mut forged = self.svm.get_account(&pages[0]).unwrap();
            forged.lamports += 1_000_000_000;
            let fake = Pubkey::new_unique();
            self.svm.set_account(fake, forged).unwrap();
            let i = self.reclaim_rent_ix(fund, &metas(&[fake]));
            self.fails_with("attack: reclaim_rent from a page the root does not list", vec![i], &[&caller], E::WrongPage);
            self.svm.set_account(fake, Account::default()).unwrap();
            let i = self.reclaim_rent_ix(caller.pubkey(), &metas(&chosen));
            self.must_fail("attack: reclaim_rent into another account than the rent fund", vec![i], &[&caller]);
        }
        let accounts: Vec<Pubkey> = std::iter::once(self.root).chain(chosen.iter().copied()).collect();
        let before: Vec<(u64, u64)> = accounts.iter().map(|k| {
            let a = self.svm.get_account(k).unwrap();
            (a.lamports, rent.minimum_balance(a.data.len()))
        }).collect();
        let excess: u64 = before.iter().map(|(l, m)| l.saturating_sub(*m)).sum();
        let fund_before = self.lamports(&fund);
        let i = self.reclaim_rent_ix(fund, &metas(&chosen));
        let ok = self.send("reclaim_rent", vec![i], &[&caller]);
        if ok {
            // The event names what moved, from how many accounts, and the fund after.
            let from = before.iter().filter(|(l, m)| l > m).count() as u32;
            let e = events::<vgacha::RentReclaimed>(&self.last_logs);
            assert_eq!(e.len(), 1, "reclaim_rent emitted {} RentReclaimed events", e.len());
            assert_eq!((e[0].amount, e[0].accounts, e[0].fund), (excess, from, fund_before + excess),
                "RentReclaimed reads (amount, accounts, fund) {:?}, not {:?}", (e[0].amount, e[0].accounts, e[0].fund), (excess, from, fund_before + excess));
        }
        assert_eq!(ok, excess > 0, "reclaim_rent went through when nothing was above the minimum, or the reverse ({excess} lamports above it): {}", self.last_err);
        if !ok {
            assert!(self.refused_with(E::NothingToReclaim), "reclaim_rent refused, but not with NothingToReclaim: {}", self.last_err);
            self.note("reclaim_rent refused: NothingToReclaim");
        }
        for (k, (was, minimum)) in accounts.iter().zip(&before) {
            let now = self.lamports(k);
            let want = if ok { (*was).min(*minimum) } else { *was };
            assert_eq!(now, want, "reclaim_rent left {k} with {now} lamports, not {want} (it held {was}, its minimum {minimum})");
        }
        assert_eq!(self.lamports(&fund), fund_before + if ok { excess } else { 0 }, "the rent fund gained other than what was reclaimed");
    }

    /// A wallet empties and closes its USDC account (its balance leaves the
    /// test's accounting). Settling its collectibles or completing its
    /// withdrawals must still work, without the caller paying for the new account.
    pub fn lose_usdc_account(&mut self) {
        let k = self.actors[self.rng.below(self.actors.len())].pubkey();
        self.lose_usdc_account_of(&k);
    }

    /// Makes a wallet's associated USDC account unusable: frozen by the USDC
    /// issuer, or reassigned to another owner (SPL Token SetAuthority), sometimes
    /// with lamports sent to its Owed address first. Payouts sent by others must
    /// still succeed, with the earnings recorded as owed.
    pub fn spoil_usdc_account(&mut self) {
        let w = self.actors[self.rng.below(self.actors.len())].insecure_clone();
        let k = w.pubkey();
        let ata = vgacha::tm::ata(&k, &self.usdc);
        if self.usdc_of[&k] != ata { self.lose_usdc_account_of(&k); }
        self.usdc_account_for(&w, &k);
        let mut a = self.svm.get_account(&ata).unwrap();
        let frozen = self.rng.chance(50);
        if frozen { a.data[TOKEN_STATE] = TOKEN_FROZEN; } else { a.data[TOKEN_OWNER].copy_from_slice(self.attacker.pubkey().as_ref()); }
        self.svm.set_account(ata, a).unwrap();
        if self.rng.chance(30) {
            // Lamports sent to its Owed address (any amount, whether or not it exists).
            let key = self.owed_key(&k);
            let mut o = self.svm.get_account(&key).unwrap_or_default();
            o.lamports += 1 + self.rng.below(2_000_000) as u64;
            self.svm.set_account(key, o).unwrap();
        }
        self.note(if frozen { "a wallet's USDC account frozen" } else { "a wallet's USDC account handed to another owner" });
    }

    pub fn mend_usdc_account(&mut self) {
        let k = self.actors[self.rng.below(self.actors.len())].pubkey();
        self.mend_usdc_account_of(&k);
    }

    /// A wallet claims what it is owed: only its own, into its own account, in
    /// full, once, whether or not the pool is paused.
    pub fn claim_owed(&mut self) {
        let creditors: Vec<Keypair> = self.actors.iter().filter(|a| self.owed_amount(&a.pubkey()) > 0).map(|a| a.insecure_clone()).collect();
        let w = if !creditors.is_empty() && self.rng.chance(85) { creditors[self.rng.below(creditors.len())].insecure_clone() }
            else { self.actors[self.rng.below(self.actors.len())].insecure_clone() };
        let attacker = self.attacker.insecure_clone();
        let owed = self.owed_key(&w.pubkey());
        if self.owed_amount(&w.pubkey()) > 0 && w.pubkey() != attacker.pubkey() {
            let i = self.claim_owed_ix(attacker.pubkey(), owed, self.usdc_of[&attacker.pubkey()]);
            self.must_fail("attack: claim another wallet's Owed", vec![i], &[&attacker]);
            let i = self.claim_owed_ix(w.pubkey(), owed, self.usdc_of[&attacker.pubkey()]);
            self.must_fail("attack: a wallet's Owed claimed into a stranger's account", vec![i], &[&w]);
        }
        if self.rng.chance(60) { self.mend_usdc_account_of(&w.pubkey()); }
        if self.lamports(&self.usdc_of[&w.pubkey()]) == 0 { self.own_usdc_account(&w); }
        if self.spoiled(&w.pubkey()) || self.owed_amount(&w.pubkey()) == 0 {
            let i = self.claim_owed_ix(w.pubkey(), owed, self.usdc_of[&w.pubkey()]);
            // An Owed account that exists, claimed into a working account: refused for having nothing.
            let exists = self.svm.get_account(&owed).is_some_and(|a| a.owner == self.program);
            let why = (exists && !self.spoiled(&w.pubkey())).then_some(E::NothingOwed);
            self.fails_if_known("claim_owed with nothing owed, or into a spoiled account", vec![i], &[&w], why);
            return;
        }
        self.claim_owed_by(&w);
    }

    /// The guardian's freeze (nobody else can freeze): lasts FREEZE_SECS,
    /// pauses the pool and makes older settings changes stale; cannot be renewed
    /// until the pool has been open FREEZE_OPEN_SECS; only the admin can lift it
    /// early, naming that exact freeze.
    pub fn freeze(&mut self) {
        let admin = self.admin.insecure_clone();
        let stranger = self.attacker.insecure_clone();
        // A guardian among the actors (the admin names one if none is set).
        let cfg = self.config();
        let guardian = match self.actors.iter().find(|a| a.pubkey() == cfg.guardian) {
            Some(g) => g.insecure_clone(),
            None => {
                let g = self.actors[self.rng.below(self.actors.len())].insecure_clone();
                let i = self.admin_ix(&admin.pubkey(), args::SetGuardian { guardian: g.pubkey() });
                assert!(self.send("set_guardian", vec![i], &[&admin]), "set_guardian: {}", self.last_err);
                g
            }
        };
        let i = self.guardian_ix(&stranger.pubkey(), args::GuardianFreeze {});
        self.fails_with("attack: a freeze by someone not the guardian", vec![i], &[&stranger], E::NotGuardian);
        let i = self.guardian_ix(&admin.pubkey(), args::GuardianFreeze {});
        self.fails_with("attack: a freeze by the admin", vec![i], &[&admin], E::NotGuardian);
        let cfg = self.config();
        let now = self.now();
        if now < cfg.frozen_until {
            // While frozen: cannot be extended; only the admin can lift it, naming this freeze.
            let i = self.guardian_ix(&guardian.pubkey(), args::GuardianFreeze {});
            self.fails_with("attack: the guardian lengthens its freeze", vec![i], &[&guardian], E::FreezeTooSoon);
            let i = self.lift_ix(&stranger.pubkey(), cfg.frozen_until);
            self.must_fail("attack: a freeze lifted by a stranger", vec![i], &[&stranger]);
            let off = 1 + self.rng.below(1_000) as i64;
            let i = self.lift_ix(&admin.pubkey(), cfg.frozen_until - off);
            self.fails_with("attack: a lift built for another freeze", vec![i], &[&admin], E::NotFrozen);
            if self.rng.chance(30) {
                let i = self.lift_ix(&admin.pubkey(), cfg.frozen_until);
                assert!(self.send("lift_freeze", vec![i], &[&admin]), "lift_freeze: {}", self.last_err);
                let after = self.config();
                assert_eq!(after.frozen_until, self.now(), "the lift did not end the freeze now");
                // The lift leaves the pause flag unchanged (the admin may have unpaused during the freeze).
                assert_eq!(after.paused, cfg.paused, "the lift changed the pause");
                let i = self.guardian_ix(&guardian.pubkey(), args::GuardianFreeze {});
                self.fails_with("attack: a freeze again with no open time after the lift", vec![i], &[&guardian], E::FreezeTooSoon);
                let i = self.lift_ix(&admin.pubkey(), after.frozen_until);
                self.fails_with("attack: a lift of a freeze already ended", vec![i], &[&admin], E::NotFrozen);
            }
            return;
        }
        let i = self.lift_ix(&admin.pubkey(), cfg.frozen_until);
        self.fails_with("attack: a lift with no freeze", vec![i], &[&admin], E::NotFrozen);
        let i = self.guardian_ix(&guardian.pubkey(), args::GuardianFreeze {});
        if now < cfg.frozen_until + vgacha::FREEZE_OPEN_SECS {
            self.fails_with("attack: a freeze before the pool was open its time", vec![i], &[&guardian], E::FreezeTooSoon);
            return;
        }
        if !self.rng.chance(50) { return; }
        let proposal = self.set_params_ix(Params { paused: false, ..self.params() });
        assert!(self.send("guardian_freeze", vec![i], &[&guardian]), "guardian_freeze: {}", self.last_err);
        let after = self.config();
        assert_eq!(after.frozen_until, now + vgacha::FREEZE_SECS, "the freeze does not last FREEZE_SECS");
        assert!(after.paused, "the freeze did not pause the pool");
        self.fails_with("attack: a proposal made before the freeze unpauses it", vec![proposal], &[&admin], E::StaleSettings);
    }
}
