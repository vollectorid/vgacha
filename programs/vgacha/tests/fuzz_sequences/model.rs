//! The pool's rules, worked out here independently of the program. Statuses,
//! earnings, fees, the resting line, the day's price band, the rent fund's
//! reserve, the keeper's floor, where a draw lands and when a pull's fallback
//! may draw it.

use super::*;

// A position's status, as the program numbers them (src/constants.rs).
pub const LIVE: u8 = 0;
pub const PARKED: u8 = 1;
pub const STUCK: u8 = 2;
pub const LEAVING: u8 = 3;
pub const PRICING: u8 = 4;
pub const HELD: u8 = 5;
pub const RESTING: u8 = 6;
// A pull request's status (src/state.rs).
pub const REQ_AWAITING: u8 = 0;
pub const REQ_DRAWN: u8 = 1;

/// Basis points in one.
pub const BPS: u128 = 10_000;
/// The scale of the per-position and per-premium-weight accumulators.
pub const ACC_SCALE: u128 = 1_000_000_000_000;
/// A collectible's draw weight is WEIGHT_SCALE over its value.
pub const WEIGHT_SCALE: u64 = 1_000_000_000_000_000_000;

/// Whether a position holds a slot in the draw (live, or leaving and still earning).
pub fn in_draw(p: &Position) -> bool { p.status == LIVE || p.status == LEAVING }

/// A collectible's premium weight as the program sets it (src/helpers.rs,
/// premium_weight_of): the integer square root of its value (read back from its
/// draw weight), capped at PREMIUM_WEIGHT_CAP_VALUE.
pub fn premium_weight(weight: u64) -> u64 {
    (WEIGHT_SCALE / weight.max(1)).min(vgacha::PREMIUM_WEIGHT_CAP_VALUE).isqrt()
}

/// What a position in the draw has earned up to the accumulators `acc` and
/// `premium_acc` (the pool's now, or its draw's): its equal share of the
/// expected price, its premium at its premium weight, and the premium it
/// carries from earlier values.
pub fn earned(acc: u128, premium_acc: u128, p: &Position) -> u64 {
    let base = (acc - p.entry_acc) / ACC_SCALE;
    let premium = (premium_acc - p.entry_premium_acc) * premium_weight(p.weight) as u128 / ACC_SCALE;
    (base + premium) as u64 + p.premium_carry
}

/// The protocol fee inside `price`, a collectible's charge at the settings `cfg`.
pub fn fee_of(price: u64, cfg: &Config) -> u64 {
    (price as u128 * cfg.protocol_fee_bps as u128 / (BPS + cfg.premium_bps as u128 + cfg.protocol_fee_bps as u128)) as u64
}

/// Whether `value` is under the resting line (REST_BELOW_BPS of the entry minimum).
pub fn rests(value: u64, cfg: &Config) -> bool {
    (value as u128) * BPS < (cfg.min_entry_value as u128) * vgacha::REST_BELOW_BPS as u128
}

/// The resting line, the lowest value that does not rest.
pub fn rest_line(cfg: &Config) -> u64 {
    (cfg.min_entry_value as u128 * vgacha::REST_BELOW_BPS as u128).div_ceil(BPS) as u64
}

/// The value the day's price band is built on, which is the position's value once
/// VALUE_BAND_SECS have passed since its window opened (a new day), else the
/// value the window opened with.
pub fn day_base(pos: &Position, now: i64) -> u64 {
    if now >= pos.band_start + vgacha::VALUE_BAND_SECS { pos.value } else { pos.band_base }
}

/// Each slot's share of a page's rent, which a deposit pays the rent fund.
pub fn slot_share(rent: &Rent, page_slots: u32) -> u64 {
    rent.minimum_balance(Page::SPACE).div_ceil(page_slots as u64)
}

/// What the rent fund keeps and never pays out: RENT_FUND_RESERVE_PAGES pages'
/// rent, its own minimum, and the shares paid for slots not yet occupied (a
/// collectible awaiting a price, parked, held, resting or drawn).
pub fn rent_fund_reserve(cfg: &Config, rent: &Rent) -> u64 {
    let unplaced = cfg.pricing_count + cfg.parked_count + cfg.held_count + cfg.resting_count + cfg.pending_collectibles;
    rent.minimum_balance(Page::SPACE) * vgacha::RENT_FUND_RESERVE_PAGES + rent.minimum_balance(0)
        + slot_share(rent, cfg.page_slots) * unplaced as u64
}

/// The keeper's floor before what the rent fund lacks, which is a new page's
/// rent plus the admin's margin, never under KEEPER_CUSHION.
pub fn keeper_floor(cfg: &Config, rent: &Rent) -> u64 {
    (rent.minimum_balance(Page::SPACE) + cfg.keeper_margin).max(vgacha::KEEPER_CUSHION)
}

/// Whether KEEPER_CUSHION, rather than a page's rent and the margin, sets the keeper's floor.
pub fn cushion_sets_floor(cfg: &Config, rent: &Rent) -> bool {
    rent.minimum_balance(Page::SPACE) + cfg.keeper_margin < vgacha::KEEPER_CUSHION
}

/// The 64-byte seed a draw walks the trees with (the program's seeded_beta):
/// the VRF output mixed with the paying slot and that slot's hash.
pub fn draw_seed(beta: &[u8], slot: u64, hash: &Hash) -> [u8; 64] {
    let part = |k: u8| solana_sha256_hasher::hashv(&[b"vgacha-seed-v1", beta, &slot.to_le_bytes(), hash.as_ref(), &[k]]).to_bytes();
    let mut seed = [0u8; 64];
    seed[..32].copy_from_slice(&part(0));
    seed[32..].copy_from_slice(&part(1));
    seed
}

/// The draw seed of a pull the beacon draws (the program's beacon_beta): its VRF
/// input mixed with its round and the round's signature.
pub fn beacon_seed(alpha: &[u8; 32], round: u64, signature: &[u8; 64]) -> [u8; 64] {
    let part = |k: u8| solana_sha256_hasher::hashv(&[b"vgacha-beacon-v1", alpha, &round.to_le_bytes(), signature, &[k]]).to_bytes();
    [part(0), part(1)].concat().try_into().unwrap()
}

/// drand's evmnet network, as its /info gives it: when its first round was due
/// and the seconds between rounds.
const BEACON_GENESIS: i64 = 1_727_521_075;
const BEACON_PERIOD: i64 = 3;

/// When a round is due.
pub fn round_due(round: u64) -> i64 { BEACON_GENESIS + (round as i64 - 1) * BEACON_PERIOD }

/// The round that draws a pull paid at `requested_at`: the first due once its
/// timeout is over.
pub fn beacon_round(requested_at: i64, timeout: i64) -> u64 {
    let from = requested_at + timeout;
    ((from - BEACON_GENESIS + BEACON_PERIOD - 1) / BEACON_PERIOD) as u64 + 1
}

/// How a pull may be drawn at a moment, by the model.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Drawable { pub proof: bool, pub beacon: bool, pub fallback: bool }

/// Whether the fallback has a seed, at slot `now`, for a pull whose fallback slot is
/// `first`: `now` is past it and SlotHashes holds a hash at or after the
/// current window's start. Windows are as long as the pull saw SlotHashes
/// when paid (`window`), or as it holds now if fewer, min(len, max(window, 1)),
/// the program's rule.
pub fn fallback_has_seed(first: u64, now: u64, window: u64) -> bool {
    now > first && {
        let w = slot_hashes_len().min(window.max(1));
        let start = first + (now - 1 - first) / w * w;
        slot_hashes_at(now).iter().any(|(s, _)| *s >= start)
    }
}

impl World {
    /// The collectible a 64-byte seed draws first, as the program's draw_request
    /// computes it: sha256(seed || 0), first 16 bytes little-endian, modulo the
    /// total weight, then down the root's tree to a page and the page's tree to a slot.
    pub fn first_draw(&self, seed: &[u8; 64], cfg: &Config) -> Pubkey {
        let find = |tree: &[u64], n: usize, mut target: u64| {
            let (mut pos, mut step) = (0usize, n);
            while step > 0 {
                if pos + step <= n && tree[pos + step] <= target { pos += step; target -= tree[pos]; }
                step >>= 1;
            }
            (pos, target)
        };
        let h = solana_sha256_hasher::hashv(&[seed.as_slice(), &[0u8]]).to_bytes();
        let target = (u128::from_le_bytes(h[..16].try_into().unwrap()) % cfg.total_weight as u128) as u64;
        let root = self.root();
        let (page_index, residual) = find(&root.tree, vgacha::MAX_PAGES, target);
        let page = self.page(&Pubkey::new_from_array(root.pages[page_index]));
        Pubkey::new_from_array(page.occupant[find(&page.tree, cfg.page_slots as usize, residual).0])
    }

    /// How pull `req` may be drawn now. By its proof until its beacon round is
    /// due, its paying slot's hash still held. After it, by the beacon, and by the
    /// fallback an hour after its timeout, or after a freeze that ended later. A pull a cluster restart came less than a day of slots before, or
    /// after, skips the beacon and that hour.
    pub fn drawable(&self, req: &PullRequest) -> Drawable {
        let clock = self.svm.get_sysvar::<Clock>();
        let (timeout, frozen_until) = (self.config().fulfill_timeout_secs, self.config().frozen_until);
        let restart = self.svm.get_sysvar::<LastRestartSlot>().last_restart_slot;
        let settled = restart == 0 || req.requested_slot >= restart + 432_000;
        let waiting = clock.slot < req.fallback_slot && clock.unix_timestamp < round_due(beacon_round(req.requested_at, timeout));
        let open = clock.unix_timestamp >= frozen_until.max(req.requested_at + timeout) + 3_600;
        Drawable {
            proof: waiting && slot_hashes_at(clock.slot).get(&req.requested_slot).is_some(),
            beacon: !waiting && settled,
            fallback: (open || !settled) && fallback_has_seed(req.fallback_slot, clock.slot, req.fallback_window),
        }
    }

    /// The signature that draws pull `req` by the beacon.
    pub fn beacon_signature_of(&self, req: &PullRequest) -> [u8; 64] {
        beacon_signature(beacon_round(req.requested_at, self.config().fulfill_timeout_secs))
    }

    /// Whether a strand's wait begun at `since` is over: STRAND_AFTER_SECS of the
    /// pool's running time, from the latest of `since`, the last unpause and the
    /// end of the last freeze.
    pub fn strand_due(&self, since: i64) -> bool {
        let c = self.config();
        self.now() >= since.max(c.resumed_at).max(c.frozen_until) + vgacha::STRAND_AFTER_SECS
    }
}
