//! Reads, from raw Metaplex Core account bytes, whether the pool can still hand a
//! collectible over: does the pool still own it, and is it frozen?
//!
//! An issuer keeps powers over its collectibles in custody: a freeze delegate can
//! freeze one, a permanent transfer delegate can move it, a burn delegate can burn
//! it. The pool reads this to keep such a collectible out of the draw and to let
//! its owner take it out once it can move (`withdraw` leaves a frozen collectible
//! STUCK until its issuer thaws it).
//!
//! Layouts (borsh), from mpl-core:
//!   AssetV1      key=1, owner, update_authority (tag 0 None | 1 Address |
//!                2 Collection, + pubkey), name, uri, seq: Option<u64>
//!   CollectionV1 key=5, update_authority, name, uri, num_minted u32,
//!                current_size u32
//!   then, if there are plugins: PluginHeaderV1 key=3, registry offset u64;
//!   at that offset PluginRegistryV1 key=4, Vec<RegistryRecord>, where a
//!   record is plugin_type u8, authority (tag 0..2 | 3 + pubkey), offset u64,
//!   and the plugin at `offset` is its Plugin enum: variant u8 then fields.
//!   FreezeDelegate (1) and PermanentFreezeDelegate (5) are { frozen: bool };
//!   Core's Royalties plugin (0) is { basis_points u16, creators Vec<{address,
//!   percentage u8}>, rule_set (0 None | 1 ProgramAllowList Vec<Pubkey> | 2
//!   ProgramDenyList Vec<Pubkey>) }. The program reads only its rule set,
//!   which can refuse a transfer.
//!
//! What can stop a transfer (mpl-core, PluginType::check_transfer and
//! utils::validate_asset_permissions): of the plugins, only FreezeDelegate and
//! PermanentFreezeDelegate (when frozen) and Royalties (by its rule set, which
//! checks the owners of the transfer's authority and new owner) can reject one,
//! and a plugin on the asset replaces its collection's plugin of the same
//! type, so the collection's counts only where the asset has none of that type.

use anchor_lang::prelude::*;

use crate::errors::VGachaError;

/// What Core leaves in a burned asset's account (resized to this one byte).
const KEY_UNINITIALIZED: u8 = 0;
pub(crate) const KEY_ASSET_V1: u8 = 1;
const KEY_PLUGIN_HEADER_V1: u8 = 3;
const KEY_PLUGIN_REGISTRY_V1: u8 = 4;
const KEY_COLLECTION_V1: u8 = 5;
const PLUGIN_ROYALTIES: u8 = 0;
const PLUGIN_FREEZE_DELEGATE: u8 = 1;
const PLUGIN_PERMANENT_FREEZE_DELEGATE: u8 = 5;
/// The plugin types that can reject a transfer, in the order `blocking_plugins` reports them.
const BLOCKING_TYPES: [u8; 3] = [PLUGIN_FREEZE_DELEGATE, PLUGIN_PERMANENT_FREEZE_DELEGATE, PLUGIN_ROYALTIES];
const AUTHORITY_ADDRESS: u8 = 3;

fn byte(d: &[u8], at: usize) -> Result<u8> {
    d.get(at).copied().ok_or_else(|| error!(VGachaError::CoreMalformed))
}

fn u32_at(d: &[u8], at: usize) -> Result<usize> {
    let b = d.get(at..at + 4).ok_or_else(|| error!(VGachaError::CoreMalformed))?;
    Ok(u32::from_le_bytes(b.try_into().unwrap()) as usize)
}

fn u64_at(d: &[u8], at: usize) -> Result<usize> {
    let b = d.get(at..at + 8).ok_or_else(|| error!(VGachaError::CoreMalformed))?;
    usize::try_from(u64::from_le_bytes(b.try_into().unwrap())).map_err(|_| error!(VGachaError::CoreMalformed))
}

fn skip_string(d: &[u8], at: usize) -> Result<usize> {
    let len = u32_at(d, at)?;
    let end = at.checked_add(4 + len).ok_or_else(|| error!(VGachaError::CoreMalformed))?;
    require!(end <= d.len(), VGachaError::CoreMalformed);
    Ok(end)
}

/// The registry records of the plugin section starting at `header`: each
/// (plugin type, offset of its data), in order. Empty when there are no plugins.
fn plugin_records(d: &[u8], header: usize, mut visit: impl FnMut(u8, usize) -> Result<bool>) -> Result<()> {
    if header >= d.len() {
        return Ok(()); // no plugins at all
    }
    require!(byte(d, header)? == KEY_PLUGIN_HEADER_V1, VGachaError::CoreMalformed);
    let registry = u64_at(d, header + 1)?;
    require!(byte(d, registry)? == KEY_PLUGIN_REGISTRY_V1, VGachaError::CoreMalformed);
    let count = u32_at(d, registry + 1)?;
    let mut p = registry.checked_add(5).ok_or_else(|| error!(VGachaError::CoreMalformed))?;
    for _ in 0..count {
        let plugin_type = byte(d, p)?;
        let authority = byte(d, p + 1)?;
        p += 2;
        if authority == AUTHORITY_ADDRESS {
            p += 32;
        }
        let offset = u64_at(d, p)?;
        p += 8;
        if !visit(plugin_type, offset)? {
            break;
        }
    }
    Ok(())
}

/// For each of BLOCKING_TYPES, whether the plugin section starting at `header`
/// holds one (`Some`) and whether it rejects a transfer by the pool (`true`): a
/// freeze plugin that is frozen; a Royalties plugin whose rule set refuses
/// accounts owned by the System Program (an allow list without it, or a deny
/// list naming it), which the pool's authority PDA and every wallet are. A rule
/// set this does not read (a variant Core may add, or bytes cut short) is taken
/// not to block. The transfer is tried, and if it fails the collectible is set
/// aside by `strand_leaving`, never lost.
fn blocking_plugins(d: &[u8], header: usize) -> Result<[Option<bool>; 3]> {
    let mut out = [None; 3];
    plugin_records(d, header, |plugin_type, offset| {
        if plugin_type == PLUGIN_FREEZE_DELEGATE || plugin_type == PLUGIN_PERMANENT_FREEZE_DELEGATE {
            require!(byte(d, offset)? == plugin_type, VGachaError::CoreMalformed);
            let frozen = byte(d, offset + 1)? == 1;
            let i = if plugin_type == PLUGIN_FREEZE_DELEGATE { 0 } else { 1 };
            out[i] = Some(frozen);
        } else if plugin_type == PLUGIN_ROYALTIES {
            out[2] = Some(rule_set_blocks(d, offset).unwrap_or(false));
        }
        Ok(true)
    })?;
    Ok(out)
}

/// Whether the Royalties plugin at `offset` has a rule set that refuses a
/// transfer whose authority or new owner is owned by the System Program.
/// `None`: bytes this does not read.
fn rule_set_blocks(d: &[u8], offset: usize) -> Option<bool> {
    if *d.get(offset)? != PLUGIN_ROYALTIES {
        return None;
    }
    let creators = u32::from_le_bytes(d.get(offset.checked_add(3)?..offset.checked_add(7)?)?.try_into().ok()?) as usize;
    let at = offset.checked_add(7)?.checked_add(creators.checked_mul(33)?)?;
    let variant = *d.get(at)?;
    if variant == 0 {
        return Some(false);
    }
    if variant != 1 && variant != 2 {
        return None;
    }
    let n = u32::from_le_bytes(d.get(at.checked_add(1)?..at.checked_add(5)?)?.try_into().ok()?) as usize;
    let list = d.get(at.checked_add(5)?..at.checked_add(5)?.checked_add(n.checked_mul(32)?)?)?;
    let names_system = list.chunks_exact(32).any(|k| k == [0u8; 32]);
    // Allow list: the System Program must be on it; deny list: it must not be.
    Some(if variant == 1 { !names_system } else { names_system })
}

/// Where the data of the first plugin of `plugin_type` starts, in the plugin
/// section at `header`; `None` if there is none.
#[cfg(test)]
fn plugin_offset(d: &[u8], header: usize, plugin_type: u8) -> Result<Option<usize>> {
    let mut found = None;
    plugin_records(d, header, |t, offset| {
        if t == plugin_type {
            found = Some(offset);
            return Ok(false);
        }
        Ok(true)
    })?;
    Ok(found)
}

/// Where an asset's plugin section starts (just past its base fields).
fn asset_plugins_at(d: &[u8]) -> Result<usize> {
    let mut at = 33;
    let tag = byte(d, at)?;
    at += 1;
    if tag == 1 || tag == 2 {
        at += 32;
    }
    at = skip_string(d, at)?; // name
    at = skip_string(d, at)?; // uri
    if byte(d, at)? == 1 {
        at += 8; // seq
    }
    Ok(at + 1)
}

/// Where a collection's plugin section starts (just past its base fields).
fn collection_plugins_at(d: &[u8]) -> Result<usize> {
    let mut at = 33;
    at = skip_string(d, at)?; // name
    at = skip_string(d, at)?; // uri
    Ok(at + 8) // num_minted, current_size
}

/// Can the pool not move the asset now: does a plugin reject its transfer, as
/// Core decides it? For each plugin type that can reject one, the asset's own
/// plugin decides, and its collection's only where the asset has none of that
/// type (an asset's plugin replaces its collection's, frozen or not).
pub fn is_frozen(asset: &[u8], collection: Option<&[u8]>) -> Result<bool> {
    require!(asset.len() > 33 && asset[0] == KEY_ASSET_V1, VGachaError::CoreMalformed);
    let own = blocking_plugins(asset, asset_plugins_at(asset)?)?;
    let inherited = match collection {
        Some(c) => {
            require!(c.len() > 33 && c[0] == KEY_COLLECTION_V1, VGachaError::CoreMalformed);
            blocking_plugins(c, collection_plugins_at(c)?)?
        }
        None => [None; BLOCKING_TYPES.len()],
    };
    Ok(own.iter().zip(inherited.iter()).any(|(a, c)| a.or(*c) == Some(true)))
}

/// What became of a collectible the pool holds.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum CollectibleState {
    /// Still the pool's, and free to move.
    Movable,
    /// Still the pool's, but frozen (or a Core rule set refuses the pool's
    /// transfer). It can leave once that is lifted.
    Frozen,
    /// No longer the pool's: moved or burned by its issuer.
    Gone,
}

/// Gone only when that is certain: the account is no longer Core's, Core burned
/// it (leaving one byte, Key::Uninitialized), or it is an AssetV1 of another
/// owner. A layout this program does not know is an error, never "gone". Closing a
/// position on a misread would leave its collectible in custody for good, while an
/// error only waits for an upgrade that reads the new layout.
pub fn collectible_state(asset_owner: &Pubkey, asset: &[u8], collection: Option<&[u8]>, pool: &Pubkey) -> Result<CollectibleState> {
    if asset_owner != &crate::MPL_CORE_ID || asset.first() == Some(&KEY_UNINITIALIZED) || asset.is_empty() {
        return Ok(CollectibleState::Gone);
    }
    require!(asset[0] == KEY_ASSET_V1 && asset.len() >= 33, VGachaError::CoreMalformed);
    if asset[1..33] != pool.to_bytes() {
        return Ok(CollectibleState::Gone);
    }
    Ok(if is_frozen(asset, collection)? { CollectibleState::Frozen } else { CollectibleState::Movable })
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;

    /// A Core asset (no update authority, empty name and uri, no seq) with the
    /// given plugins (type, bytes) in its registry.
    fn core_asset(plugins: &[(u8, Vec<u8>)]) -> Vec<u8> {
        let mut d = vec![KEY_ASSET_V1];
        d.extend([7u8; 32]); // owner
        d.push(0); // update authority None
        d.extend(0u32.to_le_bytes()); // name
        d.extend(0u32.to_le_bytes()); // uri
        d.push(0); // seq None
        with_plugins(d, plugins)
    }

    fn core_collection(plugins: &[(u8, Vec<u8>)]) -> Vec<u8> {
        let mut d = vec![KEY_COLLECTION_V1];
        d.extend([9u8; 32]); // update authority
        d.extend(0u32.to_le_bytes()); // name
        d.extend(0u32.to_le_bytes()); // uri
        d.extend([0u8; 8]); // num_minted, current_size
        with_plugins(d, plugins)
    }

    fn with_plugins(mut d: Vec<u8>, plugins: &[(u8, Vec<u8>)]) -> Vec<u8> {
        if plugins.is_empty() {
            return d;
        }
        let header = d.len();
        d.push(KEY_PLUGIN_HEADER_V1);
        d.extend([0u8; 8]); // registry offset, filled below
        let mut offsets = Vec::new();
        for (_, bytes) in plugins {
            offsets.push(d.len() as u64);
            d.extend(bytes);
        }
        let registry = d.len() as u64;
        d[header + 1..header + 9].copy_from_slice(&registry.to_le_bytes());
        d.push(KEY_PLUGIN_REGISTRY_V1);
        d.extend((plugins.len() as u32).to_le_bytes());
        for ((t, _), off) in plugins.iter().zip(offsets) {
            d.push(*t);
            d.push(2); // authority UpdateAuthority
            d.extend(off.to_le_bytes());
        }
        d.extend(0u32.to_le_bytes()); // external registry
        d
    }

    /// Core's Royalties plugin (one creator at 100%) with a rule set: 0 none,
    /// 1 allow list or 2 deny list of `keys`.
    fn rule_set_plugin(variant: u8, keys: &[Pubkey]) -> (u8, Vec<u8>) {
        let mut d = vec![PLUGIN_ROYALTIES];
        d.extend(500u16.to_le_bytes());
        d.extend(1u32.to_le_bytes());
        d.extend([3u8; 32]);
        d.push(100);
        d.push(variant);
        if variant != 0 {
            d.extend((keys.len() as u32).to_le_bytes());
            for k in keys {
                d.extend(k.to_bytes());
            }
        }
        (PLUGIN_ROYALTIES, d)
    }

    const FREEZE: u8 = PLUGIN_FREEZE_DELEGATE;
    const PERMANENT: u8 = PLUGIN_PERMANENT_FREEZE_DELEGATE;

    fn freeze(t: u8, frozen: bool) -> (u8, Vec<u8>) {
        (t, vec![t, frozen as u8])
    }

    #[test]
    fn an_assets_freeze_plugin_replaces_its_collections() {
        // Core keeps one check per plugin type, the asset's over the collection's.
        let frozen_collection = core_collection(&[freeze(PERMANENT, true)]);
        let thawed_collection = core_collection(&[freeze(PERMANENT, false)]);
        // The asset's own permanent freeze, thawed, overrides a frozen collection's, so it can move.
        assert!(!is_frozen(&core_asset(&[freeze(PERMANENT, false)]), Some(&frozen_collection)).unwrap());
        // With none of its own, the collection's applies.
        assert!(is_frozen(&core_asset(&[]), Some(&frozen_collection)).unwrap());
        assert!(!is_frozen(&core_asset(&[]), Some(&thawed_collection)).unwrap());
        // The asset's own, frozen, applies whatever the collection says.
        assert!(is_frozen(&core_asset(&[freeze(PERMANENT, true)]), Some(&thawed_collection)).unwrap());
        // Different types do not replace each other: an owner's freeze delegate,
        // thawed, leaves a frozen collection's permanent freeze in force.
        assert!(is_frozen(&core_asset(&[freeze(FREEZE, false)]), Some(&frozen_collection)).unwrap());
        assert!(is_frozen(&core_asset(&[freeze(FREEZE, true)]), Some(&thawed_collection)).unwrap());
        assert!(!is_frozen(&core_asset(&[freeze(FREEZE, false), freeze(PERMANENT, false)]), None).unwrap());
    }

    /// An asset that records a seq (Some, 8 bytes) has its plugins past it, and
    /// its freeze is read there, frozen or not.
    #[test]
    fn an_assets_plugins_are_read_past_its_seq() {
        let with_seq = |plugins: &[(u8, Vec<u8>)]| {
            let mut d = vec![KEY_ASSET_V1];
            d.extend([7u8; 32]); // owner
            d.push(0); // update authority None
            d.extend(0u32.to_le_bytes()); // name
            d.extend(0u32.to_le_bytes()); // uri
            d.push(1); // seq Some
            d.extend(42u64.to_le_bytes());
            with_plugins(d, plugins)
        };
        assert!(is_frozen(&with_seq(&[freeze(FREEZE, true)]), None).unwrap());
        assert!(!is_frozen(&with_seq(&[freeze(FREEZE, false)]), None).unwrap());
        assert!(!is_frozen(&with_seq(&[]), None).unwrap());
        let frozen_collection = core_collection(&[freeze(PERMANENT, true)]);
        assert!(!is_frozen(&with_seq(&[freeze(PERMANENT, false)]), Some(&frozen_collection)).unwrap());
    }

    #[test]
    fn a_core_rule_set_that_refuses_the_pool_blocks_its_transfer() {
        let system = Pubkey::default();
        let other = Pubkey::new_from_array([8; 32]);
        let blocks = |plugin: (u8, Vec<u8>)| is_frozen(&core_asset(&[plugin]), None).unwrap();
        // An allow list without the System Program refuses the pool's PDA and every wallet.
        assert!(blocks(rule_set_plugin(1, &[other])));
        assert!(blocks(rule_set_plugin(1, &[])));
        assert!(!blocks(rule_set_plugin(1, &[other, system])));
        // A deny list naming it refuses them; one that does not, does not.
        assert!(blocks(rule_set_plugin(2, &[system])));
        assert!(!blocks(rule_set_plugin(2, &[other])));
        // No rule set, and a rule set this does not read (a variant Core may add), do not block.
        assert!(!blocks(rule_set_plugin(0, &[])));
        assert!(!blocks(rule_set_plugin(3, &[other])));
        // A rule set whose list runs past the account is not read either, and does not block.
        let (t, mut long) = rule_set_plugin(1, &[other]);
        let at = long.len() - 4 - 32;
        long[at..at + 4].copy_from_slice(&u32::MAX.to_le_bytes());
        assert!(!is_frozen(&core_asset(&[(t, long)]), None).unwrap());
        // The asset's Royalties plugin replaces its collection's, rule set included.
        let refusing = core_collection(&[rule_set_plugin(1, &[other])]);
        assert!(is_frozen(&core_asset(&[]), Some(&refusing)).unwrap());
        assert!(!is_frozen(&core_asset(&[rule_set_plugin(0, &[])]), Some(&refusing)).unwrap());
    }

    /// On real mainnet accounts (tests/fixtures/core_vectors.json): Collector
    /// Crypt keeps a permanent freeze on its collection and on every asset, so
    /// its collection's freeze never decides; Rip Cars keeps its only on the
    /// collection, so it does.
    #[test]
    fn real_issuers_collection_freezes_apply_only_where_core_applies_them() {
        let v: serde_json::Value = serde_json::from_str(include_str!("../tests/fixtures/core_vectors.json")).unwrap();
        let b64 = |s: &serde_json::Value| base64::engine::general_purpose::STANDARD.decode(s.as_str().unwrap()).unwrap();
        // A collection with its permanent freeze set, by its registry.
        let freeze_collection = |mut c: Vec<u8>| {
            let at = plugin_offset(&c, collection_plugins_at(&c).unwrap(), PERMANENT).unwrap().expect("a permanent freeze on the collection");
            c[at + 1] = 1;
            c
        };
        let (mut cc, mut rc) = (0, 0);
        for a in v["vectors"].as_array().unwrap() {
            if a["frozen"].as_bool().unwrap() {
                continue;
            }
            let issuer = a["issuer"].as_str().unwrap();
            if issuer != "collectorCrypt" && issuer != "ripCars" {
                continue; // Beezie's collection has no freeze plugin, and its assets carry theirs
            }
            let id = a["collection"].as_str().unwrap();
            let col = freeze_collection(b64(&v["collections"][id]["data"]));
            let asset = b64(&a["data"]);
            let own = plugin_offset(&asset, asset_plugins_at(&asset).unwrap(), PERMANENT).unwrap().is_some();
            match a["issuer"].as_str().unwrap() {
                "collectorCrypt" => {
                    assert!(own, "Collector Crypt assets carry their own permanent freeze");
                    assert!(!is_frozen(&asset, Some(&col)).unwrap(), "{}: the asset's freeze replaces the collection's", a["id"]);
                    cc += 1;
                }
                "ripCars" => {
                    assert!(!own);
                    assert!(is_frozen(&asset, Some(&col)).unwrap(), "{}: the collection's freeze applies", a["id"]);
                    rc += 1;
                }
                _ => {}
            }
        }
        assert!(cc > 10 && rc > 10, "{cc} Collector Crypt and {rc} Rip Cars collectibles checked");
    }
}
