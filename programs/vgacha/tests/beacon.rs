//! The drand beacon's verifier against the network's own rounds, from its first
//! to late 2026 (tests/fixtures/beacon_rounds.json, read from drand's public
//! API): each verifies for its round, and for no other round, byte or encoding.

use serde_json::Value;
use vgacha::beacon::{round_at, verify, BEACON_GENESIS, BEACON_PERIOD_SECS, BEACON_SIGNATURE_LEN};

type Signature = [u8; BEACON_SIGNATURE_LEN];

fn rounds() -> Vec<(u64, Signature)> {
    let all: Value = serde_json::from_str(include_str!("fixtures/beacon_rounds.json")).unwrap();
    all.as_array().unwrap().iter()
        .map(|r| (r["round"].as_u64().unwrap(), hex::decode(r["signature"].as_str().unwrap()).unwrap().try_into().unwrap()))
        .collect()
}

/// The field's prime, big-endian.
const P: &str = "30644e72e131a029b85045b68181585d97816a916871ca8d3c208c16d87cfd47";

/// a + b on 32-byte big-endian numbers, or None past 2^256.
fn add(a: &[u8], b: &[u8]) -> Option<[u8; 32]> {
    let mut out = [0u8; 32];
    let mut carry = 0u16;
    for i in (0..32).rev() {
        let sum = a[i] as u16 + b[i] as u16 + carry;
        out[i] = sum as u8;
        carry = sum >> 8;
    }
    (carry == 0).then_some(out)
}

#[test]
fn the_networks_rounds_verify() {
    let rounds = rounds();
    assert!(rounds.len() > 60);
    for (round, signature) in &rounds {
        assert!(verify(*round, signature), "round {round}");
    }
}

#[test]
fn a_signature_is_good_for_its_own_round_only() {
    let rounds = rounds();
    for pair in rounds.windows(2) {
        let ((round, signature), (next, _)) = (&pair[0], &pair[1]);
        for other in [round.wrapping_sub(1), round + 1, *next, 0, u64::MAX] {
            assert!(!verify(other, signature), "round {round}'s signature verified for {other}");
        }
    }
}

#[test]
fn any_changed_byte_is_refused() {
    let (round, signature) = rounds()[7];
    for i in 0..BEACON_SIGNATURE_LEN {
        for bit in 0..8 {
            let mut bad = signature;
            bad[i] ^= 1 << bit;
            assert!(!verify(round, &bad), "byte {i}, bit {bit}");
        }
    }
    for bad in [[0u8; 64], [0xff; 64]] {
        assert!(!verify(round, &bad));
    }
}

/// A round has one signature byte for byte: the same point written with a
/// coordinate plus the prime is refused, and so are its negation and its halves swapped.
#[test]
fn a_round_has_one_signature() {
    let p = hex::decode(P).unwrap();
    for (round, signature) in rounds().into_iter().take(8) {
        for half in [0, 32] {
            let mut bad = signature;
            while let Some(sum) = add(&bad[half..half + 32], &p) {
                bad[half..half + 32].copy_from_slice(&sum);
                assert!(!verify(round, &bad), "round {round} with a coordinate past the prime");
            }
        }
        // -S = (x, p - y): p + (not y) + 1, modulo 2^256.
        let mut negated = signature;
        let mut carry = 1u16;
        for i in (0..32).rev() {
            let sum = p[i] as u16 + !signature[32 + i] as u16 + carry;
            negated[32 + i] = sum as u8;
            carry = sum >> 8;
        }
        assert_ne!(negated, signature);
        assert!(!verify(round, &negated), "round {round} negated");
        let mut swapped = signature;
        swapped.rotate_left(32);
        assert!(!verify(round, &swapped), "round {round} with x and y swapped");
    }
}

#[test]
fn the_round_at_a_time_is_the_first_due_from_then() {
    assert_eq!(round_at(BEACON_GENESIS), 1);
    assert_eq!(round_at(BEACON_GENESIS + 1), 2);
    assert_eq!(round_at(BEACON_GENESIS + 3), 2);
    assert_eq!(round_at(BEACON_GENESIS + 4), 3);
    // Before the network existed, its first round.
    for time in [i64::MIN, -1, 0, BEACON_GENESIS - 1] {
        assert_eq!(round_at(time), 1);
    }
    for time in (BEACON_GENESIS..BEACON_GENESIS + 1_000).chain([1_798_546_392, i64::MAX / 2]) {
        let due = |round: u64| BEACON_GENESIS + (round as i64 - 1) * BEACON_PERIOD_SECS;
        let round = round_at(time);
        assert!(due(round) >= time && (round == 1 || due(round - 1) < time), "time {time}");
    }
}
