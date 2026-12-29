//! Program-wide constants: seeds, kinds, capacities, ceilings and statuses.

use crate::*;

/// Metaplex Core.
pub const MPL_CORE_ID: Pubkey =
    anchor_lang::pubkey!("CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d");
/// The upgradeable BPF loader, owner of program buffers.
pub const UPGRADEABLE_LOADER_ID: Pubkey =
    anchor_lang::pubkey!("BPFLoaderUpgradeab1e11111111111111111111111");
/// Metaplex Core TransferV1 instruction discriminator.
pub(crate) const TRANSFER_V1_DISCRIMINATOR: u8 = 14;
/// Metaplex Core update-authority tag for a collection.
pub(crate) const CORE_UA_COLLECTION: u8 = 2;

pub(crate) const CONFIG_SEED: &[u8] = b"config";
pub(crate) const AUTHORITY_SEED: &[u8] = b"authority";
pub(crate) const VAULT_SEED: &[u8] = b"vault";
pub(crate) const RENT_FUND_SEED: &[u8] = b"rent_fund";
pub(crate) const POSITION_SEED: &[u8] = b"position";
pub(crate) const PULL_SEED: &[u8] = b"pull";
pub(crate) const ALLOWED_SEED: &[u8] = b"allowed";
pub(crate) const RELEASE_SEED: &[u8] = b"release";
pub(crate) const PLAYER_SEED: &[u8] = b"player";
pub(crate) const OWED_SEED: &[u8] = b"owed";
/// The longest a release's notes may be, in bytes.
pub const MAX_RELEASE_NOTES: usize = 280;
/// A loader buffer's header: its state tag (u32) and its authority (Option<Pubkey>).
pub(crate) const BUFFER_HEADER: usize = 4 + 1 + 32;

/// How a collection's collectibles are held and moved: Metaplex Core assets.
pub const KIND_CORE: u8 = 0;
/// Token Metadata programmable NFTs.
pub const KIND_PNFT: u8 = 1;
/// Domain of the VRF input (alpha).
pub(crate) const ALPHA_DOMAIN: &[u8] = b"vgacha-v3";
/// Domain of the message a new VRF key proves (initialize, set_vrf_key), apart
/// from every draw's input.
pub(crate) const VRF_KEY_DOMAIN: &[u8] = b"vgacha-vrf-key-v1";
/// Domain of the beacon's draw (fulfill_beacon), apart from the VRF's.
pub(crate) const BEACON_DOMAIN: &[u8] = b"vgacha-beacon-v1";
/// Domain of the fallback draw (fulfill_fallback), apart from both.
pub(crate) const FALLBACK_DOMAIN: &[u8] = b"vgacha-fallback-v1";
/// How long new pulls may still join once a withdrawal (LEAVING) or a relisted
/// collectible (PARKED) waits, before they are refused until the wait is over
/// (ExitsFirst, ParkedFirst). The bot completes either within seconds of a
/// moment with no pull pending, so only a steady stream of pulls makes them
/// wait this long.
pub const QUEUE_GRACE_SECS: i64 = 60;
/// How long withdrawals asked for with no pull pending hold new pulls back from
/// the first of them (ExitsFirst), so the bot completes them before any new
/// pull can draw them. Short, so a steady stream of withdrawals holds pulls
/// back for no more than this at a time.
pub const EXIT_PRIORITY_SECS: i64 = 10;
/// Maximum length of a guardian freeze: the code multisig's 7-day time lock plus
/// 3 days to prepare a fix. It ends by itself and cannot be extended.
pub const FREEZE_SECS: i64 = 10 * 86_400;
/// How long the pool stays open after a freeze ends (by itself or lifted) before
/// the guardian may freeze it again, so withdrawals and claims always get this
/// window between two freezes.
pub const FREEZE_OPEN_SECS: i64 = 3 * 86_400;
/// How long new pulls may still join after the price authority opens a reprice
/// window (`open_reprice_window`), before they are refused until it ends
/// (RepricesFirst). Shorter than QUEUE_GRACE_SECS because the bot opens a window
/// only after its reprices have already waited minutes behind pending pulls, so the
/// grace is not there to let the queue drain by itself, only to let a pull
/// already being signed (a wallet's prompt, then its confirmation) land.
pub const REPRICE_GRACE_SECS: i64 = 30;
/// The longest a reprice window lasts, from when it was opened: the grace, then
/// the longest the pulls queued meanwhile can take to be drawn (each within
/// MAX_FULFILL_TIMEOUT_SECS, or by its beacon round, due then), then over a
/// minute for the reprices themselves. It ends by itself; the price authority ends it sooner
/// (`end_reprice_window`) once its reprices are in.
pub const REPRICE_HOLD_SECS: i64 = 300;
/// How long after a reprice window ends (by itself or ended early) before the
/// price authority may open another. With REPRICE_HOLD_SECS it bounds what a
/// stolen price key can do with windows: pulls refused at most 270 s in every
/// 3,900 (under 7%), until the guardian pauses or the admin replaces the key.
/// An hour matches the bot's hourly price pass, so every reprice due gets a window
/// within the hour, under any stream of pulls.
pub const REPRICE_COOLDOWN_SECS: i64 = 3_600;
const _: () = assert!(REPRICE_HOLD_SECS >= REPRICE_GRACE_SECS + MAX_FULFILL_TIMEOUT_SECS + 60);
/// Why a parked collectible went back to its owner (ParkedReturned).
pub const PARKED_BLOCKED: u8 = 0;
pub const PARKED_OUT_OF_BOUNDS: u8 = 1;
pub const PARKED_NOT_ADMITTED: u8 = 2;
pub const PARKED_STRANDED: u8 = 3;
/// Domain of the mix of a VRF output with its pull's slot hash.
pub(crate) const SEED_DOMAIN: &[u8] = b"vgacha-seed-v1";
/// How long a withdrawal or a parked collectible must wait, counted in the
/// pool's running time (`strand_due`: from the latest of its start, the last
/// unpause and the end of the last freeze), before anyone may set it aside
/// (strand_leaving, with no pull pending; strand_parked).
pub const STRAND_AFTER_SECS: i64 = 600;

/// Pages' rent the rent fund always keeps (at the current rent): one for the next
/// page, and one as a margin for reloads into fresh slots and rent increases. The
/// slot shares already paid for collectibles not yet in a slot are kept on top
/// (rent_fund_reserve); only the rest may go to the keeper (take_rent_surplus).
pub const RENT_FUND_RESERVE_PAGES: u64 = 2;
/// Ceiling on `fulfill_timeout_secs`, which is how long one missed proof holds up
/// the queue behind it. A proof needs the paying slot's hash, which stays in
/// SlotHashes for 512 slots (at least 102 s at 200 ms a slot). Were proofs to end
/// by slots well before the beacon's round is due, a missed one would use up the
/// time of every pull paid in between, and so on down the queue, so the ceiling
/// keeps the timeout inside those slots.
pub const MAX_FULFILL_TIMEOUT_SECS: i64 = 90;
/// How long after a pull's timeout, or the end of a freeze that outlasted it, only
/// the beacon may draw it (`fallback_opens_at`). Its draw is the same whoever
/// sends it and whenever. The fallback's changes with every window of slots, so
/// it opens only after this, for a beacon that stopped.
pub const BEACON_GRACE_SECS: i64 = 3_600;
/// For how many slots after a cluster restart the pulls paid are drawn by the
/// fallback instead of the beacon (`beacon_draws`): a day of 200 ms slots. After a
/// halt the chain's clock lags the world's and catches up at most as fast as time
/// passes, so until then a pull's round could be out before the pull is paid. A
/// stall the cluster recovers from without a restart leaves no such mark: see the
/// README's Known limits.
pub const RESTART_SETTLE_SLOTS: u64 = 432_000;

/// Slot capacity of a page account. The pool's page size (`page_slots`) is set at
/// initialisation, a power of two up to this.
pub const PAGE_CAP: usize = 4_096;
/// Pages the root can index: PAGE_CAP * MAX_PAGES collectibles, 16.7M at full pages.
pub const MAX_PAGES: usize = 4_096;
/// Maximum pulls per request.
pub const MAX_PULLS: usize = 10;
/// Positions one claim_many can collect from (what fits a transaction with a
/// lookup table, well within the compute limit).
pub const MAX_CLAIM_BATCH: usize = 32;
/// weight = WEIGHT_SCALE / value (USDC base units). With the 1 USDC floor a
/// weight is at most 1e12, and 16.7M of them still fit a u64 sum.
pub(crate) const WEIGHT_SCALE: u128 = 1_000_000_000_000_000_000;
/// Fixed-point scale of the earnings accumulators (`acc_per_position`,
/// `acc_per_premium_weight`).
pub(crate) const ACC_SCALE: u128 = 1_000_000_000_000;
/// The value (USDC base units) past which a collectible's premium weight stops
/// growing: $100,000. A collectible's share of the depositors' premium follows the
/// square root of its value up to here (`premium_weight_of`), the same above it, so
/// no single collectible, or a value set wrong, takes more of a draw's premium than
/// a $100,000 one.
pub const PREMIUM_WEIGHT_CAP_VALUE: u64 = 100_000_000_000;
/// One, in basis points.
pub(crate) const BPS: u128 = 10_000;

/// Ceiling on the depositors' premium: 15%.
pub const MAX_PREMIUM_BPS: u16 = 1_500;
/// Ceiling on the protocol fee: 3%.
pub const MAX_PROTOCOL_FEE_BPS: u16 = 300;
/// Ceiling on the keeper's share of each fee: half.
pub const MAX_KEEPER_SHARE_BPS: u16 = 5_000;
/// Ceiling on the keeper's allowance: 1,000 USDC (base units).
pub const MAX_KEEPER_ALLOWANCE: u64 = 1_000_000_000;
/// Ceiling on the keeper's margin, the lamports its refill floor adds to a
/// page's rent, 10 SOL.
pub const MAX_KEEPER_MARGIN: u64 = 10_000_000_000;
/// The least the keeper's refill floor ever comes to, 1 SOL. The floor is a new
/// page's rent plus the admin's margin, and the page's rent is most of what the
/// keeper lives on while it cannot refill (its swaps failing, the pool paused). As
/// rent falls (SIMD-0437) that cushion would shrink with it, so the floor never
/// goes under this. Fixed in the code, so no admin can raise what the keeper
/// may take.
pub const KEEPER_CUSHION: u64 = 1_000_000_000;
/// A value may move to at most VALUE_BAND_FACTOR times, or at least
/// 1/VALUE_BAND_FACTOR of, its value at the start of its current window of
/// VALUE_BAND_SECS. Bounds what a leaked price key can do in a day while
/// letting real market moves through.
pub const VALUE_BAND_SECS: i64 = 86_400;
pub const VALUE_BAND_FACTOR: u64 = 2;

/// In the draw, earning.
pub(crate) const LIVE: u8 = 0;
/// Valued and in custody, out of the draw: relisted, or valued while a pull was
/// pending. `reload_parked` puts it in the draw.
pub(crate) const PARKED: u8 = 1;
/// In custody but frozen or blocked by its issuer, out of the draw, value 0.
/// Leaves through `withdraw` once it can move.
pub(crate) const STUCK: u8 = 2;
/// Withdrawal requested: still in the draw and earning until `finish_withdraw`
/// completes it with no pull pending. Drawn before then, it settles like LIVE.
pub(crate) const LEAVING: u8 = 3;
/// Deposited and waiting for the price authority's first value (`set_value`).
/// Withdrawable meanwhile.
pub(crate) const PRICING: u8 = 4;
/// Drawn and now the player's, in custody and out of the draw, until the player
/// withdraws or relists it.
pub(crate) const HELD: u8 = 5;
/// In custody and out of the draw because its value fell under REST_BELOW_BPS of
/// the entry minimum (`rest`), its earnings paid. Still valued by the
/// price authority (within the daily factor, down to the pool's floor); a value
/// back at or above the resting line parks it, for `reload_parked` to put it back
/// in the draw. Withdrawable at once; it holds no pull back.
pub(crate) const RESTING: u8 = 6;
/// A collectible in the pool rests under this share of the entry minimum (half), and
/// comes back once valued at or above it again. One rule for every collectible
/// already in the pool (in the draw, relisted, resting): it is drawable at or above
/// the line; only a deposit from a wallet must reach the entry minimum itself. A
/// price moves only when the market does past the price check's tolerance, so one
/// near the line does not leave and come back with every small move.
pub const REST_BELOW_BPS: u64 = 5_000;
