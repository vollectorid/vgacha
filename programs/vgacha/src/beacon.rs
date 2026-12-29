//! drand's `evmnet` beacon, verified on chain: BLS signatures on BN254, a
//! signature in G1 and the network's key in G2 (drand's scheme
//! `bls-bn254-unchained-on-g1`).
//!
//! drand (the League of Entropy) signs the number of each round, one every
//! BEACON_PERIOD_SECS, with a key split between its members. A round has one
//! valid signature, nobody knows it before enough members sign, and once
//! published it can be fetched and verified for good. So a pull whose round is
//! fixed when it is paid has one possible draw, whoever sends it and whenever.
//!
//! A signature S of round r is valid when e(S, G2) = e(H(r), key), checked as
//! e(S, -G2) * e(H(r), key) = 1. H is RFC 9380's hash_to_curve with
//! expand_message_xmd over Keccak-256 and the Shallue-van de Woestijne map
//! (section 6.6.1), on the message keccak256(r as 8 bytes, big-endian).
//!
//! The curve's operations are Solana's alt_bn128 syscalls on chain and arkworks
//! in host tests (both behind solana-bn254). The map's square roots come from
//! the same syscalls: decompressing a point from its x gives y when x^3 + 3 is
//! a square, and fails when it is not. What is left is a few operations modulo
//! the field's prime, done here on Montgomery forms.

use solana_bn254::compression::prelude::alt_bn128_g1_decompress_be;
use solana_bn254::prelude::{alt_bn128_g1_addition_be, alt_bn128_pairing_be};
use solana_keccak_hasher::hashv as keccak256;

/// When the network's round 1 was due (Unix seconds).
pub const BEACON_GENESIS: i64 = 1_727_521_075;
/// Seconds between two rounds.
pub const BEACON_PERIOD_SECS: i64 = 3;
/// A round's signature: a G1 point, x then y, 32 bytes each, big-endian.
pub const BEACON_SIGNATURE_LEN: usize = 64;
/// The network's public key: a G2 point as the syscalls take it (x1, x0, y1,
/// y0, 32 bytes each, big-endian).
pub const BEACON_KEY: [u8; 128] = hex(
    b"07e1d1d335df83fa98462005690372c643340060d205306a9aa8106b6bd0b382\
      0557ec32c2ad488e4d4f6008f89a346f18492092ccc0d594610de2732c8b808f\
      0095685ae3a85ba243747b1b2f426049010f6b73a0cf1d389351d5aaaa1047f6\
      297d3a4f9749b33eb2d904c9d9ebf17224150ddd7abd7567a9bec6c74480ee0b",
);

/// The negated generator of G2, laid out as BEACON_KEY.
pub(crate) const G2_NEGATED: [u8; 128] = hex(
    b"198e9393920d483a7260bfb731fb5d25f1aa493335a9e71297e485b7aef312c2\
      1800deef121f1e76426a00665e5c4479674322d4f75edadd46debd5cd992f6ed\
      275dc4a288d1afb3cbb1ac09187524c7db36395df7be3b99e673b13a075a65ec\
      1d9befcd05a5323e6da4d435f3b617cdb3af83285c2df711ef39c01571827f9d",
);
/// A pairing check's result when it holds: 1 as 32 bytes, big-endian.
const PAIRING_HOLDS: [u8; 32] = {
    let mut one = [0u8; 32];
    one[31] = 1;
    one
};
/// RFC 9380's DST_prime: the scheme's domain separation tag, then its length.
const DST_PRIME: &[u8; 44] = b"BLS_SIG_BN254G1_XMD:KECCAK-256_SVDW_RO_NUL_\x2b";
/// Keccak-256's input block (Z_pad), all zero.
const Z_PAD: [u8; 136] = [0; 136];

/// The bytes a hex literal spells, at compile time.
const fn hex<const N: usize, const M: usize>(s: &[u8; M]) -> [u8; N] {
    const fn digit(c: u8) -> u8 {
        match c {
            b'0'..=b'9' => c - b'0',
            b'a'..=b'f' => c - b'a' + 10,
            _ => panic!("not a hex digit"),
        }
    }
    assert!(M == 2 * N);
    let mut out = [0u8; N];
    let mut i = 0;
    while i < N {
        out[i] = digit(s[2 * i]) << 4 | digit(s[2 * i + 1]);
        i += 1;
    }
    out
}

/// The first round due at or after `time` (Unix seconds).
pub fn round_at(time: i64) -> u64 {
    let since = time.saturating_sub(BEACON_GENESIS).max(0) as u64;
    since.div_ceil(BEACON_PERIOD_SECS as u64) + 1
}

/// When `round` is due (Unix seconds).
pub fn due_at(round: u64) -> i64 {
    BEACON_GENESIS.saturating_add((round as i64 - 1).saturating_mul(BEACON_PERIOD_SECS))
}

/// Whether `signature` is the beacon's signature of `round`.
pub fn verify(round: u64, signature: &[u8; BEACON_SIGNATURE_LEN]) -> bool {
    verify_with(&BEACON_KEY, round, signature)
}

/// `verify` against any key of the scheme.
pub(crate) fn verify_with(key: &[u8; 128], round: u64, signature: &[u8; BEACON_SIGNATURE_LEN]) -> bool {
    // One encoding per point: a coordinate at or above the prime is refused
    // here, whatever the syscall makes of it, so a round has one signature
    // byte for byte.
    if !signature.chunks_exact(32).all(|c| under_prime(&limbs(c))) {
        return false;
    }
    let Some(message) = hash_to_curve(round) else { return false };
    let mut pairs = [0u8; 2 * (64 + 128)];
    pairs[..64].copy_from_slice(signature);
    pairs[64..192].copy_from_slice(&G2_NEGATED);
    pairs[192..256].copy_from_slice(&message);
    pairs[256..].copy_from_slice(key);
    alt_bn128_pairing_be(&pairs).is_ok_and(|r| r == PAIRING_HOLDS)
}

/// The curve point a round's signature signs: the sum of two mapped points
/// (RFC 9380 section 3; the curve's cofactor is 1). None only where a syscall
/// refuses a point the map produced, which no round does.
pub fn hash_to_curve(round: u64) -> Option<[u8; 64]> {
    let digest = keccak256(&[&round.to_be_bytes()]);
    let [a, b] = map_to_curve(&hash_to_field(digest.as_ref()));
    let mut points = [0u8; 128];
    points[..64].copy_from_slice(&a?);
    points[64..].copy_from_slice(&b?);
    alt_bn128_g1_addition_be(&points).ok()?.try_into().ok()
}

/// RFC 9380's hash_to_field for two elements: 96 bytes of expand_message_xmd
/// (section 5.3.1), 48 for each.
fn hash_to_field(message: &[u8]) -> [Fp; 2] {
    let b0 = keccak256(&[&Z_PAD, message, &96u16.to_be_bytes(), &[0], DST_PRIME]).to_bytes();
    let mut uniform = [0u8; 96];
    let mut previous = [0u8; 32];
    for (i, out) in uniform.chunks_exact_mut(32).enumerate() {
        let mixed: [u8; 32] = core::array::from_fn(|k| b0[k] ^ previous[k]);
        previous = keccak256(&[&mixed, &[i as u8 + 1], DST_PRIME]).to_bytes();
        out.copy_from_slice(&previous);
    }
    [Fp::from_uniform(&uniform[..48]), Fp::from_uniform(&uniform[48..])]
}

/// RFC 9380's map_to_curve_svdw (section 6.6.1) for y^2 = x^3 + 3 with Z = 1,
/// on two inputs at once, since the inversion each needs is most of its cost
/// and one can serve both.
pub(crate) fn map_to_curve(u: &[Fp; 2]) -> [Option<[u8; 64]>; 2] {
    let [(a1, a2), (b1, b2)] = [svdw_factors(&u[0]), svdw_factors(&u[1])];
    let [a3, b3] = invert_both(&a1.mul(&a2), &b1.mul(&b2));
    [svdw_point(&u[0], &a1, &a2, &a3), svdw_point(&u[1], &b1, &b2, &b3)]
}

/// 1 - g(Z) u^2 and 1 + g(Z) u^2, whose product the map inverts.
fn svdw_factors(u: &Fp) -> (Fp, Fp) {
    let t = u.mul(u).mul(&C1);
    (ONE.sub(&t), ONE.add(&t))
}

/// The map's last steps: the first of three candidate x that is on the curve,
/// one of which always is, with the y whose parity is u's.
fn svdw_point(u: &Fp, t1: &Fp, t2: &Fp, t3: &Fp) -> Option<[u8; 64]> {
    let t4 = u.mul(t1).mul(t3).mul(&C3);
    let point = decompress(&C2.sub(&t4)).or_else(|| decompress(&C2.add(&t4))).or_else(|| {
        let q = t2.mul(t2).mul(t3);
        decompress(&q.mul(&q).mul(&C4).add(&ONE))
    })?;
    Some(if (point[63] & 1 == 1) == u.is_odd() { point } else { negate(point) })
}

/// 1 / a and 1 / b from the inverse of their product, and 0 for 0 (inv0).
fn invert_both(a: &Fp, b: &Fp) -> [Fp; 2] {
    if a.0 == [0; 4] || b.0 == [0; 4] {
        return [a.invert(), b.invert()];
    }
    let both = a.mul(b).invert();
    [both.mul(b), both.mul(a)]
}

/// The point of the curve with this x and the smaller y, or None when x is on
/// no point: the syscall's decompression, whose sign bit left clear asks for
/// the smaller y. x = 0 (no input known gives it) reads as the point at infinity.
fn decompress(x: &Fp) -> Option<[u8; 64]> {
    alt_bn128_g1_decompress_be(&x.to_be_bytes()).ok()
}

/// (x, p - y). No point of the curve has y = 0.
fn negate(mut point: [u8; 64]) -> [u8; 64] {
    let (y, _) = sub_limbs(&P, &limbs(&point[32..]));
    point[32..].copy_from_slice(&be_bytes(&y));
    point
}

// The field: integers modulo P in 64-bit limbs, least significant first.

pub(crate) type Limbs = [u64; 4];

/// The curve's field prime.
const P: Limbs = [0x3c208c16d87cfd47, 0x97816a916871ca8d, 0xb85045b68181585d, 0x30644e72e131a029];
/// -1 / P modulo 2^64.
const P_INVERSE_NEGATED: u64 = 0x87d20782e4866389;
/// 2^512 and 2^768 modulo P: a product with them turns x and x * 2^256 into Montgomery form.
const R2: Fp = Fp([0xf32cfc5b538afa89, 0xb5e71911d44501fb, 0x47ab1eff0a417ff6, 0x06d89f71cab8351f]);
const R3: Fp = Fp([0xb1cd6dafda1530df, 0x62f210e6a7283db6, 0xef7f0b0c0ada0afb, 0x20fd6e902d592544]);
pub(crate) const ONE: Fp = Fp([0xd35d438dc58f0d9d, 0x0a78eb28f5c70b3d, 0x666ea36f7879462c, 0x0e0a77c19a07df2f]);
/// The map's constants (RFC 9380 section 6.6.1, Z = 1): g(Z) = 4, -Z / 2,
/// sqrt(-g(Z) * 3Z^2) with its even root, and -4 g(Z) / (3Z^2).
pub(crate) const C1: Fp = Fp([0x115482203dbf392d, 0x926242126eaa626a, 0xe16a48076063c052, 0x07c5909386eddc93]);
pub(crate) const C2: Fp = Fp([0xb461a4448976f7d5, 0xc6843fb439555fa7, 0x28f0d12384840918, 0x112ceb58a394e07d]);
pub(crate) const C3: Fp = Fp([0x7c8487078735ab72, 0x51da7e0048bfb8d4, 0x945cfd183cbd7bf4, 0x0b70b1ec48ae62c6]);
pub(crate) const C4: Fp = Fp([0xa79a2bdca0800831, 0x19fd7617e49815a1, 0xbb8d0c885550c7b1, 0x05c4aeb6ec7e0f48]);

/// A field element in Montgomery form (x * 2^256 modulo P), always under P.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) struct Fp(pub(crate) Limbs);

impl Fp {
    /// 48 big-endian bytes modulo P.
    pub(crate) fn from_uniform(b: &[u8]) -> Fp {
        let mut high = [0u8; 32];
        high[16..].copy_from_slice(&b[..16]);
        Fp(limbs(&high)).mul(&R3).add(&Fp(limbs(&b[16..])).mul(&R2))
    }

    /// The number itself, out of Montgomery form.
    fn to_limbs(self) -> Limbs {
        self.mul(&Fp([1, 0, 0, 0])).0
    }

    pub(crate) fn to_be_bytes(self) -> [u8; 32] {
        be_bytes(&self.to_limbs())
    }

    /// RFC 9380's sgn0.
    fn is_odd(&self) -> bool {
        self.to_limbs()[0] & 1 == 1
    }

    pub(crate) fn add(&self, other: &Fp) -> Fp {
        // Under 2P, which fits.
        Fp(reduce_once(&add_limbs(&self.0, &other.0)))
    }

    pub(crate) fn sub(&self, other: &Fp) -> Fp {
        let (d, borrow) = sub_limbs(&self.0, &other.0);
        Fp(if borrow == 0 { d } else { add_limbs(&d, &P) })
    }

    /// Montgomery's product, self * other / 2^256. `self` may be any 256-bit
    /// number as long as `other` is under P (the sum stays under 2P).
    #[inline(never)]
    pub(crate) fn mul(&self, other: &Fp) -> Fp {
        let [b0, b1, b2, b3] = other.0;
        let (mut t0, mut t1, mut t2, mut t3) = (0u64, 0u64, 0u64, 0u64);
        for a in self.0 {
            // t += a * other, its fifth limb in t4.
            let (r0, c) = mac(t0, a, b0, 0);
            let (r1, c) = mac(t1, a, b1, c);
            let (r2, c) = mac(t2, a, b2, c);
            let (r3, t4) = mac(t3, a, b3, c);
            // t = (t + m * P) / 2^64, m chosen so that the division is exact. P's top
            // limb is under 2^62, so t stays under 2^256 and has no fifth limb.
            let m = r0.wrapping_mul(P_INVERSE_NEGATED);
            let (_, c) = mac(r0, m, P[0], 0);
            (t0, t1, t2, t3) = {
                let (r1, c) = mac(r1, m, P[1], c);
                let (r2, c) = mac(r2, m, P[2], c);
                let (r3, c) = mac(r3, m, P[3], c);
                (r1, r2, r3, t4.wrapping_add(c))
            };
        }
        Fp(reduce_once(&[t0, t1, t2, t3]))
    }

    /// 1 / self, and 0 for 0 (RFC 9380's inv0): the binary extended Euclidean
    /// algorithm. Its time depends on its input, which is public.
    pub(crate) fn invert(&self) -> Fp {
        if self.0 == [0; 4] {
            return *self;
        }
        // a = 2^512 * u / self and c = 2^512 * v / self modulo P throughout, v odd, until u is 1.
        let (mut u, mut v) = (self.0, P);
        // From 2^512, so that dividing by x * 2^256 leaves 1 / x in Montgomery form.
        let (mut a, mut c) = (R2.0, [0; 4]);
        loop {
            halve_while_even(&mut u, &mut a);
            if u == [1, 0, 0, 0] {
                return Fp(a);
            }
            let (mut d, borrow) = sub_limbs(&u, &v);
            if borrow == 1 {
                d = sub_limbs(&v, &u).0;
                (v, a, c) = (u, c, a);
            }
            u = d;
            a = Fp(a).sub(&Fp(c)).0;
        }
    }
}

/// Divides u by its powers of two, and a by the same modulo P.
#[inline(always)]
pub(crate) fn halve_while_even(u: &mut Limbs, a: &mut Limbs) {
    while u[0] & 1 == 0 {
        *u = halve(u);
        *a = halve(&if a[0] & 1 == 0 { *a } else { add_limbs(a, &P) });
    }
}

// Written out limb by limb: the program is optimised for size, which leaves
// loops as loops, and every instruction here is paid for in compute.

/// a + b + carry, and the carry out.
#[inline(always)]
fn adc(a: u64, b: u64, carry: u64) -> (u64, u64) {
    let (sum, over) = a.overflowing_add(b);
    let (sum, over_again) = sum.overflowing_add(carry);
    (sum, (over | over_again) as u64)
}

/// a - b - borrow, and the borrow out.
#[inline(always)]
fn sbb(a: u64, b: u64, borrow: u64) -> (u64, u64) {
    let (d, under) = a.overflowing_sub(b);
    let (d, under_again) = d.overflowing_sub(borrow);
    (d, (under | under_again) as u64)
}

/// t + a * b + carry, which fits two limbs: the low one, then the high one. By
/// 32-bit halves, since a u128 product is a call to a 128 by 128-bit routine.
#[inline(always)]
fn mac(t: u64, a: u64, b: u64, carry: u64) -> (u64, u64) {
    const LOW: u64 = 0xffff_ffff;
    let (a1, a0, b1, b0) = (a >> 32, a & LOW, b >> 32, b & LOW);
    // Each sum below is at most (2^32 - 1)^2 + 2 * (2^32 - 1) = 2^64 - 1.
    let r0 = a0.wrapping_mul(b0).wrapping_add(t & LOW).wrapping_add(carry & LOW);
    let r1 = a1.wrapping_mul(b0).wrapping_add(t >> 32).wrapping_add(r0 >> 32);
    let r2 = a0.wrapping_mul(b1).wrapping_add(carry >> 32).wrapping_add(r1 & LOW);
    let high = a1.wrapping_mul(b1).wrapping_add(r1 >> 32).wrapping_add(r2 >> 32);
    (r2 << 32 | r0 & LOW, high)
}

/// a + b modulo 2^256.
#[inline(always)]
fn add_limbs(a: &Limbs, b: &Limbs) -> Limbs {
    let (r0, c) = adc(a[0], b[0], 0);
    let (r1, c) = adc(a[1], b[1], c);
    let (r2, c) = adc(a[2], b[2], c);
    [r0, r1, r2, a[3].wrapping_add(b[3]).wrapping_add(c)]
}

/// a - b modulo 2^256, and the borrow out (1 when a < b).
#[inline(always)]
fn sub_limbs(a: &Limbs, b: &Limbs) -> (Limbs, u64) {
    let (r0, c) = sbb(a[0], b[0], 0);
    let (r1, c) = sbb(a[1], b[1], c);
    let (r2, c) = sbb(a[2], b[2], c);
    let (r3, c) = sbb(a[3], b[3], c);
    ([r0, r1, r2, r3], c)
}

/// Whether x is under P.
pub(crate) fn under_prime(x: &Limbs) -> bool {
    sub_limbs(x, &P).1 == 1
}

/// A number under 2P, modulo P.
#[inline(always)]
fn reduce_once(x: &Limbs) -> Limbs {
    let (d, borrow) = sub_limbs(x, &P);
    if borrow == 0 { d } else { *x }
}

/// x / 2, rounded down.
#[inline(always)]
fn halve(x: &Limbs) -> Limbs {
    [x[0] >> 1 | x[1] << 63, x[1] >> 1 | x[2] << 63, x[2] >> 1 | x[3] << 63, x[3] >> 1]
}

/// The number 32 big-endian bytes hold.
fn limbs(b: &[u8]) -> Limbs {
    core::array::from_fn(|i| u64::from_be_bytes(b[24 - 8 * i..32 - 8 * i].try_into().unwrap()))
}

fn be_bytes(x: &Limbs) -> [u8; 32] {
    let mut b = [0u8; 32];
    for (i, limb) in x.iter().enumerate() {
        b[24 - 8 * i..32 - 8 * i].copy_from_slice(&limb.to_be_bytes());
    }
    b
}
