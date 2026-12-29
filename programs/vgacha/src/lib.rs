//! VGacha: a single on-chain gacha pool for tokenized collectibles, operated by
//! Vollector.
//!
//! DEPOSITORS put in collectibles of admitted collections (Metaplex Core assets or
//! Token Metadata pNFTs); no money goes in. The price authority values each one
//! from an off-chain price feed (`set_value`), which puts it in the draw. A
//! collectible's value (USDC base units) sets both:
//!
//!   - its odds: weight = 1 / value;
//!   - the pull price: a draw's expected value, the harmonic mean of the live
//!     values, plus the depositors' premium (`premium_bps`) and the protocol fee
//!     (`protocol_fee_bps`).
//!
//! PLAYERS pull 1 to 10 collectibles at a time. Each draw is charged the pool's
//! price as it stands at that draw (earlier draws already removed), never more
//! than the player's `max_unit_price`; the rest of what was paid in is refunded
//! (`refund_pull`). Of each charge, the fee is owed to the treasury and the rest
//! goes to the positions in the draw: the expected value split equally, and the
//! premium by the square root of each value (`premium_weight_of`). A position is
//! drawn with probability (1/V) / sum(1/V) and then loses V, so every position has
//! the same expected loss per draw, which its equal share pays for, and the
//! premium on top.
//!
//! A drawn collectible becomes the player's when the draw is settled (`settle`,
//! permissionless) and stays in custody until the player withdraws or relists it.
//! Its previous depositor receives its earnings and its position's rent.
//!
//! VALUES move by at most VALUE_BAND_FACTOR either way per day, which bounds what
//! a leaked price key can do; the admin can replace the key (`set_params`).
//!
//! RANDOMNESS is ECVRF-EDWARDS25519-SHA512-TAI (RFC 9381), verified on chain
//! (`ecvrf.rs`) against the pool's VRF key (`set_vrf_key`). The VRF input is fixed
//! when the player pays, and one proof yields every draw of a multi-pull. Pulls
//! resolve in request order, and while any pull is pending the draw does not
//! change (nothing enters, leaves or is reweighted). A pull not proven in time is
//! drawn from a round of drand's public beacon fixed when it was paid
//! (`fulfill_beacon`, `beacon.rs`), whose signature is verified on chain and is the
//! same whoever sends it and whenever. Should the beacon itself stop, a slot hash
//! draws the pull an hour later (`fulfill_fallback`). It is never refunded.
//!
//! CAPACITY: collectibles live in pages of `page_slots` slots. The root holds a
//! Fenwick tree of page weights and each page one of slot weights, so a draw is
//! O(log n). Every deposit pays a slot's share of a page's rent into the rent fund,
//! which pays for new pages. When the chain's rent falls, what the root and the
//! pages hold above their minimum goes back to the fund (`reclaim_rent`).
//!
//! PARKED collectibles (relisted, or valued while a pull was pending) re-enter the
//! draw through `reload_parked`, callable by anyone once no pull is pending.
//!
//! REPRICES of collectibles in the draw also need a moment with no pull pending;
//! the price authority can ask for one (`open_reprice_window`, bounded in length
//! and frequency), and new pulls wait meanwhile (`RepricesFirst`).

use anchor_lang::prelude::*;
use solana_sha256_hasher::hashv;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program::{invoke, invoke_signed};
use anchor_lang::system_program;
use anchor_lang::compat::solana_sysvar::last_restart_slot::LastRestartSlot;
use anchor_spl::associated_token::{get_associated_token_address, AssociatedToken};
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};
use core_state::CollectibleState;

pub mod beacon;
pub mod constants;
pub mod contexts;
pub mod core_cpi;
pub mod core_state;
pub mod ecvrf;
pub mod errors;
pub mod events;
pub(crate) mod helpers;
pub mod state;
pub mod tm;
pub(crate) mod tree;
// Formal proofs of the arithmetic (cargo kani --lib), and what they share with the tests.
#[cfg(kani)]
mod proofs;
#[cfg(any(test, kani))]
mod test_support;
// Tests of the helpers and accounts, property tests of the arithmetic the proofs cover, the
// beacon's arithmetic against arkworks', the guardian freeze's coverage, the VRF key's proof of possession and the SDK's seed vectors.
#[cfg(test)] mod tests;
#[cfg(test)] mod props;
#[cfg(test)] mod beacon_tests;
#[cfg(test)] mod freeze_coverage;
#[cfg(test)] mod vrf_key_possession;
#[cfg(test)] mod seed_vectors;

pub use constants::*;
pub use contexts::*;
pub use errors::*;
pub use events::*;
pub use state::*;
pub(crate) use core_cpi::*;
pub(crate) use helpers::*;
pub(crate) use tree::*;

declare_id!("VGacha7NWJ7bmy5RN4F2UhW1sbUugBKjyftr6RbmaRc");

// security.txt embedded in the binary, shown by explorers. Keep in sync with
// security.json (the same contacts and links, in the Program Metadata program).
#[cfg(not(feature = "no-entrypoint"))]
solana_security_txt::security_txt! {
    name: "VGacha",
    project_url: "https://vollector.id/vgacha",
    contacts: "email:hi@vollector.id,twitter:vollectorid",
    policy: "https://github.com/vollectorid/vgacha/blob/main/SECURITY.md",
    preferred_languages: "en",
    source_code: "https://github.com/vollectorid/vgacha",
    source_release: concat!("v", env!("CARGO_PKG_VERSION")),
    auditors: "None"
}

#[program]
pub mod vgacha {
    use super::*;

    /// One-time setup by the program's upgrade authority. `root` and `page0` are
    /// zero-filled program-owned accounts created beforehand (too large for a CPI).
    /// `page_slots` is a power of two in [8, PAGE_CAP] and cannot change later.
    /// `vrf_key_proof` is the VRF key's proof over `vrf_key_alpha` (see set_vrf_key).
    pub fn initialize(ctx: Context<Initialize>, params: Params, vrf_public_key: [u8; 32], page_slots: u32, vrf_key_proof: [u8; 80]) -> Result<()> {
        params.validate()?;
        vrf_key_proven(&vrf_public_key, &vrf_key_proof)?;
        require!(
            page_slots >= 8 && page_slots as usize <= PAGE_CAP && page_slots.is_power_of_two(),
            VGachaError::ParamOutOfRange
        );
        let cfg = &mut ctx.accounts.config;
        cfg.admin = ctx.accounts.admin.key();
        // All amounts are USDC base units with 6 decimals, so check the mint.
        require!(ctx.accounts.usdc_mint.decimals == 6, VGachaError::ParamOutOfRange);
        cfg.usdc_mint = ctx.accounts.usdc_mint.key();
        cfg.root = ctx.accounts.root.key();
        cfg.vrf_public_key = vrf_public_key;
        cfg.page_slots = page_slots;
        cfg.apply(&params);
        cfg.bump = ctx.bumps.config;
        cfg.authority_bump = ctx.bumps.authority;
        cfg.vault_bump = ctx.bumps.vault;
        cfg.rent_fund_bump = ctx.bumps.rent_fund;

        let mut root = ctx.accounts.root.load_init()?;
        root.page_count = 1;
        root.pages[0] = ctx.accounts.page0.key().to_bytes();
        let mut page = ctx.accounts.page0.load_init()?;
        page.index = 0;

        // The rent fund is a system-owned PDA, so give it its rent-exempt minimum now.
        let min = Rent::get()?.minimum_balance(0);
        if ctx.accounts.rent_fund.lamports() < min {
            system_program::transfer(
                CpiContext::new(ctx.accounts.system_program.key(), system_program::Transfer {
                    from: ctx.accounts.admin.to_account_info(),
                    to: ctx.accounts.rent_fund.to_account_info(),
                }),
                min - ctx.accounts.rent_fund.lamports(),
            )?;
        }
        Ok(())
    }

    /// Update the economics, treasury, price authority and pause flag, within the
    /// ceilings in `constants` (admin only). `expected_version` must equal the
    /// config's `settings_version`.
    pub fn set_params(ctx: Context<AdminOnly>, params: Params, expected_version: u32) -> Result<()> {
        params.validate()?;
        // Reject a proposal built on stale settings. One queued in a time lock while
        // the guardian paused (or another change landed) would revert that change.
        let cfg = &ctx.accounts.config;
        require!(expected_version == cfg.settings_version, VGachaError::StaleSettings);
        // Pending pulls depend on the timeout (their deadlines) and on the premium
        // and fee (their per-draw price), so those cannot change while any is pending.
        require!(cfg.pending_requests == 0 || (params.fulfill_timeout_secs == cfg.fulfill_timeout_secs
            && params.premium_bps == cfg.premium_bps && params.protocol_fee_bps == cfg.protocol_fee_bps), VGachaError::DrawPending);
        // Lifting a pause restarts every strand's wait (`strand_due`).
        if cfg.paused && !params.paused {
            ctx.accounts.config.resumed_at = Clock::get()?.unix_timestamp;
        }
        ctx.accounts.config.apply(&params);
        ctx.accounts.config.settings_version = ctx.accounts.config.settings_version.wrapping_add(1);
        Ok(())
    }

    /// Record a release of the program (see `Release`): version, commit, notes and
    /// the hash of the code in `buffer`, which must equal `binary_hash`. Upgrade
    /// authority only. Meant to run in the same multisig proposal as the upgrade, so
    /// the notes are public for the whole time lock (the loader does not enforce it).
    pub fn record_release(ctx: Context<RecordRelease>, version: [u8; 16], commit: [u8; 20], binary_hash: [u8; 32], notes: String) -> Result<()> {
        require!(version[0] != 0 && commit != [0u8; 20] && !notes.is_empty() && notes.len() <= MAX_RELEASE_NOTES, VGachaError::BadRelease);
        let buffer = &ctx.accounts.buffer;
        require_keys_eq!(*buffer.owner, UPGRADEABLE_LOADER_ID, VGachaError::BadRelease);
        let data = buffer.try_borrow_data()?;
        // UpgradeableLoaderState::Buffer (tag 1) with this authority.
        require!(data.len() > BUFFER_HEADER && data[..4] == [1, 0, 0, 0] && data[4] == 1
            && data[5..BUFFER_HEADER] == ctx.accounts.authority.key().to_bytes(), VGachaError::BadRelease);
        let mut end = data.len();
        while end > BUFFER_HEADER && data[end - 1] == 0 { end -= 1; }
        require!(hashv(&[&data[BUFFER_HEADER..end]]).to_bytes() == binary_hash, VGachaError::BadRelease);
        drop(data);

        let cfg = &mut ctx.accounts.config;
        let clock = Clock::get()?;
        let r = &mut ctx.accounts.release;
        r.index = cfg.release_count;
        r.version = version;
        r.commit = commit;
        r.binary_hash = binary_hash;
        r.buffer = buffer.key();
        r.notes = notes;
        r.recorded_at = clock.unix_timestamp;
        r.recorded_slot = clock.slot;
        r.bump = ctx.bumps.release;
        cfg.release_count += 1;
        emit!(ReleaseRecorded { index: r.index, version, commit, binary_hash, buffer: r.buffer });
        Ok(())
    }

    /// Replace the VRF public key (a leaked key, or a new operator). Admin only, and
    /// only with no pull pending, so every pull is proven under the key it was paid
    /// under. `vrf_key_proof` is the new key's proof over `vrf_key_alpha`, so a key
    /// whose secret nobody holds cannot be set.
    pub fn set_vrf_key(ctx: Context<AdminOnly>, vrf_public_key: [u8; 32], vrf_key_proof: [u8; 80]) -> Result<()> {
        let cfg = &mut ctx.accounts.config;
        require!(cfg.pending_requests == 0, VGachaError::DrawPending);
        vrf_key_proven(&vrf_public_key, &vrf_key_proof)?;
        let previous = cfg.vrf_public_key;
        cfg.vrf_public_key = vrf_public_key;
        emit!(VrfKeyChanged { previous, key: vrf_public_key });
        Ok(())
    }

    /// Set the guardian (`Pubkey::default()` for none): a key that can only pause or
    /// freeze the pool, at once, without the admin's time lock. Admin only. Only the
    /// admin can unpause.
    pub fn set_guardian(ctx: Context<AdminOnly>, guardian: Pubkey) -> Result<()> {
        let cfg = &mut ctx.accounts.config;
        let previous = cfg.guardian;
        cfg.guardian = guardian;
        emit!(GuardianChanged { previous, guardian });
        Ok(())
    }

    /// Send the fees owed to the treasury named in the config. Permissionless. The
    /// keeper's allowance stays owed for `refill_keeper`.
    pub fn sweep_fees(ctx: Context<SweepFees>) -> Result<()> {
        // Refused while the guardian freeze holds.
        ctx.accounts.config.not_frozen(Clock::get()?.unix_timestamp)?;
        let a = &mut *ctx.accounts;
        // Keep the keeper's allowance owed, so a sweep never leaves it nothing to be refilled from.
        let (amount, keep) = sweep_split(a.config.fees_owed, a.config.keeper_reserve());
        a.config.fees_owed = keep;
        pay_from_vault(&a.token_program, &a.vault, &a.treasury.to_account_info(), &a.authority, a.config.authority_bump, amount)?;
        emit!(FeesSwept { amount, treasury: a.treasury.key() });
        Ok(())
    }

    /// Configure the keeper (the fee payer of Vollector's bot) and its refills:
    /// `share_bps` of every fee drawn accrues to its allowance, up to
    /// `allowance_max`, and `refill_keeper` may pay it while its SOL balance is below
    /// a new page's rent plus `margin` lamports, or KEEPER_CUSHION if that is more. A
    /// `share_bps` of 0 disables refills.
    /// Changing or clearing the keeper resets its allowance. Admin only.
    pub fn set_keeper(ctx: Context<AdminOnly>, keeper: Pubkey, margin: u64, share_bps: u16, allowance_max: u64) -> Result<()> {
        require!(margin <= MAX_KEEPER_MARGIN && share_bps <= MAX_KEEPER_SHARE_BPS && allowance_max <= MAX_KEEPER_ALLOWANCE, VGachaError::ParamOutOfRange);
        // A wallet: never one of the pool's own PDAs.
        require!(![RENT_FUND_SEED, AUTHORITY_SEED, VAULT_SEED, CONFIG_SEED].iter()
            .any(|seed| keeper == Pubkey::find_program_address(&[seed], &crate::ID).0), VGachaError::ParamOutOfRange);
        let cfg = &mut ctx.accounts.config;
        if keeper != cfg.keeper || keeper == Pubkey::default() || share_bps == 0 {
            cfg.keeper_allowance = 0;
        }
        cfg.keeper = keeper;
        cfg.keeper_margin = margin;
        cfg.keeper_share_bps = share_bps;
        cfg.keeper_allowance_max = allowance_max;
        cfg.keeper_allowance = cfg.keeper_allowance.min(allowance_max);
        emit!(KeeperSet { keeper, margin, share_bps, allowance_max });
        Ok(())
    }

    /// Pay the keeper up to `amount` USDC of the fees owed, capped by its allowance,
    /// into its associated USDC account (the bot swaps it for SOL). Only while the
    /// keeper's SOL balance is under its floor and the pool is not paused, and only
    /// once the rent fund's surplus is spent (`take_rent_surplus`). Permissionless.
    pub fn refill_keeper(ctx: Context<RefillKeeper>, amount: u64) -> Result<()> {
        // Refused while the guardian freeze holds.
        ctx.accounts.config.not_frozen(Clock::get()?.unix_timestamp)?;
        let a = &mut *ctx.accounts;
        require!(!a.config.paused, VGachaError::Paused);
        require!(a.config.keeper != Pubkey::default() && a.config.keeper_share_bps > 0, VGachaError::KeeperNotSet);
        let lamports = a.keeper.lamports();
        // The floor is a new page's rent at the current rent (the keeper fronts it in
        // add_page) plus the admin's margin, never under KEEPER_CUSHION, and on top
        // of that whatever the rent fund lacks for the next page.
        let rent = Rent::get()?;
        let page_rent = rent.minimum_balance(Page::SPACE);
        let short = page_rent.saturating_add(rent.minimum_balance(0)).saturating_sub(a.rent_fund.lamports());
        let floor = refill_floor(page_rent, a.config.keeper_margin).saturating_add(short);
        require!(lamports < floor, VGachaError::KeeperNotLow);
        // The rent fund's surplus goes first (take_rent_surplus, possibly in the same
        // transaction); the fees go to the keeper only once it is spent.
        require!(a.rent_fund.lamports() <= rent_fund_reserve(&a.config, &rent)?, VGachaError::RentSurplusFirst);
        let amount = refill_amount(amount, a.config.keeper_allowance, a.config.fees_owed);
        require!(amount > 0, VGachaError::NoFeesOwed);
        a.config.fees_owed = a.config.fees_owed.checked_sub(amount).ok_or(VGachaError::Overflow)?;
        a.config.keeper_allowance = a.config.keeper_allowance.checked_sub(amount).ok_or(VGachaError::Overflow)?;
        pay_from_vault(&a.token_program, &a.vault, &a.keeper_usdc.to_account_info(), &a.authority, a.config.authority_bump, amount)?;
        emit!(KeeperRefilled { keeper: a.config.keeper, amount, lamports, allowance_left: a.config.keeper_allowance });
        Ok(())
    }

    /// Withdraw the signer's `Owed` balance (earnings a third-party payout could not
    /// deliver) to any USDC account it owns. Works while paused.
    pub fn claim_owed(ctx: Context<ClaimOwed>) -> Result<()> {
        // Refused while the guardian freeze holds.
        ctx.accounts.config.not_frozen(Clock::get()?.unix_timestamp)?;
        let a = &mut *ctx.accounts;
        let amount = a.owed.amount;
        require!(amount > 0, VGachaError::NothingOwed);
        a.owed.amount = 0;
        a.config.owed_total = a.config.owed_total.checked_sub(amount).ok_or(VGachaError::Overflow)?;
        pay_from_vault(&a.token_program, &a.vault, &a.depositor_usdc.to_account_info(), &a.authority, a.config.authority_bump, amount)?;
        emit!(OwedClaimed { depositor: a.depositor.key(), amount });
        Ok(())
    }

    /// Refill the keeper in SOL from the rent fund's surplus, before any fees (`refill_keeper`).
    /// The surplus builds because every deposit pays a slot share, even into a freed slot. Only
    /// while refills are on, the pool is not paused and the keeper, a system wallet, holds under
    /// its floor (`refill_floor`). Pays only what is above its reserve (`rent_fund_reserve`), and
    /// at most what brings the keeper to its floor plus one margin. Permissionless.
    pub fn take_rent_surplus(ctx: Context<TakeRentSurplus>, amount: u64) -> Result<()> {
        // Refused while the guardian freeze holds.
        ctx.accounts.config.not_frozen(Clock::get()?.unix_timestamp)?;
        let a = &mut *ctx.accounts;
        require!(!a.config.paused, VGachaError::Paused);
        // Disabled together with refill_keeper (set_keeper).
        require!(a.config.keeper != Pubkey::default() && a.config.keeper_share_bps > 0, VGachaError::KeeperNotSet);
        // A system-owned wallet, never the fund itself.
        require!(a.keeper.owner == &system_program::ID && a.keeper.key() != a.rent_fund.key(), VGachaError::KeeperNotSet);
        let rent = Rent::get()?;
        let page_rent = rent.minimum_balance(Page::SPACE);
        let lamports = a.keeper.lamports();
        let floor = refill_floor(page_rent, a.config.keeper_margin);
        require!(lamports < floor, VGachaError::KeeperNotLow);
        let reserve = rent_fund_reserve(&a.config, &rent)?;
        // At most what brings the keeper to its floor plus one margin, a refill and never a drain.
        let amount = rent_surplus(amount.min(floor.saturating_add(a.config.keeper_margin).saturating_sub(lamports)), a.rent_fund.lamports(), reserve);
        require!(amount > 0, VGachaError::NoRentSurplus);
        let seeds: &[&[u8]] = &[RENT_FUND_SEED, &[a.config.rent_fund_bump]];
        system_program::transfer(
            CpiContext::new_with_signer(a.system_program.key(), system_program::Transfer {
                from: a.rent_fund.to_account_info(),
                to: a.keeper.to_account_info(),
            }, &[seeds]),
            amount,
        )?;
        emit!(KeeperRefilledFromRent { keeper: a.config.keeper, amount, lamports, fund_left: a.rent_fund.lamports() });
        Ok(())
    }

    /// Return to the rent fund what the root and the pages hold above their
    /// rent-exempt minimum at the chain's current rent. Each was funded at the
    /// rent of its day, and rent falls (SIMD-0437: from 6,960 to 696 lamports a
    /// byte, in steps; 2,575 in December 2026). Without this, what a page (about 172 KB) or
    /// the root holds above its minimum could never come back. The root always
    /// gives up its excess; `remaining_accounts` holds any number of pages
    /// (writable, each once), each checked (`page_of_root`: owned by this
    /// program, a Page by its discriminator, the key the root lists at its
    /// index). Each account is left exactly at its minimum, never under it, and
    /// every lamport goes to the rent fund, whose surplus pays the keeper first
    /// (`take_rent_surplus`). Refused (`NothingToReclaim`) when nothing given is
    /// above its minimum. Permissionless.
    ///
    /// It moves only the pool's own rent, never a user's funds, so it runs while
    /// paused. It is refused while frozen all the same, like every instruction
    /// that moves lamports. Nothing is lost by waiting (the lamports stay where
    /// they are), and a fault in it could not be used during a freeze.
    pub fn reclaim_rent<'info>(ctx: Context<'info, ReclaimRent<'info>>) -> Result<()> {
        // Refused while the guardian freeze holds.
        ctx.accounts.config.not_frozen(Clock::get()?.unix_timestamp)?;
        let rent = Rent::get()?;
        let fund = ctx.accounts.rent_fund.to_account_info();
        let mut amount = reclaim_excess(&ctx.accounts.root.to_account_info(), &fund, &rent)?;
        let mut accounts = u32::from(amount > 0);
        let root = ctx.accounts.root.load()?;
        let pages = ctx.remaining_accounts;
        for (i, page) in pages.iter().enumerate() {
            page_of_root(page, &root.pages, root.page_count)?;
            // Each page once: a page passed twice is refused rather than skipped.
            require!(pages[..i].iter().all(|p| p.key() != page.key()), VGachaError::WrongPage);
            let moved = reclaim_excess(page, &fund, &rent)?;
            amount = amount.checked_add(moved).ok_or(VGachaError::Overflow)?;
            accounts += u32::from(moved > 0);
        }
        require!(amount > 0, VGachaError::NothingToReclaim);
        emit!(RentReclaimed { amount, accounts, fund: fund.lamports() });
        Ok(())
    }

    /// Grow one of the program's accounts to its type's current size, zero-filling
    /// the new bytes. Upgrades only append fields (zero reads as "none"), so older
    /// accounts are grown in place with no migration. Permissionless; the payer
    /// covers the added rent. The type is read from the discriminator; zero-copy
    /// accounts (root, pages) and accounts already at full size are refused.
    pub fn grow_account(ctx: Context<GrowAccount>) -> Result<()> {
        let target = &ctx.accounts.target;
        let (have, want) = {
            let data = target.try_borrow_data()?;
            let want = data.get(..8).and_then(account_space).ok_or_else(|| error!(VGachaError::NothingToGrow))?;
            (data.len(), want)
        };
        require!(have < want, VGachaError::NothingToGrow);
        let need = Rent::get()?.minimum_balance(want).saturating_sub(target.lamports());
        if need > 0 {
            system_program::transfer(
                CpiContext::new(ctx.accounts.system_program.key(), system_program::Transfer {
                    from: ctx.accounts.payer.to_account_info(),
                    to: target.to_account_info(),
                }),
                need,
            )?;
        }
        target.to_account_info().resize(want)?;
        emit!(AccountGrown { account: target.key(), from: have as u32, to: want as u32 });
        Ok(())
    }

    /// Pause the pool (guardian only): no deposits, new pulls, reloads, keeper refills or
    /// `strand_parked` until the admin unpauses it. Withdrawals, claims, pending draws and
    /// settlements go on, so a pause never traps a collectible or funds. See `guardian_freeze`.
    pub fn guardian_pause(ctx: Context<GuardianOnly>) -> Result<()> {
        ctx.accounts.config.paused = true;
        ctx.accounts.config.settings_version = ctx.accounts.config.settings_version.wrapping_add(1);
        emit!(PoolPaused { guardian: ctx.accounts.guardian.key() });
        Ok(())
    }

    /// Freeze the pool for FREEZE_SECS (guardian only). Every instruction that moves
    /// a collectible, funds, a price or a draw is refused (`Frozen`), withdrawals,
    /// claims and settlements included. Only governance instructions run, so a fix
    /// can go through the upgrade time lock while nothing can be exploited. Also
    /// pauses the pool.
    ///
    /// A freeze cannot be extended. The guardian may freeze again only once the pool
    /// has been open FREEZE_OPEN_SECS since (`may_freeze`), so withdrawals always get
    /// that window. The admin can end it early (`lift_freeze`).
    pub fn guardian_freeze(ctx: Context<GuardianOnly>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let cfg = &mut ctx.accounts.config;
        require!(cfg.may_freeze(now), VGachaError::FreezeTooSoon);
        let until = now.checked_add(FREEZE_SECS).ok_or(VGachaError::Overflow)?;
        cfg.frozen_until = until;
        cfg.paused = true;
        // Invalidate any settings proposal built before the freeze (see set_params).
        cfg.settings_version = cfg.settings_version.wrapping_add(1);
        emit!(PoolFrozen { guardian: ctx.accounts.guardian.key(), until });
        Ok(())
    }

    /// End the guardian freeze early (admin only). `frozen_until` must match the
    /// current freeze, so a proposal made for one freeze cannot end a later one. The
    /// FREEZE_OPEN_SECS window starts now; the pause stays.
    pub fn lift_freeze(ctx: Context<AdminOnly>, frozen_until: i64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let cfg = &mut ctx.accounts.config;
        require!(now < cfg.frozen_until && frozen_until == cfg.frozen_until, VGachaError::NotFrozen);
        cfg.frozen_until = now;
        emit!(FreezeLifted { admin: ctx.accounts.admin.key(), at: now });
        Ok(())
    }

    /// Step one of an admin handover: name the successor, who must accept. Nothing
    /// changes until then. `Pubkey::default()` cancels.
    pub fn propose_admin(ctx: Context<AdminOnly>, new_admin: Pubkey) -> Result<()> {
        ctx.accounts.config.pending_admin = new_admin;
        emit!(AdminProposed { current: ctx.accounts.admin.key(), proposed: new_admin });
        Ok(())
    }

    /// Step two of an admin handover: the proposed admin signs and takes over.
    pub fn accept_admin(ctx: Context<AcceptAdmin>) -> Result<()> {
        let cfg = &mut ctx.accounts.config;
        let previous = cfg.admin;
        cfg.admin = ctx.accounts.new_admin.key();
        cfg.pending_admin = Pubkey::default();
        emit!(AdminChanged { previous, admin: cfg.admin });
        Ok(())
    }

    /// Admit a collection (admin only). Only collectibles of admitted collections can
    /// be deposited, since anyone can mint a look-alike NFT. `kind` is KIND_CORE (the
    /// asset's Core collection) or KIND_PNFT (the verified collection in its metadata);
    /// both require the collection authority's approval, so membership cannot be faked.
    pub fn allow_collection(ctx: Context<AllowCollection>, kind: u8) -> Result<()> {
        require!(kind == KIND_CORE || kind == KIND_PNFT, VGachaError::ParamOutOfRange);
        let a = &mut ctx.accounts.allowed;
        a.collection = ctx.accounts.collection.key();
        a.kind = kind;
        a.bump = ctx.bumps.allowed;
        emit!(CollectionAllowed { collection: a.collection, kind });
        Ok(())
    }

    /// Stop admitting a collection (admin only). Collectibles already in the pool can
    /// still be withdrawn and settled; no new one enters, and parked ones go back to
    /// their owners (`reload_parked`).
    pub fn disallow_collection(ctx: Context<DisallowCollection>) -> Result<()> {
        emit!(CollectionDisallowed { collection: ctx.accounts.allowed.collection });
        Ok(())
    }

    /// Register a new page once the last one has no never-used slot left. The payer
    /// creates the zeroed account in the same transaction and is reimbursed its rent
    /// from the rent fund.
    pub fn add_page(ctx: Context<AddPage>) -> Result<()> {
        // Refused while the guardian freeze holds.
        ctx.accounts.config.not_frozen(Clock::get()?.unix_timestamp)?;
        let cfg = &ctx.accounts.config;
        let mut root = ctx.accounts.root.load_mut()?;
        let count = root.page_count as usize;
        require!(count < MAX_PAGES, VGachaError::PoolFull);
        require!(root.pages[count - 1] == ctx.accounts.last_page.key().to_bytes(), VGachaError::WrongPage);
        require!(
            ctx.accounts.last_page.load()?.next_unused as u32 == cfg.page_slots,
            VGachaError::PageNotFull
        );
        let rent = Rent::get()?;
        let cost = rent.minimum_balance(Page::SPACE);
        let fund = &ctx.accounts.rent_fund;
        require!(fund.lamports() >= cost + rent.minimum_balance(0), VGachaError::RentFundShort);
        let seeds: &[&[u8]] = &[RENT_FUND_SEED, &[cfg.rent_fund_bump]];
        system_program::transfer(
            CpiContext::new_with_signer(ctx.accounts.system_program.key(), system_program::Transfer {
                from: fund.to_account_info(),
                to: ctx.accounts.payer.to_account_info(),
            }, &[seeds]),
            cost,
        )?;
        root.pages[count] = ctx.accounts.new_page.key().to_bytes();
        root.page_count += 1;
        let mut page = ctx.accounts.new_page.load_init()?;
        page.index = count as u32;
        emit!(PageAdded { index: count as u32, page: ctx.accounts.new_page.key() });
        Ok(())
    }

    /// Deposit a Core collectible. It waits in PRICING until the price authority
    /// values it (`set_value`), which puts it in the draw. The depositor pays a slot's
    /// rent share. `accept_min` is the lowest value the depositor accepts (0 for any
    /// the pool allows). A lower first value is refused and the collectible stays
    /// withdrawable.
    pub fn deposit(ctx: Context<Deposit>, accept_min: u64) -> Result<()> {
        // Refused while the guardian freeze holds.
        ctx.accounts.config.not_frozen(Clock::get()?.unix_timestamp)?;
        let cfg = &mut ctx.accounts.config;
        require!(!cfg.paused, VGachaError::Paused);
        let asset = &ctx.accounts.asset;
        // The asset's own collection, which `allowed` (seeded by it) admits.
        check_core_asset(asset, &ctx.accounts.collection.key(), &ctx.accounts.depositor.key())?;

        let depositor = ctx.accounts.depositor.to_account_info();
        transfer_core(
            &ctx.accounts.mpl_core_program.to_account_info(),
            &asset.to_account_info(),
            Some(&ctx.accounts.collection.to_account_info()),
            &depositor,
            &depositor,
            &ctx.accounts.authority.to_account_info(),
            &ctx.accounts.system_program.to_account_info(),
            None,
        )?;
        pay_slot_share(cfg, &depositor, &ctx.accounts.rent_fund, &ctx.accounts.system_program)?;
        cfg.pricing_count += 1;
        open_position(&mut ctx.accounts.position, ctx.accounts.depositor.key(), asset.key(),
            ctx.accounts.collection.key(), KIND_CORE, ctx.bumps.position, accept_min);
        emit!(Deposited { asset: asset.key(), depositor: ctx.accounts.depositor.key() });
        Ok(())
    }

    /// Deposit a Token Metadata pNFT, as `deposit`. Its verified collection must be
    /// admitted. The Token Metadata accounts follow in `remaining_accounts` (see
    /// `tm::TmAccounts`), each checked against the mint.
    pub fn deposit_pnft<'info>(ctx: Context<'info, DepositPnft<'info>>, accept_min: u64) -> Result<()> {
        // Refused while the guardian freeze holds.
        ctx.accounts.config.not_frozen(Clock::get()?.unix_timestamp)?;
        let cfg = &mut ctx.accounts.config;
        require!(!cfg.paused, VGachaError::Paused);
        let mint = ctx.accounts.mint.to_account_info();
        let depositor = ctx.accounts.depositor.to_account_info();
        let authority = ctx.accounts.authority.to_account_info();
        let t = tm::TmAccounts::check(ctx.remaining_accounts, &mint.key(), &depositor.key(), &authority.key())?;
        require!(t.meta.verified_collection == Some(ctx.accounts.collection.key()), VGachaError::WrongCollection);
        require!(t.meta.token_standard == Some(tm::TOKEN_STANDARD_PROGRAMMABLE), VGachaError::NotAPnft);
        // One of one: the master edition exists and is Token Metadata's.
        {
            let ed = &t.accounts[4];
            require!(ed.owner == &tm::TOKEN_METADATA_ID && ed.try_borrow_data()?.first() == Some(&6), VGachaError::NotAPnft);
        }
        t.transfer(&mint, &depositor, &authority, &depositor,
            &ctx.accounts.system_program.to_account_info(), &ctx.accounts.token_program.to_account_info(), None)?;
        require!(tm::pool_holds(&t.accounts[2], &mint.key(), &authority.key())?, VGachaError::NotAssetOwner);
        pay_slot_share(cfg, &depositor, &ctx.accounts.rent_fund, &ctx.accounts.system_program)?;
        cfg.pricing_count += 1;
        open_position(&mut ctx.accounts.position, depositor.key(), mint.key(),
            ctx.accounts.collection.key(), KIND_PNFT, ctx.bumps.position, accept_min);
        emit!(Deposited { asset: mint.key(), depositor: depositor.key() });
        Ok(())
    }

    /// Set a collectible's value (price authority only), within the pool's bounds.
    /// The first value puts a PRICING collectible in the draw (or PARKED while a pull
    /// is pending); later values move by at most VALUE_BAND_FACTOR either way per
    /// day. A collectible in the draw is revalued only with no pull pending.
    ///
    /// `expected_value` is the value the price was built on. The position's value
    /// must still be it (0 for a first value), else `StaleValue`. So two prices
    /// signed in turn and landing out of order never let the older overwrite the
    /// newer, and a reprice built for one deposit never lands on a later deposit
    /// of the same collectible (whose value starts at 0 again).
    pub fn set_value(ctx: Context<SetValue>, value: u64, expected_value: u64) -> Result<()> {
        // Refused while the guardian freeze holds.
        ctx.accounts.config.not_frozen(Clock::get()?.unix_timestamp)?;
        let now = Clock::get()?.unix_timestamp;
        let cfg = &mut ctx.accounts.config;
        let pos = &mut ctx.accounts.position;
        require!(pos.value == expected_value, VGachaError::StaleValue);
        let weight = weight_of(value, cfg)?;
        let old = pos.value;
        if pos.status == PRICING {
            // No new collectible from a collection no longer admitted.
            require!(admitted(&ctx.accounts.allowed, pos)?, VGachaError::NotAllowedCollection);
            // A first value must reach the entry minimum; under it the collectible stays
            // unpriced, for its depositor to withdraw. (Relisted collectibles never come here.)
            require!(value >= cfg.min_entry_value, VGachaError::BelowEntryMinimum);
            // Nor under what the depositor accepted at deposit.
            require!(value >= pos.accept_min, VGachaError::BelowAsk);
            pos.band_start = now;
            pos.band_base = value;
        } else {
            require!(pos.status != STUCK, VGachaError::PositionStuck);
            // PARKED: bound by `accept_min` until in the draw (a deposit's ask raised to the entry
            // minimum, kept if returned as HELD and relisted; zero once drawn or back from a rest).
            if pos.status == PARKED { require!(value >= pos.accept_min, VGachaError::BelowAsk); }
            if now >= pos.band_start + VALUE_BAND_SECS {
                pos.band_start = now;
                pos.band_base = old;
            }
            // The day's base, clamped to the current bounds, so a collectible left outside
            // them by set_params can always be brought back in.
            let base = pos.band_base.clamp(cfg.min_value, cfg.max_value) as u128;
            let f = VALUE_BAND_FACTOR as u128;
            require!(value as u128 <= base * f && value as u128 * f >= base, VGachaError::ValueChangeTooLarge);
        }
        match pos.status {
            PRICING => {
                cfg.pricing_count = cfg.pricing_count.checked_sub(1).ok_or(VGachaError::TotalsMismatch)?;
                if cfg.pending_requests == 0 {
                    let page = ctx.accounts.page.as_ref().ok_or(VGachaError::WrongPage)?;
                    // The slot's share was paid at deposit.
                    let (page_index, slot) = insert(cfg, &ctx.accounts.root, page, pos.asset, weight)?;
                    pos.page = page_index;
                    pos.slot = slot;
                    pos.status = LIVE;
                    reset_earnings(cfg, pos);
                } else {
                    pos.status = PARKED;
                    parked_started(cfg, pos, now);
                    // Later values before it enters the draw stay at or above the entry minimum.
                    pos.accept_min = pos.accept_min.max(cfg.min_entry_value);
                }
            }
            LIVE | LEAVING => {
                require!(cfg.pending_requests == 0, VGachaError::DrawPending);
                let page = ctx.accounts.page.as_ref().ok_or(VGachaError::WrongPage)?;
                require_live(pos, page)?;
                // Its premium weight follows the new value, so what the old one earned is carried first.
                bank_premium(cfg, pos)?;
                reweigh(cfg, &ctx.accounts.root, page, pos.page, pos.slot, pos.weight, weight)?;
            }
            RESTING if !rests(value, cfg) => {
                // Back at or above the resting line: parked, so reload_parked puts it back in
                // the draw with every check a return makes (collection still admitted,
                // collectible not frozen or taken by its issuer, value within the bounds, and
                // still not under the line). It entered once, so no ask or entry minimum
                // binds it again, and any later value at or above the line lets it in.
                cfg.resting_count = cfg.resting_count.saturating_sub(1);
                pos.status = PARKED;
                parked_started(cfg, pos, now);
                pos.accept_min = 0;
            }
            // Not in the draw: HELD, PARKED, or RESTING under the line still.
            _ => {}
        }
        // `old` is 0 for a first value.
        cfg.total_value = cfg.total_value.checked_sub(old).and_then(|t| t.checked_add(value)).ok_or(VGachaError::TotalsMismatch)?;
        pos.value = value;
        pos.weight = weight;
        emit!(ValueSet { asset: pos.asset, old, value, status: pos.status, page: pos.page, slot: pos.slot });
        Ok(())
    }

    /// Open a reprice window (price authority only). A collectible in the draw is
    /// repriced only with no pull pending, so a steady stream of pulls could keep
    /// its odds stale for good. From REPRICE_GRACE_SECS after this, new pulls are
    /// refused (`RepricesFirst`) until the window ends, so the queue drains and
    /// the reprices land; the price authority ends it once they have
    /// (`end_reprice_window`).
    ///
    /// Bounded whoever holds the key: a window ends by itself REPRICE_HOLD_SECS
    /// after it opened, and another may open only REPRICE_COOLDOWN_SECS after the
    /// last ended (`RepriceWindowTooSoon`), so pulls are never held back for long.
    pub fn open_reprice_window(ctx: Context<PriceAuthorityOnly>) -> Result<()> {
        // Refused while the guardian freeze holds.
        ctx.accounts.config.not_frozen(Clock::get()?.unix_timestamp)?;
        let now = Clock::get()?.unix_timestamp;
        let cfg = &mut ctx.accounts.config;
        require!(may_open_reprice_at(cfg.reprice_since, cfg.reprice_ended, now), VGachaError::RepriceWindowTooSoon);
        // Never zero, which reads as no window.
        let since = now.max(1);
        cfg.reprice_since = since;
        emit!(RepriceWindowOpened {
            price_authority: ctx.accounts.price_authority.key(),
            pulls_wait_from: since.saturating_add(REPRICE_GRACE_SECS),
            until: since.saturating_add(REPRICE_HOLD_SECS),
        });
        Ok(())
    }

    /// End the reprice window (price authority only). Pulls are open again at
    /// once, and the cooldown before the next window counts from now (or from
    /// the window's own end, if it already ran its course).
    pub fn end_reprice_window(ctx: Context<PriceAuthorityOnly>) -> Result<()> {
        // Refused while the guardian freeze holds.
        ctx.accounts.config.not_frozen(Clock::get()?.unix_timestamp)?;
        let now = Clock::get()?.unix_timestamp;
        let cfg = &mut ctx.accounts.config;
        require!(cfg.reprice_since != 0, VGachaError::NoRepriceWindow);
        // Now, or the window's own end if it already ran its course.
        let at = now.min(cfg.reprice_since.saturating_add(REPRICE_HOLD_SECS));
        cfg.reprice_ended = at;
        cfg.reprice_since = 0;
        emit!(RepriceWindowEnded { price_authority: ctx.accounts.price_authority.key(), at });
        Ok(())
    }

    /// Collect a live position's earnings; the collectible stays in the draw.
    pub fn claim(ctx: Context<Claim>) -> Result<()> {
        // Refused while the guardian freeze holds.
        ctx.accounts.config.not_frozen(Clock::get()?.unix_timestamp)?;
        let cfg = &ctx.accounts.config;
        let pos = &mut ctx.accounts.position;
        require_live(pos, &ctx.accounts.page)?;
        let amount = take_earnings(pos, cfg)?;
        pay_from_vault(&ctx.accounts.token_program, &ctx.accounts.vault, &ctx.accounts.depositor_usdc.to_account_info(),
            &ctx.accounts.authority, cfg.authority_bump, amount)?;
        emit!(Claimed { asset: pos.asset, amount });
        Ok(())
    }

    /// Collect the earnings of several live positions in one transfer.
    /// `remaining_accounts` holds `[page, position]` pairs (positions writable, each
    /// once, all the signer's; pages may repeat), each checked by hand as `claim`
    /// checks it, since Anchor does not check remaining accounts.
    pub fn claim_many<'info>(ctx: Context<'info, ClaimMany<'info>>) -> Result<()> {
        // Refused while the guardian freeze holds.
        ctx.accounts.config.not_frozen(Clock::get()?.unix_timestamp)?;
        let cfg = &ctx.accounts.config;
        let depositor = ctx.accounts.depositor.key();
        let rest = ctx.remaining_accounts;
        require!(!rest.is_empty() && rest.len() & 1 == 0 && rest.len() / 2 <= MAX_CLAIM_BATCH, VGachaError::BadBatch);
        let mut seen: Vec<Pubkey> = Vec::with_capacity(rest.len() / 2);
        let mut total: u64 = 0;
        for pair in rest.chunks_exact(2) {
            let (page_info, pos_info) = (&pair[0], &pair[1]);
            // Each position once: a duplicate would read unsaved earnings and pay them twice.
            require!(!seen.contains(pos_info.key), VGachaError::BadBatch);
            seen.push(*pos_info.key);
            require!(pos_info.is_writable, VGachaError::WrongPosition);
            let page = AccountLoader::<Page>::try_from(page_info)?;
            let mut pos = Account::<Position>::try_from(pos_info)?;
            require_keys_eq!(pos.depositor, depositor, VGachaError::WrongPosition);
            let own = Pubkey::create_program_address(&[POSITION_SEED, pos.asset.as_ref(), &[pos.bump]], &crate::ID)
                .map_err(|_| error!(VGachaError::WrongPosition))?;
            require_keys_eq!(own, pos_info.key(), VGachaError::WrongPosition);
            require_live(&pos, &page)?;
            let amount = take_earnings(&mut pos, cfg)?;
            pos.exit(&crate::ID)?;
            total = total.checked_add(amount).ok_or(VGachaError::Overflow)?;
            emit!(Claimed { asset: pos.asset, amount });
        }
        pay_from_vault(&ctx.accounts.token_program, &ctx.accounts.vault, &ctx.accounts.depositor_usdc.to_account_info(),
            &ctx.accounts.authority, cfg.authority_bump, total)
    }

    /// Withdraw a collectible. PRICING, PARKED, HELD, RESTING and STUCK collectibles
    /// leave at once (out of the draw, they have no earnings unpaid). A collectible
    /// in the draw is always marked LEAVING (pending pull or not); `finish_withdraw`
    /// completes it and pays its earnings once no pull is pending, so the signer's
    /// transaction costs the same whatever others do. New pulls wait for it
    /// (`ExitsFirst`) for its first EXIT_PRIORITY_SECS if none is pending, and
    /// from QUEUE_GRACE_SECS on until it goes through.
    ///
    /// If the issuer has frozen the collectible, the position stays STUCK (its
    /// earnings paid by `finish_withdraw`, if it was in the draw) until a later
    /// `withdraw` finds it thawed; if the issuer moved or burned it, the position closes.
    pub fn withdraw<'info>(ctx: Context<'info, Withdraw<'info>>) -> Result<()> {
        // Refused while the guardian freeze holds.
        ctx.accounts.config.not_frozen(Clock::get()?.unix_timestamp)?;
        let a = &mut *ctx.accounts;
        if in_draw(a.position.status) {
            let page = a.page.as_ref().ok_or(VGachaError::WrongPage)?;
            require_live(&a.position, page)?;
            // Already LEAVING: finish_withdraw completes it.
            if a.position.status != LEAVING {
                let now = Clock::get()?.unix_timestamp;
                a.position.status = LEAVING;
                a.position.waiting_since = now;
                leaving_started(&mut a.config, now);
                emit!(WithdrawRequested { asset: a.position.asset, depositor: a.position.depositor });
            }
            return Ok(());
        }
        let collectible = collectible_of(&a.asset, a.collection.as_ref(), &a.position, &a.authority.key(), ctx.remaining_accounts)?;
        // The count it waited in (it earned nothing out of the draw).
        match a.position.status {
            STUCK => require!(collectible != CollectibleState::Frozen, VGachaError::StillFrozen),
            PRICING => a.config.pricing_count = a.config.pricing_count.checked_sub(1).ok_or(VGachaError::TotalsMismatch)?,
            PARKED => parked_ended(&mut a.config, &mut a.position),
            HELD => a.config.held_count = a.config.held_count.saturating_sub(1),
            // RESTING, the one status left.
            _ => a.config.resting_count = a.config.resting_count.saturating_sub(1),
        }
        let depositor = a.depositor.to_account_info();
        release(&mut a.config, &mut a.position, collectible, &a.asset, a.collection.as_ref(), &a.authority, &a.mpl_core_program,
            &a.token_program, &a.system_program, &depositor, &depositor, 0, 0, ctx.remaining_accounts)
    }

    /// Complete a LEAVING withdrawal once no pull is pending. Permissionless (the
    /// keeper sends it); the collectible and earnings go only to the depositor.
    pub fn finish_withdraw<'info>(ctx: Context<'info, FinishWithdraw<'info>>) -> Result<()> {
        // Refused while the guardian freeze holds.
        ctx.accounts.config.not_frozen(Clock::get()?.unix_timestamp)?;
        let a = &mut *ctx.accounts;
        require!(a.position.status == LEAVING, VGachaError::NotLeaving);
        require!(a.config.pending_requests == 0, VGachaError::DrawPending);
        leaving_ended(&mut a.config);
        let (depositor, payer) = (a.depositor.to_account_info(), a.caller.to_account_info());
        // The caller's costs (the depositor's USDC account, a pNFT's token account and
        // record) are repaid from the position's rent (see release).
        let before = payer.lamports();
        usdc_account_of(&a.depositor_usdc, &depositor, &a.usdc_mint, &payer,
            &a.associated_token_program, &a.system_program, &a.token_program)?;
        let collectible = collectible_of(&a.asset, a.collection.as_ref(), &a.position, &a.authority.key(), ctx.remaining_accounts)?;
        let page = a.page.as_ref().ok_or(VGachaError::WrongPage)?;
        let earned = leave_draw(&mut a.config, &a.root, page, &mut a.position)?;
        pay_or_owe(&mut a.config, &a.token_program, &a.vault, &a.authority, &a.depositor_usdc.to_account_info(), &a.depositor.key(),
            a.owed.as_ref().map(|o| o.as_ref()), &payer, &a.system_program.to_account_info(), earned)?;
        release(&mut a.config, &mut a.position, collectible, &a.asset, a.collection.as_ref(), &a.authority, &a.mpl_core_program,
            &a.token_program, &a.system_program, &depositor, &payer, before, earned, ctx.remaining_accounts)
    }

    /// Set aside a LEAVING withdrawal that cannot complete because the issuer blocks
    /// transfers without freezing (a freeze is handled by `withdraw`), or because
    /// its depositor made the delivery fail (a destination it no longer accepts).
    /// Left alone it would block every pull (`ExitsFirst`). Permissionless once it
    /// has waited STRAND_AFTER_SECS of the pool's running time (`strand_due`) with
    /// no pull pending; the pool's keeper may do it at once (the bot, when
    /// `finish_withdraw` fails), so a depositor cannot hold pulls back. The
    /// collectible leaves the draw, its earnings go to the depositor, and it
    /// stays in custody as STUCK until its depositor takes it out.
    pub fn strand_leaving(ctx: Context<StrandLeaving>) -> Result<()> {
        // Refused while the guardian freeze holds.
        ctx.accounts.config.not_frozen(Clock::get()?.unix_timestamp)?;
        let a = &mut *ctx.accounts;
        require!(a.position.status == LEAVING, VGachaError::NotLeaving);
        require!(a.config.pending_requests == 0, VGachaError::DrawPending);
        let now = Clock::get()?.unix_timestamp;
        let keeper = a.config.keeper != Pubkey::default() && a.caller.key() == a.config.keeper;
        require!(a.config.leaving_count > 0 && (keeper || a.config.strand_due(a.position.waiting_since, now)), VGachaError::TooSoonToStrand);
        leaving_ended(&mut a.config);
        let earned = leave_draw(&mut a.config, &a.root, &a.page, &mut a.position)?;
        a.config.total_value = a.config.total_value.checked_sub(a.position.value).ok_or(VGachaError::TotalsMismatch)?;
        pay_or_owe(&mut a.config, &a.token_program, &a.vault, &a.authority, &a.depositor_usdc.to_account_info(), &a.depositor.key(),
            a.owed.as_ref().map(|o| o.as_ref()), &a.caller.to_account_info(), &a.system_program.to_account_info(), earned)?;
        let value = a.position.value;
        a.position.make_stuck();
        emit!(Stranded { asset: a.position.asset, earned });
        emit!(Withdrawn { asset: a.position.asset, value, earned });
        Ok(())
    }

    /// Take out of the draw a collectible its issuer has frozen, moved or burned, so
    /// no player can pay for it. Permissionless, with no pull pending; refused
    /// (`CollectibleNotBlocked`) while the pool still holds it and can move it, as
    /// read from the collectible's own account. Its earnings go to the depositor. A
    /// frozen collectible stays in custody as STUCK; a gone one's position closes and
    /// its rent goes to the depositor.
    pub fn evict_blocked<'info>(ctx: Context<'info, EvictBlocked<'info>>) -> Result<()> {
        // Refused while the guardian freeze holds.
        ctx.accounts.config.not_frozen(Clock::get()?.unix_timestamp)?;
        let a = &mut *ctx.accounts;
        require!(in_draw(a.position.status), VGachaError::NotInDraw);
        require!(a.config.pending_requests == 0, VGachaError::DrawPending);
        let collectible = collectible_of(&a.asset, a.collection.as_ref(), &a.position, &a.authority.key(), ctx.remaining_accounts)?;
        require!(collectible != CollectibleState::Movable, VGachaError::CollectibleNotBlocked);
        if a.position.status == LEAVING { leaving_ended(&mut a.config); }
        let earned = leave_draw(&mut a.config, &a.root, &a.page, &mut a.position)?;
        let value = a.position.value;
        a.config.total_value = a.config.total_value.checked_sub(value).ok_or(VGachaError::TotalsMismatch)?;
        let before = a.caller.lamports();
        pay_or_owe(&mut a.config, &a.token_program, &a.vault, &a.authority, &a.depositor_usdc.to_account_info(), &a.depositor.key(),
            a.owed.as_ref().map(|o| o.as_ref()), &a.caller.to_account_info(), &a.system_program.to_account_info(), earned)?;
        let gone = collectible == CollectibleState::Gone;
        emit!(Evicted { asset: a.position.asset, gone, earned });
        emit!(Withdrawn { asset: a.position.asset, value, earned });
        if gone {
            // The caller repaid (e.g. for creating the depositor's Owed) from the position's rent, the rest to the depositor.
            close_position(&mut a.position, &a.caller.to_account_info(), &a.depositor.to_account_info(), before)?;
        } else {
            a.position.make_stuck();
        }
        Ok(())
    }

    /// Take out of the draw a collectible whose value fell under REST_BELOW_BPS (half)
    /// of the entry minimum (RESTING), so the draw holds nothing far under what may
    /// enter it. Permissionless, with no pull pending; refused (`NotUnderRestLine`) for
    /// one valued at or above that line. Its earnings go to the depositor (or its
    /// Owed). It stays in custody, valued as the market moves, and goes back in once
    /// valued at or above the line again (`set_value` parks it, `reload_parked`
    /// puts it in).
    pub fn rest(ctx: Context<Rest>) -> Result<()> {
        // Refused while the guardian freeze holds.
        ctx.accounts.config.not_frozen(Clock::get()?.unix_timestamp)?;
        let a = &mut *ctx.accounts;
        // LIVE only: a LEAVING one is on its way out already.
        require!(a.position.status == LIVE, VGachaError::NotInDraw);
        require!(a.config.pending_requests == 0, VGachaError::DrawPending);
        require!(rests(a.position.value, &a.config), VGachaError::NotUnderRestLine);
        let earned = leave_draw(&mut a.config, &a.root, &a.page, &mut a.position)?;
        pay_or_owe(&mut a.config, &a.token_program, &a.vault, &a.authority, &a.depositor_usdc.to_account_info(), &a.depositor.key(),
            a.owed.as_ref().map(|o| o.as_ref()), &a.caller.to_account_info(), &a.system_program.to_account_info(), earned)?;
        a.position.status = RESTING;
        a.config.resting_count = a.config.resting_count.saturating_add(1);
        // Earns nothing out of the draw; reload_parked sets it again on its way back in.
        reset_earnings(&a.config, &mut a.position);
        emit!(Rested { asset: a.position.asset, value: a.position.value, earned });
        Ok(())
    }

    /// Put a PARKED collectible (relisted, or valued while a pull was pending) back
    /// in the draw. Permissionless, with no pull pending. No slot share is charged.
    /// The draw never holds more collectibles than were ever deposited, so a
    /// never-used slot is already paid for. One that cannot re-enter goes back to its
    /// owner as HELD (`ParkedReturned`); one valued under half the entry minimum
    /// rests (RESTING) until valued back at or above the resting line.
    pub fn reload_parked<'info>(ctx: Context<'info, ReloadParked<'info>>) -> Result<()> {
        // Refused while the guardian freeze holds.
        ctx.accounts.config.not_frozen(Clock::get()?.unix_timestamp)?;
        let cfg = &mut ctx.accounts.config;
        require!(!cfg.paused, VGachaError::Paused);
        require!(cfg.pending_requests == 0, VGachaError::DrawPending);
        let pos = &mut ctx.accounts.position;
        require!(pos.status == PARKED, VGachaError::NotParked);
        parked_ended(cfg, pos);
        // No pull is pending, so the grace restarts for those still parked and a steady
        // stream of relists never blocks pulls.
        if cfg.parked_count > 0 { cfg.parked_since = Clock::get()?.unix_timestamp; }
        // One that cannot come back (collection no longer admitted, frozen or taken by
        // its issuer, or value outside the current bounds) goes back to its owner as
        // HELD, rather than waiting and holding back every pull (ParkedFirst).
        let weight = weight_of(pos.value, cfg);
        let reason = if !admitted(&ctx.accounts.allowed, pos)? {
            Some(PARKED_NOT_ADMITTED)
        } else if collectible_of(&ctx.accounts.asset, ctx.accounts.collection.as_ref(), pos, &ctx.accounts.authority.key(), ctx.remaining_accounts)? != CollectibleState::Movable {
            Some(PARKED_BLOCKED)
        } else {
            weight.is_err().then_some(PARKED_OUT_OF_BOUNDS)
        };
        if let Some(reason) = reason {
            pos.status = HELD;
            cfg.held_count = cfg.held_count.saturating_add(1);
            emit!(ParkedReturned { asset: pos.asset, owner: pos.depositor, reason });
            return Ok(());
        }
        // Under the resting line (a relisted collectible whose market fell far, or one
        // valued down again before its reload): it rests instead, until valued back at
        // or above the line.
        if rests(pos.value, cfg) {
            pos.status = RESTING;
            cfg.resting_count = cfg.resting_count.saturating_add(1);
            emit!(Rested { asset: pos.asset, value: pos.value, earned: 0 });
            return Ok(());
        }
        let weight = weight?;
        pos.weight = weight;
        let (page_index, slot) = insert(cfg, &ctx.accounts.root, &ctx.accounts.page, pos.asset, weight)?;
        pos.page = page_index;
        pos.slot = slot;
        pos.status = LIVE;
        reset_earnings(cfg, pos);
        emit!(Reloaded { asset: pos.asset, value: pos.value, page: page_index, slot });
        Ok(())
    }

    /// Return a PARKED collectible to its owner as HELD once it has waited
    /// STRAND_AFTER_SECS of the pool's running time (`strand_due`). The bot
    /// reloads parked collectibles within seconds of a moment with no pull
    /// pending, so one waiting that long cannot re-enter (e.g. its account can no
    /// longer be read), and would otherwise block every pull (`ParkedFirst`).
    /// Permissionless; only its status changes.
    pub fn strand_parked(ctx: Context<StrandParked>) -> Result<()> {
        // Refused while the guardian freeze holds.
        ctx.accounts.config.not_frozen(Clock::get()?.unix_timestamp)?;
        let a = &mut *ctx.accounts;
        // While paused nothing can be reloaded, so the wait proves nothing.
        require!(!a.config.paused, VGachaError::Paused);
        require!(a.position.status == PARKED, VGachaError::NotParked);
        let now = Clock::get()?.unix_timestamp;
        require!(a.config.strand_due(a.position.waiting_since, now), VGachaError::TooSoonToStrand);
        parked_ended(&mut a.config, &mut a.position);
        a.position.status = HELD;
        a.config.held_count = a.config.held_count.saturating_add(1);
        emit!(ParkedReturned { asset: a.position.asset, owner: a.position.depositor, reason: PARKED_STRANDED });
        Ok(())
    }

    /// Pay for `count` pulls (1 to MAX_PULLS). The current price per pull must be at
    /// most `max_unit_price` (else `PriceMoved`). The player pays `max_unit_price`
    /// per pull up front; each draw is charged the price at that draw and the rest is
    /// refunded (`refund_pull`). Drawn collectibles valued at most `auto_relist_max`
    /// (0 for none) are relisted for the player at settlement. Also sets aside the
    /// drawn positions' rent and `tip` lamports for whoever draws the pull without a
    /// proof. `nonce` must be the player's next `PlayerState` nonce; it also
    /// addresses the request, so concurrent players never contend for an address.
    pub fn request_pull(ctx: Context<RequestPull>, count: u8, max_unit_price: u64, nonce: u64, auto_relist_max: u64, tip: u64) -> Result<()> {
        // Refused while the guardian freeze holds.
        ctx.accounts.config.not_frozen(Clock::get()?.unix_timestamp)?;
        // Exactly the wallet's next nonce, so a resent pull is refused, never paid twice.
        let counter = &mut ctx.accounts.player_state;
        require!(nonce == counter.next_nonce, VGachaError::StaleNonce);
        counter.next_nonce = nonce.checked_add(1).ok_or(VGachaError::Overflow)?;
        counter.bump = ctx.bumps.player_state;
        let cfg = &mut ctx.accounts.config;
        require!(!cfg.paused, VGachaError::Paused);
        require!(count >= 1 && count as usize <= MAX_PULLS, VGachaError::BadCount);
        // Withdrawals and relists first: a withdrawal completes (finish_withdraw) and a
        // relisted collectible re-enters the draw (reload_parked) at the next moment
        // with no pull pending. New pulls may join for QUEUE_GRACE_SECS from the first
        // of them, then wait until they are through, so a stream of pulls can never
        // hold them back. Withdrawals asked for with no pull pending also hold new
        // pulls back for their first EXIT_PRIORITY_SECS, so nobody draws a collectible
        // its owner is taking out, and a stream of them never holds pulls back for long.
        let clock = Clock::get()?;
        let now = clock.unix_timestamp;
        require!(!exits_first(cfg, now), VGachaError::ExitsFirst);
        require!(!queue_first(cfg.parked_count, cfg.parked_since, now), VGachaError::ParkedFirst);
        // Reprices first: once the price authority's reprice window is past its
        // grace, new pulls wait until it ends (REPRICE_HOLD_SECS at most), so
        // collectibles in the draw can be repriced under any stream of pulls.
        require!(!reprices_first(cfg.reprice_since, now), VGachaError::RepricesFirst);
        let free = cfg.active_count.checked_sub(cfg.pending_collectibles).ok_or(VGachaError::Overflow)?;
        require!(free >= count as u32, VGachaError::NotEnoughCollectibles);
        require!(free >= cfg.min_free_collectibles, VGachaError::PoolTooSmall);
        // Never 0: at least the pool's min_value (Kani's the_pull_price_is_at_least_the_floor_and_its_fee_never_more_than_it).
        let live = cfg.pull_price()?;
        require!(live <= max_unit_price, VGachaError::PriceMoved);
        // Paid in: the maximum per pull. Each draw is charged the price at that draw
        // (draw_request); the rest is refunded (refund_pull).
        let price = max_unit_price.checked_mul(count as u64).ok_or(VGachaError::Overflow)?;

        token::transfer(
            CpiContext::new(ctx.accounts.token_program.key(), Transfer {
                from: ctx.accounts.player_usdc.to_account_info(),
                to: ctx.accounts.vault.to_account_info(),
                authority: ctx.accounts.player.to_account_info(),
            }),
            price,
        )?;

        // Each drawn position's rent, which goes to the depositor at settlement (and the
        // position's own rent returns to the player when it withdraws the collectible).
        let rent = Rent::get()?.minimum_balance(8 + Position::INIT_SPACE);
        system_program::transfer(
            CpiContext::new(ctx.accounts.system_program.key(), system_program::Transfer {
                from: ctx.accounts.player.to_account_info(),
                to: ctx.accounts.request.to_account_info(),
            }),
            (rent * count as u64).checked_add(tip).ok_or(VGachaError::Overflow)?,
        )?;

        let (recent, entries) = recent_slot_hash(&ctx.accounts.slot_hashes)?;
        let id = cfg.next_request_id;
        let alpha = hashv(&[
            ALPHA_DOMAIN,
            crate::ID.as_ref(),
            &id.to_le_bytes(),
            ctx.accounts.player.key().as_ref(),
            &[count],
            &clock.slot.to_le_bytes(),
            &recent,
        ])
        .to_bytes();

        let req = &mut ctx.accounts.request;
        req.id = id;
        req.player = ctx.accounts.player.key();
        req.count = count;
        req.unit_price = live;
        // Amount paid in, until the draw replaces it with the amount charged.
        req.price = price;
        req.max_unit_price = max_unit_price;
        req.requested_count = count;
        req.status = REQ_AWAITING;
        req.alpha = alpha;
        req.requested_at = clock.unix_timestamp;
        req.bump = ctx.bumps.request;
        req.nonce = nonce;
        req.auto_relist_max = auto_relist_max;
        req.requested_slot = clock.slot;
        req.fallback_slot = clock.slot.checked_add(entries).ok_or(VGachaError::Overflow)?;
        req.tip = tip;
        req.fallback_window = entries;
        cfg.next_request_id += 1;
        cfg.pending_requests += 1;
        cfg.pending_collectibles += count as u32;
        emit!(PullRequested { id, player: req.player, count, unit_price: live, alpha, request: ctx.accounts.request.key(), max_unit_price });
        Ok(())
    }

    /// Draw the oldest pending pull with its VRF proof. Anyone can submit; only the
    /// VRF key holder can produce a proof that verifies. Pass every page the draws
    /// land on in `remaining_accounts` (known from the proof); each is checked
    /// against the root.
    pub fn fulfill_pull<'info>(ctx: Context<'info, FulfillPull<'info>>, proof: [u8; 80]) -> Result<()> {
        // Refused while the guardian freeze holds.
        ctx.accounts.config.not_frozen(Clock::get()?.unix_timestamp)?;
        let (id, alpha, slot) = (ctx.accounts.request.id, ctx.accounts.request.alpha, ctx.accounts.request.requested_slot);
        // Order is checked before the (costly) proof.
        require!(id == ctx.accounts.config.next_fulfill_id, VGachaError::OutOfOrder);
        // Proofs only within the timeout, so the key holder cannot see what the beacon
        // would draw and choose between the two.
        require!(ctx.accounts.request.can_be_proven(ctx.accounts.config.fulfill_timeout_secs, &Clock::get()?), VGachaError::ProofTooLate);
        let beta = ecvrf::verify(&ctx.accounts.config.vrf_public_key, &alpha, &proof).ok_or(VGachaError::BadProof)?;
        let hash = slot_hash_of(&ctx.accounts.slot_hashes, slot)?;
        let seed = seeded_beta(&beta, slot, &hash);
        let a = &mut *ctx.accounts;
        draw_request(&mut a.config, &mut a.request, &a.root, ctx.remaining_accounts, &seed)?;
        emit!(PullDrawn { id, proof });
        emit!(PullSeeded { id, slot, slot_hash: hash });
        Ok(())
    }

    /// Draw the oldest pending pull without a proof, once its time to be proven is
    /// over (the bot is down or withholding the proof). Permissionless; the sender
    /// earns the pull's `tip`. `signature` is drand's for the pull's round
    /// (`beacon_round`), fixed at payment and unknown then. A round has one signature,
    /// published for good, so the draw is the same whoever sends it and whenever.
    /// Never refunded, since a refund would let the VRF key holder withhold proofs
    /// for the draws it dislikes.
    pub fn fulfill_beacon<'info>(ctx: Context<'info, FulfillBeacon<'info>>, signature: [u8; 64]) -> Result<()> {
        // Refused while the guardian freeze holds.
        ctx.accounts.config.not_frozen(Clock::get()?.unix_timestamp)?;
        let req = &ctx.accounts.request;
        let timeout = ctx.accounts.config.fulfill_timeout_secs;
        // Order is checked before the (costly) signature.
        require!(req.id == ctx.accounts.config.next_fulfill_id, VGachaError::OutOfOrder);
        require!(!req.can_be_proven(timeout, &Clock::get()?), VGachaError::FallbackNotReady);
        require!(beacon_draws(req.requested_slot, LastRestartSlot::get()?.last_restart_slot), VGachaError::BeaconUnsettled);
        let (requested_at, round) = (req.requested_at, beacon_round(req.requested_at, timeout));
        require!(beacon::verify(round, &signature), VGachaError::BadBeacon);
        let beta = beacon_beta(&req.alpha, round, &signature);
        let (id, tip) = (req.id, req.tip);
        let a = &mut *ctx.accounts;
        draw_request(&mut a.config, &mut a.request, &a.root, ctx.remaining_accounts, &beta)?;
        // The sender earns the tip set aside at payment.
        pay_lamports_up_to(&a.request.to_account_info(), &a.submitter.to_account_info(), tip)?;
        emit!(PullDrawnBeacon { id, round, signature, requested_at, fulfill_timeout_secs: timeout });
        Ok(())
    }

    /// Draw the oldest pending pull from a slot hash when the beacon cannot: from
    /// BEACON_GRACE_SECS after its timeout (or after a freeze that outlasted it), or
    /// from its fallback slot if it was paid just after a cluster restart (`beacon_draws`). Permissionless; the
    /// sender earns the pull's `tip`. The hash is one per window of slots
    /// (`fallback_seed`), unknown when the pull was paid.
    pub fn fulfill_fallback<'info>(ctx: Context<'info, FulfillFallback<'info>>) -> Result<()> {
        // Refused while the guardian freeze holds.
        ctx.accounts.config.not_frozen(Clock::get()?.unix_timestamp)?;
        let clock = Clock::get()?;
        let req = &ctx.accounts.request;
        let cfg = &ctx.accounts.config;
        let beacon_draws = beacon_draws(req.requested_slot, LastRestartSlot::get()?.last_restart_slot);
        let opens_at = fallback_opens_at(req.requested_at, cfg.fulfill_timeout_secs, cfg.frozen_until, beacon_draws);
        require!(clock.unix_timestamp >= opens_at, VGachaError::FallbackNotReady);
        // Seeded by a slot hash from the fallback slot on (proofs are accepted only before it).
        let (slot, hash) = fallback_seed(&ctx.accounts.slot_hashes, req.fallback_slot, clock.slot, req.fallback_window)?;
        let beta = fallback_beta(&req.alpha, slot, &hash);
        let (id, tip) = (req.id, req.tip);
        let a = &mut *ctx.accounts;
        draw_request(&mut a.config, &mut a.request, &a.root, ctx.remaining_accounts, &beta)?;
        // The sender earns the tip set aside at payment.
        pay_lamports_up_to(&a.request.to_account_info(), &a.submitter.to_account_info(), tip)?;
        emit!(PullDrawnFallback { id, slot, slot_hash: hash });
        Ok(())
    }

    /// Settle one drawn collectible. It becomes the player's and stays in custody. If
    /// valued at most the pull's `auto_relist_max` it is PARKED to re-enter the draw
    /// (`reload_parked`); otherwise it is HELD for the player to withdraw or relist.
    /// The previous depositor receives its earnings and its position's rent from the
    /// pull's set-aside. Permissionless (the bot sends it). The request closes once
    /// every draw is settled and the refund paid.
    pub fn settle(ctx: Context<Settle>, index: u8) -> Result<()> {
        // Refused while the guardian freeze holds.
        ctx.accounts.config.not_frozen(Clock::get()?.unix_timestamp)?;
        let cfg = &mut ctx.accounts.config;
        let req = &mut ctx.accounts.request;
        require!(req.status == REQ_DRAWN, VGachaError::BadRequestState);
        let i = index as usize;
        require!(i < req.count as usize, VGachaError::BadDrawIndex);
        require!(!req.draws[i].settled, VGachaError::AlreadySettled);
        let pos = &mut ctx.accounts.position;
        require_keys_eq!(req.draws[i].asset, pos.asset, VGachaError::WrongPosition);
        require!(in_draw(pos.status), VGachaError::NotInDraw);
        // Drawn while LEAVING: it is the player's now.
        if pos.status == LEAVING { leaving_ended(cfg); }

        // Earnings up to its own draw, not the later draws of the same pull.
        let earned = earnings_on_leaving(pos, req.draw_acc[i], req.draw_premium_acc[i])?;
        let settler = ctx.accounts.settler.to_account_info();
        let depositor = ctx.accounts.depositor.to_account_info();
        let before = settler.lamports();
        usdc_account_of(&ctx.accounts.depositor_usdc, &depositor, &ctx.accounts.usdc_mint, &settler,
            &ctx.accounts.associated_token_program, &ctx.accounts.system_program, &ctx.accounts.token_program)?;
        pay_or_owe(cfg, &ctx.accounts.token_program, &ctx.accounts.vault, &ctx.accounts.authority, &ctx.accounts.depositor_usdc.to_account_info(),
            &depositor.key(), ctx.accounts.owed.as_ref().map(|o| o.as_ref()), &settler, &ctx.accounts.system_program.to_account_info(), earned)?;
        // The set-aside for this collectible is the position's rent as computed now, not
        // the request's balance (anyone can send lamports to it), and at most what the
        // request holds (the rent can change between pull and settlement). A settler
        // that created the depositor's USDC account is repaid from it first.
        let rent_now = Rent::get()?;
        let rent = rent_now.minimum_balance(8 + Position::INIT_SPACE);
        let req_info = req.to_account_info();
        let keep = rent_now.minimum_balance(req_info.data_len());
        let spent = before.saturating_sub(settler.lamports()).min(rent);
        let repaid = if settler.key() == depositor.key() { 0 } else {
            repay_lamports(&req_info, &settler, spent, keep)?
        };
        // The rest goes to the depositor's wallet, or to the settler if that wallet is
        // empty and the amount would not make it rent-exempt (wallet_or).
        let due = (rent - repaid).min(req_info.lamports().saturating_sub(keep));
        repay_lamports(&req_info, wallet_or(&depositor, &settler, due)?, due, keep)?;
        let relisted = req.auto_relist_max > 0 && pos.value <= req.auto_relist_max;
        pos.waiting_since = 0;
        pos.depositor = req.player;
        pos.status = if relisted { PARKED } else { HELD };
        if !relisted { cfg.held_count = cfg.held_count.saturating_add(1); }
        // The new owner set no minimum.
        pos.accept_min = 0;
        if relisted { parked_started(cfg, pos, Clock::get()?.unix_timestamp); }
        emit!(CollectibleSettled { id: req.id, index, asset: pos.asset, relisted, value: pos.value, depositor_earned: earned });

        req.draws[i].settled = true;
        req.settled_count += 1;
        // Close once every draw is settled and the refund is paid.
        if req.settled_count == req.count && req.refund == 0 {
            req.close(ctx.accounts.player.to_account_info())?;
        }
        Ok(())
    }

    /// Refund a drawn pull's player what it paid in and was not charged (each draw
    /// costs at most `max_unit_price`; a draw that would cost more is not made).
    /// Permissionless, to any USDC account of the player's. Closes the request if
    /// every draw is already settled.
    pub fn refund_pull(ctx: Context<RefundPull>) -> Result<()> {
        // Refused while the guardian freeze holds.
        ctx.accounts.config.not_frozen(Clock::get()?.unix_timestamp)?;
        let req = &mut ctx.accounts.request;
        require!(req.status == REQ_DRAWN && req.refund > 0, VGachaError::NothingToRefund);
        let amount = req.refund;
        pay_from_vault(&ctx.accounts.token_program, &ctx.accounts.vault, &ctx.accounts.player_usdc.to_account_info(),
            &ctx.accounts.authority, ctx.accounts.config.authority_bump, amount)?;
        req.refund = 0;
        emit!(PullRefunded { id: req.id, amount });
        if req.settled_count == req.count {
            req.close(ctx.accounts.player.to_account_info())?;
        }
        Ok(())
    }

    /// Relist a HELD collectible (owner only). It becomes PARKED and re-enters the
    /// draw through `reload_parked`, which the bot sends once no pull is pending.
    pub fn relist(ctx: Context<Relist>) -> Result<()> {
        // Refused while the guardian freeze holds.
        ctx.accounts.config.not_frozen(Clock::get()?.unix_timestamp)?;
        let pos = &mut ctx.accounts.position;
        require!(pos.status == HELD, VGachaError::NotHeld);
        // Refuse a value outside the current bounds, which could only come back HELD.
        weight_of(pos.value, &ctx.accounts.config)?;
        pos.status = PARKED;
        ctx.accounts.config.held_count = ctx.accounts.config.held_count.saturating_sub(1);
        parked_started(&mut ctx.accounts.config, pos, Clock::get()?.unix_timestamp);
        emit!(Relisted { asset: pos.asset, owner: pos.depositor, value: pos.value });
        Ok(())
    }
}

/// The end of a withdrawal (withdraw, finish_withdraw), its position out of the draw
/// and its earnings paid: return the collectible and close the position, keep it
/// STUCK if frozen, or only close it if gone. `payer` funds the transfer (the
/// depositor, or whoever completes the withdrawal); when it is not the depositor,
/// what it spent since `payer_before` is repaid from the position's rent.
#[allow(clippy::too_many_arguments)]
fn release<'info>(
    cfg: &mut Config,
    pos: &mut Account<'info, Position>,
    collectible: CollectibleState,
    asset: &UncheckedAccount<'info>,
    collection: Option<&UncheckedAccount<'info>>,
    authority: &UncheckedAccount<'info>,
    mpl_core_program: &UncheckedAccount<'info>,
    token_program: &Program<'info, Token>,
    system_program: &Program<'info, System>,
    depositor: &AccountInfo<'info>,
    payer: &AccountInfo<'info>,
    payer_before: u64,
    earned: u64,
    remaining: &[AccountInfo<'info>],
) -> Result<()> {
    let value = pos.value;
    cfg.total_value = cfg.total_value.checked_sub(value).ok_or(VGachaError::TotalsMismatch)?;
    if collectible == CollectibleState::Movable {
        send_collectible(pos.kind, &asset.to_account_info(), collection.map(|c| c.to_account_info()).as_ref(), remaining,
            &mpl_core_program.to_account_info(), &authority.to_account_info(), depositor, payer,
            &system_program.to_account_info(), &token_program.to_account_info(), cfg.authority_bump)?;
    }
    if collectible == CollectibleState::Frozen {
        pos.make_stuck();
    } else {
        close_position(pos, payer, depositor, payer_before)?;
    }
    emit!(Withdrawn { asset: asset.key(), value, earned });
    Ok(())
}

/// Close a position whose collectible has left custody (sent home, or gone): the
/// payer repaid what it spent (repay_payer), the rest of the rent to the
/// depositor, or to the payer if that would leave the depositor's wallet under
/// its rent-exempt minimum (wallet_or).
fn close_position<'info>(pos: &mut Account<'info, Position>, payer: &AccountInfo<'info>, depositor: &AccountInfo<'info>, payer_before: u64) -> Result<()> {
    repay_payer(pos, payer, depositor, payer_before)?;
    let to = wallet_or(depositor, payer, pos.to_account_info().lamports())?.clone();
    pos.close(to)
}

/// Repay a third party completing a withdrawal what it spent on it (the
/// depositor's USDC account, a pNFT's token account and record) from the
/// position's rent. A pNFT needing both new accounts can cost more than that rent;
/// the caller bears the rest.
fn repay_payer<'info>(pos: &Account<'info, Position>, payer: &AccountInfo<'info>, depositor: &AccountInfo<'info>, payer_before: u64) -> Result<()> {
    if payer.key() == depositor.key() { return Ok(()); }
    let spent = payer_before.saturating_sub(payer.lamports());
    repay_lamports(&pos.to_account_info(), payer, spent, 0)?;
    Ok(())
}

/// Charge a deposit one slot's share of a page's rent into the rent fund, whether
/// or not the collectible ends up in a never-used slot.
fn pay_slot_share<'info>(cfg: &Config, depositor: &AccountInfo<'info>, rent_fund: &SystemAccount<'info>, system: &Program<'info, System>) -> Result<()> {
    system_program::transfer(
        CpiContext::new(system.key(), system_program::Transfer { from: depositor.clone(), to: rent_fund.to_account_info() }),
        slot_share(cfg)?,
    )
}

/// Draw a pending pull from `beta` (a proof's, the beacon's or the fallback's seed): one
/// domain-separated target per draw, down the root and page trees. No tokens
/// move; the fee stays in the vault as `fees_owed`, so nothing outside the pool
/// can block a draw.
fn draw_request<'info>(
    cfg: &mut Account<'info, Config>,
    req: &mut Account<'info, PullRequest>,
    root: &AccountLoader<'info, Root>,
    remaining: &'info [AccountInfo<'info>],
    beta: &[u8],
) -> Result<()> {
    require!(req.status == REQ_AWAITING, VGachaError::BadRequestState);
    require!(req.id == cfg.next_fulfill_id, VGachaError::OutOfOrder);

    // Each draw is charged the price at that moment (the harmonic mean of the live
    // values, earlier draws removed, plus premium and fee). The fee is owed to the
    // treasury. The rest goes to the live positions, the drawn one included, before
    // it is removed: the expected price split equally, the premium by premium weight (the
    // square root of each one's value, capped). A draw whose price would exceed
    // `max_unit_price` ends the pull; what it does not draw is refunded.
    let asked = req.count as usize;
    let (mut charged, mut fee, mut drawn) = (0u64, 0u64, 0usize);
    let mut root = root.load_mut()?;
    for i in 0..asked {
        // NotEnoughCollectibles once the pool has nothing left to draw (pull_price).
        let unit = cfg.pull_price()?;
        if unit > req.max_unit_price {
            break;
        }
        let (unit_fee, unit_premium) = (cfg.fee_of(unit), cfg.premium_of(unit));
        // Never negative, as the premium and the fee are each rounded down from their share.
        let expected_price = unit - unit_fee - unit_premium;
        cfg.acc_per_position += expected_price as u128 * ACC_SCALE / cfg.active_count as u128;
        // Every collectible in the draw has a premium weight of at least 1,000; a zero total
        // with collectibles in the draw would mean the totals disagree.
        require!(cfg.total_premium_weight > 0, VGachaError::TotalsMismatch);
        cfg.acc_per_premium_weight += unit_premium as u128 * ACC_SCALE / cfg.total_premium_weight as u128;
        // One seed, one domain-separated target per draw.
        let h = hashv(&[beta, &[i as u8]]).to_bytes();
        let mut word = [0u8; 16];
        word.copy_from_slice(&h[..16]);
        let target = (u128::from_le_bytes(word) % cfg.total_weight as u128) as u64;

        let (page_index, residual) = fw_find(&root.tree, MAX_PAGES, target);
        let page_key = Pubkey::new_from_array(root.pages[page_index]);
        let page_info = remaining.iter().find(|a| a.key() == page_key).ok_or(VGachaError::MissingPage)?;
        require!(page_info.is_writable, VGachaError::MissingPage);
        let loader = AccountLoader::<Page>::try_from(page_info)?;
        let mut page = loader.load_mut()?;
        let slot = fw_find(&page.tree, cfg.page_slots as usize, residual).0;
        let weight = fw_point(&page.tree, slot);
        // A slot the tree finds holds a weight; an empty one would mean the tree and the totals disagree.
        require!(weight > 0, VGachaError::TotalsMismatch);
        let asset = Pubkey::new_from_array(page.occupant[slot]);
        take_out(cfg, &mut root, &mut page, page_index as u32, slot as u16, weight)?;
        drop(page);
        req.draws[i] = Draw { asset, settled: false };
        // The drawn collectible's depositor earns up to here, not from later draws.
        req.draw_acc[i] = cfg.acc_per_position;
        req.draw_premium_acc[i] = cfg.acc_per_premium_weight;
        charged = charged.checked_add(unit).ok_or(VGachaError::Overflow)?;
        fee = fee.checked_add(unit_fee).ok_or(VGachaError::Overflow)?;
        drawn += 1;
        emit!(CollectibleDrawn { id: req.id, index: i as u8, asset, price: unit });
    }
    drop(root);

    cfg.fees_owed = cfg.fees_owed.checked_add(fee).ok_or(VGachaError::Overflow)?;
    // The keeper's share of the fee, for refilling it with SOL (refill_keeper).
    if cfg.keeper != Pubkey::default() {
        cfg.keeper_allowance = allowance_after(cfg.keeper_allowance, fee, cfg.keeper_share_bps, cfg.keeper_allowance_max);
    }
    // Cannot underflow, because each draw cost at most max_unit_price.
    let refund = req.price.checked_sub(charged).ok_or(VGachaError::Overflow)?;
    cfg.pending_requests = cfg.pending_requests.checked_sub(1).ok_or(VGachaError::TotalsMismatch)?;
    cfg.pending_collectibles = cfg.pending_collectibles.checked_sub(asked as u32).ok_or(VGachaError::TotalsMismatch)?;
    cfg.next_fulfill_id += 1;
    req.count = drawn as u8;
    req.price = charged;
    req.fee = fee;
    req.refund = refund;
    req.status = REQ_DRAWN;
    req.drawn_at = Clock::get()?.unix_timestamp;
    emit!(PullCharged { id: req.id, drawn: drawn as u8, charged, fee, refund });
    Ok(())
}

/// A claim from a position in the draw: what it earned, its entries moved past
/// what is paid (fractions stay for later) and its carried premium cleared.
fn take_earnings(pos: &mut Position, cfg: &Config) -> Result<u64> {
    let e = earned_by(pos, cfg.acc_per_position, cfg.acc_per_premium_weight)?;
    pos.entry_acc = add_u128(pos.entry_acc, e.consumed);
    pos.entry_premium_acc = add_u128(pos.entry_premium_acc, e.premium_consumed);
    pos.premium_carry = 0;
    Ok(e.amount)
}

#[allow(clippy::too_many_arguments)]
fn open_position(pos: &mut Account<Position>, depositor: Pubkey, asset: Pubkey, collection: Pubkey, kind: u8, bump: u8, accept_min: u64) {
    pos.depositor = depositor;
    pos.asset = asset;
    pos.collection = collection;
    pos.value = 0;
    pos.weight = 0;
    pos.status = PRICING;
    pos.bump = bump;
    pos.kind = kind;
    pos.accept_min = accept_min;
}
