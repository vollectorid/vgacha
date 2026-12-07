/**
 * Collectibles as the program reads them, meaning a Metaplex Core asset's
 * owner, collection and freeze state from its bytes, and the Token Metadata
 * accounts a pNFT transfer needs. This mirrors the program's parsing (core_state.rs, tm.rs),
 * so checks made before signing match what the program decides.
 */
import {
  AccountRole, getAddressDecoder, getAddressEncoder, getProgramDerivedAddress, getUtf8Encoder,
  type AccountMeta, type Address,
} from "@solana/kit";
import { ASSOCIATED_TOKEN_PROGRAM_ADDRESS, findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import {
  CollectibleKind, MPL_CORE_PROGRAM_ADDRESS, SYSVAR_INSTRUCTIONS_ADDRESS, TOKEN_AUTH_RULES_PROGRAM_ADDRESS, TOKEN_METADATA_PROGRAM_ADDRESS,
} from "./constants.js";

const addr = getAddressDecoder();
const addrBytes = getAddressEncoder();
const view = (d: Uint8Array) => new DataView(d.buffer, d.byteOffset, d.byteLength);

/** A collectible's state for a holder: "movable" (owned and free to move), "frozen" (by its issuer), "gone" (moved or burned), or "unknown" (unrecognized layout). */
export type CollectibleState = "movable" | "frozen" | "gone" | "unknown";

/** A Core asset's owner, or null if the bytes are not an AssetV1. */
export function coreOwner(data: Uint8Array): Address | null {
  return data.length >= 33 && data[0] === 1 ? addr.decode(data.subarray(1, 33)) : null;
}

/** A Core asset's collection, or null if it has none. */
export function coreCollection(data: Uint8Array): Address | null {
  return data.length >= 66 && data[0] === 1 && data[33] === 2 ? addr.decode(data.subarray(34, 66)) : null;
}

/**
 * Whether the pool cannot move a Core asset now, as Core decides it (mirrors
 * the program's is_frozen). Of the plugins only FreezeDelegate and
 * PermanentFreezeDelegate (frozen) and Core's Royalties plugin (a rule set refusing
 * System-Program-owned accounts, either an allow list without it or a deny
 * list naming it) can reject a transfer. For each type the asset's own plugin
 * decides, and its collection's counts only where the asset has none of that
 * type. Bytes the program cannot read (it fails with CoreMalformed, and moves
 * nothing) count as blocked, and it never throws.
 */
export function coreFrozen(assetData: Uint8Array, collectionData: Uint8Array | null = null): boolean {
  return coreBlocking(assetData, collectionData) ?? true;
}

/** Bytes the program's core_state refuses (CoreMalformed). */
class Unreadable extends Error {}

/** coreFrozen's answer, or null where the program finds the bytes unreadable. */
function coreBlocking(assetData: Uint8Array, collectionData: Uint8Array | null): boolean | null {
  const byte = (d: Uint8Array, at: number): number => {
    if (!(at >= 0 && at < d.length)) throw new Unreadable();
    return d[at]!;
  };
  // Each throws a RangeError past the end of the bytes.
  const u32 = (d: Uint8Array, at: number) => view(d).getUint32(at, true);
  const u64 = (d: Uint8Array, at: number) => Number(view(d).getBigUint64(at, true));
  const skipString = (d: Uint8Array, at: number) => {
    const end = at + 4 + u32(d, at);
    if (end > d.length) throw new Unreadable();
    return end;
  };
  // A rule set it does not read (a variant Core may add, or bytes cut short) does not block, as in the program.
  const ruleSetBlocks = (d: Uint8Array, offset: number): boolean => {
    if (d[offset] !== 0 || offset + 7 > d.length) return false;
    const at = offset + 7 + u32(d, offset + 3) * 33;
    if (at + 5 > d.length) return false;
    const variant = d[at];
    if (variant !== 1 && variant !== 2) return false; // none, or a rule set this does not read
    const n = u32(d, at + 1);
    if (at + 5 + n * 32 > d.length) return false;
    let system = false;
    for (let k = 0; k < n; k++) if (d.subarray(at + 5 + 32 * k, at + 37 + 32 * k).every((b) => b === 0)) system = true;
    return variant === 1 ? !system : system;
  };
  // [freeze, permanent freeze, rule set]: null when absent, else whether it blocks.
  const blockingIn = (d: Uint8Array, header: number): Array<boolean | null> => {
    const out: Array<boolean | null> = [null, null, null];
    if (header >= d.length) return out; // no plugins
    if (byte(d, header) !== 3) throw new Unreadable(); // not a plugin header
    const registry = u64(d, header + 1);
    if (byte(d, registry) !== 4) throw new Unreadable(); // not a plugin registry
    const count = u32(d, registry + 1);
    let p = registry + 5;
    for (let i = 0; i < count; i++) {
      const type = byte(d, p), authority = byte(d, p + 1);
      p += 2;
      if (authority === 3) p += 32; // Address authority: followed by its key
      const offset = u64(d, p);
      p += 8;
      if (type === 1 || type === 5) {
        if (byte(d, offset) !== type) throw new Unreadable();
        out[type === 1 ? 0 : 1] = byte(d, offset + 1) === 1;
      } else if (type === 0) out[2] = ruleSetBlocks(d, offset);
    }
    return out;
  };
  try {
    if (assetData.length <= 33 || assetData[0] !== 1) return null;
    let at = 34 + (assetData[33] === 1 || assetData[33] === 2 ? 32 : 0);
    at = skipString(assetData, at); // name
    at = skipString(assetData, at); // uri
    at = byte(assetData, at) === 1 ? at + 9 : at + 1; // seq
    const own = blockingIn(assetData, at);
    let inherited: Array<boolean | null> = [null, null, null];
    if (collectionData) {
      if (collectionData.length <= 33 || collectionData[0] !== 5) return null;
      let ct = skipString(collectionData, 33);
      ct = skipString(collectionData, ct) + 8; // name, uri, num_minted, current_size
      inherited = blockingIn(collectionData, ct);
    }
    return own.some((x, i) => (x ?? inherited[i]) === true);
  } catch (e) {
    if (e instanceof Unreadable || e instanceof RangeError) return null;
    throw e;
  }
}

/** An account's owner program and bytes, or null when it does not exist. */
export type RawAccount = { programAddress: Address; data: Uint8Array } | null;

/**
 * A Core collectible's state for `holder` (the pool's authority for one in
 * custody), mirroring the program's collectible_of.
 */
export function coreCollectibleState(asset: RawAccount, collection: Uint8Array | null, holder: Address): CollectibleState {
  if (!asset || asset.programAddress !== MPL_CORE_PROGRAM_ADDRESS) return "gone";
  const d = asset.data;
  if (d.length === 0) return "unknown";
  if (d[0] === 0) return "gone"; // burned: Core leaves a single Uninitialized byte
  if (d[0] !== 1 || d.length < 34) return "unknown";
  if (coreOwner(d) !== holder) return "gone";
  const blocked = coreBlocking(d, collection);
  return blocked == null ? "unknown" : blocked ? "frozen" : "movable";
}

/** A pNFT's state for `holder`, from the holder's token account: "movable" while it holds the single unit, else "gone". */
export function pnftCollectibleState(holderToken: RawAccount, mint: Address, holder: Address): CollectibleState {
  if (!holderToken || holderToken.programAddress !== TOKEN_PROGRAM_ADDRESS || holderToken.data.length < 72) return "gone";
  const d = holderToken.data;
  const held = addr.decode(d.subarray(0, 32)) === mint && addr.decode(d.subarray(32, 64)) === holder && view(d).getBigUint64(64, true) === 1n;
  return held ? "movable" : "gone";
}

// ------------------------------------------------------------ Token Metadata
const utf8 = getUtf8Encoder();
async function tmPda(...seeds: Uint8Array[]): Promise<Address> {
  const [pda] = await getProgramDerivedAddress({
    programAddress: TOKEN_METADATA_PROGRAM_ADDRESS,
    seeds: [utf8.encode("metadata"), addrBytes.encode(TOKEN_METADATA_PROGRAM_ADDRESS), ...seeds],
  });
  return pda;
}
/** A mint's Token Metadata account. */
export const metadataAddress = (mint: Address) => tmPda(addrBytes.encode(mint) as Uint8Array);
/** A mint's master edition account (Token Metadata). */
export const editionAddress = (mint: Address) => tmPda(addrBytes.encode(mint) as Uint8Array, utf8.encode("edition") as Uint8Array);
/** The token record (Token Metadata) of a pNFT's token account `token`. */
export const tokenRecordAddress = (mint: Address, token: Address) =>
  tmPda(addrBytes.encode(mint) as Uint8Array, utf8.encode("token_record") as Uint8Array, addrBytes.encode(token) as Uint8Array);

/** A wallet's associated token account for a mint (SPL Token). */
export async function tokenAccountOf(owner: Address, mint: Address): Promise<Address> {
  const [ata] = await findAssociatedTokenPda({ owner, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS });
  return ata;
}

/** Offset of a Token Metadata account's collection field (after the variable-length fields before it). */
function metadataTail(d: Uint8Array): number {
  const v = view(d);
  let o = 1 + 32 + 32;
  for (let i = 0; i < 3; i++) o += 4 + v.getUint32(o, true); // name, symbol, uri
  o += 2; // seller fee
  if (d[o++] === 1) o += 4 + 34 * v.getUint32(o, true); // creators
  o += 2; // primary sale, mutable
  if (d[o++] === 1) o += 1; // edition nonce
  if (d[o++] === 1) o += 1; // token standard
  return o;
}

/** The verified collection of a Token Metadata account, or null. */
export function verifiedCollectionOf(metadata: Uint8Array): Address | null {
  let o = metadataTail(metadata);
  if (o >= metadata.length || metadata[o++] !== 1) return null;
  return metadata[o] === 1 ? addr.decode(metadata.subarray(o + 1, o + 33)) : null;
}

/** The rule set a pNFT's metadata names, or null. */
export function ruleSetOf(metadata: Uint8Array): Address | null {
  const d = metadata;
  let o = metadataTail(d);
  if (d[o++] === 1) o += 33; // collection
  if (o >= d.length) return null;
  if (d[o++] === 1) o += 17; // uses
  if (o >= d.length) return null;
  if (d[o++] === 1) o += 9; // collection details
  if (o >= d.length || d[o++] !== 1) return null; // programmable config
  o++; // V1
  return d[o] === 1 ? addr.decode(d.subarray(o + 1, o + 33)) : null;
}

/**
 * The 11 Token Metadata remaining accounts (in the program's TmAccounts
 * order) that move a pNFT from `from` to `to`. `ruleSet`: the rule set its
 * metadata names, or null. The program checks each of them.
 */
export async function pnftTransferAccounts(mint: Address, from: Address, to: Address, ruleSet: Address | null): Promise<AccountMeta[]> {
  const [src, dst, metadata, edition] = await Promise.all([tokenAccountOf(from, mint), tokenAccountOf(to, mint), metadataAddress(mint), editionAddress(mint)]);
  const [srcRecord, dstRecord] = await Promise.all([tokenRecordAddress(mint, src), tokenRecordAddress(mint, dst)]);
  const ro = (a: Address): AccountMeta => ({ address: a, role: AccountRole.READONLY });
  const rw = (a: Address): AccountMeta => ({ address: a, role: AccountRole.WRITABLE });
  return [
    ro(TOKEN_METADATA_PROGRAM_ADDRESS), rw(src), rw(dst), rw(metadata), ro(edition), rw(srcRecord), rw(dstRecord),
    ro(SYSVAR_INSTRUCTIONS_ADDRESS), ro(ASSOCIATED_TOKEN_PROGRAM_ADDRESS), ro(TOKEN_AUTH_RULES_PROGRAM_ADDRESS), ro(ruleSet ?? TOKEN_METADATA_PROGRAM_ADDRESS),
  ];
}

/** A collectible's kind from its asset or mint account's owner program, or null if neither. */
export function collectibleKindOf(account: RawAccount): CollectibleKind | null {
  if (!account) return null;
  if (account.programAddress === MPL_CORE_PROGRAM_ADDRESS) return CollectibleKind.Core;
  if (account.programAddress === TOKEN_PROGRAM_ADDRESS) return CollectibleKind.Pnft;
  return null;
}

