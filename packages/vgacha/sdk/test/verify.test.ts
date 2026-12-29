// Verifying a pull offline. verifyPull says what it checked and fails what
// does not hold, verifyPullDraw replays the collectibles, and the VRF key in
// force for an older pull is read from the admin's history.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { address, getAddressEncoder, type ReadonlyUint8Array } from "@solana/kit";
import {
  fetchVrfKeyForPull, findConfigPda, getAdminChangedEventEncoder, getVrfKeyChangedEventEncoder, MAX_PAGES, planDraws, pullAlpha, seededBeta, VGACHA_PROGRAM_ADDRESS,
  verifyProof, verifyPull, verifyPullDraw, vrfKeyAt, WEIGHT_SCALE, type PullResult,
} from "../src/index.js";
import { fixture, hex, inProgram, programData, unhex } from "./helpers.js";
import { configBytes, fakeAccountsRpc, fenwick, freshAddress, pageBytes, pageTree, slotHashes, type Stored } from "./pool-fixture.js";

const PROGRAM = VGACHA_PROGRAM_ADDRESS;
const { seeds } = fixture("vrf.json");
const seed = seeds[0];
const request = address("4jMTWBPMwkhTo4WoV6b5H3SvQ6yuwV4GCEJrGTQnfxMA");
const player = address("7mKcm2haFz5AHYgMCdaLXPyaAChWwYojavTyZhAsjafK");
const asset = address("9GHH1xoJMwhh3KwV9Tk63FqXX6ZzbrtSidUD7eyY7aBp");

describe("verifying a pull", () => {
  const base = (): PullResult => ({
    request, id: 9n, player, count: 1, requested: 1, unitPrice: 5n, prices: [5n], charged: 5n, refund: 1n, alpha: unhex(seed.alpha), status: "drawn",
    proof: unhex(seed.proof), seedSlot: { slot: BigInt(seed.slot), hash: unhex(seed.slotHash) }, beacon: null, fallback: null, collectibles: [asset],
    paidIn: null, drawnIn: null, paidSlot: BigInt(seed.slot), drawnSlot: null,
  });

  it("checks a pull as a whole", () => {
    const pull: PullResult = { ...base(), prices: [], charged: null, refund: null, collectibles: [], paidSlot: null };
    const ok = verifyPull(pull, unhex(seed.publicKey));
    expect(ok.valid && ok.how === "proof" && hex(ok.seed!) === seed.seeded).toBe(true);
    expect(verifyPull(pull, unhex(seeds[1].publicKey)).valid).toBe(false);
    // A fallback draw with nothing to check it against: its seed, but not proven.
    const fb = verifyPull({ ...pull, proof: null, seedSlot: null, fallback: { slot: BigInt(seed.slot), hash: unhex(seed.slotHash) } }, new Uint8Array(32));
    expect(fb.how === "fallback" && hex(fb.seed!) === seed.fallback).toBe(true);
    expect(fb.valid).toBe(false);
    expect(fb.checks).toMatchObject({ fallbackSlot: "unchecked", fallbackHash: "unchecked" });
  });

  it("recomputes the input as the program fixes it at payment", () => {
    const parent = new Uint8Array(32).fill(5);
    const alpha = pullAlpha({ id: 9n, player, count: 2, slot: 1_000n, recentSlotHash: parent });
    // The program's hashv over its domain, its address, the id, the player, the count, the slot and the parent's hash.
    const enc = getAddressEncoder();
    const le = (n: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b; };
    const want = createHash("sha256").update("vgacha-v3").update(Uint8Array.from(enc.encode(PROGRAM))).update(le(9n)).update(Uint8Array.from(enc.encode(player))).update(Uint8Array.of(2)).update(le(1_000n)).update(parent).digest();
    expect(Buffer.from(alpha).equals(want)).toBe(true);
    // Checked against a pull: passes for its own input, fails for another's.
    const pull = { ...base(), requested: 2, alpha, proof: null, seedSlot: null };
    const hashes = slotHashes([1_001n, 999n], [new Uint8Array(32).fill(6), parent]).data; // slot 1,000 skipped, so its parent is 999
    expect(verifyPull(pull, new Uint8Array(32), { slotHashes: hashes, request: { id: 9n, player, requestedCount: 2, requestedSlot: 1_000n, requestedAt: 0n, fallbackSlot: 0n, alpha } }).checks.alpha).toBe("passed");
    expect(verifyPull({ ...pull, alpha: new Uint8Array(32) }, new Uint8Array(32), { slotHashes: hashes, request: { id: 9n, player, requestedCount: 2, requestedSlot: 1_000n, requestedAt: 0n, fallbackSlot: 0n, alpha: new Uint8Array(32) } }).checks.alpha).toBe("failed");
  });

  it("proves a proven draw, and fails it when its input is another pull's", () => {
    const ok = verifyPull(base(), unhex(seed.publicKey));
    expect(ok).toMatchObject({ valid: true, how: "proof", checks: { proof: "passed", alpha: "unchecked" } });
    // The request account names another input (a genuine proof of another pull, passed off as this one's).
    const other = verifyPull(base(), unhex(seed.publicKey), { request: { id: 9n, player, requestedCount: 1, requestedSlot: BigInt(seed.slot), requestedAt: 0n, fallbackSlot: 0n, alpha: new Uint8Array(32).fill(1) } });
    expect(other).toMatchObject({ valid: false, checks: { proof: "passed", alpha: "failed" } });
    // Its seed's slot is not the payment's.
    const late = verifyPull(base(), unhex(seed.publicKey), { request: { id: 9n, player, requestedCount: 1, requestedSlot: BigInt(seed.slot) + 1n, requestedAt: 0n, fallbackSlot: 0n, alpha: unhex(seed.alpha) } });
    expect(late).toMatchObject({ valid: false, checks: { seedSlot: "failed" } });
  });

  it("proves a fallback draw only against the request's fallback slot and the sysvar's hash, and fails one that does not hold", () => {
    const hash = new Uint8Array(32).fill(8);
    const fb = { ...base(), proof: null, seedSlot: null, fallback: { slot: 500n, hash } };
    const req = { id: 9n, player, requestedCount: 1, requestedSlot: 400n, requestedAt: 0n, fallbackSlot: 480n, alpha: unhex(seed.alpha) };
    expect(verifyPull(fb, new Uint8Array(32))).toMatchObject({ valid: false, how: "fallback" }); // nothing to check it against
    expect(verifyPull(fb, new Uint8Array(32), { request: req, slotHashes: slotHashes([501n, 500n], [new Uint8Array(32), hash]).data })).toMatchObject({ valid: true, checks: { fallbackSlot: "passed", fallbackHash: "passed" } });
    // Before its fallback slot, so the program would have refused it.
    expect(verifyPull(fb, new Uint8Array(32), { request: { ...req, fallbackSlot: 501n }, slotHashes: slotHashes([500n], [hash]).data })).toMatchObject({ valid: false, checks: { fallbackSlot: "failed" } });
    // A hash that is not the slot's.
    expect(verifyPull(fb, new Uint8Array(32), { request: req, slotHashes: slotHashes([500n], [new Uint8Array(32).fill(9)]).data })).toMatchObject({ valid: false, checks: { fallbackHash: "failed" } });
  });

  it("replays the collectibles from the seed on the pool's state before the draw", async () => {
    const page = await freshAddress();
    const occupants = await Promise.all(Array.from({ length: 3 }, freshAddress));
    const weights = [100n, 200n, 400n].map((usd) => WEIGHT_SCALE / (usd * 1_000_000n));
    const total = weights.reduce((a, b) => a + b, 0n);
    const pageData = pageBytes(0, occupants, { tree: pageTree(weights, 8) });
    const replay = { rootTree: fenwick([total], MAX_PAGES), totalWeight: total, pageAddresses: [page], pageSlots: 8, loadPage: async () => pageData };
    // What the seed draws there, by the program's replay.
    const beta = verifyProof(unhex(seed.publicKey), unhex(seed.alpha), unhex(seed.proof))!;
    const plan = await planDraws({ ...replay, seed: seededBeta(beta, BigInt(seed.slot), unhex(seed.slotHash)), count: 1 });
    const drawnOne = plan.draws[0]!.asset;
    const honest = await verifyPullDraw({ ...base(), collectibles: [drawnOne] }, unhex(seed.publicKey), { replay });
    expect(honest).toMatchObject({ valid: true, checks: { collectibles: "passed" } });
    const swapped = await verifyPullDraw({ ...base(), collectibles: [occupants.find((o) => o !== drawnOne)!] }, unhex(seed.publicKey), { replay });
    expect(swapped).toMatchObject({ valid: false, checks: { collectibles: "failed" } });
  });
});

describe("the VRF key in force for a pull", () => {
  const key = (n: number) => new Uint8Array(32).fill(n);
  it("is the key before the first change after the pull was paid, else the current one", () => {
    const changes = [{ slot: 200n, previous: key(1), key: key(2) }, { slot: 300n, previous: key(2), key: key(3) }];
    expect(vrfKeyAt(100n, key(3), changes)).toEqual(key(1));
    expect(vrfKeyAt(250n, key(3), changes)).toEqual(key(2));
    expect(vrfKeyAt(400n, key(3), changes)).toEqual(key(3));
  });

  it("reads the changes from the admin's history, the previous admin's too", async () => {
    const admin = await freshAddress();
    const before = await freshAddress();
    const [config] = await findConfigPda();
    const accounts = new Map<string, Stored>([[config, { owner: PROGRAM, data: configBytes({ admin, vrfPublicKey: key(3) }) }]]);
    const logs = (events: ReadonlyUint8Array[]) => inProgram(PROGRAM, events.map(programData));
    const adminChanged = getAdminChangedEventEncoder().encode({ previous: before, admin });
    const history: Record<string, { signature: string; slot: bigint; logs: string[] }[]> = {
      [admin]: [{ signature: "a2", slot: 350n, logs: logs([getVrfKeyChangedEventEncoder().encode({ previous: key(2), key: key(3) })]) }, { signature: "a1", slot: 250n, logs: logs([adminChanged]) }],
      [before]: [{ signature: "b1", slot: 200n, logs: logs([getVrfKeyChangedEventEncoder().encode({ previous: key(1), key: key(2) })]) }, { signature: "b0", slot: 50n, logs: [] }],
    };
    const bySignature = new Map(Object.values(history).flat().map((t) => [t.signature, t]));
    const rpc = {
      ...(fakeAccountsRpc(accounts) as object),
      getSignaturesForAddress: (a: string) => ({ send: async () => (history[a] ?? []).map((t) => ({ signature: t.signature, slot: t.slot, err: null })) }),
      getTransaction: (s: string) => ({ send: async () => { const t = bySignature.get(s)!; return { slot: t.slot, meta: { err: null, logMessages: t.logs } }; } }),
    } as never;
    expect((await fetchVrfKeyForPull(rpc, 100n)).key).toEqual(key(1));
    expect((await fetchVrfKeyForPull(rpc, 300n)).key).toEqual(key(2));
    expect((await fetchVrfKeyForPull(rpc, { paidSlot: 400n, seedSlot: null })).key).toEqual(key(3));
  });
});
