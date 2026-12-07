//! Fuzzes the three byte-level readers that parse foreign data: the Core
//! account reader (core_state), the Token Metadata reader (tm) and the ECVRF
//! verifier (ecvrf). Each gets random buffers and, more usefully, real mainnet
//! accounts and proofs with random mutations (flipped bits, overwritten bytes,
//! truncation, extension, spliced length fields).
//!
//! Properties: never panic, never read out of bounds (a panic aborts the
//! transaction with an unhelpful error and can hide a logic bug), and return
//! the right answer for the unmutated inputs.
//!
//! Deterministic (seeded xorshift), so failures reproduce. FUZZ_ROUNDS sets
//! the number of rounds (default 20,000 per reader); the VRF cases run on
//! every core (FUZZ_THREADS caps it), case "t.c" being stream t's c-th.

mod common;

use anchor_lang::prelude::Pubkey;
use common::{b64, core_samples, fixture};
use std::panic::{catch_unwind, AssertUnwindSafe};
use vgacha::core_state::{collectible_state, is_frozen};
use vgacha::{ecvrf, tm, MPL_CORE_ID};
use vrf_rfc9381::ec::edwards25519::tai::EdVrfEdwards25519TaiSecretKey;
use vrf_rfc9381::{Proof, Prover};

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n.max(1) as u64) as usize
    }
    fn bytes(&mut self, n: usize) -> Vec<u8> {
        (0..n).map(|_| self.next() as u8).collect()
    }
    /// Fewer than `max` random bytes.
    fn some_bytes(&mut self, max: usize) -> Vec<u8> {
        let n = self.below(max);
        self.bytes(n)
    }
}

fn rounds() -> usize {
    std::env::var("FUZZ_ROUNDS").ok().and_then(|v| v.parse().ok()).unwrap_or(20_000)
}

/// One random mutation of a real input.
fn mutate(rng: &mut Rng, base: &[u8]) -> Vec<u8> {
    let mut d = base.to_vec();
    for _ in 0..1 + rng.below(4) {
        match rng.below(7) {
            0 if !d.is_empty() => {
                let i = rng.below(d.len());
                d[i] ^= 1 << rng.below(8);
            }
            1 if !d.is_empty() => {
                let i = rng.below(d.len());
                d[i] = rng.next() as u8;
            }
            2 => d.truncate(rng.below(d.len() + 1)),
            3 => {
                let extra = rng.some_bytes(64);
                d.extend(extra);
            }
            // A plausible but huge or slightly off length prefix: the classic
            // way to make a Borsh reader run past the end.
            4 if d.len() >= 4 => {
                let i = rng.below(d.len() - 3);
                let v: u32 = match rng.below(4) {
                    0 => u32::MAX,
                    1 => u32::MAX / 34 + 1,
                    2 => rng.next() as u32,
                    _ => (d.len() as u32).wrapping_add(rng.below(8) as u32),
                };
                d[i..i + 4].copy_from_slice(&v.to_le_bytes());
            }
            5 if !d.is_empty() => {
                let i = rng.below(d.len());
                d[i] = [0u8, 1, 2, 3, 4, 5, 0xff][rng.below(7)];
            }
            _ => {
                let i = rng.below(d.len() + 1);
                let chunk = rng.some_bytes(16);
                d.splice(i..i, chunk);
            }
        }
    }
    d
}

fn no_panic<T>(what: &str, f: impl FnOnce() -> T) -> T {
    catch_unwind(AssertUnwindSafe(f)).unwrap_or_else(|_| panic!("{what} panicked"))
}

#[test]
fn core_reader_never_panics() {
    let samples = core_samples();
    let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
    let (mut frozen_errors, mut state_errors) = (0usize, 0usize);
    for _ in 0..rounds() {
        let s = &samples[rng.below(samples.len())];
        let (a, c) = match rng.below(4) {
            0 => (mutate(&mut rng, &s.asset), s.collection.clone()),
            1 => (s.asset.clone(), mutate(&mut rng, &s.collection)),
            2 => (mutate(&mut rng, &s.asset), mutate(&mut rng, &s.collection)),
            _ => (rng.some_bytes(600), rng.some_bytes(600)),
        };
        let col = (rng.below(2) == 0).then_some(&c[..]);
        // Mostly the asset's own owner as the pool, so its freeze is read, at times another.
        let pool = match a.get(1..33) {
            Some(owner) if rng.below(4) != 0 => owner,
            _ => &rng.bytes(32)[..],
        };
        let pool = Pubkey::new_from_array(pool.try_into().unwrap());
        frozen_errors += no_panic("is_frozen", || is_frozen(&a, col)).is_err() as usize;
        state_errors += no_panic("collectible_state", || collectible_state(&MPL_CORE_ID, &a, col, &pool)).is_err() as usize;
    }
    // The mutations must reach each reader's error paths for this test to mean anything.
    assert!(frozen_errors > rounds() / 10, "is_frozen: only {frozen_errors} malformed inputs detected");
    assert!(state_errors > rounds() / 10, "collectible_state: only {state_errors} malformed inputs detected");
}

#[test]
fn token_metadata_reader_never_panics_and_reads_real_collectibles() {
    let v = fixture("tm_metadata.json");
    let collectibles: Vec<(Pubkey, Pubkey, Option<Pubkey>, Vec<u8>)> = v["vectors"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| {
            let k = |f: &str| c[f].as_str().unwrap().parse::<Pubkey>().unwrap();
            let rule_set = c["rule_set"].as_str().map(|s| s.parse::<Pubkey>().unwrap());
            (k("mint"), k("collection"), rule_set, b64(&c["data"]))
        })
        .collect();
    for (mint, col, rs, data) in &collectibles {
        let m = tm::read_metadata(data, mint).expect("a real pNFT's metadata reads");
        assert_eq!(m.verified_collection, Some(*col));
        assert_eq!(m.token_standard, Some(tm::TOKEN_STANDARD_PROGRAMMABLE));
        assert_eq!(m.rule_set, *rs);
        assert!(tm::read_metadata(data, &Pubkey::new_unique()).is_err(), "another mint's metadata is refused");
    }
    let mut rng = Rng(0x2545_f491_4f6c_dd1d);
    let mut errors = 0usize;
    for _ in 0..rounds() {
        let (mint, col, _, data) = &collectibles[rng.below(collectibles.len())];
        let d = if rng.below(5) == 0 { rng.some_bytes(700) } else { mutate(&mut rng, data) };
        match no_panic("read_metadata", || tm::read_metadata(&d, mint)) {
            Err(_) => errors += 1,
            // A mutation that still parses may change fields, but a verified
            // collection can only come out of bytes that say "verified".
            Ok(m) => {
                if m.verified_collection == Some(*col) {
                    assert!(d.windows(33).any(|w| w[0] == 1 && w[1..] == col.to_bytes()));
                }
            }
        }
    }
    assert!(errors > rounds() / 10, "only {errors} malformed inputs detected");
}

#[test]
fn vrf_verifier_never_panics_and_accepts_only_the_real_proof() {
    // Each case proves with real curve arithmetic (tens of milliseconds), so the cases run
    // side by side, one stream of them per core (FUZZ_THREADS caps it), each from its own seed.
    let n = (rounds() / 40).max(50);
    let threads = std::env::var("FUZZ_THREADS").ok().and_then(|v| v.parse().ok())
        .unwrap_or_else(|| std::thread::available_parallelism().map_or(1, |p| p.get()))
        .clamp(1, n);
    std::thread::scope(|scope| {
        for t in 0..threads {
            let count = n / threads + usize::from(t < n % threads);
            scope.spawn(move || vrf_cases(t, count));
        }
    });
}

/// `count` cases of the VRF fuzz, from the stream `t`'s own seed.
fn vrf_cases(t: usize, count: usize) {
    let mut rng = Rng((0xdead_beef_cafe_f00d ^ (t as u64).wrapping_mul(0x9e37_79b9_7f4a_7c15)) | 1);
    for c in 0..count {
        let i = format!("{t}.{c}");
        let sk: [u8; 32] = rng.bytes(32).try_into().unwrap();
        let alpha = rng.some_bytes(80);
        let pk = ed25519_dalek::SigningKey::from_bytes(&sk).verifying_key().to_bytes();
        let proof = EdVrfEdwards25519TaiSecretKey::from_slice(&sk).unwrap().prove(&alpha).unwrap();
        let pi: [u8; 80] = proof.encode_to_pi().try_into().unwrap();
        assert!(ecvrf::verify(&pk, &alpha, &pi).is_some(), "case {i}: the real proof verifies");
        for _ in 0..8 {
            let bad = mutate(&mut rng, &pi);
            let Ok(bad) = <[u8; 80]>::try_from(bad.as_slice()) else { continue };
            if bad == pi {
                continue;
            }
            let out = no_panic("ecvrf::verify", || ecvrf::verify(&pk, &alpha, &bad));
            assert!(out.is_none(), "case {i}: a mutated proof verified");
            // Random keys and inputs never panic either.
            let rk: [u8; 32] = rng.bytes(32).try_into().unwrap();
            no_panic("ecvrf::verify", || ecvrf::verify(&rk, &alpha, &bad));
        }
    }
}
