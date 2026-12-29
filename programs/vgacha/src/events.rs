//! Events emitted for indexers and Vollector's bot.

use crate::*;

// ---------------------------------------------------------------------------
// Events

/// A collection was admitted (`kind`: KIND_CORE or KIND_PNFT).
#[event]
pub struct CollectionAllowed { pub collection: Pubkey, pub kind: u8 }
/// A collection is no longer admitted.
#[event]
pub struct CollectionDisallowed { pub collection: Pubkey }
/// The admin proposed a successor.
#[event]
pub struct AdminProposed { pub current: Pubkey, pub proposed: Pubkey }
/// The proposed admin accepted the role.
#[event]
pub struct AdminChanged { pub previous: Pubkey, pub admin: Pubkey }
/// The VRF public key was replaced.
#[event]
pub struct VrfKeyChanged { pub previous: [u8; 32], pub key: [u8; 32] }
/// The guardian changed.
#[event]
pub struct GuardianChanged { pub previous: Pubkey, pub guardian: Pubkey }
/// The guardian paused the pool.
#[event]
pub struct PoolPaused { pub guardian: Pubkey }
/// The guardian froze the pool until `until` (it also paused it, so pulls
/// and deposits wait for the admin after the freeze ends).
#[event]
pub struct PoolFrozen { pub guardian: Pubkey, pub until: i64 }
/// The admin ended the freeze before its time; the pool is open from `at`.
#[event]
pub struct FreezeLifted { pub admin: Pubkey, pub at: i64 }
/// The price authority opened a reprice window. New pulls are refused from
/// `pulls_wait_from` until it ends, at `until` at the latest.
#[event]
pub struct RepriceWindowOpened { pub price_authority: Pubkey, pub pulls_wait_from: i64, pub until: i64 }
/// The price authority ended its reprice window, so pulls are open again from `at`.
#[event]
pub struct RepriceWindowEnded { pub price_authority: Pubkey, pub at: i64 }
/// A page was registered.
#[event]
pub struct PageAdded { pub index: u32, pub page: Pubkey }
/// A collectible was deposited and waits for its first value.
#[event]
pub struct Deposited { pub asset: Pubkey, pub depositor: Pubkey }
/// A collectible was valued by the price authority; `status` is its status after
/// (LIVE when it entered the draw).
#[event]
pub struct ValueSet { pub asset: Pubkey, pub old: u64, pub value: u64, pub status: u8, pub page: u32, pub slot: u16 }
/// A position's earnings were claimed.
#[event]
pub struct Claimed { pub asset: Pubkey, pub amount: u64 }
/// A position left the draw or custody; `earned` is what its depositor was paid.
#[event]
pub struct Withdrawn { pub asset: Pubkey, pub value: u64, pub earned: u64 }
/// A parked collectible went back into the draw.
#[event]
pub struct Reloaded { pub asset: Pubkey, pub value: u64, pub page: u32, pub slot: u16 }
/// A withdrawal of a collectible in the draw was requested (now LEAVING).
#[event]
pub struct WithdrawRequested { pub asset: Pubkey, pub depositor: Pubkey }
/// A parked collectible that cannot re-enter the draw went back to its owner as
/// HELD. `reason`: PARKED_BLOCKED (its issuer froze or took it),
/// PARKED_OUT_OF_BOUNDS (its value is outside the pool's current bounds),
/// PARKED_NOT_ADMITTED (its collection is no longer admitted), PARKED_STRANDED
/// (it waited STRAND_AFTER_SECS: strand_parked).
#[event]
pub struct ParkedReturned { pub asset: Pubkey, pub owner: Pubkey, pub reason: u8 }
/// A release was recorded (`record_release`).
#[event]
pub struct ReleaseRecorded { pub index: u32, pub version: [u8; 16], pub commit: [u8; 20], pub binary_hash: [u8; 32], pub buffer: Pubkey }
/// A pull was paid: `max_unit_price` per draw for `count` draws, until each draw
/// is charged the price at that draw and the rest refunded. `unit_price` is the
/// price when paid.
#[event]
pub struct PullRequested { pub id: u64, pub player: Pubkey, pub count: u8, pub unit_price: u64, pub alpha: [u8; 32], pub request: Pubkey, pub max_unit_price: u64 }
/// A collectible was drawn, and the price it was charged (the pool's price at
/// this draw, earlier draws removed).
#[event]
pub struct CollectibleDrawn { pub id: u64, pub index: u8, pub asset: Pubkey, pub price: u64 }
/// A pull's totals once drawn: `drawn` of the draws requested (fewer if the price
/// rose past the player's maximum), `charged` in all, `fee` of it the protocol's,
/// and `refund` owed back of what was paid in.
#[event]
pub struct PullCharged { pub id: u64, pub drawn: u8, pub charged: u64, pub fee: u64, pub refund: u64 }
/// The fees owed were sent from the vault to the treasury.
#[event]
pub struct FeesSwept { pub amount: u64, pub treasury: Pubkey }
/// What a pull paid in and was not charged was sent back to its player.
#[event]
pub struct PullRefunded { pub id: u64, pub amount: u64 }
/// A pull was drawn with its VRF proof.
#[event]
pub struct PullDrawn { pub id: u64, pub proof: [u8; 80] }
/// A pull not proven in time was drawn by the beacon: `signature` is drand's for
/// `round`, the first one due `fulfill_timeout_secs` after `requested_at`, when
/// the pull was paid. Anyone can verify it against the network's public key, for good.
#[event]
pub struct PullDrawnBeacon { pub id: u64, pub round: u64, pub signature: [u8; 64], pub requested_at: i64, pub fulfill_timeout_secs: i64 }
/// A pull was drawn by the fallback. The hash of `slot` (the first slot of its
/// window that has one) seeded the draw, checkable against SlotHashes.
#[event]
pub struct PullDrawnFallback { pub id: u64, pub slot: u64, pub slot_hash: [u8; 32] }
/// A proven pull's draw seed: the VRF output mixed with the hash of the slot the
/// pull was paid in (unknown to anyone, the VRF key holder included, when it was
/// signed). With the proof, everything needed to replay the draw.
#[event]
pub struct PullSeeded { pub id: u64, pub slot: u64, pub slot_hash: [u8; 32] }
/// A LEAVING withdrawal that could not complete (the issuer blocks transfers,
/// or the delivery fails) was set aside: out of the draw, STUCK, earnings paid.
#[event]
pub struct Stranded { pub asset: Pubkey, pub earned: u64 }
/// A collectible its issuer froze (`gone` false, now STUCK) or moved or burned
/// (`gone` true, position closed) was taken out of the draw, its earnings paid.
#[event]
pub struct Evicted { pub asset: Pubkey, pub gone: bool, pub earned: u64 }
/// A collectible whose value fell under the resting line (half the entry minimum)
/// left the draw (RESTING), its earnings paid to its depositor (or owed to it).
#[event]
pub struct Rested { pub asset: Pubkey, pub value: u64, pub earned: u64 }
/// A drawn collectible was settled: the player's now, HELD or (`relisted`) PARKED.
#[event]
pub struct CollectibleSettled { pub id: u64, pub index: u8, pub asset: Pubkey, pub relisted: bool, pub value: u64, pub depositor_earned: u64 }
/// A held collectible was relisted by its owner.
#[event]
pub struct Relisted { pub asset: Pubkey, pub owner: Pubkey, pub value: u64 }
/// The admin set the keeper (the bot's fee payer) and its refill terms.
#[event]
pub struct KeeperSet { pub keeper: Pubkey, pub margin: u64, pub share_bps: u16, pub allowance_max: u64 }
/// Fees owed were sent to the keeper's USDC account; `lamports` is what it held (under its floor).
#[event]
pub struct KeeperRefilled { pub keeper: Pubkey, pub amount: u64, pub lamports: u64, pub allowance_left: u64 }

/// An account was grown to its type's current size (`grow_account`), the new bytes zero.
#[event]
pub struct AccountGrown { pub account: Pubkey, pub from: u32, pub to: u32 }

/// Earnings a depositor's associated USDC account could not take were credited to
/// its `Owed` account; `total` is what it is owed now.
#[event]
pub struct EarningsOwed { pub depositor: Pubkey, pub amount: u64, pub total: u64 }

/// A depositor claimed what it was owed (`claim_owed`).
#[event]
pub struct OwedClaimed { pub depositor: Pubkey, pub amount: u64 }

/// The keeper was refilled in SOL from the rent fund's surplus
/// (`take_rent_surplus`); `lamports` is what it held before, `fund_left` what the
/// fund holds after.
#[event]
pub struct KeeperRefilledFromRent { pub keeper: Pubkey, pub amount: u64, pub lamports: u64, pub fund_left: u64 }

/// What the root and the pages held above their rent-exempt minimum went to the
/// rent fund (`reclaim_rent`): `amount` lamports, from `accounts` accounts (the
/// root counted when it gave any); `fund` is what the fund holds after.
#[event]
pub struct RentReclaimed { pub amount: u64, pub accounts: u32, pub fund: u64 }
