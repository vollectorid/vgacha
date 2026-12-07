// The draw replayed as the program runs it, with the collectibles a seed picks, their prices, and the fallback's seed.
import { describe, expect, it } from "vitest";
import { address } from "@solana/kit";
import { cloneDrawState, drawState, fallbackSeedFrom, isVGachaError, MAX_PAGES, planDraws, pullPrice } from "../src/index.js";
import { fixture, hex, unhex } from "./helpers.js";
import { fenwick, pageBytes, pageTree, slotHashes } from "./pool-fixture.js";

const { plans, fallbacks } = fixture("draws.json");
type RecordedPage = { address: string; index: number; weights: string[]; occupants: string[] };
type RecordedPlan = { seed: string; count: number; pageSlots: number; totalWeight: string; pages: RecordedPage[] };

/** A recorded plan's pool, with its pages' bytes by address, each page's weight, the root's tree over them, and the arguments a plan reads them by. */
function poolOf(p: RecordedPlan) {
  const pages = new Map<string, Uint8Array>();
  for (const pg of p.pages) {
    const weights = pg.weights.map(BigInt);
    pages.set(pg.address, pageBytes(pg.index, pg.occupants.map((o) => address(o)), { nextUnused: weights.length, tree: pageTree(weights, p.pageSlots) }));
  }
  const pageWeights = p.pages.map((pg) => pg.weights.reduce((a, b) => a + BigInt(b), 0n));
  return {
    pages, pageWeights, rootTree: fenwick(pageWeights, MAX_PAGES),
    args: { seed: unhex(p.seed), count: p.count, pageAddresses: p.pages.map((pg) => address(pg.address)), pageSlots: p.pageSlots, loadPage: async (a: string) => pages.get(a)! },
  };
}

describe("the draw, replayed as the program runs it", () => {
  it("draws the same collectibles from the same pages as the program's replay", async () => {
    for (const p of plans) {
      const { rootTree, args } = poolOf(p);
      const plan = await planDraws({ ...args, rootTree, totalWeight: BigInt(p.totalWeight) });
      // (Planned without the pricing, so no price per collectible, nothing charged.)
      expect(plan.draws.map(({ price, ...d }) => ({ ...d, weight: String(d.weight) }))).toEqual(p.draws);
      expect(plan.draws.every((d) => d.price === null) && plan.charged === 0n).toBe(true);
      expect(plan.pages).toEqual(p.pagesToPass);
    }
  });

  it("decodes of a page only its tree and the occupants it draws, shared by a state's copies", async () => {
    const p = plans.find((x: { count: number }) => x.count > 1) ?? plans[0];
    const { pages, rootTree, args: recorded } = poolOf(p);
    const state = drawState(rootTree, BigInt(p.totalWeight));
    let reads = 0;
    const args = { ...recorded, loadPage: async (a: string) => { reads++; return pages.get(a)!; } };
    // Planned on a copy first (a pull that may be left out of the transaction), then on the state itself.
    const trial = await planDraws({ ...args, state: cloneDrawState(state) });
    expect(state.pages.size).toBe(0);
    const plan = await planDraws({ ...args, state });
    expect(plan.draws.map(({ price, ...d }) => ({ ...d, weight: String(d.weight) }))).toEqual(p.draws);
    expect(plan.draws).toEqual(trial.draws);
    // One read a page, and of its 4,096 occupants only the ones drawn are named.
    expect(reads).toBe(2 * state.pages.size);
    const named = [...state.pages.values()].reduce((n, pg) => n + Object.keys(pg.occupant).length, 0);
    expect(named).toBe(plan.draws.length);
    for (const d of plan.draws) expect(state.pages.get(d.pageIndex)!.occupant[d.slot]).toBe(d.asset);
    // A copy of the state shares the page's bytes and what was named, and plans the next pull on its own trees.
    const copy = cloneDrawState(state);
    for (const [i, pg] of state.pages) { expect(copy.pages.get(i)!.data).toBe(pg.data); expect(copy.pages.get(i)!.tree).not.toBe(pg.tree); }
    // An account cut short is no page.
    const cut = planDraws({ ...args, rootTree, totalWeight: BigInt(p.totalWeight), loadPage: async (a: string) => pages.get(a)!.subarray(0, 40_000) });
    await expect(cut).rejects.toSatisfy((e) => isVGachaError(e, "NOT_A_POOL_ACCOUNT"));
  });

  it("prices each collectible at its own draw and stops where the program stops", async () => {
    for (const p of plans) {
      const { rootTree, args } = poolOf(p);
      const collectibles = p.pages.reduce((n: number, pg: RecordedPage) => n + pg.weights.length, 0);
      const base = { ...args, rootTree, totalWeight: BigInt(p.totalWeight) };
      const pricing = { activeCount: collectibles, premiumBps: 800, protocolFeeBps: 200 };
      const all = await planDraws({ ...base, pricing: { ...pricing, maxUnitPrice: 10n ** 30n } });
      // Each price: the pool as it stands at that draw (the collectibles before it gone).
      let n = collectibles, w = BigInt(p.totalWeight), sum = 0n;
      for (const d of all.draws) {
        const want = pullPrice({ activeCount: n, totalWeight: w, premiumBps: 800, protocolFeeBps: 200 })!;
        expect(d.price).toBe(want);
        sum += want; n -= 1; w -= d.weight;
      }
      expect(all.draws.length).toBe(p.count);
      expect(all.charged).toBe(sum);
      // A maximum at the first collectible's price: drawn up to the first collectible that costs more, never past it.
      const first = all.draws[0]!.price!;
      const capped = await planDraws({ ...base, pricing: { ...pricing, maxUnitPrice: first } });
      const stop = all.draws.findIndex((d) => d.price! > first);
      expect(capped.draws.length).toBe(stop === -1 ? p.count : stop);
      expect(capped.draws.map((d) => d.asset)).toEqual(all.draws.slice(0, capped.draws.length).map((d) => d.asset));
      expect((await planDraws({ ...base, pricing: { ...pricing, maxUnitPrice: first - 1n } })).draws.length).toBe(0);
    }
  });

  it("refuses to plan on reads that show the pool at two moments", async () => {
    const { pageWeights: weights, args } = poolOf(plans[0]);
    const total = weights.reduce((a, b) => a + b, 0n);
    const moved = (e: unknown) => isVGachaError(e, "POOL_MOVED");
    // A total read after a collectible came in, the tree before it.
    await expect(planDraws({ ...args, rootTree: fenwick(weights, MAX_PAGES), totalWeight: total + 1n })).rejects.toSatisfy(moved);
    // A root read after a collectible came in to the first page, the page before it.
    const later = [weights[0]! + 7n, ...weights.slice(1)];
    await expect(planDraws({ ...args, rootTree: fenwick(later, MAX_PAGES), totalWeight: total + 7n, count: 64 })).rejects.toSatisfy(moved);
    // A root with a page more than the addresses it was read with (weighing
    // all but a millionth of the pool, so the draw lands on it).
    const extra = total * 1_000_000n;
    await expect(planDraws({ ...args, rootTree: fenwick([...weights, extra], MAX_PAGES), totalWeight: total + extra, count: 1 })).rejects.toSatisfy(moved);
  });
});

describe("the fallback's seed", () => {
  it("picks the fallback's slot hash as the program does", () => {
    for (const f of fallbacks) {
      const got = fallbackSeedFrom(unhex(f.sysvar), BigInt(f.first), BigInt(f.now));
      expect(got && { slot: String(got.slot), hash: hex(got.hash) }).toEqual(f.seed);
    }
    expect(fallbackSeedFrom(unhex(fallbacks[0].sysvar), 100n, 100n)).toBeNull(); // not yet past its first slot
  });

  it("lays the fallback's windows by the length the pull saw when paid, as the program does", () => {
    // Six entries now (110 down to 105), a pull paid when the sysvar held three.
    const d = slotHashes([110n, 109n, 108n, 107n, 106n, 105n]).data;
    expect(fallbackSeedFrom(d, 100n, 110n)?.slot).toBe(106n);
    // min(entries now, max(window, 1)): the program's own rule.
    expect(fallbackSeedFrom(d, 100n, 110n, 3n)?.slot).toBe(109n);
    expect(fallbackSeedFrom(d, 100n, 110n, 100n)?.slot).toBe(106n);
    expect(fallbackSeedFrom(d, 100n, 110n, 0n)?.slot).toBe(109n);
  });
});
