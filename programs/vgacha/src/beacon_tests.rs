//! The beacon's arithmetic against arkworks' field and curve: every operation
//! modulo the prime, the constants from their definitions, and the map to the
//! curve against RFC 9380's section 6.6.1 written out with arkworks' square
//! roots. The network's real rounds are in tests/beacon.rs.

use crate::beacon::*;
use crate::test_support::Rng;
use ark_bn254::{Fq, G1Affine, G2Affine};
use ark_ec::AffineRepr;
use ark_ff::{AdditiveGroup, BigInteger, Field, PrimeField};

const ROUNDS: usize = 20_000;

fn ark(x: &Fp) -> Fq {
    Fq::from_be_bytes_mod_order(&x.to_be_bytes())
}
fn ours(x: &Fq) -> Fp {
    // Fq keeps the same Montgomery form in the same limbs.
    Fp(x.0 .0)
}
fn be(x: &Fq) -> Vec<u8> {
    x.into_bigint().to_bytes_be()
}
fn is_odd(x: &Fq) -> bool {
    x.into_bigint().is_odd()
}

/// Field elements: the edges, then random ones.
fn elements(r: &mut Rng, n: usize) -> Vec<Fq> {
    let edges = [Fq::ZERO, Fq::ONE, -Fq::ONE, Fq::from(2), -Fq::from(2), Fq::from(u64::MAX), Fq::from(u128::MAX), Fq::from(3).inverse().unwrap()];
    edges.into_iter().chain((0..n).map(move |_| random(r))).collect()
}
fn random(r: &mut Rng) -> Fq {
    let bytes: [u8; 64] = core::array::from_fn(|_| r.next() as u8);
    Fq::from_be_bytes_mod_order(&bytes)
}

#[test]
fn the_field_is_arkworks() {
    let mut r = Rng(0x243f_6a88_85a3_08d3);
    let pairs: Vec<(Fq, Fq)> = {
        let edges = elements(&mut r, 0);
        let mut all: Vec<_> = edges.iter().flat_map(|a| edges.iter().map(move |b| (*a, *b))).collect();
        all.extend((0..ROUNDS).map(|_| (random(&mut r), random(&mut r))));
        all
    };
    for (a, b) in pairs {
        let (x, y) = (ours(&a), ours(&b));
        assert_eq!(ark(&x), a);
        assert_eq!(x.add(&y), ours(&(a + b)), "{a} + {b}");
        assert_eq!(x.sub(&y), ours(&(a - b)), "{a} - {b}");
        assert_eq!(x.mul(&y), ours(&(a * b)), "{a} * {b}");
    }
}

#[test]
fn inverses_are_arkworks() {
    let mut r = Rng(0x1319_8a2e_0370_7344);
    for a in elements(&mut r, ROUNDS) {
        assert_eq!(ours(&a).invert(), ours(&a.inverse().unwrap_or(Fq::ZERO)), "1 / {a}");
    }
}

/// 48 bytes reduce modulo the prime whatever they hold, all ones included.
#[test]
fn uniform_bytes_reduce_modulo_the_prime() {
    let mut r = Rng(0xa409_3822_299f_31d0);
    let edges = [[0u8; 48], [0xff; 48], core::array::from_fn(|i| if i < 16 { 0xff } else { 0 }), core::array::from_fn(|i| if i < 16 { 0 } else { 0xff })];
    for b in edges.into_iter().chain((0..ROUNDS).map(|_| core::array::from_fn(|_| r.next() as u8))) {
        assert_eq!(Fp::from_uniform(&b), ours(&Fq::from_be_bytes_mod_order(&b)));
    }
}

/// RFC 9380 section 6.6.1's constants, from their definitions with Z = 1.
#[test]
fn the_maps_constants_are_the_rfcs() {
    let g = |x: Fq| x * x * x + Fq::from(3);
    let z = Fq::ONE;
    let c3 = (-g(z) * (Fq::from(3) * z * z)).sqrt().unwrap();
    let c3 = if is_odd(&c3) { -c3 } else { c3 };
    assert_eq!(C1, ours(&g(z)));
    assert_eq!(C2, ours(&(-z / Fq::from(2))));
    assert_eq!(C3, ours(&c3));
    assert_eq!(C4, ours(&(-Fq::from(4) * g(z) / (Fq::from(3) * z * z))));
    assert_eq!(ONE, ours(&Fq::ONE));
}

#[test]
fn the_negated_generator_is_g2s() {
    let g = -G2Affine::generator();
    let bytes: Vec<u8> = [g.x.c1, g.x.c0, g.y.c1, g.y.c0].iter().flat_map(be).collect();
    assert_eq!(G2_NEGATED.as_slice(), bytes);
}

/// Section 6.6.1 as written, and which of the three candidates it took.
fn svdw(u: Fq) -> (G1Affine, usize) {
    let g = |x: Fq| x * x * x + Fq::from(3);
    let z = Fq::ONE;
    let inv0 = |x: Fq| x.inverse().unwrap_or(Fq::ZERO);
    let tv1 = u * u * g(z);
    let tv2 = Fq::ONE + tv1;
    let tv1 = Fq::ONE - tv1;
    let tv3 = inv0(tv1 * tv2);
    let root = (-g(z) * Fq::from(3) * z * z).sqrt().unwrap();
    let tv4 = if is_odd(&root) { -root } else { root };
    let tv5 = u * tv1 * tv3 * tv4;
    let tv6 = -Fq::from(4) * g(z) / (Fq::from(3) * z * z);
    let half = z / Fq::from(2);
    let candidates = [-half - tv5, -half + tv5, z + tv6 * (tv2 * tv2 * tv3).square()];
    let (taken, y) = candidates.iter().enumerate().find_map(|(i, x)| g(*x).sqrt().map(|y| (i, y))).unwrap();
    let y = if is_odd(&u) == is_odd(&y) { y } else { -y };
    (G1Affine::new(candidates[taken], y), taken)
}

/// The map agrees with the RFC's steps for u and -u (the same x, opposite y),
/// and the inputs reach each of its three candidates.
#[test]
fn the_map_is_the_rfcs() {
    let mut r = Rng(0x082e_fa98_ec4e_6c89);
    let mut taken = [0usize; 3];
    for u in elements(&mut r, 2_000) {
        let pair = [u, -u];
        for (got, u) in map_to_curve(&pair.map(|u| ours(&u))).into_iter().zip(pair) {
            let (want, candidate) = svdw(u);
            assert_eq!(got.unwrap().as_slice(), [be(&want.x), be(&want.y)].concat(), "u = {u}");
            taken[candidate] += 1;
        }
    }
    assert!(taken.iter().all(|n| *n > 500), "a candidate hardly reached: {taken:?}");
    // The two are inverted together. u = 1/2 and -1/2 have no inverse to share.
    let half = Fq::from(2u64).inverse().unwrap();
    for pair in [[half, Fq::from(3u64)], [Fq::from(3u64), half], [half, -half], [Fq::from(3u64), Fq::from(5u64)]] {
        for (got, u) in map_to_curve(&pair.map(|u| ours(&u))).into_iter().zip(pair) {
            let (want, _) = svdw(u);
            assert_eq!(got.unwrap().as_slice(), [be(&want.x), be(&want.y)].concat(), "u = {u}");
        }
    }
}

/// A round's point is on the curve and is no other round's.
#[test]
fn each_round_has_its_own_point() {
    let mut seen = std::collections::HashSet::new();
    for round in (0..500).chain([u32::MAX as u64, u64::MAX]) {
        let point = hash_to_curve(round).unwrap();
        let on_curve = G1Affine::new_unchecked(Fq::from_be_bytes_mod_order(&point[..32]), Fq::from_be_bytes_mod_order(&point[32..]));
        assert!(on_curve.is_on_curve() && !on_curve.is_zero(), "round {round}");
        assert!(seen.insert(point), "round {round}'s point is another's");
    }
}
