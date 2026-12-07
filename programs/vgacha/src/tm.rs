//! Token Metadata pNFTs: reading their metadata, and moving them in and out of
//! custody. Only programmable NFTs are admitted. Their token account stays frozen
//! by Token Metadata, so they move only through its `Transfer`, which checks the
//! token records and the rule set (legacy NFTs could be moved by an SPL delegate,
//! so they are refused). Every account that transfer needs is derived here from
//! the mint and the owners and checked, never taken on trust (see `TmAccounts`).
//!
//! Metadata layout (borsh, MetadataV1, key = 4): update_authority, mint,
//! name, symbol, uri (strings), seller_fee_basis_points u16,
//! creators Option<Vec<{address, verified, share}>>, primary_sale_happened,
//! is_mutable, edition_nonce Option<u8>, token_standard Option<u8>,
//! collection Option<{verified, key}>, uses Option<{method u8, remaining u64,
//! total u64}>, collection_details Option<V1{size u64} | V2{[u8; 8]}>,
//! programmable_config Option<V1{rule_set Option<Pubkey>}>.

use anchor_lang::prelude::*;

use crate::errors::VGachaError;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program::{invoke, invoke_signed};

pub const TOKEN_METADATA_ID: Pubkey = anchor_lang::pubkey!("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
pub const AUTH_RULES_ID: Pubkey = anchor_lang::pubkey!("auth9SigNpDKz4sJJ1DfCTuZrZNSAgh9sFD3rboVmgg");
pub const ATA_PROGRAM_ID: Pubkey = anchor_lang::pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
pub const SPL_TOKEN_ID: Pubkey = anchor_lang::pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
pub const SYSVAR_INSTRUCTIONS_ID: Pubkey = anchor_lang::pubkey!("Sysvar1nstructions1111111111111111111111111");

const METADATA_V1: u8 = 4;
pub const TOKEN_STANDARD_PROGRAMMABLE: u8 = 4;
const TM_TRANSFER: u8 = 49;

/// What the pool reads from a Metadata account.
pub struct MetaInfo {
    /// The collection key, only if the collection is verified.
    pub verified_collection: Option<Pubkey>,
    pub token_standard: Option<u8>,
    pub rule_set: Option<Pubkey>,
}

struct Reader<'a> {
    d: &'a [u8],
    at: usize,
}

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        let end = self.at.checked_add(n).ok_or_else(|| error!(VGachaError::TmMalformed))?;
        let s = self.d.get(self.at..end).ok_or_else(|| error!(VGachaError::TmMalformed))?;
        self.at = end;
        Ok(s)
    }
    fn u8(&mut self) -> Result<u8> {
        Ok(self.take(1)?[0])
    }
    fn u32(&mut self) -> Result<u32> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }
    fn pubkey(&mut self) -> Result<Pubkey> {
        Ok(Pubkey::new_from_array(self.take(32)?.try_into().unwrap()))
    }
    fn string(&mut self) -> Result<()> {
        let n = self.u32()? as usize;
        self.take(n)?;
        Ok(())
    }
    /// Option tag: false for None, true for Some; anything else is corrupt.
    fn some(&mut self) -> Result<bool> {
        match self.u8()? {
            0 => Ok(false),
            1 => Ok(true),
            _ => err!(VGachaError::TmMalformed),
        }
    }
}

/// Read what the pool needs from a Metadata account's bytes.
pub fn read_metadata(data: &[u8], mint: &Pubkey) -> Result<MetaInfo> {
    let mut r = Reader { d: data, at: 0 };
    require!(r.u8()? == METADATA_V1, VGachaError::TmMalformed);
    r.pubkey()?; // update authority
    require_keys_eq!(r.pubkey()?, *mint, VGachaError::WrongTmAccount);
    r.string()?; // name
    r.string()?; // symbol
    r.string()?; // uri
    r.take(2)?; // seller fee
    if r.some()? {
        let n = r.u32()? as usize;
        r.take(n.checked_mul(34).ok_or_else(|| error!(VGachaError::TmMalformed))?)?;
    }
    r.take(2)?; // primary sale, is mutable
    if r.some()? {
        r.take(1)?; // edition nonce
    }
    let token_standard = if r.some()? { Some(r.u8()?) } else { None };
    let verified_collection = if r.some()? {
        let verified = r.u8()? == 1;
        let key = r.pubkey()?;
        verified.then_some(key)
    } else {
        None
    };
    // Older metadata ends before these fields, so treat a clean end as None.
    let mut rule_set = None;
    if r.at < data.len() {
        if r.some()? {
            r.take(17)?; // uses
        }
        if r.at < data.len() && r.some()? {
            r.take(9)?; // collection details: variant + 8 bytes
        }
        if r.at < data.len() && r.some()? {
            require!(r.u8()? == 0, VGachaError::TmMalformed); // ProgrammableConfig::V1
            if r.some()? {
                rule_set = Some(r.pubkey()?);
            }
        }
    }
    Ok(MetaInfo { verified_collection, token_standard, rule_set })
}

pub fn metadata_pda(mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"metadata", TOKEN_METADATA_ID.as_ref(), mint.as_ref()], &TOKEN_METADATA_ID).0
}
pub fn edition_pda(mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"metadata", TOKEN_METADATA_ID.as_ref(), mint.as_ref(), b"edition"], &TOKEN_METADATA_ID).0
}
pub fn token_record_pda(mint: &Pubkey, token: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(
        &[b"metadata", TOKEN_METADATA_ID.as_ref(), mint.as_ref(), b"token_record", token.as_ref()],
        &TOKEN_METADATA_ID,
    )
    .0
}
pub fn ata(owner: &Pubkey, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[owner.as_ref(), SPL_TOKEN_ID.as_ref(), mint.as_ref()], &ATA_PROGRAM_ID).0
}

/// The extra accounts a Token Metadata transfer needs, passed by the caller
/// in this order (in `remaining_accounts`) and checked here:
///
///   0 Token Metadata program      6 destination token record
///   1 source token account        7 sysvar instructions
///   2 destination token account   8 associated token program
///   3 metadata                    9 token auth rules program
///   4 master edition             10 rule set (or Token Metadata's id if none)
///   5 source token record
pub struct TmAccounts<'a, 'info> {
    pub accounts: &'a [AccountInfo<'info>],
    pub rule_set: Option<Pubkey>,
}

impl<'a, 'info> TmAccounts<'a, 'info> {
    pub const LEN: usize = 11;

    /// Check every account against the collectible (`mint`), the current owner
    /// (`from`) and the new one (`to`), and read the collectible's metadata.
    pub fn check(accounts: &'a [AccountInfo<'info>], mint: &Pubkey, from: &Pubkey, to: &Pubkey) -> Result<Self> {
        require!(accounts.len() >= Self::LEN, VGachaError::WrongTmAccount);
        let a = &accounts[..Self::LEN];
        let src = ata(from, mint);
        let dst = ata(to, mint);
        require_keys_eq!(a[0].key(), TOKEN_METADATA_ID, VGachaError::WrongTmAccount);
        require_keys_eq!(a[1].key(), src, VGachaError::WrongTmAccount);
        require_keys_eq!(a[2].key(), dst, VGachaError::WrongTmAccount);
        require_keys_eq!(a[3].key(), metadata_pda(mint), VGachaError::WrongTmAccount);
        require_keys_eq!(a[4].key(), edition_pda(mint), VGachaError::WrongTmAccount);
        require_keys_eq!(a[5].key(), token_record_pda(mint, &src), VGachaError::WrongTmAccount);
        require_keys_eq!(a[6].key(), token_record_pda(mint, &dst), VGachaError::WrongTmAccount);
        require_keys_eq!(a[7].key(), SYSVAR_INSTRUCTIONS_ID, VGachaError::WrongTmAccount);
        require_keys_eq!(a[8].key(), ATA_PROGRAM_ID, VGachaError::WrongTmAccount);
        require_keys_eq!(a[9].key(), AUTH_RULES_ID, VGachaError::WrongTmAccount);
        require_keys_eq!(*a[3].owner, TOKEN_METADATA_ID, VGachaError::WrongTmAccount);
        let meta = read_metadata(&a[3].try_borrow_data()?, mint)?;
        match meta.rule_set {
            Some(rs) => require_keys_eq!(a[10].key(), rs, VGachaError::WrongTmAccount),
            None => require_keys_eq!(a[10].key(), TOKEN_METADATA_ID, VGachaError::WrongTmAccount),
        }
        Ok(Self { accounts: a, rule_set: meta.rule_set })
    }

    /// Token Metadata `Transfer` V1 of the one collectible, `from` -> `to`. `from`
    /// is both owner and authority; with `seeds` it is a PDA of this program.
    #[allow(clippy::too_many_arguments)]
    pub fn transfer(
        &self,
        mint: &AccountInfo<'info>,
        from: &AccountInfo<'info>,
        to: &AccountInfo<'info>,
        payer: &AccountInfo<'info>,
        system_program: &AccountInfo<'info>,
        token_program: &AccountInfo<'info>,
        seeds: Option<&[&[&[u8]]]>,
    ) -> Result<()> {
        let a = self.accounts;
        // Token Metadata reads an absent optional account as its own id.
        let rule_set = match self.rule_set {
            Some(_) => AccountMeta::new_readonly(a[10].key(), false),
            None => AccountMeta::new_readonly(TOKEN_METADATA_ID, false),
        };
        let metas = vec![
            AccountMeta::new(a[1].key(), false),                  // token
            AccountMeta::new_readonly(from.key(), false),         // token owner
            AccountMeta::new(a[2].key(), false),                  // destination token
            AccountMeta::new_readonly(to.key(), false),           // destination owner
            AccountMeta::new_readonly(mint.key(), false),         // mint
            AccountMeta::new(a[3].key(), false),                  // metadata
            AccountMeta::new_readonly(a[4].key(), false),         // edition
            AccountMeta::new(a[5].key(), false),                  // owner token record
            AccountMeta::new(a[6].key(), false),                  // destination token record
            AccountMeta::new_readonly(from.key(), true),          // authority (the owner)
            AccountMeta::new(payer.key(), true),                  // payer
            AccountMeta::new_readonly(system_program.key(), false),
            AccountMeta::new_readonly(a[7].key(), false),         // sysvar instructions
            AccountMeta::new_readonly(token_program.key(), false),
            AccountMeta::new_readonly(a[8].key(), false),         // associated token program
            AccountMeta::new_readonly(a[9].key(), false),         // auth rules program
            rule_set,                                             // auth rules (rule set)
        ];
        let mut data = Vec::with_capacity(11);
        data.push(TM_TRANSFER);
        data.push(0); // TransferArgs::V1
        data.extend_from_slice(&1u64.to_le_bytes());
        data.push(0); // authorization data: None
        let ix = Instruction { program_id: TOKEN_METADATA_ID, accounts: metas, data };
        let infos = [
            a[1].clone(), from.clone(), a[2].clone(), to.clone(), mint.clone(), a[3].clone(), a[4].clone(),
            a[5].clone(), a[6].clone(), payer.clone(), system_program.clone(), a[7].clone(), token_program.clone(),
            a[8].clone(), a[9].clone(), a[10].clone(), a[0].clone(),
        ];
        match seeds {
            Some(s) => invoke_signed(&ix, &infos, s)?,
            None => invoke(&ix, &infos)?,
        }
        Ok(())
    }
}

/// Is the pool still holding the collectible (its token account owns the one unit)?
pub fn pool_holds(token_account: &AccountInfo, mint: &Pubkey, pool: &Pubkey) -> Result<bool> {
    require_keys_eq!(token_account.key(), ata(pool, mint), VGachaError::WrongTmAccount);
    if token_account.owner != &SPL_TOKEN_ID {
        return Ok(false); // closed
    }
    let d = token_account.try_borrow_data()?;
    if d.len() < 72 {
        return Ok(false);
    }
    Ok(d[0..32] == mint.to_bytes() && d[32..64] == pool.to_bytes() && u64::from_le_bytes(d[64..72].try_into().unwrap()) == 1)
}
