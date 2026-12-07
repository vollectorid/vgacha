//! ECVRF-EDWARDS25519-SHA512-TAI verification (RFC 9381, suite 0x03), the IETF
//! standard's Edwards25519 suite.
//!
//! Vollector computes each proof off chain with its secret key; this module checks
//! it on chain against the public key in the pool's config, so each pull's output
//! is provably the unique one for that key and input.
//!
//! Point arithmetic uses Solana's curve25519 syscalls on chain and
//! curve25519-dalek in host tests (both behind solana-curve25519). SHA-512 has no
//! syscall and runs in the program.
//!
//! Every point read from bytes (the public key, Gamma, each hash-to-curve
//! candidate) goes through `string_to_point`, which RFC 9381 (section 5.5) takes
//! from RFC 8032 (section 5.1.3). Only the canonical encoding decodes. The
//! syscalls (curve25519-dalek's decompression) also accept the two
//! non-canonical forms, a y at or above p and a sign bit set on x = 0, so they
//! are refused here, from the bytes, before any syscall.

use sha2::{Digest, Sha512};
use solana_curve25519::edwards::{
    multiply_edwards, subtract_edwards, validate_edwards, PodEdwardsPoint,
};
use solana_curve25519::scalar::PodScalar;

pub const SUITE: u8 = 0x03;
pub const PROOF_LEN: usize = 80;
pub const BETA_LEN: usize = 64;

/// Ed25519 base point, compressed.
const BASEPOINT: [u8; 32] = [
    0x58, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66,
    0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66,
];
/// The identity point, compressed.
const IDENTITY: [u8; 32] = {
    let mut b = [0u8; 32];
    b[0] = 1;
    b
};
/// The field's prime p = 2^255 - 19, little-endian.
const P: [u8; 32] = {
    let mut b = [0xffu8; 32];
    b[0] = 0xed;
    b[31] = 0x7f;
    b
};
/// p - 1 (y = -1), little-endian. Besides y = 1, it is the only y whose x is 0.
const P_MINUS_ONE: [u8; 32] = {
    let mut b = P;
    b[0] = 0xec;
    b
};
/// Group order L = 2^252 + 27742317777372353535851937790883648493, little-endian.
const L: [u8; 32] = [
    0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde, 0x14,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10,
];
const COFACTOR: PodScalar = {
    let mut b = [0u8; 32];
    b[0] = 8;
    PodScalar(b)
};

/// Little-endian `a < b` on 32-byte integers.
fn lt_le(a: &[u8; 32], b: &[u8; 32]) -> bool {
    for i in (0..32).rev() {
        if a[i] != b[i] {
            return a[i] < b[i];
        }
    }
    false
}

fn mul(s: &PodScalar, p: &PodEdwardsPoint) -> Option<PodEdwardsPoint> {
    multiply_edwards(s, p)
}

/// Whether `bytes` is the canonical encoding of a y coordinate and sign (RFC 8032
/// 5.1.3): y (the low 255 bits) under p, and the sign bit clear where x is 0
/// (y = 1 or y = p - 1). Each point has exactly one such encoding. Says nothing
/// of whether y is on the curve (`string_to_point` checks that).
pub fn canonical(bytes: &[u8; 32]) -> bool {
    let x_sign = bytes[31] & 0x80 != 0;
    let mut y = *bytes;
    y[31] &= 0x7f;
    if y[31] != 0x7f {
        // Top byte under 0x7f, so under p (almost every string ends here), where x is 0 only for y = 1.
        return !(x_sign && y == IDENTITY);
    }
    lt_le(&y, &P) && !(x_sign && y == P_MINUS_ONE)
}

/// RFC 9381's string_to_point for this suite: the point `bytes` encodes, or None
/// ("INVALID") if it is not a canonical encoding of a point on the curve.
pub fn string_to_point(bytes: &[u8; 32]) -> Option<PodEdwardsPoint> {
    let p = PodEdwardsPoint(*bytes);
    (canonical(bytes) && validate_edwards(&p)).then_some(p)
}

/// A usable VRF public key: a canonical encoding of a point outside the
/// small-order subgroup (RFC 9381 5.4.5, validate_key).
pub fn valid_public_key(pk: &[u8; 32]) -> bool {
    let Some(p) = string_to_point(pk) else { return false };
    match mul(&COFACTOR, &p) {
        Some(q) => q.0 != IDENTITY,
        None => false,
    }
}

/// One try of RFC 9381 5.4.1.1's loop: H = cofactor x string_to_point(the
/// candidate's 32 bytes), or None when the candidate is no point ("INVALID") or
/// H is the identity (a small-order candidate), so the loop moves on to the
/// next counter (step 5).
pub fn hash_candidate_to_point(candidate: &[u8; 32]) -> Option<PodEdwardsPoint> {
    let h = mul(&COFACTOR, &string_to_point(candidate)?)?;
    (h.0 != IDENTITY).then_some(h)
}

/// RFC 9381 5.4.1.1's loop over the counter (0 to 255): the first candidate
/// that `hash_candidate_to_point` takes, or None if none does.
pub fn try_and_increment(mut candidate: impl FnMut(u8) -> [u8; 32]) -> Option<PodEdwardsPoint> {
    (0u8..=255).find_map(|ctr| hash_candidate_to_point(&candidate(ctr)))
}

/// RFC 9381 5.4.1.1, try-and-increment, salted with the public key: candidate
/// `ctr` is the first 32 bytes of Hash(suite || 0x01 || PK || alpha || ctr || 0x00).
fn encode_to_curve(pk: &[u8; 32], alpha: &[u8]) -> Option<PodEdwardsPoint> {
    try_and_increment(|ctr| {
        let digest = Sha512::new()
            .chain_update([SUITE, 0x01])
            .chain_update(pk)
            .chain_update(alpha)
            .chain_update([ctr, 0x00])
            .finalize();
        let mut candidate = [0u8; 32];
        candidate.copy_from_slice(&digest[..32]);
        candidate
    })
}

/// Verify `proof` for `alpha` under `pk`. Returns the 64-byte output beta.
pub fn verify(pk: &[u8; 32], alpha: &[u8], proof: &[u8; PROOF_LEN]) -> Option<[u8; BETA_LEN]> {
    if !valid_public_key(pk) {
        return None;
    }
    let y = PodEdwardsPoint(*pk);

    let mut gamma_bytes = [0u8; 32];
    gamma_bytes.copy_from_slice(&proof[..32]);
    let gamma = string_to_point(&gamma_bytes)?;
    let mut c = [0u8; 32];
    c[..16].copy_from_slice(&proof[32..48]);
    let mut s = [0u8; 32];
    s.copy_from_slice(&proof[48..80]);
    // RFC 9381 5.4.4: s must be reduced.
    if !lt_le(&s, &L) {
        return None;
    }
    let c = PodScalar(c);
    let s = PodScalar(s);

    let h = encode_to_curve(pk, alpha)?;
    // U = s*B - c*Y, V = s*H - c*Gamma
    let u = subtract_edwards(&mul(&s, &PodEdwardsPoint(BASEPOINT))?, &mul(&c, &y)?)?;
    let v = subtract_edwards(&mul(&s, &h)?, &mul(&c, &gamma)?)?;

    // RFC 9381 5.4.3: c' = first 16 bytes of
    // Hash(suite || 0x02 || Y || H || Gamma || U || V || 0x00).
    let challenge = Sha512::new()
        .chain_update([SUITE, 0x02])
        .chain_update(y.0)
        .chain_update(h.0)
        .chain_update(gamma.0)
        .chain_update(u.0)
        .chain_update(v.0)
        .chain_update([0x00])
        .finalize();
    if challenge[..16] != proof[32..48] {
        return None;
    }

    // RFC 9381 5.2: beta = Hash(suite || 0x03 || cofactor*Gamma || 0x00).
    let cg = mul(&COFACTOR, &gamma)?;
    let beta = Sha512::new()
        .chain_update([SUITE, 0x03])
        .chain_update(cg.0)
        .chain_update([0x00])
        .finalize();
    let mut out = [0u8; BETA_LEN];
    out.copy_from_slice(&beta);
    Some(out)
}
