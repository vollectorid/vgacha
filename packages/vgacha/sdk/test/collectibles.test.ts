// Collectibles as the program reads them. A Core asset's freeze and rule sets, whether it is held, frozen or gone, and a pNFT's Token Metadata.
import { describe, expect, it } from "vitest";
import { AccountRole, address, createNoopSigner, getAddressDecoder } from "@solana/kit";
import {
  coreCollectibleState, coreFrozen, getDepositInstruction, getFinishWithdrawInstruction, getWithdrawInstruction, MPL_CORE_PROGRAM_ADDRESS, pnftCollectibleState,
  pnftTransferAccounts, ruleSetOf, VGACHA_PROGRAM_ADDRESS, verifiedCollectionOf,
} from "../src/index.js";
import { goldens } from "./golden.js";
import { fixture, fromBase64, rng } from "./helpers.js";
import { enc, tokenAccount } from "./pool-fixture.js";

/** What the JavaScript client the SDK replaced returned for the same inputs. */
const g = goldens(new URL("./fixtures/parity/unit.json", import.meta.url));

/** One of the recorded mainnet Core accounts. */
type CoreVector = { data: string; collection: string; frozen: boolean; issuer: string };
const core = fixture("core_vectors.json");
const vectors = core.vectors as CoreVector[];
/** A recorded collection's bytes, or null for one not recorded. */
const collectionOf = (a: string) => (core.collections[a] ? fromBase64(core.collections[a].data ?? core.collections[a]) : null);
const pool = address("4jMTWBPMwkhTo4WoV6b5H3SvQ6yuwV4GCEJrGTQnfxMA");
/** A recorded asset as the pool holds it (the pool its owner). */
const inPool = (data: string) => { const d = fromBase64(data); d.set(enc.encode(pool), 1); return d; };

// Core accounts written by hand.
const u64 = (x: number) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(x), true); return [...b]; };
/** `base` followed by a plugin section (header, plugin data, registry) for plugins given as [type, ...data]. */
const withPlugins = (base: number[], plugins: number[][]) => {
  if (!plugins.length) return Uint8Array.from(base);
  const d = [...base];
  const header = d.length; d.push(3, ...new Array(8).fill(0));
  const offs = plugins.map((b) => { const o = d.length; d.push(...b); return o; });
  const reg = d.length;
  d.splice(header + 1, 8, ...u64(reg));
  d.push(4, plugins.length, 0, 0, 0);
  plugins.forEach((b, i) => { d.push(b[0]!, 2, ...u64(offs[i]!)); });
  d.push(0, 0, 0, 0);
  return Uint8Array.from(d);
};
/** An asset (no update authority, empty name and uri, no seq) with `plugins`. */
const asset = (plugins: number[][]) => withPlugins([1, ...new Array(32).fill(7), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], plugins);
/** A collection (empty name and uri) with `plugins`. */
const collection = (plugins: number[][]) => withPlugins([5, ...new Array(32).fill(9), 0, 0, 0, 0, 0, 0, 0, 0, ...new Array(8).fill(0)], plugins);
/** Core's Royalties plugin (one creator) with a rule set: 0 none, 1 allow list, 2 deny list. */
const royalties = (variant: number, keys: number[][] = []) => [0, 244, 1, 1, 0, 0, 0, ...new Array(32).fill(3), 100, variant, ...(variant ? [keys.length, 0, 0, 0, ...keys.flat()] : [])];
/** A freeze plugin of `type` (1 FreezeDelegate, 5 PermanentFreezeDelegate). */
const freeze = (type: number, frozen: boolean) => [type, frozen ? 1 : 0];
const SYSTEM = new Array(32).fill(0), OTHER = new Array(32).fill(8);

/** A real collection's plugin of `type`, by its registry: its data offset, or -1. */
const pluginAt = (d: Uint8Array, header: number, type: number) => {
  if (header >= d.length || d[header] !== 3) return -1;
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const reg = Number(v.getBigUint64(header + 1, true));
  let p = reg + 5;
  for (let i = 0, n = v.getUint32(reg + 1, true); i < n; i++) {
    const t = d[p], auth = d[p + 1]; p += 2; if (auth === 3) p += 32;
    const off = Number(v.getBigUint64(p, true)); p += 8;
    if (t === type) return off;
  }
  return -1;
};
/** Where a real collection's plugin header starts, after its key, update authority, name, uri and counts. */
const collectionHeader = (c: Uint8Array) => { const v = new DataView(c.buffer, c.byteOffset, c.byteLength); let at = 33; at += 4 + v.getUint32(at, true); at += 4 + v.getUint32(at, true); return at + 8; };
/** A real collection with its permanent freeze set. */
const frozenCollection = (c: Uint8Array) => { const d = Uint8Array.from(c); d[pluginAt(d, collectionHeader(d), 5) + 1] = 1; return d; };

describe("Core collectibles", () => {
  it("passes a Core collection read-only (Core's TransferV1 takes it so): no deposit or withdrawal write-locks it", () => {
    const key = (i: number) => getAddressDecoder().decode(new Uint8Array(32).fill(i));
    const coll = key(9);
    const common = { config: key(2), root: key(3), page: key(4), position: key(5), asset: key(6), collection: coll, depositorUsdc: key(7), vault: key(8), authority: key(10) };
    const built = [
      getDepositInstruction({ depositor: createNoopSigner(key(1)), config: key(2), position: key(5), asset: key(6), collection: coll, allowed: key(11), authority: key(10), rentFund: key(12), acceptMin: 0n }),
      getWithdrawInstruction({ ...common, depositor: createNoopSigner(key(1)) }),
      getFinishWithdrawInstruction({ ...common, caller: createNoopSigner(key(13)), depositor: key(1), usdcMint: key(14) }),
    ];
    for (const ix of built) {
      expect(ix.accounts.find((a) => a.address === coll)?.role).toBe(AccountRole.READONLY);
      expect(ix.accounts.find((a) => a.address === key(6))?.role).toBe(AccountRole.WRITABLE);
    }
  });

  it("reads a Core collectible's freeze state as Metaplex does, on 130 mainnet collectibles", () => {
    for (const v of vectors) expect(coreFrozen(fromBase64(v.data), collectionOf(v.collection))).toBe(v.frozen);
  });

  it("lets an asset's own freeze replace its collection's, and reads Core rule sets, as Core does", () => {
    for (const v of vectors.filter((x) => !x.frozen && x.issuer === "collectorCrypt")) expect(coreFrozen(fromBase64(v.data), frozenCollection(collectionOf(v.collection)!))).toBe(false);
    for (const v of vectors.filter((x) => !x.frozen && x.issuer === "ripCars")) expect(coreFrozen(fromBase64(v.data), frozenCollection(collectionOf(v.collection)!))).toBe(true);
    expect(coreFrozen(asset([royalties(1, [OTHER])]))).toBe(true);
    expect(coreFrozen(asset([royalties(2, [SYSTEM])]))).toBe(true);
    expect(coreFrozen(asset([royalties(1, [OTHER, SYSTEM])]))).toBe(false);
    expect(coreFrozen(asset([royalties(2, [OTHER])]))).toBe(false);
    expect(coreFrozen(asset([royalties(0)]))).toBe(false);
  });

  it("lets an asset's Royalties plugin without a rule set replace its collection's deny list", () => {
    const denying = collection([royalties(2, [SYSTEM])]);
    const cases: Array<[Uint8Array, Uint8Array | null, boolean]> = [
      [asset([royalties(0)]), denying, false], // the asset's own Royalties, no rule set, so the collection's does not apply
      [asset([]), denying, true], // no Royalties of its own, so the collection's deny list applies
      [asset([freeze(1, false)]), denying, true], // a freeze plugin does not replace a Royalties one
      [asset([royalties(1, [OTHER, SYSTEM])]), collection([royalties(1, [OTHER])]), false],
      [asset([]), collection([freeze(5, true)]), true],
      [asset([freeze(5, false)]), collection([freeze(5, true)]), false],
    ];
    for (const [a, c, blocked] of cases) expect(coreFrozen(a, c)).toBe(blocked);
  });

  it("tells held, frozen and gone apart, as the program's collectible_of does", () => {
    for (const v of vectors) {
      expect(coreCollectibleState({ programAddress: MPL_CORE_PROGRAM_ADDRESS, data: inPool(v.data) }, collectionOf(v.collection), pool)).toBe(v.frozen ? "frozen" : "movable");
    }
    const v = vectors.find((x) => !x.frozen)!;
    expect(coreCollectibleState({ programAddress: MPL_CORE_PROGRAM_ADDRESS, data: fromBase64(v.data) }, collectionOf(v.collection), pool)).toBe("gone"); // someone else's
    expect(coreCollectibleState({ programAddress: MPL_CORE_PROGRAM_ADDRESS, data: Uint8Array.of(0) }, null, pool)).toBe("gone"); // burned
    expect(coreCollectibleState(null, null, pool)).toBe("gone");
    expect(coreCollectibleState({ programAddress: MPL_CORE_PROGRAM_ADDRESS, data: Uint8Array.of(7, 1, 2) }, null, pool)).toBe("unknown");
  });

  it("counts bytes the program cannot read as blocked, never throwing, as the client did", () => {
    // asset([freeze]): base fields to 43, the plugin header at 43, the plugin's data at 52, the registry at 54.
    const bad = asset([freeze(1, false)]);
    bad[54] = 9; // not a plugin registry's key
    const wrongPlugin = asset([freeze(1, false)]);
    wrongPlugin[52] = 7; // the freeze plugin's data is not a freeze plugin
    const noHeader = asset([freeze(1, false)]);
    noHeader[43] = 2; // not a plugin header's key
    for (const d of [bad, wrongPlugin, noHeader, Uint8Array.of(1, 2, 3), asset([]).subarray(0, 40)]) {
      expect(coreFrozen(d)).toBe(true);
    }
    expect(coreFrozen(asset([]), Uint8Array.of(5, 1, 2))).toBe(true); // a collection cut short
    // As state: unknown (the program waits for an upgrade), not frozen or gone.
    const mine = asset([freeze(1, false)]); mine.set(enc.encode(pool), 1);
    const unreadable = Uint8Array.from(mine); unreadable[54] = 9;
    expect(coreCollectibleState({ programAddress: MPL_CORE_PROGRAM_ADDRESS, data: mine }, null, pool)).toBe("movable");
    expect(coreCollectibleState({ programAddress: MPL_CORE_PROGRAM_ADDRESS, data: unreadable }, null, pool)).toBe("unknown");
  });

  it("agrees with the client on every mainnet collectible cut short, and on garbage", () => {
    const random = rng(0x9e3779b9).next;
    // Each answer as a character, 1 for blocked.
    let ours = "";
    const bit = (b: boolean) => (b ? "1" : "0");
    for (const v of vectors) {
      const full = fromBase64(v.data);
      const c = collectionOf(v.collection);
      for (let len = 0; len <= full.length; len += 1 + Math.floor(random() * 6)) ours += bit(coreFrozen(full.subarray(0, len), c));
      if (c) for (let len = 0; len < c.length; len += 7) ours += bit(coreFrozen(full, c.subarray(0, len)));
    }
    for (let i = 0; i < 2_000; i++) {
      const garbage = Uint8Array.from({ length: Math.floor(random() * 300) }, () => Math.floor(random() * 256));
      if (random() < 0.5 && garbage.length) garbage[0] = 1;
      ours += bit(coreFrozen(garbage));
    }
    expect(ours.length).toBeGreaterThan(5_000);
    expect(ours).toBe(g("Core collectibles cut short, then garbage: blocked (1) or not (0)"));
  });
});

describe("pNFTs", () => {
  it("tells one held from one gone by the pool's token account", () => {
    const mint = address("So11111111111111111111111111111111111111112");
    const held = (amount: bigint) => { const t = tokenAccount(mint, pool, { amount }); return { programAddress: t.owner, data: t.data }; };
    expect(pnftCollectibleState(held(1n), mint, pool)).toBe("movable");
    expect(pnftCollectibleState(held(0n), mint, pool)).toBe("gone");
    expect(pnftCollectibleState(null, mint, pool)).toBe("gone");
  });

  it("reads a pNFT's verified collection and rule set from real metadata", () => {
    for (const v of fixture("tm_metadata.json").vectors) {
      expect(verifiedCollectionOf(fromBase64(v.data))).toBe(v.collection);
      expect(ruleSetOf(fromBase64(v.data))).toBe(v.rule_set ?? null);
    }
  });

  it("lists the 11 Token Metadata accounts in the program's order", async () => {
    const tail = await pnftTransferAccounts(address("So11111111111111111111111111111111111111112"), pool, VGACHA_PROGRAM_ADDRESS, null);
    expect(tail).toHaveLength(11);
    expect(tail[0]!.address).toBe("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
    expect(tail[10]!.address).toBe("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s"); // no rule set: Token Metadata's id
  });
});
