//! Account constraints of every instruction.

use crate::*;

// ---------------------------------------------------------------------------
// Accounts

#[derive(Accounts)]
pub struct Initialize<'info> {
    /// The program's upgrade authority, who becomes the admin. Pays for the config, the vault
    /// and the rent fund's rent-exempt minimum.
    #[account(mut)]
    pub admin: Signer<'info>,
    /// The pool's config (PDA `["config"]`), created here.
    #[account(init, payer = admin, space = 8 + Config::INIT_SPACE, seeds = [CONFIG_SEED], bump)]
    pub config: Box<Account<'info, Config>>,
    /// The draw's root: a zero-filled account of this program of `Root` size, created
    /// beforehand (too large for a CPI). The config records its key.
    #[account(zero)]
    pub root: AccountLoader<'info, Root>,
    /// The first page of slots: a zero-filled account of this program of `Page` size, created
    /// beforehand. The root registers it as page 0.
    #[account(zero)]
    pub page0: AccountLoader<'info, Page>,
    /// The USDC mint (6 decimals, checked). Every amount in the pool is in its base units.
    pub usdc_mint: Box<Account<'info, Mint>>,
    /// The pool's authority (PDA `["authority"]`): owns the vault and every collectible in
    /// custody, and signs for them. Only its bump is recorded here.
    /// CHECK: PDA that owns the vault and every collectible in custody.
    #[account(seeds = [AUTHORITY_SEED], bump)]
    pub authority: UncheckedAccount<'info>,
    /// The vault (PDA `["vault"]`), created here: the pool's USDC token account, of
    /// `usdc_mint`, owned by the authority.
    #[account(init, payer = admin, seeds = [VAULT_SEED], bump, token::mint = usdc_mint, token::authority = authority)]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// The rent fund (PDA `["rent_fund"]`), a system account topped up here to its rent-exempt
    /// minimum. Deposits pay their slot share into it and it pays for new pages.
    #[account(mut, seeds = [RENT_FUND_SEED], bump)]
    pub rent_fund: SystemAccount<'info>,
    /// The SPL Token program, to create the vault.
    pub token_program: Program<'info, Token>,
    /// The System program, to create the accounts and fund the rent fund.
    pub system_program: Program<'info, System>,
    /// Only the upgrade authority may initialise, so nobody can front-run the
    /// deployment with their own VRF key and themselves as admin.
    pub program: Program<'info, crate::program::Vgacha>,
    /// This program's ProgramData account: its upgrade authority must be the admin.
    /// CHECK: read by `upgrade_authority`, which checks its owner, layout and address.
    #[account(constraint = upgrade_authority(&program, &program_data)? == Some(admin.key()) @ VGachaError::NotUpgradeAuthority)]
    pub program_data: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct AdminOnly<'info> {
    /// The admin the config names (has_one).
    pub admin: Signer<'info>,
    /// The pool's config (PDA `["config"]`), whose settings the instruction changes.
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = admin)]
    pub config: Box<Account<'info, Config>>,
}

/// Signed by the guardian: pause or freeze, its only powers.
#[derive(Accounts)]
pub struct GuardianOnly<'info> {
    /// The guardian the config names; refused while none is set.
    pub guardian: Signer<'info>,
    /// The pool's config (PDA `["config"]`): records the pause (and the freeze) and moves the
    /// settings version on.
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump,
              constraint = config.guardian == guardian.key() && guardian.key() != Pubkey::default() @ VGachaError::NotGuardian)]
    pub config: Box<Account<'info, Config>>,
}

#[derive(Accounts)]
pub struct AcceptAdmin<'info> {
    /// The admin proposed by `propose_admin`, who takes over.
    pub new_admin: Signer<'info>,
    /// The pool's config (PDA `["config"]`): its admin changes and the proposal is cleared.
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump,
              constraint = config.pending_admin == new_admin.key() && new_admin.key() != Pubkey::default()
                  @ VGachaError::NotPendingAdmin)]
    pub config: Box<Account<'info, Config>>,
}

#[derive(Accounts)]
pub struct AddPage<'info> {
    /// Anyone (in practice the keeper): creates `new_page` in the same transaction and is
    /// reimbursed its rent from the rent fund.
    #[account(mut)]
    pub payer: Signer<'info>,
    /// The pool's config (PDA `["config"]`), which names the root (has_one).
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = root)]
    pub config: Box<Account<'info, Config>>,
    /// The draw's root, the one the config names: the new page's key is appended to it.
    #[account(mut)]
    pub root: AccountLoader<'info, Root>,
    /// The root's last page, which must have no never-used slot left.
    pub last_page: AccountLoader<'info, Page>,
    /// Created by the payer in the same transaction (its key signs), so nobody can
    /// register an account someone else created and be paid its rent.
    #[account(zero, signer)]
    pub new_page: AccountLoader<'info, Page>,
    /// The rent fund (PDA `["rent_fund"]`): pays the payer the new page's rent, and must keep
    /// its own rent-exempt minimum.
    #[account(mut, seeds = [RENT_FUND_SEED], bump = config.rent_fund_bump)]
    pub rent_fund: SystemAccount<'info>,
    /// The System program, for the reimbursement.
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Deposit<'info> {
    /// The collectible's owner: signs the Core transfer into custody, and pays the position's
    /// rent and a slot's share of a page's rent.
    #[account(mut)]
    pub depositor: Signer<'info>,
    /// The pool's config (PDA `["config"]`): counts the collectible as waiting for a value.
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    /// The new position (PDA `["position", asset]`), created here in PRICING.
    #[account(init, payer = depositor, space = 8 + Position::INIT_SPACE,
              seeds = [POSITION_SEED, asset.key().as_ref()], bump)]
    pub position: Box<Account<'info, Position>>,
    /// The Core asset to deposit: owned by Metaplex Core, held by the depositor and in
    /// `collection`. It moves to the pool's authority.
    /// CHECK: Core asset, validated in check_core_asset and by the Core CPI.
    #[account(mut)]
    pub asset: UncheckedAccount<'info>,
    /// The asset's Core collection, which must be admitted; read by the Core transfer (never
    /// written, since Core's TransferV1 takes it read-only).
    /// CHECK: the asset's Core collection, matched against the asset data.
    pub collection: UncheckedAccount<'info>,
    /// The collection's admission (PDA `["allowed", collection]`), of kind Core.
    #[account(seeds = [ALLOWED_SEED, collection.key().as_ref()], bump = allowed.bump,
              constraint = allowed.kind == KIND_CORE @ VGachaError::NotAllowedCollection)]
    pub allowed: Box<Account<'info, AllowedCollection>>,
    /// The pool's authority (PDA `["authority"]`), the collectible's new owner.
    /// CHECK: PDA, the collectible's new owner.
    #[account(seeds = [AUTHORITY_SEED], bump = config.authority_bump)]
    pub authority: UncheckedAccount<'info>,
    /// The rent fund (PDA `["rent_fund"]`): receives the slot share.
    #[account(mut, seeds = [RENT_FUND_SEED], bump = config.rent_fund_bump)]
    pub rent_fund: SystemAccount<'info>,
    /// The Metaplex Core program (address checked), for the transfer.
    /// CHECK: address-pinned.
    #[account(address = MPL_CORE_ID)]
    pub mpl_core_program: UncheckedAccount<'info>,
    /// The System program, for the rent payments.
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct DepositPnft<'info> {
    /// The pNFT's owner: signs the Token Metadata transfer into custody, and pays the
    /// position's rent, the pool's token account and token record, and a slot's rent share.
    #[account(mut)]
    pub depositor: Signer<'info>,
    /// The pool's config (PDA `["config"]`): counts the collectible as waiting for a value.
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    /// The new position (PDA `["position", mint]`), created here in PRICING.
    #[account(init, payer = depositor, space = 8 + Position::INIT_SPACE,
              seeds = [POSITION_SEED, mint.key().as_ref()], bump)]
    pub position: Box<Account<'info, Position>>,
    /// The pNFT's mint. The Token Metadata accounts, in the remaining accounts, are derived
    /// from it and checked.
    /// CHECK: the collectible's mint; everything else is derived from it.
    pub mint: UncheckedAccount<'info>,
    /// The verified collection in the pNFT's metadata (the collection NFT's mint), which must
    /// be admitted.
    /// CHECK: must be the verified collection in the metadata, checked in the handler.
    pub collection: UncheckedAccount<'info>,
    /// The collection's admission (PDA `["allowed", collection]`), of kind Token Metadata.
    #[account(seeds = [ALLOWED_SEED, collection.key().as_ref()], bump = allowed.bump,
              constraint = allowed.kind == KIND_PNFT @ VGachaError::NotAllowedCollection)]
    pub allowed: Box<Account<'info, AllowedCollection>>,
    /// The pool's authority (PDA `["authority"]`), the pNFT's new owner.
    /// CHECK: PDA, the collectible's new owner.
    #[account(seeds = [AUTHORITY_SEED], bump = config.authority_bump)]
    pub authority: UncheckedAccount<'info>,
    /// The rent fund (PDA `["rent_fund"]`): receives the slot share.
    #[account(mut, seeds = [RENT_FUND_SEED], bump = config.rent_fund_bump)]
    pub rent_fund: SystemAccount<'info>,
    /// The SPL Token program, for the Token Metadata transfer.
    pub token_program: Program<'info, Token>,
    /// The System program, for the rent payments and the transfer.
    pub system_program: Program<'info, System>,
}

/// Signed by the price authority.
#[derive(Accounts)]
pub struct SetValue<'info> {
    /// The price authority the config names (has_one).
    pub price_authority: Signer<'info>,
    /// The pool's config (PDA `["config"]`), which names the root (has_one): its counts and
    /// totals follow the new value.
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = root, has_one = price_authority @ VGachaError::NotPriceAuthority)]
    pub config: Box<Account<'info, Config>>,
    /// The draw's root, the one the config names: written when the collectible enters the
    /// draw or is reweighed in it.
    #[account(mut)]
    pub root: AccountLoader<'info, Root>,
    /// The position's page if it is in the draw, or the page a first value inserts
    /// it into; none otherwise.
    #[account(mut)]
    pub page: Option<AccountLoader<'info, Page>>,
    /// The collectible's position (PDA `["position", asset]`), which takes the value.
    #[account(mut, seeds = [POSITION_SEED, position.asset.as_ref()], bump = position.bump)]
    pub position: Box<Account<'info, Position>>,
    /// The AllowedCollection PDA of the position's collection (`["allowed", collection]`),
    /// even if closed. Read for a first value only, so that no collectible of a collection
    /// no longer admitted enters the draw.
    /// CHECK: read by `admitted`, which checks its owner, data and address.
    pub allowed: UncheckedAccount<'info>,
}

/// The price authority alone, on the config (open_reprice_window, end_reprice_window).
#[derive(Accounts)]
pub struct PriceAuthorityOnly<'info> {
    /// The price authority the config names (has_one).
    pub price_authority: Signer<'info>,
    /// The pool's config (PDA `["config"]`): records when the reprice window opened or ended.
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = price_authority @ VGachaError::NotPriceAuthority)]
    pub config: Box<Account<'info, Config>>,
}

#[derive(Accounts)]
pub struct AllowCollection<'info> {
    /// The admin the config names (has_one); pays the admission's rent.
    #[account(mut)]
    pub admin: Signer<'info>,
    /// The pool's config (PDA `["config"]`).
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = admin)]
    pub config: Box<Account<'info, Config>>,
    /// The collection to admit: a Core collection, or a Token Metadata collection NFT's mint.
    /// Only its key is used.
    /// CHECK: identity only (the collection's key).
    pub collection: UncheckedAccount<'info>,
    /// The collection's admission (PDA `["allowed", collection]`), created here.
    #[account(init, payer = admin, space = 8 + AllowedCollection::INIT_SPACE,
              seeds = [ALLOWED_SEED, collection.key().as_ref()], bump)]
    pub allowed: Box<Account<'info, AllowedCollection>>,
    /// The System program, to create the admission.
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct DisallowCollection<'info> {
    /// The admin the config names (has_one); receives the admission's rent.
    #[account(mut)]
    pub admin: Signer<'info>,
    /// The pool's config (PDA `["config"]`).
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = admin)]
    pub config: Box<Account<'info, Config>>,
    /// The collection's admission (PDA `["allowed", collection]`), closed here.
    #[account(mut, close = admin, seeds = [ALLOWED_SEED, allowed.collection.as_ref()], bump = allowed.bump)]
    pub allowed: Box<Account<'info, AllowedCollection>>,
}

#[derive(Accounts)]
pub struct Claim<'info> {
    /// The position's depositor (has_one).
    pub depositor: Signer<'info>,
    /// The pool's config (PDA `["config"]`).
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    /// The position's page: the collectible must still be in its slot there.
    pub page: AccountLoader<'info, Page>,
    /// The position (PDA `["position", asset]`), in the draw: its earnings are marked paid.
    #[account(mut, has_one = depositor, seeds = [POSITION_SEED, position.asset.as_ref()], bump = position.bump)]
    pub position: Box<Account<'info, Position>>,
    /// Any USDC token account (mint checked): receives the earnings.
    #[account(mut, token::mint = config.usdc_mint)]
    pub depositor_usdc: Box<Account<'info, TokenAccount>>,
    /// The vault (PDA `["vault"]`): pays the earnings.
    #[account(mut, seeds = [VAULT_SEED], bump = config.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// The pool's authority (PDA `["authority"]`), which signs for the vault.
    /// CHECK: PDA signer of the vault.
    #[account(seeds = [AUTHORITY_SEED], bump = config.authority_bump)]
    pub authority: UncheckedAccount<'info>,
    /// The SPL Token program.
    pub token_program: Program<'info, Token>,
}

/// Like `Claim`, without the page and position, which come in
/// `remaining_accounts` as `[page, position]` pairs.
#[derive(Accounts)]
pub struct ClaimMany<'info> {
    /// The depositor of every position in the remaining accounts.
    pub depositor: Signer<'info>,
    /// The pool's config (PDA `["config"]`).
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    /// Any USDC token account (mint checked): receives the earnings, in one transfer.
    #[account(mut, token::mint = config.usdc_mint)]
    pub depositor_usdc: Box<Account<'info, TokenAccount>>,
    /// The vault (PDA `["vault"]`): pays the earnings.
    #[account(mut, seeds = [VAULT_SEED], bump = config.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// The pool's authority (PDA `["authority"]`), which signs for the vault.
    /// CHECK: PDA signer of the vault.
    #[account(seeds = [AUTHORITY_SEED], bump = config.authority_bump)]
    pub authority: UncheckedAccount<'info>,
    /// The SPL Token program.
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct Withdraw<'info> {
    /// The position's depositor (has_one): receives the collectible and the position's rent,
    /// and pays for the transfer (a pNFT's token account and record).
    #[account(mut)]
    pub depositor: Signer<'info>,
    /// The pool's config (PDA `["config"]`), which names the root (has_one): its counts and
    /// total value follow the withdrawal.
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = root)]
    pub config: Box<Account<'info, Config>>,
    /// The draw's root, the one the config names.
    #[account(mut)]
    pub root: AccountLoader<'info, Root>,
    /// The position's page; only needed for a collectible in the draw.
    #[account(mut)]
    pub page: Option<AccountLoader<'info, Page>>,
    /// The position (PDA `["position", asset]`): marked LEAVING if in the draw, or STUCK if
    /// its issuer froze the collectible.
    /// Closed once the collectible is out (or gone).
    #[account(mut, has_one = depositor, has_one = asset,
              seeds = [POSITION_SEED, asset.key().as_ref()], bump = position.bump)]
    pub position: Box<Account<'info, Position>>,
    /// The collectible (has_one on the position): the Core asset, or the pNFT's mint, whose
    /// Token Metadata accounts then follow in the remaining accounts.
    /// CHECK: pinned by the position.
    #[account(mut)]
    pub asset: UncheckedAccount<'info>,
    /// The Core asset's current collection (owned by Metaplex Core), required when the asset
    /// is in one; none for a pNFT. Read only, by the freeze check and the Core transfer.
    /// CHECK: the asset's current collection, checked in collectible_of.
    pub collection: Option<UncheckedAccount<'info>>,
    /// A USDC token account (mint checked). `withdraw` pays no earnings into it, since a
    /// collectible in the draw only becomes LEAVING and `finish_withdraw` pays its earnings.
    #[account(mut, token::mint = config.usdc_mint)]
    pub depositor_usdc: Box<Account<'info, TokenAccount>>,
    /// The vault (PDA `["vault"]`).
    #[account(mut, seeds = [VAULT_SEED], bump = config.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// The pool's authority (PDA `["authority"]`): holds the collectible and signs its
    /// transfer out.
    /// CHECK: PDA signer for the collectible and the vault.
    #[account(seeds = [AUTHORITY_SEED], bump = config.authority_bump)]
    pub authority: UncheckedAccount<'info>,
    /// The Metaplex Core program (address checked), for a Core transfer.
    /// CHECK: address-pinned.
    #[account(address = MPL_CORE_ID)]
    pub mpl_core_program: UncheckedAccount<'info>,
    /// The SPL Token program, for a pNFT's transfer and the vault.
    pub token_program: Program<'info, Token>,
    /// The System program, for the transfer.
    pub system_program: Program<'info, System>,
}

/// Complete a LEAVING withdrawal. Anyone signs; the collectible, earnings and the
/// position's rent go only to the depositor.
#[derive(Accounts)]
pub struct FinishWithdraw<'info> {
    /// Anyone (in practice the keeper): pays for what the payout needs (the depositor's USDC
    /// account, a pNFT's token account and record, its Owed), repaid from the position's rent.
    #[account(mut)]
    pub caller: Signer<'info>,
    /// The position's depositor (has_one): receives the collectible, and the position's rent
    /// less the caller's costs.
    /// CHECK: the position's depositor (has_one below): receives the collectible and the rent.
    #[account(mut)]
    pub depositor: UncheckedAccount<'info>,
    /// The pool's config (PDA `["config"]`), which names the root (has_one): its counts and
    /// totals follow the exit.
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = root)]
    pub config: Box<Account<'info, Config>>,
    /// The draw's root, the one the config names: the collectible leaves the draw.
    #[account(mut)]
    pub root: AccountLoader<'info, Root>,
    /// The position's page. Required, because a LEAVING collectible is still in the draw.
    #[account(mut)]
    pub page: Option<AccountLoader<'info, Page>>,
    /// The LEAVING position (PDA `["position", asset]`): closed once the collectible is out
    /// or gone, or made STUCK if its issuer froze it.
    #[account(mut, has_one = depositor, has_one = asset,
              seeds = [POSITION_SEED, asset.key().as_ref()], bump = position.bump)]
    pub position: Box<Account<'info, Position>>,
    /// The collectible (has_one on the position): the Core asset, or the pNFT's mint, whose
    /// Token Metadata accounts then follow in the remaining accounts.
    /// CHECK: pinned by the position.
    #[account(mut)]
    pub asset: UncheckedAccount<'info>,
    /// The Core asset's current collection (owned by Metaplex Core), required when the asset
    /// is in one; none for a pNFT. Read only, by the freeze check and the Core transfer.
    /// CHECK: the asset's current collection, checked in collectible_of.
    pub collection: Option<UncheckedAccount<'info>>,
    /// Any USDC token account of the depositor's, or its associated token account, created
    /// here if none exists yet (repaid to the caller from the position's rent). Receives the
    /// earnings; if it cannot, they go to the depositor's Owed.
    /// CHECK: checked by helpers::usdc_account_of and helpers::pay_or_owe.
    #[account(mut)]
    pub depositor_usdc: UncheckedAccount<'info>,
    /// The vault (PDA `["vault"]`): pays the earnings.
    #[account(mut, seeds = [VAULT_SEED], bump = config.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// The pool's authority (PDA `["authority"]`): holds the collectible and signs its
    /// transfer out and the payout.
    /// CHECK: PDA signer for the collectible and the vault.
    #[account(seeds = [AUTHORITY_SEED], bump = config.authority_bump)]
    pub authority: UncheckedAccount<'info>,
    /// The Metaplex Core program (address checked), for a Core transfer.
    /// CHECK: address-pinned.
    #[account(address = MPL_CORE_ID)]
    pub mpl_core_program: UncheckedAccount<'info>,
    /// The SPL Token program, for a pNFT's transfer and the vault.
    pub token_program: Program<'info, Token>,
    /// The System program, for the transfer and the accounts created.
    pub system_program: Program<'info, System>,
    /// The USDC mint the config names, to create the depositor's associated token account.
    #[account(address = config.usdc_mint)]
    pub usdc_mint: Box<Account<'info, Mint>>,
    /// The Associated Token program, to create that account.
    pub associated_token_program: Program<'info, AssociatedToken>,
    /// The depositor's Owed (PDA `["owed", depositor]`), needed only when its USDC account
    /// cannot take the earnings (frozen, or handed to another owner); created if new.
    /// CHECK: address checked by helpers::pay_or_owe.
    #[account(mut)]
    pub owed: Option<UncheckedAccount<'info>>,
}

/// Set aside a withdrawal that cannot complete. Anyone signs; the earnings go only
/// to the depositor, and the collectible stays in custody as STUCK.
#[derive(Accounts)]
pub struct StrandLeaving<'info> {
    /// Anyone once the withdrawal has waited STRAND_AFTER_SECS of the pool's running time, or
    /// the keeper at once. Pays for the depositor's Owed if one must be created.
    #[account(mut)]
    pub caller: Signer<'info>,
    /// The position's depositor (has_one), to whom the earnings go.
    /// CHECK: the position's depositor (has_one below).
    pub depositor: UncheckedAccount<'info>,
    /// The pool's config (PDA `["config"]`), which names the root (has_one): its counts and
    /// totals follow the exit.
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = root)]
    pub config: Box<Account<'info, Config>>,
    /// The draw's root, the one the config names: the collectible leaves the draw.
    #[account(mut)]
    pub root: AccountLoader<'info, Root>,
    /// The position's page, which frees its slot.
    #[account(mut)]
    pub page: AccountLoader<'info, Page>,
    /// The LEAVING position (PDA `["position", asset]`): becomes STUCK, valued 0.
    #[account(mut, has_one = depositor, seeds = [POSITION_SEED, position.asset.as_ref()], bump = position.bump)]
    pub position: Box<Account<'info, Position>>,
    /// Any USDC token account of the depositor's, or its associated token account if that
    /// cannot take the earnings (they then go to the depositor's Owed).
    /// CHECK: checked by helpers::pay_or_owe.
    #[account(mut)]
    pub depositor_usdc: UncheckedAccount<'info>,
    /// The vault (PDA `["vault"]`): pays the earnings.
    #[account(mut, seeds = [VAULT_SEED], bump = config.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// The pool's authority (PDA `["authority"]`), which signs for the vault.
    /// CHECK: PDA signer of the vault.
    #[account(seeds = [AUTHORITY_SEED], bump = config.authority_bump)]
    pub authority: UncheckedAccount<'info>,
    /// The SPL Token program.
    pub token_program: Program<'info, Token>,
    /// The System program, to create the depositor's Owed if needed.
    pub system_program: Program<'info, System>,
    /// The depositor's Owed (PDA `["owed", depositor]`), needed only when its USDC account
    /// cannot take the earnings (frozen, or handed to another owner); created if new.
    /// CHECK: address checked by helpers::pay_or_owe.
    #[account(mut)]
    pub owed: Option<UncheckedAccount<'info>>,
}

/// Return a parked collectible that waited too long to its owner. Anyone signs.
#[derive(Accounts)]
pub struct StrandParked<'info> {
    /// Anyone, once the collectible has waited STRAND_AFTER_SECS of the pool's running time.
    pub caller: Signer<'info>,
    /// The pool's config (PDA `["config"]`): counts the parked and held collectibles.
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    /// The PARKED position (PDA `["position", asset]`): becomes HELD for its owner.
    #[account(mut, seeds = [POSITION_SEED, position.asset.as_ref()], bump = position.bump)]
    pub position: Box<Account<'info, Position>>,
}

/// Take a frozen or gone collectible out of the draw. Anyone signs; the earnings
/// and (for a gone collectible) the position's rent go only to the depositor.
#[derive(Accounts)]
pub struct EvictBlocked<'info> {
    /// Anyone. Pays for the depositor's Owed if one must be created, repaid from the
    /// position's rent when the position closes.
    #[account(mut)]
    pub caller: Signer<'info>,
    /// The position's depositor (has_one): receives the earnings and, for a gone collectible,
    /// the position's rent.
    /// CHECK: the position's depositor (has_one below): receives the earnings and the rent.
    #[account(mut)]
    pub depositor: UncheckedAccount<'info>,
    /// The pool's config (PDA `["config"]`), which names the root (has_one): its counts and
    /// totals follow the eviction.
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = root)]
    pub config: Box<Account<'info, Config>>,
    /// The draw's root, the one the config names: the collectible leaves the draw.
    #[account(mut)]
    pub root: AccountLoader<'info, Root>,
    /// The position's page, which frees its slot.
    #[account(mut)]
    pub page: AccountLoader<'info, Page>,
    /// The position in the draw (PDA `["position", asset]`): closed if its collectible is
    /// gone, else STUCK, valued 0.
    #[account(mut, has_one = depositor, has_one = asset,
              seeds = [POSITION_SEED, asset.key().as_ref()], bump = position.bump)]
    pub position: Box<Account<'info, Position>>,
    /// The collectible (has_one on the position): the Core asset, or the pNFT's mint, whose
    /// Token Metadata accounts then follow in the remaining accounts.
    /// CHECK: pinned by the position; read only, to tell whether its issuer froze or took it.
    pub asset: UncheckedAccount<'info>,
    /// The Core asset's current collection (owned by Metaplex Core), required when the asset
    /// is in one, since its freeze counts too; none for a pNFT.
    /// CHECK: the asset's current collection, checked in collectible_of.
    pub collection: Option<UncheckedAccount<'info>>,
    /// Any USDC token account of the depositor's, or its associated token account if that
    /// cannot take the earnings (they then go to the depositor's Owed).
    /// CHECK: checked by helpers::pay_or_owe.
    #[account(mut)]
    pub depositor_usdc: UncheckedAccount<'info>,
    /// The vault (PDA `["vault"]`): pays the earnings.
    #[account(mut, seeds = [VAULT_SEED], bump = config.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// The pool's authority (PDA `["authority"]`): signs for the vault, and is checked as the
    /// collectible's holder.
    /// CHECK: PDA signer of the vault.
    #[account(seeds = [AUTHORITY_SEED], bump = config.authority_bump)]
    pub authority: UncheckedAccount<'info>,
    /// The SPL Token program.
    pub token_program: Program<'info, Token>,
    /// The System program, to create the depositor's Owed if needed.
    pub system_program: Program<'info, System>,
    /// The depositor's Owed (PDA `["owed", depositor]`), needed only when its USDC account
    /// cannot take the earnings (frozen, or handed to another owner); created if new.
    /// CHECK: address checked by helpers::pay_or_owe.
    #[account(mut)]
    pub owed: Option<UncheckedAccount<'info>>,
}

/// Take a collectible valued under the resting line (half the entry minimum) out
/// of the draw. Anyone signs; the earnings go only to the depositor.
#[derive(Accounts)]
pub struct Rest<'info> {
    /// Anyone. Pays for the depositor's Owed if one must be created.
    #[account(mut)]
    pub caller: Signer<'info>,
    /// The position's depositor (has_one), to whom the earnings go.
    /// CHECK: the position's depositor (has_one below): receives the earnings.
    pub depositor: UncheckedAccount<'info>,
    /// The pool's config (PDA `["config"]`), which names the root (has_one): its counts and
    /// totals follow the exit.
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = root)]
    pub config: Box<Account<'info, Config>>,
    /// The draw's root, the one the config names: the collectible leaves the draw.
    #[account(mut)]
    pub root: AccountLoader<'info, Root>,
    /// The position's page, which frees its slot.
    #[account(mut)]
    pub page: AccountLoader<'info, Page>,
    /// The LIVE position (PDA `["position", asset]`) valued under the resting line: becomes
    /// RESTING.
    #[account(mut, has_one = depositor, seeds = [POSITION_SEED, position.asset.as_ref()], bump = position.bump)]
    pub position: Box<Account<'info, Position>>,
    /// Any USDC token account of the depositor's, or its associated token account if that
    /// cannot take the earnings (they then go to the depositor's Owed).
    /// CHECK: checked by helpers::pay_or_owe.
    #[account(mut)]
    pub depositor_usdc: UncheckedAccount<'info>,
    /// The vault (PDA `["vault"]`): pays the earnings.
    #[account(mut, seeds = [VAULT_SEED], bump = config.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// The pool's authority (PDA `["authority"]`), which signs for the vault.
    /// CHECK: PDA signer of the vault.
    #[account(seeds = [AUTHORITY_SEED], bump = config.authority_bump)]
    pub authority: UncheckedAccount<'info>,
    /// The SPL Token program.
    pub token_program: Program<'info, Token>,
    /// The System program, to create the depositor's Owed if needed.
    pub system_program: Program<'info, System>,
    /// The depositor's Owed (PDA `["owed", depositor]`), needed only when its USDC account
    /// cannot take the earnings (frozen, or handed to another owner); created if new.
    /// CHECK: address checked by helpers::pay_or_owe.
    #[account(mut)]
    pub owed: Option<UncheckedAccount<'info>>,
}

#[derive(Accounts)]
pub struct ReloadParked<'info> {
    /// Anyone (in practice the keeper).
    #[account(mut)]
    pub caller: Signer<'info>,
    /// The pool's config (PDA `["config"]`), which names the root (has_one): its counts and
    /// totals follow the collectible.
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = root)]
    pub config: Box<Account<'info, Config>>,
    /// The draw's root, the one the config names: the collectible re-enters the draw.
    #[account(mut)]
    pub root: AccountLoader<'info, Root>,
    /// The page the collectible enters: one with a freed slot if any page has one, else the
    /// root's last page. Unused if it goes back to its owner or rests.
    #[account(mut)]
    pub page: AccountLoader<'info, Page>,
    /// The PARKED position (PDA `["position", asset]`): becomes LIVE, or HELD if it cannot
    /// come back, or RESTING if valued under the resting line.
    #[account(mut, seeds = [POSITION_SEED, position.asset.as_ref()], bump = position.bump)]
    pub position: Box<Account<'info, Position>>,
    /// The position's collectible: the Core asset, or the pNFT's mint, whose Token Metadata
    /// accounts then follow in the remaining accounts.
    /// CHECK: the position's collectible, read to keep frozen or gone collectibles out of the draw.
    pub asset: UncheckedAccount<'info>,
    /// The AllowedCollection PDA of the position's collection (`["allowed", collection]`),
    /// even if closed. If the collection was disallowed since, the collectible goes back to
    /// its owner.
    /// CHECK: read by `admitted`, which checks its owner, data and address.
    pub allowed: UncheckedAccount<'info>,
    /// The Core asset's current collection (owned by Metaplex Core), required when the asset
    /// is in one, since its freeze counts too; none for a pNFT.
    /// CHECK: the asset's current collection, checked in collectible_of.
    pub collection: Option<UncheckedAccount<'info>>,
    /// The pool's authority (PDA `["authority"]`), checked as the collectible's holder.
    /// CHECK: PDA that holds the collectibles.
    #[account(seeds = [AUTHORITY_SEED], bump = config.authority_bump)]
    pub authority: UncheckedAccount<'info>,
}

#[derive(Accounts)]
#[instruction(count: u8, max_unit_price: u64, nonce: u64)]
pub struct RequestPull<'info> {
    /// The player: pays `max_unit_price` per pull in USDC, and in lamports the request's
    /// rent, each drawn position's rent and the tip.
    #[account(mut)]
    pub player: Signer<'info>,
    /// The pool's config (PDA `["config"]`): gives the pull its id and counts it pending.
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    /// The new pull (PDA `["pull", player, nonce]`, the nonce as 8 little-endian bytes),
    /// created here; it holds the set-aside lamports until it closes.
    #[account(init, payer = player, space = 8 + PullRequest::INIT_SPACE,
              seeds = [PULL_SEED, player.key().as_ref(), &nonce.to_le_bytes()], bump)]
    pub request: Box<Account<'info, PullRequest>>,
    /// The player's pull counter: `nonce` must be its next number.
    /// PDA `["player", player]`, created by the player's first pull.
    #[account(init_if_needed, payer = player, space = 8 + PlayerState::INIT_SPACE,
              seeds = [PLAYER_SEED, player.key().as_ref()], bump)]
    pub player_state: Box<Account<'info, PlayerState>>,
    /// The player's USDC token account (mint and owner checked), which pays the pull.
    #[account(mut, token::mint = config.usdc_mint, token::authority = player)]
    pub player_usdc: Box<Account<'info, TokenAccount>>,
    /// The vault (PDA `["vault"]`): receives the payment.
    #[account(mut, seeds = [VAULT_SEED], bump = config.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// The SlotHashes sysvar: its newest hash goes into the pull's VRF input.
    /// CHECK: the SlotHashes sysvar (also checked in recent_slot_hash).
    #[account(address = crate::helpers::SLOT_HASHES_ID @ VGachaError::BadSysvar)]
    pub slot_hashes: UncheckedAccount<'info>,
    /// The SPL Token program, for the payment.
    pub token_program: Program<'info, Token>,
    /// The System program, to create the accounts and set the lamports aside.
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct FulfillPull<'info> {
    /// Anyone (in practice the bot); only the VRF key holder can make a proof that verifies.
    pub submitter: Signer<'info>,
    /// The pool's config (PDA `["config"]`), which names the root (has_one): holds the VRF
    /// key and the next pull to draw, and its totals follow the draws.
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = root)]
    pub config: Box<Account<'info, Config>>,
    /// The draw's root, the one the config names: the drawn collectibles leave it. Every page
    /// the draws land on follows, writable, in the remaining accounts.
    #[account(mut)]
    pub root: AccountLoader<'info, Root>,
    /// The oldest pending pull (PDA `["pull", player, nonce]`): records the draws, the amount
    /// charged and the refund.
    #[account(mut, seeds = [PULL_SEED, request.player.as_ref(), &request.nonce.to_le_bytes()], bump = request.bump)]
    pub request: Box<Account<'info, PullRequest>>,
    /// The SlotHashes sysvar: must still hold the hash of the slot the pull was paid in.
    /// CHECK: the SlotHashes sysvar (also checked in slot_hash_of).
    #[account(address = crate::helpers::SLOT_HASHES_ID @ VGachaError::BadSysvar)]
    pub slot_hashes: UncheckedAccount<'info>,
}

/// The oldest pending pull, drawn from its beacon round once its proof is too late. The
/// sender is paid the tip.
#[derive(Accounts)]
pub struct FulfillBeacon<'info> {
    /// Anyone, once the pull's round is out: receives the pull's tip.
    #[account(mut)]
    pub submitter: Signer<'info>,
    /// The pool's config (PDA `["config"]`), which names the root (has_one): holds the next
    /// pull to draw, and its totals follow the draws.
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = root)]
    pub config: Box<Account<'info, Config>>,
    /// The draw's root, the one the config names: the drawn collectibles leave it. Every page
    /// the draws land on follows, writable, in the remaining accounts.
    #[account(mut)]
    pub root: AccountLoader<'info, Root>,
    /// The oldest pending pull (PDA `["pull", player, nonce]`): records the draws, the amount
    /// charged and the refund, and pays the tip.
    #[account(mut, seeds = [PULL_SEED, request.player.as_ref(), &request.nonce.to_le_bytes()], bump = request.bump)]
    pub request: Box<Account<'info, PullRequest>>,
}

/// The oldest pending pull, drawn from a slot hash when neither a proof nor the beacon drew
/// it. It takes the accounts `fulfill_pull` takes, and the sender is paid the tip.
#[derive(Accounts)]
pub struct FulfillFallback<'info> {
    /// Anyone, once the fallback is open: receives the pull's tip.
    #[account(mut)]
    pub submitter: Signer<'info>,
    /// The pool's config (PDA `["config"]`), which names the root (has_one): holds the next
    /// pull to draw, and its totals follow the draws.
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = root)]
    pub config: Box<Account<'info, Config>>,
    /// The draw's root, the one the config names: the drawn collectibles leave it. Every page
    /// the draws land on follows, writable, in the remaining accounts.
    #[account(mut)]
    pub root: AccountLoader<'info, Root>,
    /// The oldest pending pull (PDA `["pull", player, nonce]`): records the draws, the amount
    /// charged and the refund, and pays the tip.
    #[account(mut, seeds = [PULL_SEED, request.player.as_ref(), &request.nonce.to_le_bytes()], bump = request.bump)]
    pub request: Box<Account<'info, PullRequest>>,
    /// The SlotHashes sysvar: the draw's seed is a slot hash from it.
    /// CHECK: the SlotHashes sysvar (also checked in fallback_seed).
    #[account(address = crate::helpers::SLOT_HASHES_ID @ VGachaError::BadSysvar)]
    pub slot_hashes: UncheckedAccount<'info>,
}

/// Settle one drawn collectible. It stays in custody, so no collectible accounts
/// are needed; the depositor is paid its earnings and its position's rent.
#[derive(Accounts)]
pub struct Settle<'info> {
    /// Anyone (in practice the bot). Pays for the depositor's USDC account or Owed if one must
    /// be created, repaid from the pull's set-aside.
    #[account(mut)]
    pub settler: Signer<'info>,
    /// The pool's config (PDA `["config"]`): its counts follow the settlement.
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    /// The drawn pull (PDA `["pull", player, nonce]`): pays the set-aside rent and marks the
    /// draw settled. Closed once every draw is settled and the refund paid.
    #[account(mut, seeds = [PULL_SEED, request.player.as_ref(), &request.nonce.to_le_bytes()], bump = request.bump)]
    pub request: Box<Account<'info, PullRequest>>,
    /// The position of the collectible drawn at `index` (PDA `["position", asset]`): becomes
    /// the player's, HELD, or PARKED if valued at most the pull's `auto_relist_max`.
    #[account(mut, has_one = depositor, seeds = [POSITION_SEED, position.asset.as_ref()], bump = position.bump)]
    pub position: Box<Account<'info, Position>>,
    /// The player (the request's player): receives what is left of the request's rent when it
    /// closes.
    /// CHECK: the player; receives what is left of the request's rent when it closes.
    #[account(mut, address = request.player @ VGachaError::WrongPosition)]
    pub player: UncheckedAccount<'info>,
    /// The previous owner (has_one on the position): receives its position's rent from the
    /// pull's set-aside.
    /// CHECK: receives its position's rent; pinned by has_one on the position.
    #[account(mut)]
    pub depositor: UncheckedAccount<'info>,
    /// Any USDC token account of the depositor's, or its associated token account, created
    /// here if none exists yet (repaid to the settler from the pull's set-aside). Receives the
    /// earnings; if it cannot, they go to the depositor's Owed.
    /// CHECK: checked by helpers::usdc_account_of and helpers::pay_or_owe.
    #[account(mut)]
    pub depositor_usdc: UncheckedAccount<'info>,
    /// The vault (PDA `["vault"]`): pays the earnings.
    #[account(mut, seeds = [VAULT_SEED], bump = config.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// The pool's authority (PDA `["authority"]`), which signs for the vault.
    /// CHECK: PDA signer of the vault.
    #[account(seeds = [AUTHORITY_SEED], bump = config.authority_bump)]
    pub authority: UncheckedAccount<'info>,
    /// The SPL Token program.
    pub token_program: Program<'info, Token>,
    /// The USDC mint the config names, to create the depositor's associated token account.
    #[account(address = config.usdc_mint)]
    pub usdc_mint: Box<Account<'info, Mint>>,
    /// The Associated Token program, to create that account.
    pub associated_token_program: Program<'info, AssociatedToken>,
    /// The System program, for the accounts created.
    pub system_program: Program<'info, System>,
    /// The depositor's Owed (PDA `["owed", depositor]`), needed only when its USDC account
    /// cannot take the earnings (frozen, or handed to another owner); created if new.
    /// CHECK: address checked by helpers::pay_or_owe.
    #[account(mut)]
    pub owed: Option<UncheckedAccount<'info>>,
}

/// Refund a drawn pull's player, to any USDC account of the player's (in case the
/// usual one is closed or frozen by its issuer).
#[derive(Accounts)]
pub struct RefundPull<'info> {
    /// Anyone.
    pub caller: Signer<'info>,
    /// The pool's config (PDA `["config"]`).
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    /// The drawn pull (PDA `["pull", player, nonce]`): its refund is paid, and it closes if
    /// every draw is settled.
    #[account(mut, seeds = [PULL_SEED, request.player.as_ref(), &request.nonce.to_le_bytes()], bump = request.bump)]
    pub request: Box<Account<'info, PullRequest>>,
    /// The player (the request's player): receives the request's rent when it closes.
    /// CHECK: the player; receives the request's rent when it closes.
    #[account(mut, address = request.player @ VGachaError::WrongPosition)]
    pub player: UncheckedAccount<'info>,
    /// Any USDC token account of the player's (mint and owner checked): receives the refund.
    #[account(mut, token::mint = config.usdc_mint, token::authority = request.player)]
    pub player_usdc: Box<Account<'info, TokenAccount>>,
    /// The vault (PDA `["vault"]`): pays the refund.
    #[account(mut, seeds = [VAULT_SEED], bump = config.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// The pool's authority (PDA `["authority"]`), which signs for the vault.
    /// CHECK: PDA signer of the vault.
    #[account(seeds = [AUTHORITY_SEED], bump = config.authority_bump)]
    pub authority: UncheckedAccount<'info>,
    /// The SPL Token program.
    pub token_program: Program<'info, Token>,
}

/// Relist a held collectible (owner only).
#[derive(Accounts)]
pub struct Relist<'info> {
    /// The collectible's owner (the position's depositor).
    pub owner: Signer<'info>,
    /// The HELD position (PDA `["position", asset]`): becomes PARKED.
    #[account(mut, seeds = [POSITION_SEED, position.asset.as_ref()], bump = position.bump,
              constraint = position.depositor == owner.key() @ VGachaError::WrongPosition)]
    pub position: Box<Account<'info, Position>>,
    /// Counts the parked collectibles (ParkedFirst).
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
}

/// Record a release: signed by the program's upgrade authority (checked against
/// its ProgramData), with the buffer the upgrade deploys from.
#[derive(Accounts)]
pub struct RecordRelease<'info> {
    /// The program's upgrade authority (checked against its ProgramData): pays the release's
    /// rent.
    #[account(mut)]
    pub authority: Signer<'info>,
    /// The pool's config (PDA `["config"]`): counts the releases.
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    /// The new release record (PDA `["release", index]`, the config's release count as 4
    /// little-endian bytes), created here.
    #[account(init, payer = authority, space = 8 + Release::INIT_SPACE,
              seeds = [RELEASE_SEED, &config.release_count.to_le_bytes()], bump)]
    pub release: Box<Account<'info, Release>>,
    /// This program, whose ProgramData account must be `program_data`.
    pub program: Program<'info, crate::program::Vgacha>,
    /// This program's ProgramData account: its upgrade authority must be the signer.
    /// CHECK: read by `upgrade_authority`, which checks its owner, layout and address.
    #[account(constraint = upgrade_authority(&program, &program_data)? == Some(authority.key()) @ VGachaError::NotUpgradeAuthority)]
    pub program_data: UncheckedAccount<'info>,
    /// The loader buffer the upgrade deploys from: the upgradeable loader's, with the signer
    /// as its authority; its code must hash to `binary_hash`.
    /// CHECK: a loader buffer of the upgrade authority, checked and hashed in record_release.
    pub buffer: UncheckedAccount<'info>,
    /// The System program, to create the record.
    pub system_program: Program<'info, System>,
}

/// Send the fees owed from the vault to the treasury. Anyone may.
#[derive(Accounts)]
pub struct SweepFees<'info> {
    /// The pool's config (PDA `["config"]`), which names the treasury (has_one): the fees owed
    /// drop by the amount swept.
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = treasury)]
    pub config: Box<Account<'info, Config>>,
    /// The vault (PDA `["vault"]`): pays the fees.
    #[account(mut, seeds = [VAULT_SEED], bump = config.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// The treasury the config names: a USDC token account (mint checked).
    #[account(mut, token::mint = config.usdc_mint)]
    pub treasury: Box<Account<'info, TokenAccount>>,
    /// The pool's authority (PDA `["authority"]`), which signs for the vault.
    /// CHECK: PDA signer of the vault.
    #[account(seeds = [AUTHORITY_SEED], bump = config.authority_bump)]
    pub authority: UncheckedAccount<'info>,
    /// The SPL Token program.
    pub token_program: Program<'info, Token>,
}

/// Refill the keeper from the fees owed. Anyone may send it; the USDC only goes to
/// the keeper's associated USDC account.
#[derive(Accounts)]
pub struct RefillKeeper<'info> {
    /// The pool's config (PDA `["config"]`), which names the keeper (has_one): the fees owed
    /// and the keeper's allowance drop by the amount paid.
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = keeper)]
    pub config: Box<Account<'info, Config>>,
    /// The keeper the config names (has_one): its SOL balance must be under its floor.
    /// CHECK: the keeper the config names (has_one); only its lamports are read.
    pub keeper: UncheckedAccount<'info>,
    /// The keeper's associated USDC account and no other.
    #[account(mut, associated_token::mint = config.usdc_mint, associated_token::authority = keeper, associated_token::token_program = token_program)]
    pub keeper_usdc: Box<Account<'info, TokenAccount>>,
    /// Read only: what it lacks for the next page raises the keeper's floor.
    #[account(seeds = [RENT_FUND_SEED], bump = config.rent_fund_bump)]
    pub rent_fund: SystemAccount<'info>,
    /// The vault (PDA `["vault"]`): pays the keeper.
    #[account(mut, seeds = [VAULT_SEED], bump = config.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// The pool's authority (PDA `["authority"]`), which signs for the vault.
    /// CHECK: PDA signer of the vault.
    #[account(seeds = [AUTHORITY_SEED], bump = config.authority_bump)]
    pub authority: UncheckedAccount<'info>,
    /// The SPL Token program.
    pub token_program: Program<'info, Token>,
}

/// Refill the keeper in SOL from the rent fund's surplus. Anyone sends it; only
/// the keeper the config names receives it.
#[derive(Accounts)]
pub struct TakeRentSurplus<'info> {
    /// The pool's config (PDA `["config"]`), which names the keeper (has_one).
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = keeper)]
    pub config: Box<Account<'info, Config>>,
    /// The keeper the config names (has_one), a system-owned wallet under its floor: receives
    /// the lamports.
    /// CHECK: the keeper the config names (has_one); it receives the lamports.
    #[account(mut)]
    pub keeper: UncheckedAccount<'info>,
    /// The rent fund (PDA `["rent_fund"]`): pays only what it holds above its reserve.
    #[account(mut, seeds = [RENT_FUND_SEED], bump = config.rent_fund_bump)]
    pub rent_fund: SystemAccount<'info>,
    /// The System program, for the transfer.
    pub system_program: Program<'info, System>,
}

/// Return what the root and the pages hold above their rent-exempt minimum to the rent fund.
/// Anyone sends it (no account of the instruction signs). The pages follow in
/// `remaining_accounts`, each checked by hand (`page_of_root`).
#[derive(Accounts)]
pub struct ReclaimRent<'info> {
    /// The pool's config (PDA `["config"]`), which names the root (has_one) and holds the rent
    /// fund's bump. Read only.
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = root)]
    pub config: Box<Account<'info, Config>>,
    /// The draw's root, the one the config names: gives up what it holds above its rent-exempt
    /// minimum, and lists the pages that may follow.
    #[account(mut)]
    pub root: AccountLoader<'info, Root>,
    /// The rent fund (PDA `["rent_fund"]`): receives every lamport reclaimed, and nothing else
    /// may.
    #[account(mut, seeds = [RENT_FUND_SEED], bump = config.rent_fund_bump)]
    pub rent_fund: SystemAccount<'info>,
}

/// Claim what the pool owes a depositor (`Owed`) into any USDC account of its own.
#[derive(Accounts)]
pub struct ClaimOwed<'info> {
    /// The depositor the Owed account is for (has_one).
    pub depositor: Signer<'info>,
    /// The pool's config (PDA `["config"]`): its owed total drops by the amount claimed.
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    /// The depositor's Owed (PDA `["owed", depositor]`): its amount is paid and set to zero.
    /// It is never closed.
    #[account(mut, seeds = [OWED_SEED, depositor.key().as_ref()], bump = owed.bump, has_one = depositor)]
    pub owed: Box<Account<'info, Owed>>,
    /// Any USDC token account of the depositor's (mint and owner checked): receives the amount.
    #[account(mut, token::mint = config.usdc_mint, token::authority = depositor)]
    pub depositor_usdc: Box<Account<'info, TokenAccount>>,
    /// The vault (PDA `["vault"]`): pays the amount.
    #[account(mut, seeds = [VAULT_SEED], bump = config.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// The pool's authority (PDA `["authority"]`), which signs for the vault.
    /// CHECK: PDA signer of the vault.
    #[account(seeds = [AUTHORITY_SEED], bump = config.authority_bump)]
    pub authority: UncheckedAccount<'info>,
    /// The SPL Token program.
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct GrowAccount<'info> {
    /// Pays the rent for the added bytes (anyone).
    #[account(mut)]
    pub payer: Signer<'info>,
    /// An account of this program (owner checked), grown in place to its type's current size;
    /// the type is read from its discriminator. Zero-copy accounts are refused.
    /// CHECK: owner checked; the type comes from the discriminator, read in grow_account.
    #[account(mut, owner = crate::ID)]
    pub target: UncheckedAccount<'info>,
    /// The System program, for the rent.
    pub system_program: Program<'info, System>,
}
