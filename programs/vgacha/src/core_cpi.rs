//! Metaplex Core: checking an asset at deposit, and a hand-built TransferV1 CPI.

use crate::*;

/// Check that `asset` is a Core AssetV1 owned by `owner`, and that `collection` is
/// its collection (or absent if it has none). Returns the collection.
pub(crate) fn check_core_asset(asset: &UncheckedAccount, collection: Option<&UncheckedAccount>, owner: &Pubkey) -> Result<Option<Pubkey>> {
    require_keys_eq!(*asset.owner, MPL_CORE_ID, VGachaError::NotCoreAsset);
    let data = asset.try_borrow_data()?;
    require!(data.len() >= 66 && data[0] == CORE_ASSET_V1_KEY, VGachaError::NotCoreAsset);
    require!(data[1..33] == owner.to_bytes(), VGachaError::NotAssetOwner);
    let in_collection = data[33] == CORE_UA_COLLECTION;
    match (in_collection, collection) {
        (true, Some(c)) => {
            require!(data[34..66] == c.key().to_bytes(), VGachaError::WrongCollection);
            Ok(Some(c.key()))
        }
        (false, None) => Ok(None),
        _ => err!(VGachaError::WrongCollection),
    }
}

/// Hand-built mpl-core `TransferV1` CPI, its accounts as Core declares them
/// (mpl-core `instruction.rs`): the asset and payer written, the collection only
/// read. Passing the collection read-only keeps the issuer's collection free of a
/// write lock on every deposit and withdrawal, so transfers of one collection do
/// not queue behind each other.
#[allow(clippy::too_many_arguments)]
pub(crate) fn transfer_core<'info>(
    mpl_core: &AccountInfo<'info>,
    asset: &AccountInfo<'info>,
    collection: Option<&AccountInfo<'info>>,
    payer: &AccountInfo<'info>,
    authority: &AccountInfo<'info>,
    new_owner: &AccountInfo<'info>,
    system_program: &AccountInfo<'info>,
    signer_seeds: Option<&[&[&[u8]]]>,
) -> Result<()> {
    // Metaplex Core and nothing else, whatever account a caller hands in (every
    // context already pins it by address; this keeps the CPI safe on its own).
    require_keys_eq!(mpl_core.key(), crate::constants::MPL_CORE_ID, VGachaError::NotCoreProgram);
    // Read-only, as Core's TransferV1 declares it (`#[account(1, optional, name="collection")]`).
    let collection_meta = match collection {
        Some(c) => AccountMeta::new_readonly(c.key(), false),
        None => AccountMeta::new_readonly(crate::constants::MPL_CORE_ID, false),
    };
    let ix = Instruction {
        program_id: crate::constants::MPL_CORE_ID,
        accounts: vec![
            AccountMeta::new(asset.key(), false),
            collection_meta,
            AccountMeta::new(payer.key(), true),
            AccountMeta::new_readonly(authority.key(), true),
            AccountMeta::new_readonly(new_owner.key(), false),
            AccountMeta::new_readonly(system_program.key(), false),
            AccountMeta::new_readonly(mpl_core.key(), false),
        ],
        data: vec![TRANSFER_V1_DISCRIMINATOR, 0],
    };
    let infos = [
        asset.clone(),
        collection.cloned().unwrap_or_else(|| mpl_core.clone()),
        payer.clone(),
        authority.clone(),
        new_owner.clone(),
        system_program.clone(),
        mpl_core.clone(),
    ];
    match signer_seeds {
        Some(seeds) => invoke_signed(&ix, &infos, seeds)?,
        None => invoke(&ix, &infos)?,
    }
    Ok(())
}
