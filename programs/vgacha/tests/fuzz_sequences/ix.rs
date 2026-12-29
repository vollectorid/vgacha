//! One builder per program instruction, its accounts derived from the pool's
//! state (attack variants pass their own signer, destination or Owed account),
//! and the system, token and compute-budget instructions sent around them.

use super::*;

/// The most compute a transaction may use.
pub const MAX_COMPUTE: u32 = 1_400_000;
/// What the targeted tests' pulls tip whoever draws them without a proof.
pub const PULL_TIP: u64 = 10_000;

/// Where a payout to a depositor goes, its USDC account and, when passed, its
/// Owed account (required when the USDC account cannot receive).
#[derive(Clone, Copy)]
pub struct PayTo { pub usdc: Pubkey, pub owed: Option<Pubkey> }

fn budget_ix(tag: u8, value: &[u8]) -> Instruction {
    Instruction { program_id: COMPUTE_BUDGET, accounts: vec![], data: [&[tag][..], value].concat() }
}
/// ComputeBudget's SetComputeUnitLimit.
pub fn compute_limit_ix(units: u32) -> Instruction { budget_ix(2, &units.to_le_bytes()) }
/// ComputeBudget's SetComputeUnitPrice, in micro-lamports a unit.
pub fn priority_price_ix(micro_lamports: u64) -> Instruction { budget_ix(3, &micro_lamports.to_le_bytes()) }
/// ComputeBudget's SetLoadedAccountsDataSizeLimit.
pub fn loaded_data_limit_ix(bytes: u32) -> Instruction { budget_ix(4, &bytes.to_le_bytes()) }

/// A System Program transfer of `lamports` from `from`, which signs, to `to`.
pub fn sol_transfer(from: &Pubkey, to: &Pubkey, lamports: u64) -> Instruction {
    const TRANSFER: u32 = 2;
    Instruction::new_with_bincode(SYSTEM_PROGRAM, &(TRANSFER, lamports), vec![AccountMeta::new(*from, true), AccountMeta::new(*to, false)])
}
/// SPL Token's CloseAccount, sending `account`'s lamports to `to`, signed by its `owner`.
pub fn close_token_account_ix(account: &Pubkey, to: &Pubkey, owner: &Pubkey) -> Instruction {
    const CLOSE_ACCOUNT: u8 = 9;
    Instruction { program_id: TOKEN, accounts: vec![AccountMeta::new(*account, false), AccountMeta::new(*to, false), AccountMeta::new_readonly(*owner, true)],
        data: vec![CLOSE_ACCOUNT] }
}
/// The Associated Token program's CreateIdempotent, making `owner`'s account of
/// `mint` at `account`, paid by `payer`.
pub fn create_token_account_ix(payer: &Pubkey, account: &Pubkey, owner: &Pubkey, mint: &Pubkey) -> Instruction {
    const CREATE_IDEMPOTENT: u8 = 1;
    Instruction { program_id: ATA_PROGRAM, accounts: vec![
        AccountMeta::new(*payer, true), AccountMeta::new(*account, false), AccountMeta::new_readonly(*owner, false),
        AccountMeta::new_readonly(*mint, false), AccountMeta::new_readonly(SYSTEM_PROGRAM, false), AccountMeta::new_readonly(TOKEN, false)],
        data: vec![CREATE_IDEMPOTENT] }
}

fn vrf_secret(sk: &[u8; 32]) -> EdVrfEdwards25519TaiSecretKey { EdVrfEdwards25519TaiSecretKey::from_slice(sk).unwrap() }
/// An ECVRF proof (RFC 9381, edwards25519, TAI) of `alpha` by the secret key `sk`.
pub fn vrf_prove(sk: &[u8; 32], alpha: &[u8]) -> [u8; 80] {
    vrf_secret(sk).prove(alpha).unwrap().encode_to_pi().try_into().unwrap()
}
/// The VRF output (beta) of `sk`'s proof of `alpha`.
pub fn vrf_output(sk: &[u8; 32], alpha: &[u8]) -> Vec<u8> {
    vrf_secret(sk).prove(alpha).unwrap().proof_to_hash(vrf_rfc9381::Ciphersuite::ECVRF_EDWARDS25519_SHA512_TAI).unwrap().to_vec()
}
/// A VRF key's proof over the message the program checks before setting it,
/// sha256("vgacha-vrf-key-v1" || program || key), by the key's secret.
pub fn key_proof(sk: &[u8; 32], program: &Pubkey) -> [u8; 80] {
    vrf_prove(sk, &key_message(sk, program))
}
/// The message a VRF key proves to be set, sha256("vgacha-vrf-key-v1" || program || key).
pub fn key_message(sk: &[u8; 32], program: &Pubkey) -> [u8; 32] {
    let pk = ed25519_dalek::SigningKey::from_bytes(sk).verifying_key().to_bytes();
    solana_sha256_hasher::hashv(&[b"vgacha-vrf-key-v1", program.as_ref(), &pk]).to_bytes()
}

/// The events of type `T` in a transaction's logs.
pub fn events<T: anchor_lang::Discriminator + anchor_lang::AnchorDeserialize>(logs: &[String]) -> Vec<T> {
    logs.iter().filter_map(|l| l.strip_prefix("Program data: "))
        .filter_map(|b| base64::engine::general_purpose::STANDARD.decode(b).ok())
        .filter_map(|d| d.strip_prefix(T::DISCRIMINATOR).map(|rest| T::deserialize(&mut &rest[..]).unwrap()))
        .collect()
}

impl World {
    pub fn ix(&self, accounts: Vec<AccountMeta>, data: Vec<u8>) -> Instruction {
        Instruction { program_id: self.program, accounts, data }
    }
    /// The payout to `d`'s USDC account, with no Owed account.
    pub fn to_usdc(&self, d: &Pubkey) -> PayTo { PayTo { usdc: self.usdc_of[d], owed: None } }

    // Governance.
    pub fn initialize_ix(&self, page0: Pubkey, usdc_mint: Pubkey, data: args::Initialize) -> Instruction {
        self.ix(acc::Initialize { admin: self.admin.pubkey(), config: self.cfg_key(), root: self.root, page0, usdc_mint, authority: self.authority(),
            vault: self.vault(), rent_fund: self.rent_fund(), token_program: TOKEN, system_program: SYSTEM_PROGRAM, program: self.program,
            program_data: self.program_data() }.to_account_metas(None), data.data())
    }
    /// An admin instruction (`data`) signed by `admin`.
    pub fn admin_ix(&self, admin: &Pubkey, data: impl InstructionData) -> Instruction {
        self.ix(acc::AdminOnly { admin: *admin, config: self.cfg_key() }.to_account_metas(None), data.data())
    }
    /// The admin's set_params, built on the settings as they are now.
    pub fn set_params_ix(&self, params: Params) -> Instruction {
        self.admin_ix(&self.admin.pubkey(), args::SetParams { params, expected_version: self.config().settings_version })
    }
    pub fn set_keeper_ix(&self, admin: &Pubkey, keeper: Pubkey, margin: u64, share_bps: u16, allowance_max: u64) -> Instruction {
        self.admin_ix(admin, args::SetKeeper { keeper, margin, share_bps, allowance_max })
    }
    pub fn lift_ix(&self, admin: &Pubkey, frozen_until: i64) -> Instruction {
        self.admin_ix(admin, args::LiftFreeze { frozen_until })
    }
    pub fn accept_admin_ix(&self, new_admin: &Pubkey) -> Instruction {
        self.ix(acc::AcceptAdmin { new_admin: *new_admin, config: self.cfg_key() }.to_account_metas(None), args::AcceptAdmin {}.data())
    }
    /// guardian_pause or guardian_freeze (`data`), signed by `guardian`.
    pub fn guardian_ix(&self, guardian: &Pubkey, data: impl InstructionData) -> Instruction {
        self.ix(acc::GuardianOnly { guardian: *guardian, config: self.cfg_key() }.to_account_metas(None), data.data())
    }
    /// open_reprice_window (`open`) or end_reprice_window, signed by `signer`.
    pub fn reprice_window_ix(&self, signer: &Pubkey, open: bool) -> Instruction {
        let data = if open { args::OpenRepriceWindow {}.data() } else { args::EndRepriceWindow {}.data() };
        self.ix(acc::PriceAuthorityOnly { price_authority: *signer, config: self.cfg_key() }.to_account_metas(None), data)
    }
    pub fn allow_collection_ix(&self, admin: &Pubkey, collection: Pubkey, kind: u8) -> Instruction {
        self.ix(acc::AllowCollection { admin: *admin, config: self.cfg_key(), collection, allowed: self.allowed_key(&collection), system_program: SYSTEM_PROGRAM }
            .to_account_metas(None), args::AllowCollection { kind }.data())
    }
    pub fn disallow_collection_ix(&self, admin: &Pubkey, collection: &Pubkey) -> Instruction {
        self.ix(acc::DisallowCollection { admin: *admin, config: self.cfg_key(), allowed: self.allowed_key(collection) }.to_account_metas(None),
            args::DisallowCollection {}.data())
    }
    pub fn grow_ix(&self, payer: &Pubkey, target: Pubkey) -> Instruction {
        self.ix(acc::GrowAccount { payer: *payer, target, system_program: SYSTEM_PROGRAM }.to_account_metas(None), args::GrowAccount {}.data())
    }
    pub fn record_release_ix(&self, signer: &Pubkey, buffer: Pubkey, data: args::RecordRelease) -> Instruction {
        let release = self.release_key(self.config().release_count);
        self.ix(acc::RecordRelease { authority: *signer, config: self.cfg_key(), release, program: self.program, program_data: self.program_data(), buffer,
            system_program: SYSTEM_PROGRAM }.to_account_metas(None), data.data())
    }
    /// add_page after `last`, paid by `payer`, with a new zeroed page account
    /// (which signs); returns the instruction and the page's key.
    pub fn add_page_ix(&mut self, payer: &Pubkey, last: Pubkey) -> (Instruction, Keypair) {
        let fresh = self.keys.keypair();
        self.svm.set_account(fresh.pubkey(), blank_account(&self.svm, self.program, Page::SPACE)).unwrap();
        let i = self.ix(acc::AddPage { payer: *payer, config: self.cfg_key(), root: self.root, last_page: last, new_page: fresh.pubkey(),
            rent_fund: self.rent_fund(), system_program: SYSTEM_PROGRAM }.to_account_metas(None), args::AddPage {}.data());
        (i, fresh)
    }

    // Collectibles in and out.
    /// `depositor` deposits `asset` (deposit for Core, deposit_pnft for a pNFT).
    pub fn deposit_ix(&self, depositor: &Pubkey, asset: Pubkey, accept_min: u64) -> Instruction {
        let c = self.collectible(&asset);
        let (collection, allowed) = (c.collection, self.allowed_key(&c.collection));
        let position = self.position_key(&asset);
        if c.kind == vgacha::KIND_PNFT {
            let mut accounts = acc::DepositPnft { depositor: *depositor, config: self.cfg_key(), position, mint: asset, collection, allowed,
                authority: self.authority(), rent_fund: self.rent_fund(), token_program: TOKEN, system_program: SYSTEM_PROGRAM }.to_account_metas(None);
            accounts.extend(self.tm_tail(&asset, depositor, &self.authority()));
            self.ix(accounts, args::DepositPnft { accept_min }.data())
        } else {
            self.ix(acc::Deposit { depositor: *depositor, config: self.cfg_key(), position, asset, collection, allowed, authority: self.authority(),
                rent_fund: self.rent_fund(), mpl_core_program: MPL_CORE, system_program: SYSTEM_PROGRAM }.to_account_metas(None),
                args::Deposit { accept_min }.data())
        }
    }
    /// `signer`'s price for `asset`, built on `expected_value`, naming `page` (the
    /// collectible's page in the draw, or the page a first value goes into).
    pub fn set_value_ix(&self, signer: &Pubkey, asset: Pubkey, page: Option<Pubkey>, value: u64, expected_value: u64) -> Instruction {
        let collection = self.position(&asset).unwrap().collection;
        self.ix(acc::SetValue { price_authority: *signer, config: self.cfg_key(), root: self.root, page, position: self.position_key(&asset),
            allowed: self.allowed_key(&collection) }.to_account_metas(None), args::SetValue { value, expected_value }.data())
    }
    /// The price authority's price for `asset`, built on `expected_value`, with the
    /// page its status needs (one with room, opened if needed, for a first value).
    pub fn value_ix(&mut self, asset: Pubkey, value: u64, expected_value: u64) -> Instruction {
        let pos = self.position(&asset).unwrap();
        let page = self.price_page(&pos);
        self.set_value_ix(&self.pricer.pubkey(), asset, page, value, expected_value)
    }
    /// The page a price for `pos` names. That is one with room (opened if needed)
    /// for a first value, its own page in the draw, and none otherwise.
    pub fn price_page(&mut self, pos: &Position) -> Option<Pubkey> {
        if pos.status == PRICING { self.roomy_page(0) } else { self.draw_page(pos) }
    }
    /// A first value for `asset`, into exactly `page`.
    pub fn first_value_into(&self, asset: Pubkey, page: Pubkey, value: u64) -> Instruction {
        self.set_value_ix(&self.pricer.pubkey(), asset, Some(page), value, 0)
    }
    /// `signer`'s withdrawal of `asset`, paid and delivered to `signer` (marks one in the draw LEAVING).
    pub fn withdraw_ix(&self, signer: &Pubkey, asset: Pubkey) -> Instruction {
        let pos = self.position(&asset).unwrap();
        let mut accounts = acc::Withdraw { depositor: *signer, config: self.cfg_key(), root: self.root, page: self.draw_page(&pos), position: self.position_key(&asset),
            asset, collection: self.collection_arg(&asset), depositor_usdc: self.usdc_of[signer], vault: self.vault(), authority: self.authority(),
            mpl_core_program: MPL_CORE, token_program: TOKEN, system_program: SYSTEM_PROGRAM }.to_account_metas(None);
        accounts.extend(self.out_tail(&asset, signer));
        self.ix(accounts, args::Withdraw {}.data())
    }
    /// `caller` completes the LEAVING withdrawal of `asset`, paying the depositor `to`.
    pub fn finish_withdraw_ix(&self, caller: &Pubkey, asset: Pubkey, to: PayTo) -> Instruction {
        let pos = self.position(&asset).unwrap();
        let mut accounts = acc::FinishWithdraw { caller: *caller, depositor: pos.depositor, config: self.cfg_key(), root: self.root, page: self.draw_page(&pos),
            position: self.position_key(&asset), asset, collection: self.collection_arg(&asset), depositor_usdc: to.usdc, vault: self.vault(),
            authority: self.authority(), mpl_core_program: MPL_CORE, token_program: TOKEN, system_program: SYSTEM_PROGRAM,
            usdc_mint: self.usdc, associated_token_program: ATA_PROGRAM, owed: to.owed }.to_account_metas(None);
        accounts.extend(self.out_tail(&asset, &pos.depositor));
        self.ix(accounts, args::FinishWithdraw {}.data())
    }
    /// `caller` sets aside the withdrawal of `asset` (strand_leaving), paying the depositor `to`.
    pub fn strand_leaving_ix(&self, caller: &Pubkey, asset: Pubkey, to: PayTo) -> Instruction {
        let pos = self.position(&asset).unwrap();
        self.ix(acc::StrandLeaving { caller: *caller, depositor: pos.depositor, config: self.cfg_key(), root: self.root, page: self.pages()[pos.page as usize],
            position: self.position_key(&asset), depositor_usdc: to.usdc, vault: self.vault(), authority: self.authority(),
            token_program: TOKEN, system_program: SYSTEM_PROGRAM, owed: to.owed }.to_account_metas(None), args::StrandLeaving {}.data())
    }
    /// `caller` returns the parked `asset` to its owner (strand_parked).
    pub fn strand_parked_ix(&self, caller: &Pubkey, asset: Pubkey) -> Instruction {
        self.ix(acc::StrandParked { caller: *caller, config: self.cfg_key(), position: self.position_key(&asset) }.to_account_metas(None), args::StrandParked {}.data())
    }
    /// `caller` rests `asset`, paying the depositor `to` (a collectible out of the draw names page 0).
    pub fn rest_ix(&self, caller: &Pubkey, asset: Pubkey, to: PayTo) -> Instruction {
        let pos = self.position(&asset).unwrap();
        let page = self.draw_page(&pos).unwrap_or(self.pages()[0]);
        self.ix(acc::Rest { caller: *caller, depositor: pos.depositor, config: self.cfg_key(), root: self.root, page, position: self.position_key(&asset),
            depositor_usdc: to.usdc, vault: self.vault(), authority: self.authority(), token_program: TOKEN, system_program: SYSTEM_PROGRAM,
            owed: to.owed }.to_account_metas(None), args::Rest {}.data())
    }
    /// `caller` takes the blocked `asset` out of the draw (evict_blocked), paying the depositor `to`.
    pub fn evict_ix(&self, caller: &Pubkey, asset: Pubkey, to: PayTo) -> Instruction {
        let pos = self.position(&asset).unwrap();
        let mut accounts = acc::EvictBlocked { caller: *caller, depositor: pos.depositor, config: self.cfg_key(), root: self.root, page: self.pages()[pos.page as usize],
            position: self.position_key(&asset), asset, collection: self.collection_arg(&asset), depositor_usdc: to.usdc, vault: self.vault(),
            authority: self.authority(), token_program: TOKEN, system_program: SYSTEM_PROGRAM, owed: to.owed }.to_account_metas(None);
        // A pNFT's state is read from the pool's token account (the second Token Metadata account).
        accounts.extend(self.out_tail(&asset, &pos.depositor));
        self.ix(accounts, args::EvictBlocked {}.data())
    }
    /// `owner` relists its held `asset`.
    pub fn relist_ix(&self, owner: &Pubkey, asset: Pubkey) -> Instruction {
        self.ix(acc::Relist { owner: *owner, position: self.position_key(&asset), config: self.cfg_key() }.to_account_metas(None), args::Relist {}.data())
    }
    /// `caller` reloads the parked `asset` into `page`.
    pub fn reload_ix(&self, caller: &Pubkey, asset: Pubkey, page: Pubkey) -> Instruction {
        let pos = self.position(&asset).unwrap();
        let mut accounts = acc::ReloadParked { caller: *caller, config: self.cfg_key(), root: self.root, page, position: self.position_key(&asset), asset,
            allowed: self.allowed_key(&pos.collection), collection: self.collection_arg(&asset), authority: self.authority() }.to_account_metas(None);
        // For a pNFT, the program checks custody by reading the pool's token account.
        accounts.extend(self.out_tail(&asset, &pos.depositor));
        self.ix(accounts, args::ReloadParked {}.data())
    }

    // Earnings.
    /// `depositor` claims what its live `asset` earned.
    pub fn claim_ix(&self, depositor: &Pubkey, asset: Pubkey) -> Instruction {
        let pos = self.position(&asset).unwrap();
        self.ix(acc::Claim { depositor: *depositor, config: self.cfg_key(), page: self.pages()[pos.page as usize], position: self.position_key(&asset),
            depositor_usdc: self.usdc_of[depositor], vault: self.vault(), authority: self.authority(), token_program: TOKEN }.to_account_metas(None),
            args::Claim {}.data())
    }
    /// The (page, position) pair claim_many takes for each collectible.
    pub fn claim_pair(&self, asset: &Pubkey, pos: &Position) -> [AccountMeta; 2] {
        [AccountMeta::new_readonly(self.pages()[pos.page as usize], false), AccountMeta::new(self.position_key(asset), false)]
    }
    /// `depositor`'s claim_many over the (page, position) accounts `pairs`.
    pub fn claim_many_ix(&self, depositor: &Pubkey, pairs: Vec<AccountMeta>) -> Instruction {
        let mut accounts = acc::ClaimMany { depositor: *depositor, config: self.cfg_key(), depositor_usdc: self.usdc_of[depositor], vault: self.vault(),
            authority: self.authority(), token_program: TOKEN }.to_account_metas(None);
        accounts.extend(pairs);
        self.ix(accounts, args::ClaimMany {}.data())
    }
    pub fn claim_owed_ix(&self, depositor: Pubkey, owed: Pubkey, usdc: Pubkey) -> Instruction {
        self.ix(acc::ClaimOwed { depositor, config: self.cfg_key(), owed, depositor_usdc: usdc, vault: self.vault(), authority: self.authority(),
            token_program: TOKEN }.to_account_metas(None), args::ClaimOwed {}.data())
    }

    // Pulls.
    /// `player`'s pull into the request account `request` (its own, or an attack's).
    pub fn request_pull_ix(&self, player: &Pubkey, request: Pubkey, data: args::RequestPull) -> Instruction {
        self.ix(acc::RequestPull { player: *player, config: self.cfg_key(), request, player_state: self.player_state_key(player), player_usdc: self.usdc_of[player],
            vault: self.vault(), slot_hashes: SLOT_HASHES, token_program: TOKEN, system_program: SYSTEM_PROGRAM }.to_account_metas(None), data.data())
    }
    /// A pull of `count` by `player` with its number `nonce`, tipping PULL_TIP.
    pub fn pull_ix(&self, player: &Pubkey, count: u8, max_unit_price: u64, nonce: u64) -> Instruction {
        self.request_pull_ix(player, self.pull_address(player, nonce),
            args::RequestPull { count, max_unit_price, nonce, auto_relist_max: 0, tip: PULL_TIP })
    }
    /// The VRF proof of pull `id`'s input.
    pub fn proof_of(&self, id: u64) -> [u8; 80] { vrf_prove(&self.vrf_sk, &self.request(id).unwrap().alpha) }
    /// `submitter` sends `proof` for pull `id`, with every page or none.
    pub fn fulfill_ix(&self, submitter: &Pubkey, id: u64, proof: [u8; 80], with_pages: bool) -> Instruction {
        let mut accounts = acc::FulfillPull { submitter: *submitter, config: self.cfg_key(), root: self.root, request: self.pull_key(id),
            slot_hashes: SLOT_HASHES }.to_account_metas(None);
        if with_pages { accounts.extend(self.page_metas()); }
        self.ix(accounts, args::FulfillPull { proof }.data())
    }
    /// `submitter` draws pull `id` with `signature` as its beacon round's, with every page.
    pub fn fulfill_beacon_ix(&self, submitter: &Pubkey, id: u64, signature: [u8; 64]) -> Instruction {
        let mut accounts = acc::FulfillBeacon { submitter: *submitter, config: self.cfg_key(), root: self.root, request: self.pull_key(id) }.to_account_metas(None);
        accounts.extend(self.page_metas());
        self.ix(accounts, args::FulfillBeacon { signature }.data())
    }
    /// `submitter` draws pull `id` by the fallback, with every page.
    pub fn fulfill_fallback_ix(&self, submitter: &Pubkey, id: u64) -> Instruction {
        let mut accounts = acc::FulfillFallback { submitter: *submitter, config: self.cfg_key(), root: self.root, request: self.pull_key(id),
            slot_hashes: SLOT_HASHES }.to_account_metas(None);
        accounts.extend(self.page_metas());
        self.ix(accounts, args::FulfillFallback {}.data())
    }
    /// Every page, writable, as a draw takes them.
    fn page_metas(&self) -> Vec<AccountMeta> { self.pages().into_iter().map(|p| AccountMeta::new(p, false)).collect() }
    /// `settler` settles draw `index` of pull `id` against `asset`'s position,
    /// paying that position's depositor `to`.
    pub fn settle_ix(&self, settler: &Pubkey, id: u64, index: usize, asset: Pubkey, to: PayTo) -> Instruction {
        let req = self.request(id).unwrap();
        let pos = self.position(&asset).unwrap();
        self.ix(acc::Settle { settler: *settler, config: self.cfg_key(), request: self.pull_key(id), position: self.position_key(&asset), player: req.player,
            depositor: pos.depositor, depositor_usdc: to.usdc, vault: self.vault(), authority: self.authority(), token_program: TOKEN,
            usdc_mint: self.usdc, associated_token_program: ATA_PROGRAM, system_program: SYSTEM_PROGRAM, owed: to.owed }.to_account_metas(None),
            args::Settle { index: index as u8 }.data())
    }
    /// `settler` settles draw `index` of pull `id`, with the depositor's Owed
    /// account when its USDC account cannot take a payment.
    pub fn settle_draw_ix(&self, settler: &Pubkey, id: u64, index: usize) -> Instruction {
        let asset = self.request(id).unwrap().draws[index].asset;
        let d = self.position(&asset).unwrap().depositor;
        let to = PayTo { usdc: self.usdc_of[&d], owed: self.spoiled(&d).then(|| self.owed_key(&d)) };
        self.settle_ix(settler, id, index, asset, to)
    }
    /// Pull `id`'s refund, sent by `caller` to `player_usdc`.
    pub fn refund_ix(&self, caller: &Pubkey, id: u64, player_usdc: Pubkey) -> Instruction {
        let req = self.request(id).unwrap();
        self.ix(acc::RefundPull { caller: *caller, config: self.cfg_key(), request: self.pull_key(id), player: req.player, player_usdc,
            vault: self.vault(), authority: self.authority(), token_program: TOKEN }.to_account_metas(None), args::RefundPull {}.data())
    }

    // Fees and rent.
    pub fn sweep_ix(&self, treasury: Pubkey) -> Instruction {
        self.ix(acc::SweepFees { config: self.cfg_key(), vault: self.vault(), treasury, authority: self.authority(), token_program: TOKEN }.to_account_metas(None),
            args::SweepFees {}.data())
    }
    pub fn refill_ix(&self, keeper: Pubkey, keeper_usdc: Pubkey, amount: u64) -> Instruction {
        self.ix(acc::RefillKeeper { config: self.cfg_key(), keeper, keeper_usdc, vault: self.vault(), authority: self.authority(), rent_fund: self.rent_fund(),
            token_program: TOKEN }.to_account_metas(None), args::RefillKeeper { amount }.data())
    }
    pub fn rent_surplus_ix(&self, keeper: Pubkey, rent_fund: Pubkey, amount: u64) -> Instruction {
        self.ix(acc::TakeRentSurplus { config: self.cfg_key(), keeper, rent_fund, system_program: SYSTEM_PROGRAM }.to_account_metas(None),
            args::TakeRentSurplus { amount }.data())
    }
    pub fn reclaim_rent_ix(&self, rent_fund: Pubkey, pages: &[AccountMeta]) -> Instruction {
        let mut a = acc::ReclaimRent { config: self.cfg_key(), root: self.root, rent_fund }.to_account_metas(None);
        a.extend_from_slice(pages);
        self.ix(a, args::ReclaimRent {}.data())
    }
}
