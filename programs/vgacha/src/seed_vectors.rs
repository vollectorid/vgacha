//! The SDK's seed vectors, checked against the program's own derivations: the
//! seeded and fallback outputs of every seed in the SDK's `vrf.json`, and the
//! seeded beta, fallback beta and VRF key alpha its parity tests hold. The SDK
//! computes them in TypeScript; these must be the bytes the program computes.

use crate::helpers::{fallback_beta, seeded_beta, vrf_key_alpha};
use serde_json::Value;

/// The SDK's fixtures, beside the program in the repository; VGACHA_SDK_FIXTURES
/// names them for a copy of the crate alone (cargo-mutants builds one).
fn fixture(name: &str) -> Value {
    let dir = std::env::var("VGACHA_SDK_FIXTURES")
        .unwrap_or_else(|_| format!("{}/../../packages/vgacha/sdk/test/fixtures", env!("CARGO_MANIFEST_DIR")));
    let path = format!("{dir}/{name}");
    serde_json::from_str(&std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{path}: {e}"))).unwrap()
}

fn bytes<const N: usize>(v: &Value) -> [u8; N] {
    hex::decode(v.as_str().unwrap()).unwrap().try_into().unwrap()
}

#[test]
fn the_sdk_seeds_are_the_programs() {
    let seeds = fixture("vrf.json")["seeds"].as_array().unwrap().clone();
    assert_eq!(seeds.len(), 8);
    for (i, s) in seeds.iter().enumerate() {
        let slot: u64 = s["slot"].as_str().unwrap().parse().unwrap();
        let hash: [u8; 32] = bytes(&s["slotHash"]);
        let beta: [u8; 64] = bytes(&s["beta"]);
        let alpha: [u8; 32] = bytes(&s["alpha"]);
        assert_eq!(hex::encode(seeded_beta(&beta, slot, &hash)), s["seeded"].as_str().unwrap(), "seed {i}: seeded");
        assert_eq!(hex::encode(fallback_beta(&alpha, slot, &hash)), s["fallback"].as_str().unwrap(), "seed {i}: fallback");
    }
}

#[test]
fn the_sdk_parity_derivations_are_the_programs() {
    let parity = fixture("parity/reads.json");
    let beta: Vec<u8> = (0..64u16).map(|i| (i * 3) as u8).collect();
    let hash: [u8; 32] = core::array::from_fn(|i| 255 - i as u8);
    let pk: [u8; 32] = core::array::from_fn(|i| i as u8);
    assert_eq!(hex::encode(seeded_beta(&beta, 77, &hash)), parity["seeded beta"].as_str().unwrap());
    assert_eq!(hex::encode(fallback_beta(&beta[..32].try_into().unwrap(), 77, &hash)), parity["fallback beta"].as_str().unwrap());
    assert_eq!(hex::encode(vrf_key_alpha(&pk)), parity["the VRF key's alpha"].as_str().unwrap());
}
