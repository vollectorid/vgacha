//! The random driver. One random step at a time, the freeze probes, and the two
//! long random-run tests.

use super::*;

type Action = fn(&mut World);

/// The ordinary steps and their weights. A step draws below the total weight
/// and takes the action whose share holds the draw, in this order, so the
/// order and weights fix which action a seed's draw selects.
const STEPS: [(usize, Action); 31] = [
    (18, World::deposit),
    (12, World::set_value),
    (6, |w| w.withdraw(false)),
    (2, |w| w.withdraw(true)),
    (13, World::request_pull),
    (13, World::fulfill_pull),
    (10, World::settle),
    (2, World::refund_pull),
    (4, World::relist),
    (2, World::fulfill_beacon),
    (1, World::fulfill_fallback),
    (2, World::claim),
    (2, World::claim_many),
    (5, World::reload_parked),
    (3, World::finish_withdraw),
    (1, World::donate),
    (1, |w| match w.rng.below(6) { 0 | 1 => w.strand_leaving(), 2 => w.strand_parked(), 3 => w.governance(), 4 => w.freeze(), _ => w.record_release() }),
    (1, |w| { w.issuer_act(); if w.rng.chance(60) { w.evict_blocked(); } }),
    (1, World::evict_blocked),
    (1, World::sweep_fees),
    (1, |w| if w.rng.chance(30) { w.lose_usdc_account() }),
    (1, |w| {
        let secs = [1, 30, 61, 90, 700, 3_600, 90_000][w.rng.below(7)];
        w.warp(secs);
        if w.rng.chance(15) { w.rent_change(); }
    }),
    (1, World::keeper_spend),
    (1, |w| if w.rng.chance(50) { w.refill_keeper() } else { w.take_rent_surplus() }),
    (1, |w| if w.rng.chance(40) { w.spoil_usdc_account() } else { w.mend_usdc_account() }),
    (1, World::claim_owed),
    (2, World::freeze),
    (2, World::reprice_window),
    (2, World::rest),
    (2, World::fall),
    (1, World::reclaim_rent),
];
const STEP_WEIGHT: usize = {
    let mut total = 0;
    let mut i = 0;
    while i < STEPS.len() { total += STEPS[i].0; i += 1; }
    total
};

/// The ordinary actions a probe tries while the guardian's freeze holds.
pub const PROBES: [Action; 21] = [
    World::deposit,
    World::set_value,
    |w| w.withdraw(false),
    |w| w.withdraw(true),
    World::request_pull,
    World::fulfill_pull,
    World::settle,
    World::refund_pull,
    World::relist,
    World::fulfill_fallback,
    World::claim,
    World::claim_many,
    World::reload_parked,
    World::finish_withdraw,
    |w| { w.strand_leaving(); w.strand_parked(); },
    World::evict_blocked,
    World::sweep_fees,
    |w| match w.rng.below(3) { 0 => w.refill_keeper(), 1 => w.take_rent_surplus(), _ => w.reclaim_rent() },
    World::reprice_window,
    World::claim_owed,
    World::fulfill_beacon,
];
// Probe indexes the freeze test names.
pub const PROBE_DEPOSIT: usize = 0;
pub const PROBE_WITHDRAW: usize = 2;
pub const PROBE_REQUEST_PULL: usize = 4;
pub const PROBE_FULFILL_PULL: usize = 5;
pub const PROBE_CLAIM: usize = 10;
pub const PROBE_CLAIM_MANY: usize = 11;

/// One random action by any participant (or the chain itself).
pub fn random_step(w: &mut World) {
    // While the guardian's freeze holds, ordinary actions are probes the program
    // must refuse; governance continues and time passes.
    if w.frozen() {
        match w.rng.below(20) {
            0..=11 => w.probe_frozen(),
            12 => if w.rng.chance(50) { w.governance() } else { w.record_release() },
            13 => w.freeze(),
            _ => {
                let secs = [3_600, 43_200, 86_400, 2 * 86_400][w.rng.below(4)];
                w.warp(secs);
            }
        }
        return;
    }
    // When paused (a freeze also pauses), the admin soon unpauses, as it would
    // after a fix, so the run keeps pulling after a freeze.
    if w.config().paused && w.rng.chance(3) {
        let a = w.admin.insecure_clone();
        let i = w.set_params_ix(Params { paused: false, ..w.params() });
        assert!(w.send("set_params: unpause", vec![i], &[&a]), "unpause: {}", w.last_err);
    }
    let mut draw = w.rng.below(STEP_WEIGHT);
    for (weight, action) in STEPS {
        if draw < weight { return action(w); }
        draw -= weight;
    }
}

impl World {
    /// A snapshot of all value-bearing state: positions, requests, the draw tree,
    /// every USDC balance, Owed amounts, the keeper's SOL and the config's totals.
    /// A freeze must leave all of it unchanged.
    pub fn fingerprint(&self) -> Vec<u8> {
        let mut out = Vec::new();
        let mut add = |b: &[u8]| { out.extend_from_slice(&(b.len() as u64).to_le_bytes()); out.extend_from_slice(b); };
        for c in &self.collectibles {
            add(&self.data(&self.position_key(&c.asset)).unwrap_or_default());
            add(self.holder(&c.asset).as_ref());
        }
        for id in &self.open_requests { add(&self.data(&self.pull_key(*id)).unwrap_or_default()); }
        add(&self.data(&self.root).unwrap_or_default());
        for p in self.pages() { add(&self.data(&p).unwrap_or_default()); }
        for t in [self.vault(), self.treasury].into_iter().chain(self.usdc_of.values().copied()).chain(self.old_treasuries.iter().copied()) { add(&self.balance(&t).to_le_bytes()); }
        for a in self.actors.iter().chain([&self.attacker]) { add(&self.owed_amount(&a.pubkey()).to_le_bytes()); }
        // The rent fund is excluded, because anyone may send it SOL, frozen or not (see probe_frozen_with).
        add(&self.lamports(&self.keeper.pubkey()).to_le_bytes());
        let c = self.config();
        for v in [c.active_count as u128, c.pending_requests as u128, c.pending_collectibles as u128, c.total_weight as u128, c.total_value as u128,
                  c.acc_per_position, c.acc_per_premium_weight, c.total_premium_weight as u128, c.next_request_id as u128, c.next_fulfill_id as u128, c.pricing_count as u128, c.leaving_count as u128,
                  c.parked_count as u128, c.held_count as u128, c.resting_count as u128, c.fees_owed as u128, c.owed_total as u128, c.keeper_allowance as u128,
                  c.reprice_since as u128, c.reprice_ended as u128] {
            add(&v.to_le_bytes());
        }
        out
    }

    /// Tries one ordinary action while frozen. The program must refuse it with
    /// Frozen (ending the action), or it never reaches the program, and no
    /// value-bearing state may change.
    pub fn probe_frozen(&mut self) {
        let pick = self.rng.below(PROBES.len());
        self.probe_frozen_with(pick);
    }
    pub fn probe_frozen_with(&mut self, pick: usize) {
        let before = self.fingerprint();
        let fund_before = self.lamports(&self.rent_fund());
        self.probe = true;
        let run = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| PROBES[pick](self)));
        self.probe = false;
        if let Err(e) = run {
            if e.downcast_ref::<StoppedByFreeze>().is_none() { std::panic::resume_unwind(e); }
        }
        assert!(self.fingerprint() == before, "FREEZE HOLE: something moved while the pool was frozen (probe {pick})");
        assert!(self.lamports(&self.rent_fund()) >= fund_before, "FREEZE HOLE: the rent fund paid out while the pool was frozen (probe {pick})");
    }
}

/// One random run: `steps` random steps from `seed`'s pool, every invariant
/// checked after each, then the drain. Returns the world and the drain's dust.
fn run(fix: &Path, seed: u64, steps: usize, prepare: impl FnOnce(&mut World)) -> (World, u64) {
    let mut w = setup(fix, seed);
    prepare(&mut w);
    w.check(0);
    for step in 1..=steps {
        random_step(&mut w);
        w.check(step);
    }
    let dust = w.drain();
    w.check(steps + 1);
    (w, dust)
}

/// The chain changes underneath the pool: slots arrive far faster or slower than
/// mainnet's 5 per second (at 10 a second a proof's time ends by slots), and rent varies between a tenth and double while pulls are
/// open, and the cluster restarts. Every invariant must hold after every step,
/// every pull must still be drawn (by proof, by the beacon, or by the fallback
/// near a restart), and everything must drain back to its owners. When a pull may
/// be drawn without a proof may change, never whether it can.
#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn the_pool_holds_whatever_the_chain_does() {
    const SEED: u64 = 0xbb67_ae85_84ca_a73b;
    let fix = fixtures();
    let steps: usize = env_or("CHAIN_STEPS", 1_200);
    VARY_BY_SEED.with(|v| v.set(true));
    // Keeper refills and takes judged while the cushion, not a page's rent and the margin, set the floor.
    let mut cushion = 0u32;
    // Slots per 10 seconds: 1, 2.5, 4 and 10 slots a second (mainnet keeps about 4.7).
    for (k, pace) in [10u64, 25, 40, 100].into_iter().enumerate() {
        let mut w = setup(&fix, SEED.wrapping_mul(k as u64 + 1) | 1);
        w.slots_per_10s = pace;
        w.rent_drifts = true;
        w.check(0);
        for step in 1..=steps {
            random_step(&mut w);
            // SlotHashes' length changes now and then (shorter than mainnet's 512,
            // the most the sysvar can hold), with pulls paid under the old length still waiting.
            // Their windows stay the length they saw, or what the sysvar holds.
            if w.rng.chance(1) {
                let len = [512usize, 300, 64, 400][w.rng.below(4)];
                SLOT_HASHES_LEN.with(|l| l.set(len));
                let slot = w.svm.get_sysvar::<Clock>().slot;
                w.svm.set_sysvar(&slot_hashes_at(slot));
                w.note("SlotHashes length changed");
            }
            if w.rng.below(steps) < 2 { w.restart_cluster(); }
            w.check(step);
        }
        let dust = w.drain();
        w.check(steps + 1);
        SLOT_HASHES_LEN.with(|l| l.set(512));
        let ok = |label: &str| w.went_through(label);
        eprintln!("  {:.1} slots a second, rent moved {} times, SlotHashes' length {} times: {} pulls proved, {} drawn by the beacon and {} by the fallback, drained ({dust} base units of rounding)",
            pace as f64 / 10.0, w.noted("rent changed"), w.noted("SlotHashes length changed"),
            ok("fulfill_pull") + ok("drain: fulfill_pull"), ok("fulfill_beacon") + ok("drain: fulfill_beacon"), ok("fulfill_fallback") + ok("drain: fulfill_fallback"));
        // Count successes in the run or its final drain (the drain itself asserts
        // that every pull is drawn).
        for must in ["request_pull", "settle", "withdraw"] {
            assert!(ok(must) + ok(&format!("drain: {must}")) > 0, "{must} never succeeded at {pace} slots a 10 seconds");
        }
        cushion += w.noted("refill_keeper: the cushion sets the floor") + w.noted("take_rent_surplus: the cushion sets the floor");
    }
    eprintln!("  keeper refills and takes with the cushion setting the floor: {cushion}");
    // The rent falls far enough in these runs for the cushion to matter, and it was checked there.
    assert!(cushion > 0, "no keeper refill or take ran with the cushion setting the floor");
}

#[test]
#[ignore = "needs FUZZ_FIXTURES: scripts/vgacha/fuzz-prepare.sh"]
fn random_sequences_keep_every_invariant() {
    const SEED: u64 = 0x9e37_79b9_7f4a_7c15;
    let fix = fixtures();
    let seeds: u64 = env_or("FUZZ_SEEDS", 4);
    let steps: usize = env_or("FUZZ_STEPS", 2_500);
    // FUZZ_SEED_BASE offsets the seeds, to explore ones earlier runs did not cover.
    let base: u64 = env_or("FUZZ_SEED_BASE", 0);
    // Seeds are independent worlds, so they run side by side, one per core (FUZZ_THREADS caps it).
    // Each seed's world is the same whatever the thread count, so a failure reproduces with its seed.
    let threads = env_or("FUZZ_THREADS", std::thread::available_parallelism().map_or(1, |p| p.get())).clamp(1, seeds.max(1) as usize);
    let next = std::sync::atomic::AtomicU64::new(0);
    struct SeedReport { sent: BTreeMap<&'static str, (u32, u32)>, notes: BTreeMap<&'static str, u32>, cu: BTreeMap<&'static str, u64>, frozen: BTreeSet<String>, page_slots: u32, launch: bool }
    let reports: Vec<SeedReport> = std::thread::scope(|scope| {
        let workers: Vec<_> = (0..threads).map(|_| scope.spawn(|| {
            // The flag is thread-local, so every worker sets it.
            VARY_BY_SEED.with(|v| v.set(true));
            let mut mine = Vec::new();
            loop {
                let s = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                if s >= seeds { break; }
                let seed = SEED.wrapping_mul(base + s + 1) | 1;
                let (w, dust) = run(&fix, seed, steps, |_| {});
                let (page_slots, launch) = (w.config().page_slots, economics(seed).launch);
                eprintln!("  seed {}: {page_slots} slots a page, {} settings; drained, every collectible back with its owner, {dust} base units of rounding left in the vault",
                    base + s, if launch { "the launch's" } else { "drawn" });
                mine.push(SeedReport { sent: w.sent, notes: w.notes, cu: w.cu, frozen: w.frozen_refused, page_slots, launch });
            }
            mine
        })).collect();
        // A seed that breaks an invariant panics in its worker; joining re-raises it here.
        workers.into_iter().flat_map(|h| h.join().unwrap_or_else(|e| std::panic::resume_unwind(e))).collect()
    });
    let mut sent: BTreeMap<&'static str, (u32, u32)> = BTreeMap::new();
    let mut notes: BTreeMap<&'static str, u32> = BTreeMap::new();
    let mut most_cu: BTreeMap<&'static str, u64> = BTreeMap::new();
    let mut frozen_names: BTreeSet<String> = BTreeSet::new();
    let mut page_sizes: BTreeMap<u32, u32> = BTreeMap::new();
    let mut launches = 0;
    for r in reports {
        for (k, (ok, refused)) in &r.sent { let t = sent.entry(k).or_default(); t.0 += ok; t.1 += refused; }
        for (k, n) in &r.notes { *notes.entry(k).or_default() += n; }
        for (k, v) in &r.cu { let m = most_cu.entry(k).or_default(); *m = (*m).max(*v); }
        frozen_names.extend(r.frozen);
        *page_sizes.entry(r.page_slots).or_default() += 1;
        launches += r.launch as u32;
    }
    eprintln!("  instructions refused with Frozen ({}): {}", frozen_names.len(), frozen_names.iter().cloned().collect::<Vec<_>>().join(", "));
    eprintln!("fuzz_sequences: {seeds} seeds x {steps} steps, page size and economics by seed, every invariant held after every step");
    eprintln!("  seeds by slots a page: {page_sizes:?}; with the launch's settings: {launches}");
    for (k, v) in &most_cu { eprintln!("  most compute: {k:<34} {v:>8}"); }
    // Every instruction well inside a transaction's 1.4M compute: under half,
    // so a repricing of what it calls (CPIs, syscalls) still fits.
    for (k, v) in &most_cu { assert!(*v < MAX_COMPUTE as u64 / 2, "{k} used {v} compute units, over half a transaction's 1.4M"); }
    for (k, (ok, refused)) in &sent { eprintln!("  {k:<48} {ok:>6} ok {refused:>6} refused"); }
    for (k, n) in &notes { eprintln!("  {k:<48} {n:>6}"); }
    // The run must have exercised the success paths, not just refusals, when it
    // is long enough for the rarer ones (an issuer acting, a freeze) to come
    // up, as the default (4 x 2,500) is. A short run (a quick check) is judged
    // on its invariants alone. Many short seeds count as a short run too,
    // because a keeper under its floor while the fund holds a surplus
    // (take_rent_surplus) takes a long sequence to come about.
    let full_coverage = seeds * steps as u64 >= 4_000 && steps >= 2_000;
    if !full_coverage {
        eprintln!("fuzz_sequences: {seeds} x {steps} steps, too short to require every success path; invariants checked");
        return;
    }
    let went = |label: &str| sent.get(label).map_or(0, |t| t.0);
    if fix.join("token_metadata.so").exists() {
        assert!(went("deposit_pnft") > 0, "no pNFT was ever deposited");
    }
    for must in ["deposit", "set_value", "withdraw", "request_pull", "fulfill_pull", "fulfill_beacon", "fulfill_fallback", "settle", "refund_pull", "relist", "claim", "claim_many", "reload_parked",
                 "evict_blocked", "rest", "strand_parked", "record_release", "take_rent_surplus", "reclaim_rent", "claim_owed", "guardian_freeze", "lift_freeze",
                 "open_reprice_window", "end_reprice_window"] {
        assert!(went(must) > 0, "{must} never succeeded");
    }
    // Stale prices were tried, and refused; something was tried while frozen.
    for refused in ["attack: a price built on a value the collectible no longer has", "attack: an older price lands after a newer one"] {
        assert!(sent.get(refused).is_some_and(|t| t.1 > 0), "{refused}: never tried");
    }
    assert!(notes.get("refused by the freeze").is_some_and(|n| *n > 0), "no action was ever tried while frozen");
}
