//! Tests the on-chain ECVRF verifier three ways:
//!
//!   1. the official ECVRF-EDWARDS25519-SHA512-TAI vectors of RFC 9381
//!      (Appendix B.3), byte for byte;
//!   2. proofs from two independent implementations: hundreds from the Rust
//!      crate vrf-rfc9381, and those of Collector Crypt's cc-vrf
//!      (@collectorcrypt/ecvrf, in JavaScript) that the SDK's interop test writes;
//!   3. attacks: every single-byte tamper, a malleated s, wrong keys and
//!      inputs, small-order and invalid points, non-canonical encodings (which
//!      the curve25519 syscalls accept and RFC 9381 does not), and
//!      hash-to-curve candidates of small order (skipped, as RFC 9381 asks).
//!
//! On the host, solana-curve25519 runs on curve25519-dalek; on chain the same
//! calls are syscalls, exercised by the validator tests.

use vgacha::ecvrf::{canonical, hash_candidate_to_point, string_to_point, try_and_increment, valid_public_key, verify};
use solana_curve25519::edwards::{multiply_edwards, validate_edwards, PodEdwardsPoint};
use solana_curve25519::scalar::PodScalar;
use sha2::{Digest, Sha512};
use vrf_rfc9381::ec::edwards25519::tai::EdVrfEdwards25519TaiSecretKey;
use vrf_rfc9381::{Proof, Prover};

fn h(s: &str) -> Vec<u8> {
    hex::decode(s).unwrap()
}
fn arr<const N: usize>(v: &[u8]) -> [u8; N] {
    v.try_into().unwrap()
}

/// 32 little-endian bytes: `low` first, `top` last, `fill` between.
const fn bytes32(low: u8, fill: u8, top: u8) -> [u8; 32] {
    let mut b = [fill; 32];
    b[0] = low;
    b[31] = top;
    b
}
/// The identity, (0, 1).
const IDENTITY: [u8; 32] = bytes32(1, 0, 0);
/// (0, -1), of order 2: y = p - 1, the largest canonical y.
const ORDER_TWO: [u8; 32] = bytes32(0xec, 0xff, 0x7f);
/// y = 2, which no point of the curve has.
const NOT_A_POINT: [u8; 32] = bytes32(2, 0, 0);
/// The cofactor.
const EIGHT: PodScalar = PodScalar(bytes32(8, 0, 0));

/// RFC 9381, Appendix B.3: (public key, alpha, pi, beta).
const RFC_VECTORS: [(&str, &str, &str, &str); 3] = [
    (
        "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
        "",
        "8657106690b5526245a92b003bb079ccd1a92130477671f6fc01ad16f26f723f26f8a57ccaed74ee1b190bed1f479d9727d2d0f9b005a6e456a35d4fb0daab1268a1b0db10836d9826a528ca76567805",
        "90cf1df3b703cce59e2a35b925d411164068269d7b2d29f3301c03dd757876ff66b71dda49d2de59d03450451af026798e8f81cd2e333de5cdf4f3e140fdd8ae",
    ),
    (
        "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
        "72",
        "f3141cd382dc42909d19ec5110469e4feae18300e94f304590abdced48aed5933bf0864a62558b3ed7f2fea45c92a465301b3bbf5e3e54ddf2d935be3b67926da3ef39226bbc355bdc9850112c8f4b02",
        "eb4440665d3891d668e7e0fcaf587f1b4bd7fbfe99d0eb2211ccec90496310eb5e33821bc613efb94db5e5b54c70a848a0bef4553a41befc57663b56373a5031",
    ),
    (
        "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025",
        "af82",
        "9bc0f79119cc5604bf02d23b4caede71393cedfbb191434dd016d30177ccbf8096bb474e53895c362d8628ee9f9ea3c0e52c7a5c691b6c18c9979866568add7a2d41b00b05081ed0f58ee5e31b3a970e",
        "645427e5d00c62a23fb703732fa5d892940935942101e456ecca7bb217c61c452118fec1219202a0edcf038bb6373241578be7217ba85a2687f7a0310b2df19f",
    ),
];

#[test]
fn rfc9381_vectors_verify_byte_for_byte() {
    for (pk, alpha, pi, beta) in RFC_VECTORS {
        let out = verify(&arr(&h(pk)), &h(alpha), &arr(&h(pi))).expect("RFC vector must verify");
        assert_eq!(out.to_vec(), h(beta));
    }
}

/// Deterministic test keys and inputs, so a failure always reproduces.
fn stream(tag: &str, i: u32) -> [u8; 64] {
    arr(&Sha512::new().chain_update(tag).chain_update(i.to_le_bytes()).finalize())
}

fn prove(sk: &[u8; 32], alpha: &[u8]) -> ([u8; 32], [u8; 80], Vec<u8>) {
    let prover = EdVrfEdwards25519TaiSecretKey::from_slice(sk).unwrap();
    let proof = prover.prove(alpha).unwrap();
    let pi: [u8; 80] = arr(&proof.encode_to_pi());
    let beta = proof.proof_to_hash(vrf_rfc9381::Ciphersuite::ECVRF_EDWARDS25519_SHA512_TAI).unwrap().to_vec();
    let pk = ed25519_dalek::SigningKey::from_bytes(sk).verifying_key().to_bytes();
    (pk, pi, beta)
}

#[test]
fn agrees_with_an_independent_implementation() {
    for i in 0..300u32 {
        let sk: [u8; 32] = arr(&stream("sk", i)[..32]);
        let len = (i as usize * 7) % 64;
        let alpha = stream("alpha", i)[..len].to_vec();
        let (pk, pi, beta) = prove(&sk, &alpha);
        let ours = verify(&pk, &alpha, &pi).unwrap_or_else(|| panic!("case {i} must verify"));
        assert_eq!(ours.to_vec(), beta, "case {i}: beta differs");
    }
}

#[test]
fn every_single_byte_tamper_is_rejected() {
    let sk: [u8; 32] = arr(&stream("tamper-sk", 0)[..32]);
    let alpha = b"vollector".to_vec();
    let (pk, pi, _) = prove(&sk, &alpha);
    for byte in 0..80 {
        for bit in [0u8, 3, 7] {
            let mut bad = pi;
            bad[byte] ^= 1 << bit;
            assert!(verify(&pk, &alpha, &bad).is_none(), "tampered byte {byte} bit {bit} verified");
        }
    }
}

#[test]
fn wrong_key_or_wrong_input_is_rejected() {
    let sk: [u8; 32] = arr(&stream("wk-sk", 0)[..32]);
    let other: [u8; 32] = arr(&stream("wk-sk", 1)[..32]);
    let (pk, pi, _) = prove(&sk, b"pull 7");
    let (other_pk, _, _) = prove(&other, b"pull 7");
    assert!(verify(&pk, b"pull 7", &pi).is_some());
    assert!(verify(&other_pk, b"pull 7", &pi).is_none());
    assert!(verify(&pk, b"pull 8", &pi).is_none());
    assert!(verify(&pk, b"", &pi).is_none());
}

#[test]
fn a_malleated_s_is_rejected() {
    // s' = s + L is the same scalar; RFC 9381 requires s < L so that each
    // proof has exactly one encoding.
    const L: [u8; 32] = [
        0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde, 0x14,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x10,
    ];
    let mut tried = 0;
    for i in 0..64u32 {
        let sk: [u8; 32] = arr(&stream("mal-sk", i)[..32]);
        let (pk, pi, _) = prove(&sk, b"x");
        let mut s = [0u8; 32];
        s.copy_from_slice(&pi[48..80]);
        let (mut carry, mut out) = (0u16, [0u8; 32]);
        for k in 0..32 {
            let v = s[k] as u16 + L[k] as u16 + carry;
            out[k] = v as u8;
            carry = v >> 8;
        }
        if carry != 0 {
            continue;
        }
        let mut bad = pi;
        bad[48..80].copy_from_slice(&out);
        assert!(verify(&pk, b"x", &bad).is_none(), "s + L verified");
        tried += 1;
    }
    assert!(tried > 0);
}

#[test]
fn bad_keys_and_points_are_rejected() {
    for bad in [IDENTITY, ORDER_TWO, NOT_A_POINT, [0u8; 32]] {
        assert!(!valid_public_key(&bad));
    }
    let sk: [u8; 32] = arr(&stream("pts-sk", 0)[..32]);
    let (pk, pi, _) = prove(&sk, b"y");
    assert!(valid_public_key(&pk));
    for gamma in [IDENTITY, ORDER_TWO, NOT_A_POINT] {
        let mut bad = pi;
        bad[..32].copy_from_slice(&gamma);
        assert!(verify(&pk, b"y", &bad).is_none());
    }
    assert!(verify(&IDENTITY, b"y", &pi).is_none());
}

/// Proofs from Collector Crypt's cc-vrf (@collectorcrypt/ecvrf, an independent
/// implementation of the same suite), written by the SDK's interop test. The
/// on-chain verifier accepts every one, to the same output, and no tampered one.
#[test]
fn cc_vrf_proofs_verify_on_chain() {
    let doc: serde_json::Value = serde_json::from_str(include_str!("fixtures/ccvrf-interop.json")).unwrap();
    let vectors = doc["vectors"].as_array().unwrap();
    assert!(vectors.len() >= 32);
    for v in vectors {
        let pk: [u8; 32] = h(v["pk"].as_str().unwrap()).try_into().unwrap();
        let alpha = h(v["alpha"].as_str().unwrap());
        let proof: [u8; 80] = h(v["proof"].as_str().unwrap()).try_into().unwrap();
        let beta = h(v["beta"].as_str().unwrap());
        assert!(valid_public_key(&pk));
        assert_eq!(verify(&pk, &alpha, &proof).map(|b| b.to_vec()), Some(beta), "cc-vrf proof for alpha {}", v["alpha"]);
        let mut bad = proof;
        bad[40] ^= 1;
        assert!(verify(&pk, &alpha, &bad).is_none());
    }
}

/// The eight points of small order (the curve's torsion), canonically encoded:
/// the identity, (0, -1) of order 2, the two of order 4 (y = 0) and the four of
/// order 8. Each is checked to be a point whose cofactor multiple is the identity.
fn small_order_points() -> Vec<[u8; 32]> {
    let order_four = bytes32(0, 0, 0);
    let order_four_neg = bytes32(0, 0, 0x80);
    let order_eight: [u8; 32] = arr(&h("26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05"));
    let order_eight_b: [u8; 32] = arr(&h("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a"));
    let neg = |mut b: [u8; 32]| {
        b[31] |= 0x80;
        b
    };
    let points = vec![IDENTITY, ORDER_TWO, order_four, order_four_neg, order_eight, neg(order_eight), order_eight_b, neg(order_eight_b)];
    for p in &points {
        assert!(canonical(p) && validate_edwards(&PodEdwardsPoint(*p)), "{} is a canonical point", hex::encode(p));
        assert_eq!(multiply_edwards(&EIGHT, &PodEdwardsPoint(*p)).unwrap().0, IDENTITY, "{} is of small order", hex::encode(p));
    }
    points
}

/// RFC 8032 5.1.3 (string_to_point in RFC 9381 5.5): only the canonical encoding
/// decodes. The syscalls' decompression (curve25519-dalek) also takes a y at or
/// above p and a sign bit on x = 0; the verifier refuses both, for the public
/// key, Gamma and every hash-to-curve candidate.
#[test]
fn non_canonical_encodings_are_rejected() {
    // y + p for every y under 19 (y + p still fits in 255 bits), either sign, and
    // the two x = 0 points (y = 1, y = p - 1) with the sign bit set.
    let mut non_canonical: Vec<[u8; 32]> = Vec::new();
    for y in 0u8..19 {
        non_canonical.extend([bytes32(0xed + y, 0xff, 0x7f), bytes32(0xed + y, 0xff, 0xff)]);
    }
    non_canonical.extend([bytes32(1, 0, 0x80), bytes32(0xec, 0xff, 0xff)]);
    let mut decoded_by_the_syscall = 0;
    for b in &non_canonical {
        assert!(!canonical(b), "{} read as canonical", hex::encode(b));
        assert!(string_to_point(b).is_none(), "{} decoded", hex::encode(b));
        assert!(!valid_public_key(b), "{} taken as a key", hex::encode(b));
        assert!(hash_candidate_to_point(b).is_none(), "{} taken as a hash-to-curve candidate", hex::encode(b));
        if validate_edwards(&PodEdwardsPoint(*b)) {
            decoded_by_the_syscall += 1;
        }
    }
    // The syscalls' decoder takes several of them (which is why the check is needed).
    assert!(decoded_by_the_syscall >= 4, "only {decoded_by_the_syscall} non-canonical encodings decode without the check");
    // Every canonical encoding still decodes: the RFC's keys, both signs of a
    // point, the edge just under p.
    for (pk, _, _, _) in RFC_VECTORS {
        let pk: [u8; 32] = arr(&h(pk));
        assert!(canonical(&pk) && string_to_point(&pk).is_some() && valid_public_key(&pk));
        let mut flipped = pk;
        flipped[31] ^= 0x80;
        assert!(canonical(&flipped) && string_to_point(&flipped).is_some());
    }
    assert!(canonical(&ORDER_TWO) && string_to_point(&ORDER_TWO).is_some());
    // A proof whose Gamma is non-canonical never verifies, nor one under a
    // non-canonical key.
    let sk: [u8; 32] = arr(&stream("nc-sk", 0)[..32]);
    let (pk, pi, _) = prove(&sk, b"z");
    assert!(verify(&pk, b"z", &pi).is_some());
    for b in &non_canonical {
        let mut bad = pi;
        bad[..32].copy_from_slice(b);
        assert!(verify(&pk, b"z", &bad).is_none());
        assert!(verify(b, b"z", &pi).is_none());
    }
}

/// RFC 9381 5.4.1.1 step 5: a candidate whose cofactor multiple is the identity
/// (one of the eight small-order points) is skipped and the next counter tried,
/// never taken as H.
#[test]
fn hash_to_curve_skips_small_order_candidates() {
    let small = small_order_points();
    for p in &small {
        assert!(hash_candidate_to_point(p).is_none(), "{} taken as H", hex::encode(p));
    }
    // An ordinary point: H is its cofactor multiple, never the identity.
    let (pk, _, _) = prove(&arr(&stream("tai-sk", 0)[..32]), b"");
    let h0 = hash_candidate_to_point(&pk).expect("a key of large order is a candidate");
    assert_eq!(h0.0, multiply_edwards(&EIGHT, &PodEdwardsPoint(pk)).unwrap().0);
    // The loop: counters whose candidate is a small-order point, a
    // non-canonical encoding or no point at all are passed over, in order.
    let non_canonical_identity = bytes32(0xee, 0xff, 0x7f); // y = p + 1
    let mut tried = Vec::new();
    let got = try_and_increment(|ctr| {
        tried.push(ctr);
        match ctr as usize {
            i if i < small.len() => small[i],
            8 => non_canonical_identity,
            9 => NOT_A_POINT,
            _ => pk,
        }
    });
    assert_eq!(got.map(|p| p.0), Some(h0.0));
    assert_eq!(tried, (0u8..=10).collect::<Vec<_>>());
    // No usable candidate in all 256 counters: none.
    assert!(try_and_increment(|ctr| small[ctr as usize % small.len()]).is_none());
}
