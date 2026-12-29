//! Pool helpers shared by the instruction handlers: weights, slots, collectible
//! state and movement, earnings and vault payouts.

use crate::*;

// ---------------------------------------------------------------------------
// Pool helpers

/// A collectible's draw weight, 1 / value, for a value within the pool's bounds.
pub(crate) fn weight_of(value: u64, cfg: &Config) -> Result<u64> {
    require!(value >= cfg.min_value, VGachaError::ValueTooLow);
    require!(value <= cfg.max_value, VGachaError::ValueTooHigh);
    let w = (WEIGHT_SCALE / value as u128) as u64;
    require!(w > 0, VGachaError::ValueTooHigh);
    Ok(w)
}

/// A collectible's premium weight, from its draw weight (the tree holds draw weights
/// only, so the draw, which never loads positions, can take a drawn collectible's
/// premium weight out of the total): the integer square root of its value, the value
/// read back as WEIGHT_SCALE / weight and capped at PREMIUM_WEIGHT_CAP_VALUE. At least
/// 1,000 (the 1 USDC floor), at most 316,227. Constant steps.
pub(crate) fn premium_weight_of(weight: u64) -> u64 {
    const SCALE: u64 = WEIGHT_SCALE as u64;
    const _: () = assert!(WEIGHT_SCALE <= u64::MAX as u128);
    isqrt_u64((SCALE / weight.max(1)).min(PREMIUM_WEIGHT_CAP_VALUE))
}

/// `floor(sqrt(n))`, digit by digit in 32 constant steps, every comparison done by
/// arithmetic, never a branch.
pub(crate) fn isqrt_u64(n: u64) -> u64 {
    let (mut rem, mut root) = (0u64, 0u64);
    for i in (0..32u32).rev() {
        root <<= 1;
        rem = (rem << 2) | ((n >> (2 * i)) & 3);
        let trial = (root << 1) | 1;
        // rem and trial stay under 2^34, so the sign bit of the difference is the borrow.
        let ge = core::hint::black_box(1 - (rem.wrapping_sub(trial) >> 63));
        rem = rem.wrapping_sub(trial & ge.wrapping_neg());
        root |= ge;
    }
    root
}

/// Whether a value is under the resting line: REST_BELOW_BPS of the entry minimum.
pub(crate) fn rests(value: u64, cfg: &Config) -> bool {
    (value as u128) * BPS < (cfg.min_entry_value as u128) * REST_BELOW_BPS as u128
}

/// Whether a position's collectible is in the draw (LIVE or LEAVING).
pub(crate) fn in_draw(status: u8) -> bool {
    status == LIVE || status == LEAVING
}

/// Require the position to be in the draw and still in its slot (a drawn
/// collectible's slot is cleared when the pull is drawn, before settlement).
pub(crate) fn require_live(pos: &Position, page: &AccountLoader<Page>) -> Result<()> {
    require!(in_draw(pos.status), VGachaError::NotInDraw);
    let p = page.load()?;
    require!(p.index == pos.page, VGachaError::WrongPage);
    require!((pos.slot as usize) < PAGE_CAP && p.occupant[pos.slot as usize] == pos.asset.to_bytes(), VGachaError::PositionDrawn);
    Ok(())
}

/// What became of a position's collectible: still transferable, frozen by its
/// issuer, or gone. For Core, `collection` must be the asset's current collection,
/// owned by Core, since its freeze plugin counts too.
pub(crate) fn collectible_of(asset: &UncheckedAccount, collection: Option<&UncheckedAccount>, pos: &Position, pool: &Pubkey, remaining: &[AccountInfo]) -> Result<CollectibleState> {
    require_keys_eq!(asset.key(), pos.asset, VGachaError::WrongPosition);
    if pos.kind == KIND_PNFT {
        // A Token Metadata collectible is the pool's while the pool's token account
        // holds it (the second of the TmAccounts).
        require!(remaining.len() >= tm::TmAccounts::LEN, VGachaError::WrongTmAccount);
        return Ok(if tm::pool_holds(&remaining[1], &pos.asset, pool)? { CollectibleState::Movable } else { CollectibleState::Gone });
    }
    let data = asset.try_borrow_data()?;
    // The collection the asset is in now (its update authority, when that is a
    // collection), which its freeze plugins and transfer go by. The collection
    // authority can move it to another collection while the pool holds it; the one
    // recorded at deposit would then never let it leave.
    let current = (asset.owner == &MPL_CORE_ID && data.len() >= 66 && data[0] == core_state::KEY_ASSET_V1 && data[33] == CORE_UA_COLLECTION)
        .then(|| Pubkey::try_from(&data[34..66]).map_err(|_| error!(VGachaError::CoreMalformed))).transpose()?;
    let col_data;
    let col = match current {
        None => None,
        Some(current) => {
            let c = collection.ok_or(VGachaError::WrongCollection)?;
            require_keys_eq!(c.key(), current, VGachaError::WrongCollection);
            require_keys_eq!(*c.owner, MPL_CORE_ID, VGachaError::WrongCollection);
            col_data = c.try_borrow_data()?;
            Some(&col_data[..])
        }
    };
    core_state::collectible_state(asset.owner, &data, col, pool)
}

/// Hand a collectible the pool holds to `to`: a Core transfer, or a Token Metadata
/// transfer whose accounts come checked from `remaining`.
#[allow(clippy::too_many_arguments)]
pub(crate) fn send_collectible<'info>(
    kind: u8,
    asset: &AccountInfo<'info>,
    collection: Option<&AccountInfo<'info>>,
    remaining: &[AccountInfo<'info>],
    mpl_core: &AccountInfo<'info>,
    authority: &AccountInfo<'info>,
    to: &AccountInfo<'info>,
    payer: &AccountInfo<'info>,
    system_program: &AccountInfo<'info>,
    token_program: &AccountInfo<'info>,
    authority_bump: u8,
) -> Result<()> {
    let seeds: &[&[u8]] = &[AUTHORITY_SEED, &[authority_bump]];
    if kind == KIND_PNFT {
        let t = tm::TmAccounts::check(remaining, &asset.key(), &authority.key(), &to.key())?;
        t.transfer(asset, authority, to, payer, system_program, token_program, Some(&[seeds]))?;
        // Token Metadata closes the pool's token record but leaves the pool's token
        // account, empty. Close it too, its rent to the recipient (or the payer), so a
        // departing collectible leaves nothing behind. Only when it is empty, not
        // frozen and closable by the pool, so this can never stop a collectible leaving.
        let source = &remaining[1];
        if pool_token_account_closable(source, &authority.key()) {
            let dest = if to.is_writable { to } else { payer };
            token::close_account(CpiContext::new_with_signer(
                token_program.key(),
                token::CloseAccount { account: source.clone(), destination: dest.clone(), authority: authority.clone() },
                &[seeds],
            ))?;
        }
        Ok(())
    } else {
        transfer_core(mpl_core, asset, collection, payer, authority, to, system_program, Some(&[seeds]))
    }
}

/// Whether the pool's token account for a pNFT (`account`, owned by the pool's
/// authority `pool`) can be closed by it now: an SPL Token account holding
/// nothing, initialized and not frozen (state byte 108 is 1), with no close
/// authority or the pool as it (SPL Token layout: amount 64..72, state 108,
/// close authority COption at 129..165).
pub(crate) fn pool_token_account_closable(account: &AccountInfo, pool: &Pubkey) -> bool {
    if account.owner != &tm::SPL_TOKEN_ID {
        return false;
    }
    let Ok(d) = account.try_borrow_data() else { return false };
    if d.len() < 165 || d[32..64] != pool.to_bytes() || d[64..72] != [0u8; 8] || d[108] != 1 {
        return false;
    }
    match d[129..133] {
        [0, 0, 0, 0] => true,
        [1, 0, 0, 0] => d[133..165] == pool.to_bytes(),
        _ => false,
    }
}

/// The rent share of one slot: a page's rent over its slots, rounded up.
pub(crate) fn slot_share(cfg: &Config) -> Result<u64> {
    Ok(Rent::get()?.minimum_balance(Page::SPACE).div_ceil(cfg.page_slots as u64))
}

/// Put `asset` into a slot of `page`. Slot shares are paid at deposit, so nothing
/// is charged here.
pub(crate) fn insert<'info>(
    cfg: &mut Config,
    root: &AccountLoader<'info, Root>,
    page: &AccountLoader<'info, Page>,
    asset: Pubkey,
    weight: u64,
) -> Result<(u32, u16)> {
    let mut root = root.load_mut()?;
    let mut p = page.load_mut()?;
    let index = p.index;
    require!(
        (index as usize) < root.page_count as usize && root.pages[index as usize] == page.key().to_bytes(),
        VGachaError::WrongPage
    );
    let (slot, fresh) = p.allocate(cfg.page_slots)?;
    if fresh {
        // A never-used slot only once no freed slot is left anywhere, so every
        // never-used slot taken was paid for by some deposit's share. All pages but the
        // last are full (add_page), so the slots ever used are the full pages' plus this
        // one's so far, and those not occupied now (active_count) are freed ones.
        require!(index + 1 == root.page_count && no_freed_slot_left(root.page_count, cfg.page_slots, p.next_unused - 1, cfg.active_count),
            VGachaError::FreedSlotFirst);
    }
    fw_update(&mut p.tree, cfg.page_slots as usize, slot as usize, weight, true)?;
    p.occupant[slot as usize] = asset.to_bytes();
    fw_update(&mut root.tree, MAX_PAGES, index as usize, weight, true)?;
    cfg.total_weight = cfg.total_weight.checked_add(weight).ok_or(VGachaError::Overflow)?;
    cfg.total_premium_weight = cfg.total_premium_weight.checked_add(premium_weight_of(weight)).ok_or(VGachaError::Overflow)?;
    cfg.active_count += 1;
    Ok((index, slot))
}

/// Change a collectible's weight in place, and its premium weight with it (the
/// caller banks what the old one earned first, with `bank_premium`).
pub(crate) fn reweigh<'info>(
    cfg: &mut Config,
    root: &AccountLoader<'info, Root>,
    page: &AccountLoader<'info, Page>,
    page_index: u32,
    slot: u16,
    old: u64,
    new: u64,
) -> Result<()> {
    let mut root = root.load_mut()?;
    let mut p = page.load_mut()?;
    let ps = cfg.page_slots as usize;
    fw_update(&mut p.tree, ps, slot as usize, old, false)?;
    fw_update(&mut p.tree, ps, slot as usize, new, true)?;
    fw_update(&mut root.tree, MAX_PAGES, page_index as usize, old, false)?;
    fw_update(&mut root.tree, MAX_PAGES, page_index as usize, new, true)?;
    cfg.total_weight = cfg.total_weight.checked_sub(old).and_then(|t| t.checked_add(new)).ok_or(VGachaError::TotalsMismatch)?;
    cfg.total_premium_weight = cfg.total_premium_weight.checked_sub(premium_weight_of(old))
        .and_then(|t| t.checked_add(premium_weight_of(new))).ok_or(VGachaError::TotalsMismatch)?;
    Ok(())
}

/// Take a position still in the draw out of it, its slot freed. Returns what it earned there.
pub(crate) fn leave_draw<'info>(cfg: &mut Config, root: &AccountLoader<'info, Root>, page: &AccountLoader<'info, Page>, pos: &mut Position) -> Result<u64> {
    require_live(pos, page)?;
    take_out(cfg, &mut *root.load_mut()?, &mut *page.load_mut()?, pos.page, pos.slot, pos.weight)?;
    earnings_on_leaving(pos, cfg.acc_per_position, cfg.acc_per_premium_weight)
}

/// Take a collectible out of its slot, on a root and a page already loaded: the slot's
/// weight leaves the page's tree and the root's, the slot is freed, and the pool's
/// totals follow (TotalsMismatch should they ever disagree with the tree).
pub(crate) fn take_out(cfg: &mut Config, root: &mut Root, page: &mut Page, page_index: u32, slot: u16, weight: u64) -> Result<()> {
    fw_update(&mut page.tree, cfg.page_slots as usize, slot as usize, weight, false)?;
    page.occupant[slot as usize] = [0u8; 32];
    page.release(slot)?;
    fw_update(&mut root.tree, MAX_PAGES, page_index as usize, weight, false)?;
    cfg.total_weight = cfg.total_weight.checked_sub(weight).ok_or(VGachaError::TotalsMismatch)?;
    cfg.total_premium_weight = cfg.total_premium_weight.checked_sub(premium_weight_of(weight)).ok_or(VGachaError::TotalsMismatch)?;
    cfg.active_count = cfg.active_count.checked_sub(1).ok_or(VGachaError::TotalsMismatch)?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Arithmetic, randomness and bookkeeping

/// Whole USDC base units earned between `entry` and `acc`, and the accumulator
/// amount they use up (the fraction stays for later).
pub(crate) fn earnings(acc: u128, entry: u128) -> (u64, u128) {
    let units = div_acc_scale(sub_u128(acc, entry));
    (units as u64, units * ACC_SCALE)
}

/// Whole USDC base units of premium earned at premium weight `weight` between `entry`
/// and `acc`, and the accumulator amount they use up: rounded up, so what is left
/// is never more than what was not paid, and a fraction is never paid twice.
/// Constant steps.
pub(crate) fn premium_earnings(acc: u128, entry: u128, weight: u64) -> (u64, u128) {
    if weight == 0 {
        return (0, 0);
    }
    let units = div_acc_scale(mul_u128_u64(sub_u128(acc, entry), weight)).min(u64::MAX as u128);
    // weight <= 316,227 < 2^32 (premium_weight_of), and units * ACC_SCALE < 2^128.
    (units as u64, div_u128_small(units * ACC_SCALE + (weight as u128 - 1), weight))
}

/// What a position in the draw has earned up to the accumulators `acc` and
/// `premium_acc` (the pool's now, or a draw's): its equal share of the expected price, its
/// premium at its premium weight, and the premium it carries from earlier weights.
pub(crate) struct Earned {
    pub(crate) amount: u64,
    /// What `entry_acc` and `entry_premium_acc` move by when it is paid (`claim`).
    pub(crate) consumed: u128,
    pub(crate) premium_consumed: u128,
}

pub(crate) fn earned_by(pos: &Position, acc: u128, premium_acc: u128) -> Result<Earned> {
    let (base, consumed) = earnings(acc, pos.entry_acc);
    let (premium, premium_consumed) = premium_earnings(premium_acc, pos.entry_premium_acc, premium_weight_of(pos.weight));
    let amount = base.checked_add(premium).and_then(|a| a.checked_add(pos.premium_carry)).ok_or(VGachaError::Overflow)?;
    Ok(Earned { amount, consumed, premium_consumed })
}

/// What a position leaving the draw (drawn, withdrawn, stranded, evicted or
/// rested) is paid: everything it earned up to `acc` and `premium_acc`, its carried
/// premium cleared with it.
pub(crate) fn earnings_on_leaving(pos: &mut Position, acc: u128, premium_acc: u128) -> Result<u64> {
    let amount = earned_by(pos, acc, premium_acc)?.amount;
    pos.premium_carry = 0;
    Ok(amount)
}

/// Sets a position to earn from now on, owed nothing before, as it enters the
/// draw and once a rest has paid what it earned.
pub(crate) fn reset_earnings(cfg: &Config, pos: &mut Position) {
    pos.entry_acc = cfg.acc_per_position;
    pos.entry_premium_acc = cfg.acc_per_premium_weight;
    pos.premium_carry = 0;
}

/// Carries the premium a position earned at its old weight (`premium_carry`) before a
/// new value changes that weight, so the new weight earns from now on.
pub(crate) fn bank_premium(cfg: &Config, pos: &mut Position) -> Result<()> {
    let (premium, _) = premium_earnings(cfg.acc_per_premium_weight, pos.entry_premium_acc, premium_weight_of(pos.weight));
    pos.premium_carry = pos.premium_carry.checked_add(premium).ok_or(VGachaError::Overflow)?;
    pos.entry_premium_acc = cfg.acc_per_premium_weight;
    Ok(())
}

/// `a * b` on u128 by u64 in the same steps whatever the operands (see
/// `sub_u128`). Panics on overflow, which cannot happen here (an accumulator gap
/// times a premium weight under 2^19).
pub(crate) fn mul_u128_u64(a: u128, b: u64) -> u128 {
    let lo = (a as u64 as u128) * b as u128;
    let hi = ((a >> 64) as u64 as u128) * b as u128;
    assert!(hi >> 64 == 0, "128-bit multiplication overflow");
    add_u128(lo, hi << 64)
}

/// `a - b` on u128 in the same steps whatever the borrow (the native subtraction
/// branches on it). The helpers below run in constant steps because native
/// 128-bit arithmetic costs data-dependent compute, so a transaction simulated a
/// few slots before it lands could run out of budget. Panics on underflow, which
/// cannot happen here (an entry is never past the accumulator).
pub(crate) fn sub_u128(a: u128, b: u128) -> u128 {
    let (al, ah, bl, bh) = (a as u64, (a >> 64) as u64, b as u64, (b >> 64) as u64);
    let lo = al.wrapping_sub(bl);
    // The borrow out of the low half, by bit arithmetic.
    let borrow = core::hint::black_box(((!al & bl) | (!(al ^ bl) & lo)) >> 63);
    let hi = ah.checked_sub(bh).and_then(|h| h.checked_sub(borrow)).expect("128-bit subtraction underflow");
    ((hi as u128) << 64) | lo as u128
}

/// `a + b` on u128 in the same steps whatever the carry (see `sub_u128`). Panics
/// on overflow.
pub(crate) fn add_u128(a: u128, b: u128) -> u128 {
    let (al, ah, bl, bh) = (a as u64, (a >> 64) as u64, b as u64, (b >> 64) as u64);
    let lo = al.wrapping_add(bl);
    let carry = core::hint::black_box(((al & bl) | ((al | bl) & !lo)) >> 63);
    let hi = ah.checked_add(bh).and_then(|h| h.checked_add(carry)).expect("128-bit addition overflow");
    ((hi as u128) << 64) | lo as u128
}

/// `x / ACC_SCALE` exactly, in constant steps. ACC_SCALE = 10^12 = 2^12 * 5^12, so
/// it is a shift by 12, then a division by 5^12.
pub(crate) fn div_acc_scale(x: u128) -> u128 {
    const FIVES: u64 = 244_140_625; // 5^12
    const _: () = assert!(ACC_SCALE == 4096 * FIVES as u128);
    div_u128_small(x >> 12, FIVES)
}

/// `x / d` for 0 < d < 2^32, exactly: long division in four 32-bit digits, each
/// one 64-bit division (the remainder is under d, so it fits with the next digit).
/// Constant steps.
pub(crate) fn div_u128_small(x: u128, d: u64) -> u128 {
    assert!(d > 0 && d < 1 << 32, "divisor out of range");
    let mut q: u128 = 0;
    let mut r: u64 = 0;
    for shift in [96u32, 64, 32, 0] {
        let t = (r << 32) | ((x >> shift) as u64 & 0xffff_ffff);
        q = (q << 32) | (t / d) as u128;
        r = t % d;
    }
    q
}

/// `x / d` when the quotient fits in 64 bits (None otherwise), exactly: a binary
/// long division in 64 constant steps, the remainder kept in two 64-bit words and
/// every comparison done by arithmetic, never a branch.
pub(crate) fn div_u128_u64(x: u128, d: u64) -> Option<u64> {
    let (hi, lo) = ((x >> 64) as u64, x as u64);
    // A quotient past 64 bits (never, for a pool's numbers).
    if d == 0 || hi >= d { return None; }
    let (mut rh, mut rl) = (0u64, hi);
    let mut q = 0u64;
    for i in (0..64).rev() {
        // The remainder, doubled, with the next bit of x.
        rh = (rh << 1) | (rl >> 63);
        rl = (rl << 1) | ((lo >> i) & 1);
        // remainder - d, and whether it went below zero (by the borrow bits).
        let tl = rl.wrapping_sub(d);
        let borrow = ((!rl & d) | (!(rl ^ d) & tl)) >> 63;
        let th = rh.wrapping_sub(borrow);
        let ge = core::hint::black_box(1 - (th >> 63));
        let keep = ge.wrapping_neg(); // all ones when remainder >= d
        rl = (tl & keep) | (rl & !keep);
        rh = (th & keep) | (rh & !keep);
        q = (q << 1) | ge;
    }
    Some(q)
}

/// The SlotHashes sysvar.
pub(crate) const SLOT_HASHES_ID: Pubkey = anchor_lang::pubkey!("SysvarS1otHashes111111111111111111111111111");

/// The newest hash in the SlotHashes sysvar, and how many entries it holds (read
/// from the sysvar, never assumed).
pub(crate) fn recent_slot_hash(account: &UncheckedAccount) -> Result<([u8; 32], u64)> {
    require_keys_eq!(account.key(), SLOT_HASHES_ID, VGachaError::BadSysvar);
    let data = account.try_borrow_data()?;
    let len = slot_hash_entries(&data).ok_or_else(|| error!(VGachaError::BadSysvar))?;
    require!(len > 0, VGachaError::BadSysvar);
    Ok((entry_hash(&data, 0), len as u64))
}

/// The beacon round that draws a pull not proven in time: the first one due once
/// its timeout is over. Fixed when the pull is paid, since the timeout cannot
/// change while a pull is pending (set_params).
pub(crate) fn beacon_round(requested_at: i64, timeout_secs: i64) -> u64 {
    beacon::round_at(requested_at.saturating_add(timeout_secs))
}

/// Whether the beacon draws a pull paid at `requested_slot`, given the slot the
/// cluster last restarted at (0 for never): not one paid within
/// RESTART_SETTLE_SLOTS of a restart, nor one a restart came after.
pub(crate) fn beacon_draws(requested_slot: u64, last_restart_slot: u64) -> bool {
    last_restart_slot == 0 || requested_slot.saturating_sub(last_restart_slot) >= RESTART_SETTLE_SLOTS
}

/// When the fallback may draw a pull past its fallback slot. Where the beacon
/// draws it, BEACON_GRACE_SECS after its timeout, or after the end of a freeze
/// that held the beacon back past it (`frozen_until`), or both would open as the
/// freeze ends and the first sender would pick. At once where it does not.
pub(crate) fn fallback_opens_at(requested_at: i64, timeout_secs: i64, frozen_until: i64, beacon_draws: bool) -> i64 {
    if beacon_draws { requested_at.saturating_add(timeout_secs).max(frozen_until).saturating_add(BEACON_GRACE_SECS) } else { requested_at }
}

/// The fallback seed of a pull whose fallback slot is `first`: the hash of the
/// earliest slot that has one at or after the start of the current window,
/// windows being `window` slots laid from `first`. Within a window this is the
/// same hash for every caller at every moment (SlotHashes reaches back at least as
/// many slots as it holds entries, so that hash stays in it while the window
/// lasts), so nobody can pick an outcome by timing the call. Returns (slot, hash).
pub(crate) fn fallback_seed(account: &UncheckedAccount, first: u64, now_slot: u64, window: u64) -> Result<(u64, [u8; 32])> {
    require_keys_eq!(account.key(), SLOT_HASHES_ID, VGachaError::BadSysvar);
    let data = account.try_borrow_data()?;
    fallback_seed_within(&data, first, now_slot, window)
}

/// `fallback_seed` over the sysvar's bytes (u64 count, then (slot u64, hash)
/// entries, newest first), with windows of `window` slots (the SlotHashes length the
/// pull saw when paid), or fewer if the sysvar now holds fewer. Fixing the length
/// at payment keeps window starts put while the sysvar grows on a young cluster.
pub(crate) fn fallback_seed_within(data: &[u8], first: u64, now_slot: u64, window: u64) -> Result<(u64, [u8; 32])> {
    require!(now_slot > first, VGachaError::FallbackNotReady);
    let len = slot_hash_entries(data).ok_or_else(|| error!(VGachaError::BadSysvar))?;
    require!(len > 0, VGachaError::FallbackNotReady);
    let start = fallback_window_start(first, now_slot, (len as u64).min(window.max(1)));
    // Newest first, so the last of the entries at or after `start` is the earliest.
    let k = entries_at_or_after(data, len, start);
    require!(k > 0, VGachaError::FallbackNotReady);
    Ok((entry_slot(data, k - 1), entry_hash(data, k - 1)))
}

/// The start of the window `now_slot` falls in: windows of `window` slots
/// laid from `first` (now_slot > first, window > 0), the last one begun.
pub(crate) fn fallback_window_start(first: u64, now_slot: u64, window: u64) -> u64 {
    first + (now_slot - 1 - first) / window * window
}

/// The number of SlotHashes entries, once the bytes are known to hold them all.
fn slot_hash_entries(data: &[u8]) -> Option<usize> {
    let len = u64::from_le_bytes(data.get(..8)?.try_into().ok()?) as usize;
    (data.len() >= len.checked_mul(40)?.checked_add(8)?).then_some(len)
}
fn entry_slot(data: &[u8], i: usize) -> u64 { u64::from_le_bytes(data[8 + i * 40..16 + i * 40].try_into().unwrap()) }
fn entry_hash(data: &[u8], i: usize) -> [u8; 32] { data[16 + i * 40..48 + i * 40].try_into().unwrap() }

/// How many of the first `len` entries (newest first) have a slot at or after
/// `slot`. A branchless binary search whose steps depend only on `len`, so its
/// compute does not change with the current slot and a simulation measures
/// exactly what the transaction will cost.
fn entries_at_or_after(data: &[u8], len: usize, slot: u64) -> usize {
    if len == 0 { return 0; }
    let mut base = 0usize;
    let mut n = len;
    while n > 1 {
        let half = n / 2;
        // black_box stops the compiler turning the 0/1 product back into a branch.
        base += half * core::hint::black_box(at_or_after(entry_slot(data, base + half), slot));
        n -= half;
    }
    base + core::hint::black_box(at_or_after(entry_slot(data, base), slot))
}

/// 1 if `s >= slot`, else 0, by arithmetic. Both are below 2^63, so
/// `slot - s - 1` wraps to a value with its top bit set exactly when `s >= slot`.
#[inline(always)]
fn at_or_after(s: u64, slot: u64) -> usize { (slot.wrapping_sub(s).wrapping_sub(1) >> 63) as usize }

/// 64 bytes of draw seed, the size of a VRF output: `random`, numbered `number`,
/// mixed with `input` under `domain`.
fn draw_seed(domain: &[u8], input: &[u8], number: u64, random: &[u8]) -> [u8; 64] {
    let mut seed = [0u8; 64];
    for (half, out) in seed.chunks_exact_mut(32).enumerate() {
        out.copy_from_slice(&hashv(&[domain, input, &number.to_le_bytes(), random, &[half as u8]]).to_bytes());
    }
    seed
}

/// The draw seed of a pull the beacon draws: its VRF input mixed with the
/// signature of its round.
pub(crate) fn beacon_beta(alpha: &[u8; 32], round: u64, signature: &[u8; beacon::BEACON_SIGNATURE_LEN]) -> [u8; 64] {
    draw_seed(BEACON_DOMAIN, alpha, round, signature)
}

/// The draw seed of a pull the fallback draws: its VRF input mixed with a slot hash.
pub(crate) fn fallback_beta(alpha: &[u8; 32], slot: u64, hash: &[u8; 32]) -> [u8; 64] {
    draw_seed(FALLBACK_DOMAIN, alpha, slot, hash)
}

/// The hash of exactly `slot` in the SlotHashes sysvar, if it is still there.
pub(crate) fn slot_hash_of(account: &UncheckedAccount, slot: u64) -> Result<[u8; 32]> {
    require_keys_eq!(account.key(), SLOT_HASHES_ID, VGachaError::BadSysvar);
    let data = account.try_borrow_data()?;
    slot_hash_in(&data, slot).ok_or_else(|| error!(VGachaError::SeedNotReady))
}

/// `slot_hash_of` over the sysvar's bytes.
pub(crate) fn slot_hash_in(data: &[u8], slot: u64) -> Option<[u8; 32]> {
    let len = slot_hash_entries(data)?;
    let k = entries_at_or_after(data, len, slot);
    (k > 0 && entry_slot(data, k - 1) == slot).then(|| entry_hash(data, k - 1))
}

/// A proven pull's draw seed: its VRF output mixed with the hash of the slot it
/// was paid in. The key holder can compute the VRF output as soon as the input is
/// public, but the slot hash is unknown when the pull is signed, so not even the
/// key holder can know a pull's outcome before paying for it.
pub(crate) fn seeded_beta(beta: &[u8], slot: u64, hash: &[u8; 32]) -> [u8; 64] {
    draw_seed(SEED_DOMAIN, beta, slot, hash)
}

/// The sign bit of `x`: 1 when it is negative as an i64. Opaque to the compiler
/// on both sides, so it cannot turn the arithmetic around it back into a
/// comparison, which on SBF is a jump that makes the compute depend on the
/// values. The queues' clocks and checks below are built from these bits.
#[inline(always)]
fn sign_bit(x: u64) -> u64 {
    core::hint::black_box(core::hint::black_box(x) >> 63)
}

/// 1 when any of `count` waits, else 0.
#[inline(always)]
fn any_bit(count: u64) -> u64 {
    sign_bit(count.wrapping_neg())
}

/// 1 when a queue of `count` whose run began at `since` has waited
/// QUEUE_GRACE_SECS at `now`, else 0.
#[inline(always)]
fn queue_late(count: u32, since: i64, now: i64) -> u64 {
    any_bit(count as u64) & (sign_bit(now.wrapping_sub(since).wrapping_sub(QUEUE_GRACE_SECS) as u64) ^ 1)
}

/// When a queue's run began once one more joins it at `now`: `now` if none
/// waited (`count` 0), else `since`. Branchless, so what the one joining signs
/// costs the same whether others already wait.
#[inline(always)]
fn run_start(count: u32, since: i64, now: i64) -> i64 {
    let first = ((any_bit(count as u64) ^ 1) as i64).wrapping_neg();
    since ^ ((since ^ now) & first)
}

/// One more LEAVING position; the first starts the exits-first clock.
pub(crate) fn leaving_started(cfg: &mut Config, now: i64) {
    cfg.leaving_since = run_start(cfg.leaving_count, cfg.leaving_since, now);
    cfg.leaving_count += 1;
}

/// Count a newly PARKED position and record when it began to wait (for
/// strand_parked); the first of a run sets `parked_since`.
pub(crate) fn parked_started(cfg: &mut Config, pos: &mut Position, now: i64) {
    cfg.parked_since = run_start(cfg.parked_count, cfg.parked_since, now);
    cfg.parked_count = cfg.parked_count.saturating_add(1);
    // Never 0, which means not waiting (parked_ended).
    pos.waiting_since = now.max(1);
}

/// Whether new pulls must wait for a queue of `count` withdrawals (`ExitsFirst`)
/// or parked collectibles (`ParkedFirst`) whose run began at `since`, which is
/// once the run has waited QUEUE_GRACE_SECS (a clock gone back reads as no
/// wait). Branchless, so request_pull's compute does not depend on what others
/// have queued.
pub(crate) fn queue_first(count: u32, since: i64, now: i64) -> bool {
    queue_late(count, since, now) != 0
}

/// Whether new pulls must wait for the withdrawals (`ExitsFirst`). They do past
/// QUEUE_GRACE_SECS as for parked collectibles (queue_first), and with no pull
/// pending also for the first EXIT_PRIORITY_SECS of their run, so a withdrawal
/// asked for on a quiet pool completes before a new pull can draw it (a clock
/// gone back reads as no wait). Branchless, as queue_first.
pub(crate) fn exits_first(cfg: &Config, now: i64) -> bool {
    let idle = any_bit(cfg.pending_requests as u64) ^ 1;
    let waited = now.wrapping_sub(cfg.leaving_since);
    // 1 from the run's start until its priority ends.
    let early = (sign_bit(waited as u64) ^ 1) & sign_bit(waited.wrapping_sub(EXIT_PRIORITY_SECS) as u64);
    queue_late(cfg.leaving_count, cfg.leaving_since, now) | (any_bit(cfg.leaving_count as u64) & idle & early) != 0
}

/// A PARKED position left (back in the draw, back to its owner, or withdrawn).
/// Only a position still counted (`waiting_since` set) comes off the count, so
/// taking one off twice takes nothing the second time.
pub(crate) fn parked_ended(cfg: &mut Config, pos: &mut Position) {
    if pos.waiting_since > 0 {
        cfg.parked_count = cfg.parked_count.saturating_sub(1);
        if cfg.parked_count == 0 { cfg.parked_since = 0; }
    }
    pos.waiting_since = 0;
}

/// Whether `allowed` admits the position's collection for its kind, read from the
/// account itself, so a collection disallowed since (account closed) reads as not
/// admitted instead of failing the instruction. An account that does not admit it
/// must be the collection's own AllowedCollection address, so no other account
/// can make an admitted collectible read as not admitted.
pub(crate) fn admitted(allowed: &AccountInfo, pos: &Position) -> Result<bool> {
    if allowed.owner == &crate::ID {
        if let Ok(a) = AllowedCollection::try_deserialize(&mut &allowed.try_borrow_data()?[..]) {
            if a.collection == pos.collection && a.kind == pos.kind { return Ok(true); }
        }
    }
    let (address, _) = Pubkey::find_program_address(&[ALLOWED_SEED, pos.collection.as_ref()], &crate::ID);
    require_keys_eq!(allowed.key(), address, VGachaError::NotAllowedCollection);
    Ok(false)
}

/// A LEAVING position left (withdrawn, stranded, evicted, or drawn and settled).
/// The count saturates.
pub(crate) fn leaving_ended(cfg: &mut Config) {
    cfg.leaving_count = cfg.leaving_count.saturating_sub(1);
    if cfg.leaving_count == 0 { cfg.leaving_since = 0; }
}

/// Move up to `amount` lamports from a program account (a pull's set-aside) to
/// `to`, keeping it rent-exempt; returns what moved. Never fails for want of
/// lamports, because the rent can change between a pull and its settlement.
pub(crate) fn pay_lamports_up_to(from: &AccountInfo, to: &AccountInfo, amount: u64) -> Result<u64> {
    repay_lamports(from, to, amount, Rent::get()?.minimum_balance(from.data_len()))
}

/// Pay `amount` USDC from the vault to `to` (nothing if zero).
pub(crate) fn pay_from_vault<'info>(
    token_program: &Program<'info, Token>,
    vault: &Account<'info, TokenAccount>,
    to: &AccountInfo<'info>,
    authority: &UncheckedAccount<'info>,
    authority_bump: u8,
    amount: u64,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let seeds: &[&[u8]] = &[AUTHORITY_SEED, &[authority_bump]];
    token::transfer(
        CpiContext::new_with_signer(token_program.key(),
            Transfer { from: vault.to_account_info(), to: to.clone(), authority: authority.to_account_info() },
            &[seeds],
        ),
        amount,
    )
}

/// The depositor's USDC account for a permissionless payout (finish_withdraw,
/// settle): any USDC account of `owner`'s as given or, if nothing exists at
/// `account`, `owner`'s associated token account, created at `payer`'s cost.
/// The instruction repays `payer` what its balance fell by from the depositor's
/// own rent (`repay_payer`, `repay_lamports`), so completing someone's
/// withdrawal or settlement costs the sender nothing, and a depositor gains
/// nothing by closing its account.
#[allow(clippy::too_many_arguments)]
pub(crate) fn usdc_account_of<'info>(
    account: &UncheckedAccount<'info>,
    owner: &AccountInfo<'info>,
    mint: &Account<'info, Mint>,
    payer: &AccountInfo<'info>,
    associated_token_program: &Program<'info, AssociatedToken>,
    system_program: &Program<'info, System>,
    token_program: &Program<'info, Token>,
) -> Result<()> {
    if account.data_is_empty() && *account.owner == anchor_lang::system_program::ID {
        require_keys_eq!(account.key(), get_associated_token_address(&owner.key(), &mint.key()), VGachaError::NotUsdcAccount);
        anchor_spl::associated_token::create(CpiContext::new(associated_token_program.key(), anchor_spl::associated_token::Create {
            payer: payer.clone(),
            associated_token: account.to_account_info(),
            authority: owner.clone(),
            mint: mint.to_account_info(),
            system_program: system_program.to_account_info(),
            token_program: token_program.to_account_info(),
        }))?;
    }
    // Whether it can receive is pay_or_owe's to decide; what it cannot take is kept for the depositor.
    Ok(())
}

/// A USDC account of `owner`'s that a transfer can reach now: the token
/// program's, of the pool's mint, not frozen.
pub(crate) fn usable_usdc(account: &AccountInfo, owner: &Pubkey, mint: &Pubkey) -> bool {
    if account.owner != &anchor_spl::token::ID {
        return false;
    }
    let Ok(data) = account.try_borrow_data() else { return false };
    let Ok(t) = TokenAccount::try_deserialize(&mut &data[..]) else { return false };
    t.mint == *mint && t.owner == *owner && !t.is_frozen()
}

/// Pay a depositor's earnings in a payout someone else sends: to `to` if it is a
/// usable USDC account of the depositor's; otherwise `to` must be the depositor's
/// associated account (frozen, or handed to another owner, which SPL Token
/// allows) and the amount is credited to its `Owed` account (created at `payer`'s
/// cost, whatever lamports were sent to its address first) for `claim_owed`.
/// `owed` is optional so the usual payout carries no extra account; without it an
/// undeliverable payout fails with `WrongOwedAccount` and is resent with it. So
/// nothing a depositor does with its own accounts can block a settlement, a
/// completed withdrawal, a strand or an eviction.
#[allow(clippy::too_many_arguments)]
pub(crate) fn pay_or_owe<'info>(
    cfg: &mut Config,
    token_program: &Program<'info, Token>,
    vault: &Account<'info, TokenAccount>,
    authority: &UncheckedAccount<'info>,
    to: &AccountInfo<'info>,
    depositor: &Pubkey,
    owed: Option<&AccountInfo<'info>>,
    payer: &AccountInfo<'info>,
    system_program: &AccountInfo<'info>,
    amount: u64,
) -> Result<()> {
    // Checked even with nothing to pay, so only the depositor's accounts are accepted.
    if usable_usdc(to, depositor, &cfg.usdc_mint) {
        return pay_from_vault(token_program, vault, to, authority, cfg.authority_bump, amount);
    }
    require_keys_eq!(to.key(), get_associated_token_address(depositor, &cfg.usdc_mint), VGachaError::NotUsdcAccount);
    if amount == 0 {
        return Ok(());
    }
    let owed = owed.ok_or(VGachaError::WrongOwedAccount)?;
    let (address, bump) = Pubkey::find_program_address(&[OWED_SEED, depositor.as_ref()], &crate::ID);
    require_keys_eq!(owed.key(), address, VGachaError::WrongOwedAccount);
    let seeds: &[&[u8]] = &[OWED_SEED, depositor.as_ref(), &[bump]];
    let space = 8 + Owed::INIT_SPACE;
    let mut o = if owed.owner == &crate::ID {
        Owed::try_deserialize(&mut &owed.try_borrow_data()?[..])?
    } else {
        // Funded, allocated and assigned rather than created, so lamports sent to the
        // address first cannot block it.
        let need = Rent::get()?.minimum_balance(space).saturating_sub(owed.lamports());
        if need > 0 {
            system_program::transfer(CpiContext::new(system_program.key(), system_program::Transfer { from: payer.clone(), to: owed.clone() }), need)?;
        }
        system_program::allocate(CpiContext::new_with_signer(system_program.key(), system_program::Allocate { account_to_allocate: owed.clone() }, &[seeds]), space as u64)?;
        system_program::assign(CpiContext::new_with_signer(system_program.key(), system_program::Assign { account_to_assign: owed.clone() }, &[seeds]), &crate::ID)?;
        Owed { depositor: *depositor, amount: 0, bump, reserved: [0; 32] }
    };
    o.amount = o.amount.checked_add(amount).ok_or(VGachaError::Overflow)?;
    o.try_serialize(&mut &mut owed.try_borrow_mut_data()?[..])?;
    cfg.owed_total = cfg.owed_total.checked_add(amount).ok_or(VGachaError::Overflow)?;
    emit!(EarningsOwed { depositor: *depositor, amount, total: o.amount });
    Ok(())
}

/// Where lamports owed to `wallet` go: the wallet, unless it is under the
/// rent-exempt minimum for its size (empty, or left short by a rise in rent) and
/// `amount` would not bring it up to that minimum; then they go to `instead`
/// (the sender).
///
/// The runtime's rule since SIMD-0392 (active on mainnet): an account may end a
/// transaction under the minimum only if it held lamports before it, keeps its
/// owner, did not grow and holds no less than it started with. A wallet left
/// short by a rise in rent could therefore take the credit now; an empty one
/// (0 lamports, so not yet an account) still cannot. A credit that leaves it
/// under the minimum fails the whole transaction, and the payout could never
/// complete. This keeps the older, stricter test for both, because sending a
/// short wallet's lamports to the sender is always accepted, whichever rule a
/// cluster runs.
pub(crate) fn wallet_or<'a, 'info>(wallet: &'a AccountInfo<'info>, instead: &'a AccountInfo<'info>, amount: u64) -> Result<&'a AccountInfo<'info>> {
    Ok(if amount > 0 && short_of_rent(wallet.lamports(), amount, Rent::get()?.minimum_balance(wallet.data_len())) { instead } else { wallet })
}

/// Whether an account holding `lamports`, under `minimum`, would still be under it
/// after receiving `amount` (a credit the runtime refuses for an empty account,
/// and refused for any account before SIMD-0392; see `wallet_or`).
pub(crate) fn short_of_rent(lamports: u64, amount: u64, minimum: u64) -> bool {
    lamports < minimum && lamports.saturating_add(amount) < minimum
}

/// Repay `payer` up to `spent` lamports out of `from`, a program account being
/// emptied (a closing position, a pull's set-aside), keeping `keep` in it.
/// Returns what moved.
pub(crate) fn repay_lamports(from: &AccountInfo, payer: &AccountInfo, spent: u64, keep: u64) -> Result<u64> {
    let pay = spent.min(from.lamports().saturating_sub(keep));
    from.sub_lamports(pay)?;
    payer.add_lamports(pay)?;
    Ok(pay)
}

/// Whether a strand's wait, begun at `since`, is over: STRAND_AFTER_SECS from the
/// latest of `since`, the last unpause (`resumed_at`) and the end of the last
/// freeze (`frozen_until`). Time the pool could not move does not count.
pub(crate) fn strand_due(since: i64, resumed_at: i64, frozen_until: i64, now: i64) -> bool {
    let from = since.max(resumed_at).max(frozen_until);
    now.saturating_sub(from) >= STRAND_AFTER_SECS
}

/// A sweep's split of the fees owed: what goes to the treasury, and what stays
/// owed (the keeper's reserve, or all of it when less is owed). The two add up to
/// the fees owed.
pub(crate) fn sweep_split(fees_owed: u64, reserve: u64) -> (u64, u64) {
    let keep = fees_owed.min(reserve);
    (fees_owed - keep, keep)
}

/// The balance under which the keeper may be refilled. It is a new page's rent
/// plus the admin's margin, and never less than KEEPER_CUSHION whatever the rent.
pub(crate) fn refill_floor(page_rent: u64, margin: u64) -> u64 {
    page_rent.saturating_add(margin).max(KEEPER_CUSHION)
}

/// What a keeper refill pays: the least of what was asked, its allowance and the fees owed.
pub(crate) fn refill_amount(asked: u64, allowance: u64, fees_owed: u64) -> u64 {
    asked.min(allowance).min(fees_owed)
}

/// No freed slot left anywhere: the slots ever used (every page but the last
/// full, the last up to `last_used`) are all occupied.
pub(crate) fn no_freed_slot_left(page_count: u32, page_slots: u32, last_used: u16, active: u32) -> bool {
    let used = (page_count as u64).saturating_sub(1).saturating_mul(page_slots as u64).saturating_add(last_used as u64);
    used <= active as u64
}

/// What the rent fund keeps back (`take_rent_surplus` pays only above it):
/// RENT_FUND_RESERVE_PAGES pages' rent at the current rent, the slot shares
/// already paid by collectibles still to take a slot (PRICING, PARKED, HELD,
/// RESTING) or that a waiting pull will draw, and the fund's own rent-exempt
/// minimum. The few drawn and not settled yet are left to the pages' margin.
pub(crate) fn rent_fund_reserve(cfg: &Config, rent: &Rent) -> Result<u64> {
    let waiting = u64::from(cfg.pricing_count)
        .saturating_add(u64::from(cfg.parked_count))
        .saturating_add(u64::from(cfg.held_count))
        .saturating_add(u64::from(cfg.resting_count))
        .saturating_add(u64::from(cfg.pending_collectibles));
    Ok(rent.minimum_balance(Page::SPACE).saturating_mul(RENT_FUND_RESERVE_PAGES)
        .saturating_add(slot_share(cfg)?.saturating_mul(waiting))
        .saturating_add(rent.minimum_balance(0)))
}

/// What the keeper may take from the rent fund: at most `asked`, never any of `reserve`.
pub(crate) fn rent_surplus(asked: u64, fund: u64, reserve: u64) -> u64 {
    asked.min(fund.saturating_sub(reserve))
}

/// Move what `account` (one of this program's) holds above its rent-exempt
/// minimum, at `rent`, to `fund`. Returns what moved; the account is left at
/// its minimum, never under it.
pub(crate) fn reclaim_excess(account: &AccountInfo, fund: &AccountInfo, rent: &Rent) -> Result<u64> {
    let excess = account.lamports().saturating_sub(rent.minimum_balance(account.data_len()));
    if excess > 0 {
        account.sub_lamports(excess)?;
        fund.add_lamports(excess)?;
    }
    Ok(excess)
}

/// Check that `page` is one of the root's pages, as `reclaim_rent` takes it
/// from `remaining_accounts`: writable, owned by this program, a `Page` by its
/// discriminator, and the key the root lists at the page's own index (below
/// `page_count`). Anything else, the root itself included, is `WrongPage`.
pub(crate) fn page_of_root(page: &AccountInfo, pages: &[[u8; 32]], page_count: u32) -> Result<()> {
    require!(page.is_writable && page.owner == &crate::ID, VGachaError::WrongPage);
    let data = page.try_borrow_data()?;
    require!(data.len() >= 12 && data[..8] == *Page::DISCRIMINATOR, VGachaError::WrongPage);
    let index = u32::from_le_bytes([data[8], data[9], data[10], data[11]]);
    require!(index < page_count && pages.get(index as usize) == Some(&page.key().to_bytes()), VGachaError::WrongPage);
    Ok(())
}

/// The keeper's allowance after a fee is drawn: its share added, capped at `max`.
pub(crate) fn allowance_after(allowance: u64, fee: u64, share_bps: u16, max: u64) -> u64 {
    let share = (fee as u128 * share_bps as u128 / 10_000) as u64;
    allowance.saturating_add(share).min(max)
}

/// The size the code gives the Borsh account type with this discriminator (its 8
/// bytes included), for grow_account; None for any other bytes.
pub(crate) fn account_space(disc: &[u8]) -> Option<usize> {
    use anchor_lang::Discriminator;
    use crate::state::*;
    let kinds: [(&[u8], usize); 7] = [
        (Config::DISCRIMINATOR, 8 + Config::INIT_SPACE),
        (Position::DISCRIMINATOR, 8 + Position::INIT_SPACE),
        (AllowedCollection::DISCRIMINATOR, 8 + AllowedCollection::INIT_SPACE),
        (PlayerState::DISCRIMINATOR, 8 + PlayerState::INIT_SPACE),
        (PullRequest::DISCRIMINATOR, 8 + PullRequest::INIT_SPACE),
        (Release::DISCRIMINATOR, 8 + Release::INIT_SPACE),
        (Owed::DISCRIMINATOR, 8 + Owed::INIT_SPACE),
    ];
    kinds.iter().find(|(d, _)| *d == disc).map(|(_, n)| *n)
}

/// This program's upgrade authority: the one in `program_data`, the ProgramData account
/// `program` names, both the upgradeable loader's. None when either is anything else, or
/// the program has none left. Read by hand (UpgradeableLoaderState: Program is tag 2 and
/// the ProgramData's address, ProgramData is tag 3, a slot and an Option<Pubkey>), since
/// Anchor's reader brings 57 KB of bincode and serde into the binary.
pub(crate) fn upgrade_authority(program: &AccountInfo, program_data: &AccountInfo) -> Result<Option<Pubkey>> {
    let (p, d) = (program.try_borrow_data()?, program_data.try_borrow_data()?);
    let named = program.owner == &UPGRADEABLE_LOADER_ID && program_data.owner == &UPGRADEABLE_LOADER_ID
        && p.len() >= 36 && p[..4] == [2, 0, 0, 0] && p[4..36] == program_data.key().to_bytes()
        && d.len() >= 45 && d[..4] == [3, 0, 0, 0] && d[12] == 1;
    Ok(named.then(|| Pubkey::new_from_array(d[13..45].try_into().unwrap())))
}

/// Whether the guardian freeze holds at `now` (Config::not_frozen).
pub(crate) fn frozen_at(frozen_until: i64, now: i64) -> bool {
    now < frozen_until
}

/// Whether the guardian may freeze again at `now`: only once the pool has been
/// open FREEZE_OPEN_SECS since the last freeze ended (Config::may_freeze).
/// Saturating, so an end far ahead never wraps into the past.
pub(crate) fn may_freeze_at(frozen_until: i64, now: i64) -> bool {
    now >= frozen_until.saturating_add(crate::FREEZE_OPEN_SECS)
}

/// Whether new pulls must wait for a reprice window (`RepricesFirst`): one is
/// open (`since` not zero), its grace is over and it has not run its course.
/// Ending it (`end_reprice_window`) sets `since` to zero. A clock gone back
/// reads as no wait. Branchless, as queue_first, so request_pull's compute
/// does not depend on whether a window is open.
pub(crate) fn reprices_first(since: i64, now: i64) -> bool {
    // 1 when a window is open: `since` above zero (open_reprice_window never stores less than 1).
    let some = any_bit(since as u64) & (sign_bit(since as u64) ^ 1);
    let waited = now.wrapping_sub(since);
    // 1 once the wait reaches the grace, and 1 while the window has not run its course.
    let late = sign_bit(waited.wrapping_sub(crate::REPRICE_GRACE_SECS) as u64) ^ 1;
    let open = sign_bit(waited.wrapping_sub(crate::REPRICE_HOLD_SECS) as u64);
    some & late & open != 0
}

/// When the last reprice window ended: by itself at `since +
/// REPRICE_HOLD_SECS` while one is recorded as open, else when it was ended
/// early (`ended`, zero before the first). Wide, so no time near the clock's
/// end wraps.
pub(crate) fn reprice_window_end(since: i64, ended: i64) -> i128 {
    if since != 0 { since as i128 + crate::REPRICE_HOLD_SECS as i128 } else { ended as i128 }
}

/// Whether the price authority may open a reprice window at `now`: none open,
/// and REPRICE_COOLDOWN_SECS since the last one ended (by itself or early), as
/// the guardian's freeze waits FREEZE_OPEN_SECS.
pub(crate) fn may_open_reprice_at(since: i64, ended: i64, now: i64) -> bool {
    now as i128 >= reprice_window_end(since, ended) + crate::REPRICE_COOLDOWN_SECS as i128
}

/// The message a VRF key proves to be set (initialize, set_vrf_key): bound to
/// this program and to the key itself, so a proof shows that whoever sets the
/// key holds its secret, and is good for nothing else (no draw's input has
/// this domain).
pub(crate) fn vrf_key_alpha(pk: &[u8; 32]) -> [u8; 32] {
    solana_sha256_hasher::hashv(&[crate::VRF_KEY_DOMAIN, crate::ID.as_ref(), pk]).to_bytes()
}

/// A VRF key the pool can use: a valid point, with a proof by its secret over
/// `vrf_key_alpha`. A key nobody holds would leave every pull to the beacon.
pub(crate) fn vrf_key_proven(pk: &[u8; 32], proof: &[u8; crate::ecvrf::PROOF_LEN]) -> Result<()> {
    require!(crate::ecvrf::valid_public_key(pk), VGachaError::BadVrfKey);
    require!(crate::ecvrf::verify(pk, &vrf_key_alpha(pk), proof).is_some(), VGachaError::VrfKeyNotProven);
    Ok(())
}
