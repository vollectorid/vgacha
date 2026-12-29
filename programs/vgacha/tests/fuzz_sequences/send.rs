//! Sending transactions. Every one passes the same checks. The admin's pause
//! stops whatever adds to the pool and nothing that takes out of it, and while
//! the guardian's freeze holds an action runs as a probe, which the program
//! must refuse with Frozen unless it never reaches the program.

use super::*;

/// The custom error code a refusal with `e` carries in the transaction's error.
pub fn code(e: E) -> String { format!("Custom({})", 6000 + e as u32) }

/// Returned by a probe once the program refuses it for the freeze.
pub struct StoppedByFreeze;

/// Instructions the admin's pause stops, those that add to the pool (deposits,
/// pulls, reloads, the keeper's refills, strand_parked).
const STOPPED_BY_PAUSE: [&[u8]; 7] = [
    args::Deposit::DISCRIMINATOR, args::DepositPnft::DISCRIMINATOR, args::RequestPull::DISCRIMINATOR, args::ReloadParked::DISCRIMINATOR,
    args::StrandParked::DISCRIMINATOR, args::RefillKeeper::DISCRIMINATOR, args::TakeRentSurplus::DISCRIMINATOR,
];
/// Instructions the pause never stops. Every exit, payout and draw of a pull
/// already paid goes on as if the pool were open, and so does reclaiming the
/// pool's own rent.
const OPEN_WHILE_PAUSED: [&[u8]; 15] = [
    args::Withdraw::DISCRIMINATOR, args::FinishWithdraw::DISCRIMINATOR, args::Claim::DISCRIMINATOR, args::ClaimMany::DISCRIMINATOR,
    args::ClaimOwed::DISCRIMINATOR, args::Settle::DISCRIMINATOR, args::RefundPull::DISCRIMINATOR, args::StrandLeaving::DISCRIMINATOR,
    args::Relist::DISCRIMINATOR, args::FulfillPull::DISCRIMINATOR, args::FulfillBeacon::DISCRIMINATOR, args::FulfillFallback::DISCRIMINATOR,
    args::SweepFees::DISCRIMINATOR, args::EvictBlocked::DISCRIMINATOR, args::ReclaimRent::DISCRIMINATOR,
];

/// A refused transaction's error with the last lines of its logs.
fn describe(err: &impl std::fmt::Debug, logs: &[String]) -> String {
    format!("{err:?}\n    {}", logs[logs.len().saturating_sub(6)..].join("\n    "))
}

impl World {
    /// Sends `ixs` after a compute limit of 1.4M units (a pNFT transfer through
    /// Token Metadata and its rule set is heavy), signed by `signers` (the first
    /// pays), and returns whether it went through. Counts it under `label` and
    /// keeps its logs (`last_logs`) or why it was refused (`last_err`).
    pub fn send(&mut self, label: &'static str, ixs: Vec<Instruction>, signers: &[&Keypair]) -> bool {
        self.svm.expire_blockhash();
        let ixs: Vec<Instruction> = std::iter::once(compute_limit_ix(MAX_COMPUTE)).chain(ixs).collect();
        let tx = Transaction::new_signed_with_payer(&ixs, Some(&signers[0].pubkey()), signers, self.svm.latest_blockhash());
        // The admin's pause, outside the guardian's freeze (which the probes check).
        // A config an upgrade left short does not read (grow_account's test), and counts as not paused.
        let paused = self.data(&self.cfg_key()).and_then(|d| Config::try_deserialize(&mut &d[..]).ok())
            .is_some_and(|c| c.paused && self.now() >= c.frozen_until);
        let ok = match self.svm.send_transaction(tx) {
            Ok(meta) => {
                let most = self.cu.entry(label).or_default();
                *most = (*most).max(meta.compute_units_consumed);
                self.last_logs = meta.logs;
                true
            }
            Err(f) => {
                self.last_err = describe(&f.err, &f.meta.logs);
                false
            }
        };
        if self.probe { self.check_probe(label, &ixs, ok); }
        if paused { self.check_pause(label, &ixs, ok); }
        let e = self.sent.entry(label).or_default();
        if ok { e.0 += 1 } else { e.1 += 1 }
        ok
    }

    /// While frozen, a transaction that reaches the program must be refused
    /// with Frozen, which ends the probing action.
    fn check_probe(&mut self, label: &str, ixs: &[Instruction], ok: bool) {
        let program = self.program;
        if ok && ixs.iter().any(|i| i.program_id == program) {
            panic!("FREEZE HOLE: {label} went through while the pool was frozen");
        }
        if !ok && self.refused_with(E::Frozen) {
            self.note("refused by the freeze");
            self.record_frozen_refusal();
            std::panic::resume_unwind(Box::new(StoppedByFreeze));
        }
    }

    /// While paused, whatever adds to the pool is refused, and nothing that
    /// takes out of it is refused for the pause.
    fn check_pause(&mut self, label: &str, ixs: &[Instruction], ok: bool) {
        let program = self.program;
        let has = |set: &[&[u8]]| ixs.iter().any(|i| i.program_id == program && set.iter().any(|d| i.data.starts_with(d)));
        if has(&STOPPED_BY_PAUSE) {
            assert!(!ok, "PAUSE HOLE: {label} went through while the pool was paused");
            self.note("refused by the pause");
        } else if has(&OPEN_WHILE_PAUSED) {
            assert!(ok || !self.refused_with(E::Paused), "the pause blocked an exit: {label}: {}", self.last_err);
            if ok { self.note("exits while paused"); }
        }
    }

    /// Records the instruction the program named in its log as refused with Frozen.
    fn record_frozen_refusal(&mut self) {
        if let Some(name) = self.last_err.split("Instruction: ").nth(1).and_then(|r| r.split_whitespace().next()) {
            self.frozen_refused.insert(name.to_string());
        }
    }

    /// Whether the last refusal carried `why`.
    pub fn refused_with(&self, why: E) -> bool { self.last_err.contains(&code(why)) }

    /// Sends what must be refused, whatever the state.
    pub fn must_fail(&mut self, label: &'static str, ixs: Vec<Instruction>, signers: &[&Keypair]) {
        assert!(!self.send(label, ixs, signers), "went through, but must be refused: {label}");
    }
    /// Sends what must be refused with `why`.
    pub fn fails_with(&mut self, label: &'static str, ixs: Vec<Instruction>, signers: &[&Keypair], why: E) {
        self.must_fail(label, ixs, signers);
        assert!(self.refused_with(why), "{label}: refused, but not with {why:?} ({}): {}", code(why), self.last_err);
        if self.refused_with(E::Frozen) { self.record_frozen_refusal(); }
    }
    /// Sends what must be refused, with `why` when the model knows it.
    pub fn fails_if_known(&mut self, label: &'static str, ixs: Vec<Instruction>, signers: &[&Keypair], why: Option<E>) {
        match why {
            Some(e) => self.fails_with(label, ixs, signers, e),
            None => self.must_fail(label, ixs, signers),
        }
    }

    /// The operator bot's transaction around `ixs`: its compute-unit limit,
    /// loaded-data limit and priority price, a tip to the sender's tip account
    /// `tip`, then the instructions.
    pub fn bot_tx(&self, ixs: &[Instruction], signers: &[&Keypair], tip: Pubkey) -> Transaction {
        let mut all = vec![
            compute_limit_ix(MAX_COMPUTE),
            loaded_data_limit_ix(64 * 1024 * 1024),
            priority_price_ix(1_000),
            sol_transfer(&signers[0].pubkey(), &tip, 10_000),
        ];
        all.extend_from_slice(ixs);
        Transaction::new_signed_with_payer(&all, Some(&signers[0].pubkey()), signers, self.svm.latest_blockhash())
    }
    /// The size of the bot's transaction as a v0 message with no lookup table
    /// (the legacy encoding plus a version byte and an empty table list), which the
    /// keeper packs settlements into up to 1,232 bytes.
    pub fn bot_tx_size(&self, ixs: &[Instruction], signers: &[&Keypair], tip: Pubkey) -> usize {
        // Signatures (a one-byte count, 64 bytes each) and the message.
        let tx = self.bot_tx(ixs, signers, tip);
        1 + 64 * tx.signatures.len() + tx.message_data().len() + 2
    }
    /// Sends `ixs` in the bot's transaction. Returns whether it went through, its
    /// logs in full (from a copy of the chain without the runtime's 10,000-byte
    /// cut), and whether the chain itself cut them ("Log truncated").
    pub fn send_as_bot(&mut self, label: &'static str, ixs: &[Instruction], signers: &[&Keypair], tip: Pubkey) -> (bool, Vec<String>, bool) {
        self.svm.expire_blockhash();
        let tx = self.bot_tx(ixs, signers, tip);
        let mut uncut = self.svm.clone().with_log_bytes_limit(None);
        let full = match uncut.send_transaction(tx.clone()) { Ok(m) => m.logs, Err(f) => f.meta.logs };
        drop(uncut);
        let res = self.svm.send_transaction(tx);
        let ok = res.is_ok();
        let logs = match &res { Ok(m) => m.logs.clone(), Err(f) => f.meta.logs.clone() };
        if let Err(f) = &res { self.last_err = describe(&f.err, &logs); }
        let e = self.sent.entry(label).or_default();
        if ok { e.0 += 1 } else { e.1 += 1 }
        (ok, full, logs.iter().any(|l| l.contains("Log truncated")))
    }
}
