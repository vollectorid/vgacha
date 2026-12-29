//! Accounts the program owns, and the admin's settings.

use crate::*;

// ---------------------------------------------------------------------------
// State

/// Settings the admin sets at initialisation and with `set_params`.
#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct Params {
    /// USDC token account that receives the protocol fees (`sweep_fees`).
    pub treasury: Pubkey,
    /// Key allowed to value collectibles (`set_value`).
    pub price_authority: Pubkey,
    /// Depositors' premium, in bps of a draw's expected value (the harmonic mean of
    /// the live values). A pull costs that value plus this premium plus the fee. The
    /// premium is shared by the square root of each collectible's value (see
    /// `Config::acc_per_premium_weight`).
    pub premium_bps: u16,
    /// Protocol fee, in bps of a draw's expected value.
    pub protocol_fee_bps: u16,
    /// Lowest value a collectible may have in the pool (USDC base units, at least 1 USDC).
    pub min_value: u64,
    /// Highest value a collectible may have in the pool (USDC base units).
    pub max_value: u64,
    /// Seconds a pull waits for its VRF proof before its beacon round draws it
    /// (60 to MAX_FULFILL_TIMEOUT_SECS).
    pub fulfill_timeout_secs: i64,
    /// While set: no deposits, new pulls, reloads, keeper refills or `strand_parked`.
    pub paused: bool,
    /// Pulls open only while at least this many collectibles are in the draw,
    /// besides those already claimed by pending pulls.
    pub min_free_collectibles: u32,
    /// Lowest first value for a deposited collectible (0 means `min_value`). At
    /// entry only: a collectible already in the pool stays in the draw down to
    /// half of it (REST_BELOW_BPS, the resting line) and rests under it, and a
    /// pulled collectible can be relisted at any value within the bounds (under
    /// the line it rests on its reload).
    pub min_entry_value: u64,
}

impl Params {
    pub(crate) fn validate(&self) -> Result<()> {
        require!(self.premium_bps <= MAX_PREMIUM_BPS, VGachaError::ParamOutOfRange);
        require!(self.protocol_fee_bps <= MAX_PROTOCOL_FEE_BPS, VGachaError::ParamOutOfRange);
        require!(self.min_value >= 1_000_000 && self.max_value >= self.min_value, VGachaError::ParamOutOfRange);
        // A weight must stay above zero (see weight_of).
        require!((self.max_value as u128) < WEIGHT_SCALE, VGachaError::ParamOutOfRange);
        require!(self.fulfill_timeout_secs >= 60 && self.fulfill_timeout_secs <= MAX_FULFILL_TIMEOUT_SECS, VGachaError::ParamOutOfRange);
        require!(self.min_free_collectibles >= 1, VGachaError::ParamOutOfRange);
        require!(self.min_entry_value <= self.max_value, VGachaError::ParamOutOfRange);
        // Fees swept into the pool's own vault would never leave it.
        require!(self.treasury != Pubkey::default() && self.treasury != Pubkey::find_program_address(&[VAULT_SEED], &crate::ID).0, VGachaError::ParamOutOfRange);
        Ok(())
    }
}

/// The pool's global state (PDA `[CONFIG_SEED]`).
#[account]
#[derive(InitSpace)]
pub struct Config {
    /// Holds admin powers; changed only by `propose_admin` + `accept_admin`.
    pub admin: Pubkey,
    pub usdc_mint: Pubkey,
    pub treasury: Pubkey,
    pub price_authority: Pubkey,
    /// The root account: page keys and per-page weights.
    pub root: Pubkey,
    /// VRF public key that proves pulls (`set_vrf_key`).
    pub vrf_public_key: [u8; 32],
    /// Slots per page, fixed at initialisation.
    pub page_slots: u32,
    pub premium_bps: u16,
    pub protocol_fee_bps: u16,
    pub min_value: u64,
    pub max_value: u64,
    pub fulfill_timeout_secs: i64,
    pub paused: bool,
    /// Collectibles in the draw (LIVE or LEAVING).
    pub active_count: u32,
    /// Pulls paid and not yet drawn.
    pub pending_requests: u32,
    /// Collectibles those pending pulls will draw.
    pub pending_collectibles: u32,
    /// Sum of the draw weights of the collectibles in the draw.
    pub total_weight: u64,
    /// Sum of the values of collectibles in custody that have one: in the draw,
    /// drawn and unsettled, HELD, PARKED and RESTING (not PRICING, nor STUCK, whose
    /// value is 0).
    pub total_value: u64,
    /// The expected price of every draw (what it costs, less the premium and the fee),
    /// accrued per position in the draw, scaled by ACC_SCALE; only ever grows.
    /// Shared equally, so by its draw each collectible is paid its value on
    /// average, whatever that value.
    pub acc_per_position: u128,
    /// Id the next pull will take.
    pub next_request_id: u64,
    /// Id of the next pull to draw. Pulls are drawn in order.
    pub next_fulfill_id: u64,
    pub bump: u8,
    pub authority_bump: u8,
    pub vault_bump: u8,
    pub rent_fund_bump: u8,
    pub min_free_collectibles: u32,
    /// Set by `propose_admin`; becomes the admin once it signs `accept_admin`.
    pub pending_admin: Pubkey,
    /// Collectibles waiting for their first value (PRICING): the price authority's queue.
    pub pricing_count: u32,
    /// See `Params::min_entry_value`.
    pub min_entry_value: u64,
    /// LEAVING positions, and since when the first of them has waited. New pulls
    /// wait for them for EXIT_PRIORITY_SECS when none is pending, and after
    /// QUEUE_GRACE_SECS until they go through (`ExitsFirst`).
    pub leaving_count: u32,
    pub leaving_since: i64,
    /// Releases recorded (`record_release`): the next one's index.
    pub release_count: u32,
    /// Key that may pause or freeze the pool at once (`guardian_pause`,
    /// `guardian_freeze`), outside the admin's time lock; it cannot unpause.
    /// `Pubkey::default()` when there is none.
    pub guardian: Pubkey,
    /// Protocol fees drawn and not yet swept to the treasury (`sweep_fees`). Kept in
    /// the vault so a closed or frozen treasury account can never block a draw.
    pub fees_owed: u64,
    /// Fee payer of Vollector's bot (draws, settlements, prices), refilled from the
    /// fees and the rent fund (see `set_keeper`). `Pubkey::default()` when there
    /// is none.
    pub keeper: Pubkey,
    /// Lamports added to a new page's rent to make the keeper's refill floor,
    /// which never comes to less than KEEPER_CUSHION (`refill_floor`).
    pub keeper_margin: u64,
    /// USDC the keeper may still be refilled with.
    pub keeper_allowance: u64,
    /// Cap on `keeper_allowance`.
    pub keeper_allowance_max: u64,
    /// Share of each fee drawn added to `keeper_allowance`; 0 disables refills.
    pub keeper_share_bps: u16,
    /// Reserved (zero).
    pub reserved: [u8; 2],
    /// PARKED collectibles waiting to re-enter the draw (`reload_parked`), and since
    /// when the first of the current run has waited. After QUEUE_GRACE_SECS new pulls
    /// wait for them (`ParkedFirst`).
    pub parked_count: u32,
    pub parked_since: i64,
    /// Collectibles HELD for their owners. Each may be relisted and take a slot
    /// again, so the rent fund keeps its slot share.
    pub held_count: u32,
    /// Incremented on every settings change (`set_params`, `guardian_pause`,
    /// `guardian_freeze`). `set_params` must name the current version, so a queued
    /// proposal can never undo a later change.
    pub settings_version: u32,
    /// Total held for depositors in `Owed` accounts (earnings a third-party payout
    /// could not deliver), until they `claim_owed`.
    pub owed_total: u64,
    /// End of the guardian freeze (unix seconds); zero or past when not frozen.
    /// Until then every instruction that moves a collectible, funds, a price or a
    /// draw is refused (`Frozen`).
    pub frozen_until: i64,
    /// When the price authority opened the current reprice window
    /// (`open_reprice_window`); zero when none is open. From REPRICE_GRACE_SECS
    /// after it until REPRICE_HOLD_SECS after it, new pulls are refused
    /// (`RepricesFirst`), so the queue drains and collectibles in the draw can be
    /// repriced under any stream of pulls.
    pub reprice_since: i64,
    /// When the last reprice window was ended early (`end_reprice_window`); one
    /// that ran its course ended at `reprice_since + REPRICE_HOLD_SECS`. The
    /// next may open only REPRICE_COOLDOWN_SECS after (`may_open_reprice_at`).
    pub reprice_ended: i64,
    /// When `set_params` last lifted a pause (unix seconds); zero if never. A
    /// strand's wait counts only from here (and from the end of a freeze), so the
    /// moment a pause ends nobody can strand what the pause kept from moving
    /// before the bot has reloaded or delivered it.
    pub resumed_at: i64,
    /// Collectibles RESTING. Each may come back and take a slot again, so the
    /// rent fund keeps its slot share (`rent_fund_reserve`).
    pub resting_count: u32,
    /// Reserved for future fields (zero).
    pub reserved_tail: [u8; 12],
    /// The depositors' premium of every draw, accrued per unit of premium weight,
    /// scaled by ACC_SCALE; only ever grows. A collectible in the draw is paid
    /// its premium weight (`premium_weight_of`: the square root of its value, up to
    /// PREMIUM_WEIGHT_CAP_VALUE) times what this grows by. Over its stay that
    /// averages the premium times its premium weight over the average one in the
    /// draw, as a share of its value: more for a pricier one, which waits longer
    /// to be drawn, less for a cheaper one, the premium itself across the pool.
    pub acc_per_premium_weight: u128,
    /// Sum of the premium weights of the collectibles in the draw (LIVE or LEAVING).
    pub total_premium_weight: u64,
}

impl Config {
    /// Fails with `Frozen` while the guardian freeze holds. Every instruction but
    /// the governance ones calls it first (see freeze_coverage).
    pub(crate) fn not_frozen(&self, now: i64) -> Result<()> {
        require!(!crate::helpers::frozen_at(self.frozen_until, now), VGachaError::Frozen);
        Ok(())
    }

    /// Whether a wait that began at `since` has run STRAND_AFTER_SECS of the
    /// pool's running time: counted from the latest of `since`, the end of the
    /// last pause and the end of the last freeze.
    pub(crate) fn strand_due(&self, since: i64, now: i64) -> bool {
        crate::helpers::strand_due(since, self.resumed_at, self.frozen_until, now)
    }

    /// Whether the guardian may freeze now: not while frozen, and only once the pool
    /// has been open FREEZE_OPEN_SECS since the last freeze ended.
    pub(crate) fn may_freeze(&self, now: i64) -> bool {
        crate::helpers::may_freeze_at(self.frozen_until, now)
    }

    /// The fees a sweep leaves owed: the keeper's allowance (none without a keeper).
    pub(crate) fn keeper_reserve(&self) -> u64 {
        if self.keeper == Pubkey::default() {
            return 0;
        }
        self.keeper_allowance
    }

    pub(crate) fn apply(&mut self, p: &Params) {
        self.treasury = p.treasury;
        self.price_authority = p.price_authority;
        self.premium_bps = p.premium_bps;
        self.protocol_fee_bps = p.protocol_fee_bps;
        self.min_value = p.min_value;
        self.max_value = p.max_value;
        self.fulfill_timeout_secs = p.fulfill_timeout_secs;
        self.paused = p.paused;
        self.min_free_collectibles = p.min_free_collectibles;
        self.min_entry_value = p.min_entry_value;
    }

    /// Price of one pull: the harmonic mean of the live values (a draw's expected
    /// value), plus the depositors' premium and the fee.
    pub fn pull_price(&self) -> Result<u64> {
        require!(self.total_weight > 0, VGachaError::NotEnoughCollectibles);
        // Constant-step division (helpers::div_u128_u64), so what a player signs
        // (request_pull) costs the same compute whatever the pool's numbers. The
        // draw (fulfill_pull, sent by the bot) also divides natively; its compute
        // may vary, which costs only the bot's simulation margin.
        let h = crate::helpers::div_u128_u64(self.active_count as u128 * WEIGHT_SCALE, self.total_weight).ok_or(VGachaError::Overflow)?;
        let p = crate::helpers::div_u128_small(h as u128 * (BPS + self.premium_bps as u128 + self.protocol_fee_bps as u128), BPS as u64);
        u64::try_from(p).map_err(|_| error!(VGachaError::Overflow))
    }

    /// The protocol's part of `price` (the fee's share of the premium-and-fee markup).
    pub(crate) fn fee_of(&self, price: u64) -> u64 {
        self.markup_part(price, self.protocol_fee_bps)
    }

    /// The depositors' premium within `price` (the premium's share of the markup).
    pub(crate) fn premium_of(&self, price: u64) -> u64 {
        self.markup_part(price, self.premium_bps)
    }

    /// `price` times `bps` over the whole markup (BPS plus premium plus fee), rounded
    /// down, so the premium and the fee never add up to more than their share.
    fn markup_part(&self, price: u64, bps: u16) -> u64 {
        let markup = BPS + self.premium_bps as u128 + self.protocol_fee_bps as u128;
        crate::helpers::div_u128_small(price as u128 * bps as u128, markup as u64) as u64
    }
}

/// One deposited collectible (PDA `[POSITION_SEED, asset]`), from deposit until it leaves custody.
#[account]
#[derive(InitSpace)]
pub struct Position {
    /// Its owner: the depositor, or the player once drawn and settled.
    pub depositor: Pubkey,
    /// The Core asset, or the pNFT's mint.
    pub asset: Pubkey,
    /// Collection recorded at deposit.
    pub collection: Pubkey,
    /// Value in USDC base units, set by the price authority: what it sells for on
    /// average, and its odds (weight = 1 / value). Zero while PRICING or STUCK.
    pub value: u64,
    /// Draw weight: WEIGHT_SCALE / value.
    pub weight: u64,
    /// Page index and slot while in the draw.
    pub page: u32,
    pub slot: u16,
    /// PRICING, LIVE, LEAVING, PARKED, HELD, STUCK or RESTING (see constants).
    pub status: u8,
    /// `acc_per_position` at its last claim or entry into the draw.
    pub entry_acc: u128,
    pub bump: u8,
    /// KIND_CORE or KIND_PNFT.
    pub kind: u8,
    /// Start of the value's current day and the value then. A new value stays
    /// within VALUE_BAND_FACTOR of it until the day is over.
    pub band_start: i64,
    pub band_base: u64,
    /// When it started waiting as LEAVING or PARKED; 0 otherwise.
    pub waiting_since: i64,
    /// Lowest value its depositor accepts for entering the draw (USDC base units,
    /// 0 for any the pool allows). A lower first value is refused. Once PARKED, also
    /// the floor for later values until it is in the draw (with the entry minimum).
    /// Cleared when drawn and when it comes back from a rest.
    pub accept_min: u64,
    /// `acc_per_premium_weight` at its last claim or entry into the draw, or when a
    /// new value changed its premium weight.
    pub entry_premium_acc: u128,
    /// Premium earned at its earlier premium weights while in the draw (a new value
    /// changes the weight, and what was earned at the old one is kept here), paid
    /// with its next earnings.
    pub premium_carry: u64,
}

impl Position {
    /// STUCK: in custody, out of the draw, valued at nothing, its wait over, until a
    /// later `withdraw` finds its issuer has let it move again.
    pub(crate) fn make_stuck(&mut self) {
        self.status = STUCK;
        self.value = 0;
        self.waiting_since = 0;
    }
}

/// A collection admitted to the pool (PDA `[ALLOWED_SEED, collection]`).
#[account]
#[derive(InitSpace)]
pub struct AllowedCollection {
    pub collection: Pubkey,
    pub kind: u8,
    pub bump: u8,
    /// Reserved for future fields (zero).
    pub reserved: [u8; 32],
}

/// One collectible drawn by a pull, and whether it is settled.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace)]
pub struct Draw {
    pub asset: Pubkey,
    pub settled: bool,
}

pub(crate) const REQ_AWAITING: u8 = 0;
pub(crate) const REQ_DRAWN: u8 = 1;

/// A depositor's earnings that a third-party payout (settlement, completed
/// withdrawal, strand, eviction) could not deliver, because its associated USDC
/// account is frozen or handed to another owner. Claimed with `claim_owed` into
/// any USDC account of the depositor's. Created by the first such payout at the
/// sender's cost, and never closed.
#[account]
#[derive(InitSpace)]
pub struct Owed {
    pub depositor: Pubkey,
    pub amount: u64,
    pub bump: u8,
    pub reserved: [u8; 32],
}

/// A player's pull counter (PDA `[PLAYER_SEED, player]`). Each pull must carry
/// `next_nonce`, so a resent pull is refused (`StaleNonce`) and never paid twice,
/// even after its request has closed. Created by the player's first pull.
#[account]
#[derive(InitSpace)]
pub struct PlayerState {
    pub next_nonce: u64,
    pub bump: u8,
}

/// A paid pull (PDA `[PULL_SEED, player, nonce]`), open until every draw is settled and the refund paid.
#[account]
#[derive(InitSpace)]
pub struct PullRequest {
    /// Sequential id; pulls are drawn in id order.
    pub id: u64,
    /// The player.
    pub player: Pubkey,
    /// Draws requested until drawn, then draws made.
    pub count: u8,
    /// Price per pull when paid.
    pub unit_price: u64,
    /// Amount paid in until drawn, then the amount charged.
    pub price: u64,
    /// The protocol fee within the amount charged.
    pub fee: u64,
    /// REQ_AWAITING (0) or REQ_DRAWN (1).
    pub status: u8,
    /// VRF input, fixed at payment.
    pub alpha: [u8; 32],
    pub requested_at: i64,
    pub drawn_at: i64,
    /// Draws settled so far.
    pub settled_count: u8,
    /// The collectibles drawn, in order.
    pub draws: [Draw; MAX_PULLS],
    pub bump: u8,
    /// The player's choice that, with the player, addresses this account. Not the
    /// id, which a player cannot know for sure when signing while others pull.
    pub nonce: u64,
    /// Drawn collectibles valued at most this (USDC base units, 0 for none) are
    /// relisted for the player at settlement.
    pub auto_relist_max: u64,
    /// The slot it was paid in, whose hash seeds the proven draw.
    pub requested_slot: u64,
    /// Most the player agreed to pay per draw, and what it paid in per draw. A draw
    /// whose price would be more is not made, and is refunded.
    pub max_unit_price: u64,
    /// Paid in and not charged (USDC base units), owed back to the player once
    /// drawn (`refund_pull`, permissionless).
    pub refund: u64,
    /// `acc_per_position` and `acc_per_premium_weight` at each draw, where the drawn
    /// depositor's earnings stop.
    pub draw_acc: [u128; MAX_PULLS],
    pub draw_premium_acc: [u128; MAX_PULLS],
    /// Draws requested. `count` is the draws made, fewer if the price rose past
    /// `max_unit_price` first.
    pub requested_count: u8,
    /// The slot its time to be proven ends at the latest (SlotHashes' length after
    /// `requested_slot`, whose hash the proof needs), and the first whose hash may
    /// seed the fallback.
    pub fallback_slot: u64,
    /// Lamports set aside for whoever draws the pull without a proof
    /// (`fulfill_beacon`, `fulfill_fallback`). If the proof comes, it returns to the player when the
    /// request closes.
    pub tip: u64,
    /// The fallback's window in slots: the SlotHashes length when paid (`fallback_seed_within`).
    pub fallback_window: u64,
    /// Reserved for future fields (zero), so a pull open across an upgrade keeps its
    /// size. Its rent returns to the player with the rest.
    pub reserved: [u8; 64],
}

impl PullRequest {
    /// Whether its time to be proven still runs: until its beacon round is due by the
    /// chain's clock (`beacon_round`), and by slots (`fallback_slot`). Once it is over
    /// no proof is taken, and only then may the beacon or the fallback draw it, so no
    /// pull has two draws open, nor any time between them with none.
    pub(crate) fn can_be_proven(&self, timeout_secs: i64, clock: &Clock) -> bool {
        clock.slot < self.fallback_slot && clock.unix_timestamp < beacon::due_at(beacon_round(self.requested_at, timeout_secs))
    }
}

/// A permanent record of one program release (PDA `[RELEASE_SEED, index]`),
/// written by the upgrade authority in the same proposal as the upgrade, so the
/// notes are public for the whole time lock. `binary_hash` is checked against
/// the buffer deployed from, so anyone can rebuild `commit` and compare.
#[account]
#[derive(InitSpace)]
pub struct Release {
    /// 0 for the first release, then one more each.
    pub index: u32,
    /// Version string, UTF-8 ("1.4.0"), zero-padded.
    pub version: [u8; 16],
    /// The git commit of its source (SHA-1).
    pub commit: [u8; 20],
    /// SHA-256 of the program binary, as solana-verify computes it (the
    /// buffer's bytes after its header, trailing zeros dropped).
    pub binary_hash: [u8; 32],
    /// The buffer it was deployed from.
    pub buffer: Pubkey,
    /// What changed and why, in plain words.
    #[max_len(280)]
    pub notes: String,
    /// Unix time it was recorded.
    pub recorded_at: i64,
    /// Slot it was recorded in.
    pub recorded_slot: u64,
    pub bump: u8,
}

/// The draw's top level: each page's total weight (a Fenwick tree over pages) and the page keys.
#[account(zero_copy)]
#[repr(C)]
pub struct Root {
    pub page_count: u32,
    pub _pad: u32,
    pub tree: [u64; MAX_PAGES + 1],
    pub pages: [[u8; 32]; MAX_PAGES],
}

impl Root {
    pub const SPACE: usize = 8 + core::mem::size_of::<Root>();
}

/// One page of collectibles: a Fenwick tree of slot weights, the collectible in
/// each slot, and a stack of freed slots for reuse.
#[account(zero_copy)]
#[repr(C)]
pub struct Page {
    /// Its index in the root.
    pub index: u32,
    /// Slots used at least once; slots from here on were never used.
    pub next_unused: u16,
    /// Freed slots on the `free` stack.
    pub free_len: u16,
    pub tree: [u64; PAGE_CAP + 1],
    pub occupant: [[u8; 32]; PAGE_CAP],
    pub free: [u16; PAGE_CAP],
}

impl Page {
    pub const SPACE: usize = 8 + core::mem::size_of::<Page>();

    /// A slot for a new collectible: a freed one first, else a never-used one
    /// (`fresh`), whose rent share a deposit paid.
    pub(crate) fn allocate(&mut self, page_slots: u32) -> Result<(u16, bool)> {
        if self.free_len > 0 {
            self.free_len -= 1;
            return Ok((self.free[self.free_len as usize], false));
        }
        require!((self.next_unused as u32) < page_slots, VGachaError::PageFull);
        self.next_unused += 1;
        Ok((self.next_unused - 1, true))
    }

    /// Push a freed slot for reuse.
    pub(crate) fn release(&mut self, slot: u16) -> Result<()> {
        require!((self.free_len as usize) < PAGE_CAP, VGachaError::Overflow);
        self.free[self.free_len as usize] = slot;
        self.free_len += 1;
        Ok(())
    }
}
