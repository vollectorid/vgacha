//! A VRF key is set only with a proof by its secret over `vrf_key_alpha`:
//! proofs from an independent implementation (vrf-rfc9381), and every way a
//! proof can be wrong.

use crate::helpers::{vrf_key_alpha, vrf_key_proven};
use vrf_rfc9381::ec::edwards25519::tai::EdVrfEdwards25519TaiSecretKey;
use vrf_rfc9381::{Proof, Prover};

fn key(seed: u8) -> ([u8; 32], EdVrfEdwards25519TaiSecretKey) {
    let sk = [seed; 32];
    let secret = EdVrfEdwards25519TaiSecretKey::from_slice(&sk).unwrap();
    let pk = ed25519_dalek::SigningKey::from_bytes(&sk).verifying_key().to_bytes();
    (pk, secret)
}

fn prove(secret: &EdVrfEdwards25519TaiSecretKey, alpha: &[u8]) -> [u8; 80] {
    secret.prove(alpha).unwrap().encode_to_pi().try_into().unwrap()
}

#[test]
fn a_key_with_its_own_proof_is_accepted() {
    for seed in 1..=20u8 {
        let (pk, sk) = key(seed);
        assert!(vrf_key_proven(&pk, &prove(&sk, &vrf_key_alpha(&pk))).is_ok(), "seed {seed}");
    }
}

#[test]
fn a_key_without_a_proof_by_its_secret_is_refused() {
    let (pk, sk) = key(7);
    let (other_pk, other_sk) = key(8);
    let good = prove(&sk, &vrf_key_alpha(&pk));
    // Another key's proof, for this key's message or its own.
    assert!(vrf_key_proven(&pk, &prove(&other_sk, &vrf_key_alpha(&pk))).is_err());
    assert!(vrf_key_proven(&pk, &prove(&other_sk, &vrf_key_alpha(&other_pk))).is_err());
    // This key's proof of another message: a draw's input, or nothing.
    assert!(vrf_key_proven(&pk, &prove(&sk, &[0u8; 32])).is_err());
    assert!(vrf_key_proven(&pk, &prove(&sk, b"")).is_err());
    // The right proof given for another key.
    assert!(vrf_key_proven(&other_pk, &good).is_err());
    // Every single-byte change of the proof.
    for i in 0..80 {
        let mut bad = good;
        bad[i] ^= 1;
        assert!(vrf_key_proven(&pk, &bad).is_err(), "byte {i} flipped");
    }
    // No proof at all.
    assert!(vrf_key_proven(&pk, &[0u8; 80]).is_err());
}

#[test]
fn a_small_order_or_invalid_key_is_refused_whatever_the_proof() {
    let (pk, sk) = key(9);
    let good = prove(&sk, &vrf_key_alpha(&pk));
    let identity = { let mut k = [0u8; 32]; k[0] = 1; k };
    assert!(vrf_key_proven(&identity, &good).is_err());
    assert!(vrf_key_proven(&[0xffu8; 32], &good).is_err());
}

#[test]
fn the_message_is_bound_to_the_key_and_the_program() {
    let (a, _) = key(1);
    let (b, _) = key(2);
    assert_ne!(vrf_key_alpha(&a), vrf_key_alpha(&b));
    let expected = solana_sha256_hasher::hashv(&[b"vgacha-vrf-key-v1", crate::ID.as_ref(), &a]).to_bytes();
    assert_eq!(vrf_key_alpha(&a), expected);
}
