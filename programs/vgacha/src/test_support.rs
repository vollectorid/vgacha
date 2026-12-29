//! What the unit tests, the property tests and the Kani proofs share. The
//! bounds of the arithmetic and the zeroed accounts serve all three, the seeded
//! generator and the SlotHashes bytes only the tests.

use crate::*;

/// The lowest `min_value` a pool accepts (`Params::validate`): 1 USDC.
pub(crate) const ONE_USDC: u64 = 1_000_000;
/// The smallest premium weight, a collectible's at the 1 USDC floor.
pub(crate) const MIN_PREMIUM_WEIGHT: u64 = ONE_USDC.isqrt();
/// The largest premium weight, a collectible's at PREMIUM_WEIGHT_CAP_VALUE or more.
pub(crate) const MAX_PREMIUM_WEIGHT: u64 = PREMIUM_WEIGHT_CAP_VALUE.isqrt();
/// The size of a SlotHashes entry, a slot and its hash.
pub(crate) const SLOT_HASH_ENTRY: usize = 8 + 32;

/// A Config with every field zero, a valid one since all its fields are plain
/// data (keys, integers, bools, byte arrays).
pub(crate) fn zeroed_config() -> Config {
    unsafe { core::mem::zeroed() }
}

/// A Position with every field zero, valid for the same reason as a Config.
pub(crate) fn zeroed_position() -> Position {
    unsafe { core::mem::zeroed() }
}

/// A zero-copy account (Root, Page) with every byte zero, built on the heap.
#[cfg(test)]
pub(crate) fn zeroed_box<T: bytemuck::Zeroable>() -> Box<T> {
    // Zeroable promises that all-zero bytes are a valid T.
    unsafe { Box::<T>::new_zeroed().assume_init() }
}

/// A pool's settings with the given bounds, premium and fee, everything else zero.
#[cfg(test)]
pub(crate) fn config(min_value: u64, max_value: u64, premium_bps: u16, protocol_fee_bps: u16) -> Config {
    Config { min_value, max_value, premium_bps, protocol_fee_bps, ..zeroed_config() }
}

/// A seeded xorshift64* generator, so a failure replays.
#[cfg(test)]
pub(crate) struct Rng(pub u64);

#[cfg(test)]
impl Rng {
    pub(crate) fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }
    /// A value of a random bit width up to `bits`, each width equally likely.
    pub(crate) fn width(&mut self, bits: u32) -> u64 {
        let w = (self.next() % (bits as u64 + 1)) as u32;
        if w == 0 { 0 } else { self.next() >> (64 - w) }
    }
    /// A u64 of every magnitude, not only large ones.
    pub(crate) fn spread(&mut self) -> u64 {
        self.width(64)
    }
    /// A u128 of every magnitude.
    pub(crate) fn spread128(&mut self) -> u128 {
        let w = self.next() % 129;
        let v = ((self.next() as u128) << 64) | self.next() as u128;
        if w == 0 { 0 } else { v >> (128 - w) }
    }
    /// A value in `lo..=hi`.
    pub(crate) fn range(&mut self, lo: u64, hi: u64) -> u64 {
        lo + self.next() % (hi - lo + 1)
    }
    /// An index under `n`.
    pub(crate) fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
}

/// The hash the tests give `slot` in their SlotHashes bytes.
#[cfg(test)]
pub(crate) fn slot_hash(slot: u64) -> [u8; 32] {
    hashv(&[b"h", &slot.to_le_bytes()]).to_bytes()
}

/// SlotHashes bytes for the slots given, newest first as the sysvar keeps them.
#[cfg(test)]
pub(crate) fn slot_hashes(slots: &[u64]) -> Vec<u8> {
    let mut d = (slots.len() as u64).to_le_bytes().to_vec();
    for &s in slots {
        d.extend_from_slice(&s.to_le_bytes());
        d.extend_from_slice(&slot_hash(s));
    }
    d
}

/// `fallback_seed_within` with windows as long as the sysvar.
#[cfg(test)]
pub(crate) fn fallback_seed_in(data: &[u8], first: u64, now_slot: u64) -> Result<(u64, [u8; 32])> {
    fallback_seed_within(data, first, now_slot, u64::MAX)
}
