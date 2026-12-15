// What the SDK added to replace the JavaScript client: decoding the
// program's accounts (an older, shorter layout padded as the program reads
// it, and only an account of the program and of its kind), scans through an
// injectable reader, the root read from a slice, the
// pricing, tier, queue and draw math, the program's errors from any failure,
// instruction and event decoding, the keeper's rent figures, and reads that
// never go back in time. Each is checked against what the client returned
// where the client had it, for the same inputs (recorded before it was
// removed: fixtures/parity/reads.json, see golden.ts). Last, what a failed
// RPC call is (classifyRpcError), by its HTTP status and its JSON-RPC code:
// with the error's words, without them, and as a production build of Kit
// throws it (its message stripped).
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AccountRole, address, createNoopSigner, getSolanaErrorFromJsonRpcError, isSolanaError, SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, SolanaError, type Address, type RpcTransport,
} from "@solana/kit";
import {
  ACCOUNT_OFFSETS, aheadDraws, breakEven, classifyRpcError, CONFIG_DISCRIMINATOR, cloneDrawState, contendedAccountsOf, createMonotonicTransport, decodePoolAccount, decodePoolConfig,
  decodePoolInstruction, decodeRootData, discriminatorOf, drawRiseBps, drawState, drawStateAgrees, eventsFromLogs, expectedPullTotal, fallbackBeta,
  fallbackSeedFrom, feeOf, fetchDeploySlot, fetchPageAddresses, fetchPageHeads, fetchPoolAccounts, fetchProgramAccounts, fetchPullRequestById, fetchRentFund,
  findProgramDataAddress, findShortAccounts, frozenUntilAt, VGACHA_PROGRAM_ADDRESS, getConfigSize, getPositionSize, getRefundPullInstructionAsync,
  getSetParamsInstruction, isInDraw, isUnderRestLine, isUnreachable, keeperFloor, lastPageFull, listingOdds, maxUnitPriceFor, mayOpenRepriceWindow, NEVER_ADMIT, oddsOf,
  oldestSlotHash, outgrewItsLimits, paramsOf, planDraws, poolInstructionName, programErrorFrom, programErrorFromLogs, programErrorInfo, pullBlockedBy,
  pullMarginBps, pullPrice, quoteOf, raiseSlotFloor, refillFloor, rentExemptMinimum, rentFrom, rentSurplusCap, repriceHold, repricesFirst, restLine, seededBeta,
  setParamsArgs, slotHashIn, tierBase, tierBounds, tierKey, useProgramAccountsReader, valueBounds, vrfKeyAlpha, weightOf, withDataHeadroom, withHeadroom,
  withoutRepeatedAtaCreates, findConfigPda, ROOT_PAGES_AT, VGachaError, type RpcFailure,
  ACC_SCALE, PREMIUM_WEIGHT_CAP_VALUE, premiumWeightOf, drawnEarnings, expectedPremiumBps, isqrt, positionEarnings, underPriceOdds,
  decodePullRequestData, fetchMaybePullRequestAnyLayout, findRentFundPda, getConfigDecoder, getConfigEncoder, getPageSize, getPullRequestSize, KEEPER_CUSHION,
} from "../src/index.js";
import { prove, vrfPublicKey } from "../src/prover.js";
import { verifyProof } from "../src/vrf.js";
import { goldens } from "./golden.js";
import { failure, hex, plain, rng } from "./helpers.js";
import {
  configBytes, enc, fakeAccountsRpc, fenwick, fixedAddress, NO_KEY, OTHER_PROGRAM, pageBytes, pageTree, positionBytes, pullBytes, rentOf, rentSysvar, rootBytes, slotHashes,
  type Stored,
} from "./pool-fixture.js";

/** What the client returned for the same inputs. */
const g = goldens(new URL("./fixtures/parity/reads.json", import.meta.url));

const PROGRAM = VGACHA_PROGRAM_ADDRESS;
const USD = 1_000_000n;
/** An address named for what it is in a test, the same on every run (the recorded outputs name some). */
const addr = (label: string) => fixedAddress(`reads: ${label}`);

// ------------------------------------------------------------------ accounts

describe("decoding the program's accounts", () => {
  it("decodes as the client did, a shorter (older) layout padded with zeros, and refuses another kind", () => {
    // The recorded reads predate the premium split: Config and Position gained its fields at their ends (24 bytes
    // each, zero here), and a PullRequest keeps each draw's premium accumulator in place of the pull's single one.
    const premiumConfig = { accPerPremiumWeight: "0", totalPremiumWeight: "0" };
    const premiumPosition = { entryPremiumAcc: "0", premiumCarry: "0" };
    const config = configBytes({ activeCount: 7, totalWeight: 123n, minEntryValue: 5n * USD, frozenUntil: 9n, settingsVersion: 4 });
    expect(plain(decodePoolAccount("Config", config))).toEqual({ ...g("Config"), ...premiumConfig });
    const position = positionBytes({ depositor: NO_KEY, asset: NO_KEY, value: 7n * USD, waitingSince: 12n, acceptMin: 3n });
    expect(plain(decodePoolAccount("Position", position))).toEqual({ ...g("Position"), ...premiumPosition });
    // Paid before an upgrade appended its last fields, which read as zero.
    const short = position.subarray(0, position.length - 16 - 24);
    expect(decodePoolAccount("Position", short).acceptMin).toBe(0n);
    expect(plain(decodePoolAccount("Position", short))).toEqual({ ...g("Position, an older layout"), ...premiumPosition });
    const pull = pullBytes(NO_KEY, [NO_KEY], { id: 5n, fallbackWindow: 512n });
    const { accAtDraw: _single, ...olderPull } = g("PullRequest, an older layout");
    expect(plain(decodePoolAccount("PullRequest", pull.subarray(0, pull.length - 72)))).toEqual({ ...olderPull, drawPremiumAcc: Array(10).fill("0") });
    expect(() => decodePoolAccount("Position", config)).toThrow(VGachaError);
    expect(hex(Uint8Array.from(discriminatorOf("Config")))).toBe(g("Config's discriminator"));
    expect(Uint8Array.from(discriminatorOf("Config"))).toEqual(Uint8Array.from(CONFIG_DISCRIMINATOR));
    expect(ACCOUNT_OFFSETS).toMatchObject(g("offsets"));
    expect(getConfigSize()).toBe(g("Config's size") + 24);
    expect(getPositionSize()).toBe(g("Position's size") + 24);
  });

  it("reads the root from a slice that covers its pages, as the client did", async () => {
    const pages = await Promise.all([addr("root page 0"), addr("root page 1"), addr("root page 2")]);
    const tree = Array.from({ length: 4097 }, (_, i) => BigInt(i % 7));
    const full = rootBytes(pages, tree);
    expect(ROOT_PAGES_AT).toBe(g("where the root's pages start"));
    const slice = full.subarray(0, ROOT_PAGES_AT + 32 * 3);
    for (const [i, d] of [full, slice].entries()) expect(plain(decodeRootData(d))).toEqual(g(`root, ${i ? "a slice" : "whole"}`));
    expect(() => decodeRootData(full.subarray(0, ROOT_PAGES_AT + 32 * 2))).toThrow(/stop before its last page/);
    expect(() => decodeRootData(configBytes({}))).toThrow(VGachaError);
    const tree0 = Array(4097).fill(0n);
    tree0[1] = 5n; tree0[2] = 9n;
    expect(drawStateAgrees(tree0, 9n)).toBe(g("draw state agrees"));
  });

  it("reads a Config an upgrade left short (before the parked count, 461 bytes) with the new fields zero", () => {
    // As an upgraded program finds it until grow_account runs, and reads it once grown.
    const zero = getConfigDecoder().decode(new Uint8Array([...CONFIG_DISCRIMINATOR, ...new Uint8Array(getConfigSize() - 8)]));
    const full = new Uint8Array(getConfigEncoder().encode({ ...zero, activeCount: 7, parkedCount: 3, parkedSince: 99n }));
    const old = decodePoolConfig(full.subarray(0, 461));
    expect(old.activeCount).toBe(7);
    expect(old.parkedCount).toBe(0);
    expect(old.parkedSince).toBe(0n);
    expect(decodePoolConfig(full).parkedCount).toBe(3);
  });

  it("still checks a Config that short is the pool's", () => {
    expect(() => decodePoolConfig(new Uint8Array(461))).toThrow(VGachaError);
  });

  it("pads a PullRequest made before its trailing reserve with zeros, as the program reads it", async () => {
    const player = await addr("pull's player");
    const full = pullBytes(player, [], {
      id: 7n, count: 1, unitPrice: 5n, price: 5n, fee: 1n, alpha: new Uint8Array(32).fill(3), requestedAt: 11n, drawnAt: 12n, bump: 254, nonce: 2n, requestedSlot: 90n,
      maxUnitPrice: 9n, refund: 4n, requestedCount: 1,
    });
    expect(full.length).toBe(getPullRequestSize());
    const short = full.slice(0, full.length - 64);
    const a = decodePullRequestData(short);
    expect(a).toEqual(decodePullRequestData(full));
    expect(a.refund).toBe(4n);
    expect(a.player).toBe(player);
  });

  it("refuses an account that is not a pull request of the program", async () => {
    const request = await addr("request");
    const good = pullBytes(await addr("player"), [await addr("asset")]);
    const owned = (owner: Address, data: Uint8Array) => fakeAccountsRpc(new Map([[request, { owner, data }]]));
    expect((await fetchMaybePullRequestAnyLayout(owned(PROGRAM, good), request)).exists).toBe(true);
    expect((await failure(fetchMaybePullRequestAnyLayout(owned(OTHER_PROGRAM, good), request))).code).toBe("NOT_A_POOL_ACCOUNT");
    const otherKind = Uint8Array.from(good);
    otherKind[0] = (otherKind[0]! + 1) % 256;
    expect((await failure(fetchMaybePullRequestAnyLayout(owned(PROGRAM, otherKind), request))).code).toBe("NOT_A_POOL_ACCOUNT");
  });
});

describe("scanning the program's accounts", () => {
  async function pool() {
    const m = new Map<string, Stored>();
    const owner = await addr("depositor");
    let made = 0;
    const make = async (f: Record<string, unknown>) => { made++; m.set(await addr(`position ${made}`), { owner: PROGRAM, data: positionBytes({ depositor: owner, asset: await addr(`asset ${made}`), ...f }) }); };
    await make({ status: 0 }); await make({ status: 3 }); await make({ status: 0, depositor: NO_KEY });
    m.set(await addr("pull 41"), { owner: PROGRAM, data: pullBytes(owner, [], { id: 41n }) });
    m.set(await addr("pull 42"), { owner: PROGRAM, data: pullBytes(owner, [], { id: 42n }).subarray(0, 300) });
    return { m, owner };
  }

  it("reads one kind with filters, with the read's slot, decoded as the client decoded it", async () => {
    const { m, owner } = await pool();
    const ours = await fetchPoolAccounts(fakeAccountsRpc(m), "Position", [{ offset: ACCOUNT_OFFSETS.positionDepositor, bytes: new Uint8Array(enc.encode(owner)) }]);
    expect(ours.slot).toBe(7n);
    expect(ours.accounts.map((x) => x.address).sort()).toEqual(g("positions of a depositor"));
    expect(ours.accounts).toHaveLength(2);
    const found = await fetchPullRequestById(fakeAccountsRpc(m), 42n);
    expect(found?.data.id).toBe(42n);
    expect(await fetchPullRequestById(fakeAccountsRpc(m), 43n)).toBeNull();
  });

  it("tries the reader set with useProgramAccountsReader first, and reads the usual way when it answers null", async () => {
    const { m } = await pool();
    const seen: unknown[] = [];
    try {
      useProgramAccountsReader(async (args) => {
        seen.push(args.filters);
        return { accounts: [{ address: NO_KEY, data: positionBytes({ depositor: NO_KEY, asset: NO_KEY }) }], slot: 99n };
      });
      const paged = await fetchPoolAccounts(fakeAccountsRpc(m), "Position");
      expect(paged.slot).toBe(99n);
      expect(paged.accounts.map((a) => a.address)).toEqual([NO_KEY]);
      // The kind's discriminator first among the filters, at offset 0.
      expect((seen[0] as { offset: number }[])[0]!.offset).toBe(0);
      useProgramAccountsReader(async () => null);
      expect((await fetchPoolAccounts(fakeAccountsRpc(m), "Position")).accounts).toHaveLength(3);
    } finally {
      useProgramAccountsReader(null);
    }
    expect((await fetchProgramAccounts(fakeAccountsRpc(m), [{ offset: 0, bytes: Uint8Array.from(discriminatorOf("PullRequest")) }])).accounts).toHaveLength(2);
  });

  it("finds the accounts an upgrade left short, and the program's last deploy slot", async () => {
    const { m } = await pool();
    const short = await findShortAccounts(fakeAccountsRpc(m));
    expect(short.map((s) => [s.kind, s.space])).toEqual([["PullRequest", 300]]);
    const programData = await findProgramDataAddress();
    expect(programData).toBe(g("program data"));
    const pd = new Uint8Array(45);
    new DataView(pd.buffer).setUint32(0, 3, true);
    new DataView(pd.buffer).setBigUint64(4, 777n, true);
    m.set(programData, { owner: address("BPFLoaderUpgradeab1e11111111111111111111111"), data: pd });
    expect(await fetchDeploySlot(fakeAccountsRpc(m))).toBe(777n);
  });

  it("reads page addresses and heads, and whether the last page is full, as the client did", async () => {
    const m = new Map<string, Stored>();
    const root = await addr("root");
    const pages = [await addr("page 0"), await addr("page 1")];
    m.set(root, { owner: PROGRAM, data: rootBytes(pages) });
    m.set(pages[0]!, { owner: PROGRAM, data: pageBytes(0, [NO_KEY, NO_KEY], { freeLen: 1 }) });
    m.set(pages[1]!, { owner: PROGRAM, data: pageBytes(1, [NO_KEY, NO_KEY, NO_KEY]) });
    const rpc = fakeAccountsRpc(m);
    const heads = await fetchPageHeads(rpc, root);
    expect(heads.map((h) => [h.address, h.index, h.nextUnused, h.freeLen])).toEqual(g("page heads"));
    expect([...(await fetchPageAddresses(rpc, root, [1]))]).toEqual(g("page addresses"));
    for (const pageSlots of [3, 4]) expect(await lastPageFull(rpc, { root, pageSlots })).toBe(g(`last page full, ${pageSlots} slots`));
  });
});

// ------------------------------------------------------------------ the pool's numbers

describe("the pool's numbers, as the client computed them", () => {
  /** A config the pool could be in: counts, weights and settings from `r`. */
  function configFrom(r: ReturnType<typeof rng>) {
    const activeCount = r.int(0, 400);
    const values = Array.from({ length: Math.min(activeCount, 40) }, () => r.big(USD, 5_000n * USD));
    const totalWeight = activeCount === 0 ? 0n : values.reduce((s, v) => s + weightOf(v), 0n) * BigInt(Math.max(1, Math.floor(activeCount / Math.max(1, values.length))));
    return decodePoolConfig(configBytes({
      activeCount, totalWeight, premiumBps: r.int(0, 2_000), protocolFeeBps: r.int(0, 1_000), pendingCollectibles: r.int(0, 30),
      minValue: r.big(0n, 5n * USD), maxValue: 100_000n * USD, minEntryValue: r.big(0n, 50n * USD), leavingCount: r.int(0, 2), pendingRequests: r.int(0, 2),
      leavingSince: r.big(0n, 1_000n), parkedCount: r.int(0, 2), parkedSince: r.big(0n, 1_000n), repriceSince: r.int(0, 2) ? r.big(1n, 1_000n) : 0n,
      repriceEnded: r.big(0n, 1_000n), frozenUntil: r.big(0n, 2_000n), accPerPosition: r.big(0n, 10n ** 20n),
    }));
  }

  it("prices, quotes, margins and totals pulls the same, over random pools", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed);
      const c = configFrom(r);
      const count = r.int(1, 10);
      const unit = pullPrice(c);
      const cheapest = r.int(0, 2) === 0 ? undefined : r.int(0, 1) ? r.big(USD, 20n * USD) : [{ value: r.big(USD, 5n * USD), count: r.int(1, 5) }, { value: r.big(5n * USD, 20n * USD), count: r.int(1, 5) }];
      const moments = r.int(0, 1) ? { m1: r.next() * 5 + 0.1, m2: r.next() * 2 + 0.01, m3: r.next() + 0.001 } : null;
      const pace = r.next() * 40;
      const ahead = aheadDraws(pace);
      const margin = pullMarginBps(c, count, cheapest, moments, ahead);
      const shown = r.big(USD, 500n * USD);
      const value = r.big(0n, 10_000n * USD), base = r.big(0n, 100n * USD);
      // The price; its fee, quote, tier base and break-even; the draws ahead, the margin, the draw's rise; the maximum and expected total
      // for the price shown; a value's tier and the tier's bounds; the resting line, whether the value rests under it; the earnings.
      const ours = [
        unit, ...(unit == null ? [] : [feeOf(unit, c), quoteOf(unit), tierBase(unit), breakEven(unit, c.premiumBps)]),
        ahead, margin, drawRiseBps(c, count, cheapest), maxUnitPriceFor(shown, margin), expectedPullTotal(c, count, shown, moments),
        tierKey(value, base), tierBounds(base), restLine(c), isUnderRestLine(value, c),
        // The equal share of the expected price (the recorded reading); no premium here, so the same number.
        positionEarnings({ accPerPosition: c.accPerPosition, accPerPremiumWeight: 0n }, { entryAcc: c.accPerPosition / 3n, entryPremiumAcc: 0n, premiumCarry: 0n, weight: 1n }),
      ];
      expect(ours).toEqual(g(`prices, seed ${seed}`));
    }
    expect([0, 1, 7.5, 40, 1_000].map(aheadDraws)).toEqual(g("draws ahead"));
    expect(oddsOf(3n, 7n)).toBe(g("odds"));
  });

  it("tells what listing a collectible would mean: its weight, its chance on a draw, its wait, what it is paid", () => {
    const pool = (n: bigint, value: bigint) => ({ totalWeight: n * weightOf(value), totalPremiumWeight: n * premiumWeightOf(weightOf(value)), activeCount: Number(n), premiumBps: 800 });
    // Alone in an empty pool: the first draw takes it, and it is paid its value plus the whole premium.
    const alone = listingOdds(100n * 1_000_000n, pool(0n, 1n));
    expect(alone).toEqual({ weight: weightOf(100_000_000n), chance: 1, expectedDraws: 1, premiumWeight: 10_000n, expectedPremiumBps: 800,
      underPrice: underPriceOdds(800), underHalfPrice: underPriceOdds(800, 0.5) });
    // With its risk: paid less than its value 60% of the time at +8%, less than half of it 37%.
    expect(alone.underPrice).toBeCloseTo(1 - Math.exp(-1 / 1.08), 12);
    expect(alone.underHalfPrice).toBeCloseTo(1 - Math.exp(-0.5 / 1.08), 12);
    // Beside 99 collectibles of the same price: one in a hundred, a hundred draws on average, the average premium.
    const v = 250n * 1_000_000n;
    const same = listingOdds(v, pool(99n, v));
    expect(same.chance).toBeCloseTo(0.01, 9);
    expect(same.expectedDraws).toBeCloseTo(100, 6);
    expect(same.expectedPremiumBps).toBe(800);
    // Ten times the price beside the same pool: a tenth of the weight, so about ten times the wait, and
    // about the square root of ten times the premium weight, so more of the premium.
    const pricier = listingOdds(10n * v, pool(99n, v));
    expect(pricier.weight).toBe(weightOf(10n * v));
    expect(pricier.expectedDraws / same.expectedDraws).toBeCloseTo((990 + 1) / (99 + 1), 4);
    expect(pricier.premiumWeight).toBe(isqrt(10n * v));
    expect(pricier.expectedPremiumBps).toBe(Number((800n * isqrt(10n * v) * 100n) / (99n * isqrt(v) + isqrt(10n * v))));
    expect(pricier.expectedPremiumBps).toBeGreaterThan(same.expectedPremiumBps);
    // A larger average, a smaller risk of being paid under its value.
    expect(pricier.underPrice).toBeLessThan(same.underPrice);
    expect(underPriceOdds(0)).toBeCloseTo(1 - Math.exp(-1), 12);
    expect(() => underPriceOdds(800, -1)).toThrow(RangeError);
    expect(() => listingOdds(0n, pool(0n, 1n))).toThrow(RangeError);
  });

  it("shares the premium by the square root of the value, capped, exactly as the program does", () => {
    // The integer square root, at the edges and against Math.sqrt where it is exact.
    for (const n of [0n, 1n, 2n, 3n, 4n, 15n, 16n, 17n, 999_999n, 1_000_000n, PREMIUM_WEIGHT_CAP_VALUE, (1n << 64n) - 1n]) {
      const x = isqrt(n);
      expect(x * x <= n && (x + 1n) * (x + 1n) > n).toBe(true);
    }
    const r = rng(50);
    for (let k = 0; k < 2_000; k++) { const n = BigInt(Math.floor(r.next() * 2 ** 50)); expect(isqrt(n)).toBe(BigInt(Math.floor(Math.sqrt(Number(n))))); }
    // A premium weight: 1,000 at the 1 USDC floor, the root of the value, 316,227 at the cap and above.
    expect(premiumWeightOf(weightOf(1_000_000n))).toBe(1_000n);
    expect(premiumWeightOf(weightOf(100_000_000n))).toBe(10_000n);
    expect(premiumWeightOf(weightOf(PREMIUM_WEIGHT_CAP_VALUE))).toBe(316_227n);
    expect(premiumWeightOf(weightOf(10n * PREMIUM_WEIGHT_CAP_VALUE))).toBe(316_227n);
    // A dearer collectible weighs more, though never more per dollar of its value than a cheaper one.
    let last = 0n;
    for (const usd of [1n, 50n, 100n, 250n, 1_000n, 20_000n, 99_999n]) {
      const w = premiumWeightOf(weightOf(usd * 1_000_000n));
      expect(w).toBeGreaterThan(last);
      last = w;
    }
    // In the draw already: counted in the totals once.
    const c = { totalPremiumWeight: 10_000n + 100_000n, activeCount: 2, premiumBps: 800 };
    expect(expectedPremiumBps(100_000_000n, c, true)).toBe(Number((800n * 10_000n * 2n) / 110_000n));
    expect(expectedPremiumBps(10_000_000_000n, c, true)).toBe(Number((800n * 100_000n * 2n) / 110_000n));
  });

  it("reads what a position earned: its share of the expected price, its premium at its weight, its carried premium", () => {
    const weight = weightOf(400n * 1_000_000n); // premium weight 20,000
    const position = { entryAcc: 2n * ACC_SCALE, entryPremiumAcc: 5n * ACC_SCALE, premiumCarry: 7n, weight };
    // 3 units of the expected price, 2 * 20,000 of premium, 7 carried.
    expect(positionEarnings({ accPerPosition: 5n * ACC_SCALE + 1n, accPerPremiumWeight: 7n * ACC_SCALE }, position)).toBe(3n + 40_000n + 7n);
    // Fractions round down, each part on its own, as the program pays them.
    expect(positionEarnings({ accPerPosition: 2n * ACC_SCALE + ACC_SCALE - 1n, accPerPremiumWeight: 5n * ACC_SCALE + ACC_SCALE / 20_000n - 1n }, { ...position, premiumCarry: 0n })).toBe(0n);
    // A drawn collectible: up to its own draw.
    const request = { drawAcc: [3n * ACC_SCALE, 9n * ACC_SCALE], drawPremiumAcc: [5n * ACC_SCALE, 6n * ACC_SCALE] };
    expect(drawnEarnings(request, 0, position)).toBe(1n + 0n + 7n);
    expect(drawnEarnings(request, 1, position)).toBe(7n + 20_000n + 7n);
    expect(() => drawnEarnings(request, 2, position)).toThrow(RangeError);
  });

  it("applies the queue rules, the reprice window and the freeze the same, at any moment", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed * 7);
      const c = configFrom(r);
      // At each moment: what blocks a pull, the reprice hold, whether a reprice goes first, whether the window may open, and the freeze's end.
      // (What blocks a pull follows the program's current queue rules; every other answer is the client's.)
      const moments = [0, 30, 300, 999, 1_030, 1_300, 1_800, 5_000];
      const ours = moments.map((now) => {
        const t = BigInt(now);
        const hold = repriceHold(c, t);
        // On purpose: null where the client gave 0 (not frozen).
        return [pullBlockedBy(c, t), hold == null ? null : [Number(hold.from), Number(hold.until)], repricesFirst(c, t), mayOpenRepriceWindow(c, t), Number(frozenUntilAt(c, t) ?? 0n)];
      });
      expect(ours).toEqual(g(`queue, seed ${seed}`));
    }
  });

  it("bounds a new value the same", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const r = rng(seed * 13);
      const c = configFrom(r);
      const p = { status: r.int(0, 6), value: r.big(0n, 1_000n * USD), bandBase: r.big(0n, 1_000n * USD), bandStart: r.big(0n, 200_000n), acceptMin: r.big(0n, 50n * USD) };
      const now = r.big(0n, 300_000n);
      expect([plain(valueBounds(p, c, now)), isInDraw(p.status)]).toEqual(g(`bounds, seed ${seed}`));
    }
  });

  it("builds set_params from the settings, as the client did", () => {
    const c = decodePoolConfig(configBytes({ treasury: NO_KEY, priceAuthority: NO_KEY, premiumBps: 300, minEntryValue: 7n, settingsVersion: 9 }));
    expect(plain(paramsOf(c, { premiumBps: 400 }))).toEqual(g("params"));
    expect(plain(setParamsArgs(c, { paused: true }))).toEqual(g("set_params arguments"));
    expect(NEVER_ADMIT).toEqual(g("never admit"));
  });
});

// ------------------------------------------------------------------ the draw

describe("the draw, as the client replayed it", () => {
  it("finds the same seed slot, the same slot hash and the same seeds", () => {
    const sysvar = slotHashes(Array.from({ length: 30 }, (_, i) => 1_000n - BigInt(i)), Array.from({ length: 30 }, (_, i) => new Uint8Array(32).fill((i * 37) % 251))).data;
    for (const [first, now, window] of [[900n, 1_001n, 512n], [980n, 1_001n, 8n], [990n, 1_001n, 0n], [1_001n, 1_001n, 4n], [960n, 1_000n, 25n]] as const) {
      const ours = fallbackSeedFrom(sysvar, first, now, window);
      expect(ours == null ? null : [ours.slot, hex(ours.hash)]).toEqual(g(`fallback seed from ${first} at ${now}, window ${window}`));
    }
    expect(oldestSlotHash(sysvar)).toBe(g("oldest slot hash"));
    expect(oldestSlotHash(sysvar.subarray(0, 8 + 40 * 3 + 7))).toBe(g("oldest slot hash, cut short"));
    for (const s of [1_000n, 985n, 970n, 5n]) expect(slotHashIn(sysvar, s) && hex(slotHashIn(sysvar, s)!)).toBe(g(`slot hash of ${s}`));
    const beta = Uint8Array.from({ length: 64 }, (_, i) => i * 3);
    const hash = Uint8Array.from({ length: 32 }, (_, i) => 255 - i);
    expect(hex(seededBeta(beta, 77n, hash))).toBe(g("seeded beta"));
    expect(hex(fallbackBeta(beta.subarray(0, 32), 77n, hash))).toBe(g("fallback beta"));
    const pk = Uint8Array.from({ length: 32 }, (_, i) => i);
    expect(hex(vrfKeyAlpha(pk))).toBe(g("the VRF key's alpha"));
  });

  it("plans two pulls in one transaction on the state the first leaves, priced, as the client did", async () => {
    const slots = 8;
    const occupants = await Promise.all(Array.from({ length: 6 }, (_, i) => addr(`occupant ${i}`)));
    const values = [3n, 10n, 40n, 90n, 250n, 700n].map((v) => v * USD);
    const weights = values.map(weightOf);
    const pageA = await addr("page A"), pageB = await addr("page B");
    const pageData = new Map([
      [pageA, pageBytes(0, occupants.slice(0, 3), { tree: pageTree(weights.slice(0, 3), slots) })],
      [pageB, pageBytes(1, occupants.slice(3), { tree: pageTree(weights.slice(3), slots) })],
    ]);
    const sum = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n);
    const rootTree = fenwick([sum(weights.slice(0, 3)), sum(weights.slice(3))], 4096);
    const total = sum(weights);
    const pricing = { activeCount: 6, maxUnitPrice: 10n ** 12n, premiumBps: 500, protocolFeeBps: 200 };
    const seeds = [Uint8Array.from({ length: 64 }, (_, i) => i), Uint8Array.from({ length: 64 }, (_, i) => 200 - i)];
    const ours = drawState(rootTree, total, 6);
    for (const [i, seed] of seeds.entries()) {
      const trial = cloneDrawState(ours);
      const a = await planDraws({ seed, count: 2, pageAddresses: [pageA, pageB], pageSlots: slots, loadPage: async (p) => pageData.get(p)!, pricing, state: trial });
      expect(plain(a.draws)).toEqual(g(`pull ${i + 1}: draws`));
      expect([a.pages, a.charged]).toEqual(g(`pull ${i + 1}: pages, charged`));
      // The next pull runs on the state this one left.
      Object.assign(ours, trial);
    }
    expect(ours.total).toBe(g("weight left"));
  });

  it("proves as the client's prover did, byte for byte, and the proof verifies", () => {
    for (let i = 0; i < 12; i++) {
      const secret = Uint8Array.from({ length: 32 }, (_, k) => (k * 31 + i * 7) % 256);
      const alpha = Uint8Array.from({ length: i * 5 }, (_, k) => (k + i) % 256);
      const ours = prove(secret, alpha);
      expect([hex(ours.proof), hex(ours.beta)]).toEqual(g(`proof ${i}: proof, beta`));
      expect(hex(vrfPublicKey(secret))).toBe(g(`proof ${i}: public key`));
      expect(verifyProof(vrfPublicKey(secret), alpha, ours.proof)).not.toBeNull();
    }
    expect(() => prove(new Uint8Array(31), new Uint8Array(0))).toThrow();
  });
});

// ------------------------------------------------------------------ errors, instructions, events

describe("the program's errors, from any failure", () => {
  it("names every error by code and by name, as the client did", () => {
    const errors: [number, string][] = g("the program's errors");
    for (const [code, name] of errors) {
      const ours = programErrorInfo(code)!;
      expect([ours.code, ours.name]).toEqual([code, name]);
      expect(programErrorInfo(name)!.code).toBe(code);
    }
    expect(programErrorInfo(1)).toBeNull();
    expect(programErrorInfo("NoSuchError")).toBeNull();
  });

  it("finds the program's error in a landed transaction's error and logs, never another program's", () => {
    const custom = { InstructionError: [1, { Custom: 6015 }] };
    expect(programErrorFrom(custom)?.name).toBe("PriceMoved");
    expect(programErrorFrom({ err: custom, logs: [] })?.code).toBe(6015);
    expect(programErrorFrom(custom)?.code).toBe(g("custom 6015"));
    const otherFailed = [`Program ${PROGRAM} invoke [1]`, "Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA invoke [2]", "Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA failed: custom program error: 0x11"];
    expect(programErrorFrom({ InstructionError: [0, { Custom: 17 }] }, { logs: otherFailed })).toBe(g("custom 17, another program's"));
    // A program error raised by the token program's code number: refused by the failing instruction's program.
    const message = { instructions: { 0: { programAddress: address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA") }, 1: { programAddress: PROGRAM } } };
    expect(programErrorFrom({ InstructionError: [0, { Custom: 6015 }] }, { transactionMessage: message })).toBeNull();
    expect(programErrorFrom({ InstructionError: [1, { Custom: 6015 }] }, { transactionMessage: message })?.code).toBe(6015);
    // Only the logs name it.
    const logs = [`Program ${PROGRAM} invoke [1]`, "Program log: AnchorError occurred. Error Code: StaleNonce. Error Number: 6054.", `Program ${PROGRAM} failed: custom program error: 0x17a6`];
    expect(programErrorFromLogs(logs)?.name).toBe("StaleNonce");
    expect(programErrorFrom(new Error("x"), { logs })?.name).toBe(g("from the logs"));
    // Kit's own error, as a refused preflight throws it.
    const kitError = Object.assign(new Error("custom program error"), { name: "SolanaError", context: { __code: SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM, code: 6045, index: 0 } });
    expect(isSolanaError(kitError, SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM)).toBe(true);
    expect(programErrorFrom(kitError)?.name).toBe("ExitsFirst");
  });

  it("tells a transaction that outgrew its limits from the RPC's error, as the client's outgrewLimits", async () => {
    expect(await outgrewItsLimits({ InstructionError: [0, "ComputationalBudgetExceeded"] })).toBe(true);
    expect(await outgrewItsLimits("MaxLoadedAccountsDataSizeExceeded")).toBe(true);
    const failed = { InstructionError: [0, "ProgramFailedToComplete"] };
    expect(await outgrewItsLimits({ err: failed, logs: ["Program x consumed 200000 of 200000 compute units", "Program x failed: exceeded CUs meter at BPF instruction"] })).toBe(true);
    expect(await outgrewItsLimits({ err: failed, logs: ["Program x failed: exceeded CUs meter at BPF instruction"] })).toBe(g("out of compute"));
    expect(await outgrewItsLimits({ err: failed, logs: ["Program x failed: Access violation"] })).toBe(false);
    expect(await outgrewItsLimits({ InstructionError: [0, { Custom: 6015 }] })).toBe(false);
  });
});

describe("the program's instructions and events, read back", () => {
  it("names and decodes an instruction as the client did", async () => {
    const admin = createNoopSigner(await addr("admin"));
    const [config] = await findConfigPda();
    const params = paramsOf(decodePoolConfig(configBytes({ treasury: NO_KEY, priceAuthority: NO_KEY, premiumBps: 250 })));
    const ix = getSetParamsInstruction({ admin, config, params, expectedVersion: 4 });
    expect(poolInstructionName(ix.data)).toBe(g("instruction name"));
    const decoded = decodePoolInstruction(ix)!;
    expect(decoded.name).toBe("set_params");
    expect(plain(decoded.args)).toEqual(g("set_params arguments, decoded"));
    expect(decoded.accounts).toEqual({ admin: admin.address, config });
    expect(decodePoolInstruction({ data: ix.data })!.accounts).toBeNull();
    // The pages after a draw's named accounts.
    const refund = await getRefundPullInstructionAsync({ caller: admin, request: NO_KEY, player: NO_KEY, playerUsdc: NO_KEY });
    const withTail = { ...refund, accounts: [...refund.accounts, { address: config, role: AccountRole.WRITABLE }] };
    expect(decodePoolInstruction(withTail)!.remaining.map((a) => a.address)).toEqual([config]);
    expect(decodePoolInstruction({ programAddress: NO_KEY, data: ix.data })).toBeNull();
    expect(decodePoolInstruction({ data: new Uint8Array(8) })).toBeNull();
  });

  it("reads events from logs as the client did, only those this program logged", async () => {
    const player = await addr("player"), request = await addr("request");
    // The line the program logs for a PullRequested event naming them, as the client encoded it.
    const line = g("PullRequested, logged");
    const logs = [`Program ${PROGRAM} invoke [1]`, line, "Program 11111111111111111111111111111111 invoke [2]", line, "Program 11111111111111111111111111111111 success", `Program ${PROGRAM} success`];
    const ours = eventsFromLogs(logs);
    expect(ours.map((e) => e.name)).toEqual(g("events"));
    expect(ours).toHaveLength(1);
    expect(plain(ours[0]!.data)).toEqual(g("PullRequested, read"));
    expect(ours[0]!.data).toMatchObject({ player, request });
  });
});

// ------------------------------------------------------------------ chain helpers and the keeper's figures

describe("chain helpers and the keeper's figures, as the client computed them", () => {
  it("headroom, rent from the Rent sysvar, repeated account creations, contended accounts", async () => {
    const units = [0, -1, Number.NaN, 1, 150_000, 1_399_999, 2_000_000];
    expect(units.map(withHeadroom)).toEqual(g("compute headroom"));
    const sizes = [0, 1, 100_000, 64 * 1024 * 1024];
    expect(sizes.map(withDataHeadroom)).toEqual(g("loaded data headroom"));
    const rent = rentSysvar().data;
    expect([0, 165, 172_000].map((size) => rentFrom(rent)!(size))).toEqual(g("rent"));
    expect(rentFrom(new Uint8Array(4))).toBe(g("rent from a short sysvar"));
    expect(rentFrom(null)).toBeNull();
    const ata = { programAddress: address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"), data: Uint8Array.of(1), accounts: [{ address: NO_KEY, role: AccountRole.WRITABLE }] };
    expect(withoutRepeatedAtaCreates([ata, ata, { ...ata, data: Uint8Array.of(0) }])).toHaveLength(2);
    // contendedAccounts: the config, root and pages the pool's own instructions write.
    const setParams = getSetParamsInstruction({ admin: createNoopSigner(NO_KEY), config: (await findConfigPda())[0], params: paramsOf(decodePoolConfig(configBytes({}))), expectedVersion: 0 });
    expect(contendedAccountsOf([setParams])).toEqual(g("contended accounts"));
  });

  it("the rent fund's reserve and surplus, the keeper's floor and its refill cap", async () => {
    const m = new Map<string, Stored>();
    const config = decodePoolConfig(configBytes({ pageSlots: 4096, pricingCount: 3, parkedCount: 1, heldCount: 2, restingCount: 1, pendingCollectibles: 4, keeper: await addr("keeper"), keeperShareBps: 100, keeperMargin: 50_000n }));
    m.set((await findRentFundPda())[0], { owner: NO_KEY, data: new Uint8Array(0), lamports: 5_000_000_000n });
    const rpc = fakeAccountsRpc(m);
    const ours = await fetchRentFund(rpc, config);
    expect(plain(ours)).toEqual(g("rent fund"));
    expect(await keeperFloor(rpc, config)).toBe(g("keeper floor"));
    expect(rentSurplusCap(ours.pageRent, 50_000n, 1_000n)).toBe(g("rent surplus cap"));
    expect(await rentExemptMinimum(rpc, 165)).toBe(g("rent-exempt minimum of 165 bytes"));
    expect(rentOf(165)).toBe(await rentExemptMinimum(rpc, 165));
    const liar = { getMinimumBalanceForRentExemption: () => ({ send: async () => 10n ** 15n }) } as never;
    await expect(rentExemptMinimum(liar, 165)).rejects.toThrow(/not trusted/);
  });

  it("the keeper's floor stops at KEEPER_CUSHION as rent falls", async () => {
    const margin = 200_000_000n;
    // A page's rent at each rent SIMD-0437 steps through.
    const pageAt = (perByte: bigint) => BigInt(getPageSize() + 128) * perByte;
    expect(refillFloor(pageAt(5_080n), margin)).toBe(pageAt(5_080n) + margin);
    for (const perByte of [2_575n, 1_322n, 696n]) {
      expect(refillFloor(pageAt(perByte), margin)).toBe(KEEPER_CUSHION);
      // A take brings the keeper to the cushion plus one margin, no further.
      expect(rentSurplusCap(pageAt(perByte), margin, 500_000_000n)).toBe(KEEPER_CUSHION + margin - 500_000_000n);
      expect(rentSurplusCap(pageAt(perByte), margin, KEEPER_CUSHION + margin)).toBe(0n);
    }
    expect(refillFloor(0n, 0n)).toBe(KEEPER_CUSHION);
    expect(refillFloor(0n, 2_000_000_000n)).toBe(2_000_000_000n);
    // keeperFloor reads the chain's rent, and adds what the fund lacks for the next page on top of the cushion.
    const config = decodePoolConfig(configBytes({ keeper: await addr("keeper"), keeperShareBps: 100, keeperMargin: margin }));
    const [fundKey] = await findRentFundPda();
    const rentAt = (perByte: bigint, fund: bigint) => ({
      getMinimumBalanceForRentExemption: (size: bigint) => ({ send: async () => (BigInt(size) + 128n) * perByte }),
      getBalance: (a: string) => ({ send: async () => ({ context: { slot: 1n }, value: a === fundKey ? fund : 0n }) }),
    }) as never;
    const fundMinimum = 128n * 696n;
    expect(await keeperFloor(rentAt(696n, 10n ** 12n), config)).toBe(KEEPER_CUSHION);
    expect(await keeperFloor(rentAt(696n, 0n), config)).toBe(KEEPER_CUSHION + pageAt(696n) + fundMinimum);
    expect(await keeperFloor(rentAt(5_080n, 10n ** 12n), config)).toBe(pageAt(5_080n) + margin);
  });
});

// ------------------------------------------------------------------ monotonic reads

describe("reads that never go back in time", () => {
  /** A transport answering from `answer(method, params)`, recording each request. */
  function fake(answer: (method: string, params: unknown[]) => unknown) {
    const calls: { method: string; params: unknown[] }[] = [];
    const t = (async ({ payload }: { payload: unknown }) => {
      const p = payload as { method: string; params: unknown[] };
      calls.push({ method: p.method, params: p.params });
      return answer(p.method, p.params);
    }) as RpcTransport;
    return { t, calls };
  }
  const request = (method: string, params: unknown[]) => ({ payload: { jsonrpc: "2.0", id: 1, method, params } });

  it("asks later reads for the highest slot seen, and retries a node behind it", async () => {
    let behind = 2;
    const { t, calls } = fake((method, params) => {
      const cfg = params.at(-1) as { minContextSlot?: bigint } | undefined;
      if (method === "getAccountInfo" && cfg?.minContextSlot && behind-- > 0) return { error: { code: -32016, message: "Minimum context slot has not been reached" } };
      if (method === "getSignatureStatuses") return { result: { context: { slot: 400n }, value: [{ slot: 700n, confirmationStatus: "confirmed", err: null }] } };
      return { result: { context: { slot: method === "getBalance" ? 500n : 400n }, value: null } };
    });
    const m = createMonotonicTransport(t, { waitMs: 1 });
    await m(request("getBalance", ["x", { commitment: "confirmed" }]));
    expect(m.floor.confirmed).toBe(500n);
    const res = await m(request("getAccountInfo", ["y", { commitment: "confirmed", encoding: "base64" }])) as { result: unknown };
    expect(res.result).toBeTruthy();
    // Twice behind, then answered; each time asked for slot 500.
    const reads = calls.filter((c) => c.method === "getAccountInfo");
    expect(reads).toHaveLength(3);
    expect(reads.every((c) => (c.params[1] as { minContextSlot: bigint }).minContextSlot === 500n)).toBe(true);
    // A processed answer raises only the processed floor; a processed read waits for the higher of both.
    await m(request("getBalance", ["x", { commitment: "processed" }]));
    raiseSlotFloor(m.floor, 900n, "processed");
    expect([m.floor.confirmed, m.floor.processed]).toEqual([500n, 900n]);
    await m(request("getLatestBlockhash", [{ commitment: "processed" }]));
    expect((calls.at(-1)!.params[0] as { minContextSlot: bigint }).minContextSlot).toBe(900n);
    await m(request("getLatestBlockhash", []));
    expect((calls.at(-1)!.params[0] as { minContextSlot: bigint }).minContextSlot).toBe(500n);
    // A confirmed signature status raises the confirmed floor to its slot.
    await m(request("getSignatureStatuses", [["s"]]));
    expect(m.floor.confirmed).toBe(700n);
  });

  it("sends a call the main endpoint cannot answer to the backup, never a refusal", async () => {
    const main = fake((method) => (method === "getSlot" ? { error: { code: -32005, message: "Node is behind" } } : { error: { code: 6015, message: "custom program error" } }));
    const spare = fake(() => ({ result: 42n }));
    const m = createMonotonicTransport(main.t, { backup: spare.t });
    expect(await m(request("getSlot", []))).toEqual({ result: 42n });
    expect(await m(request("simulateTransaction", ["tx", {}]))).toEqual({ error: { code: 6015, message: "custom program error" } });
    expect(m.backupCalls).toBe(1);
    const down = createMonotonicTransport((async () => { throw new TypeError("fetch failed"); }) as RpcTransport, { backup: spare.t });
    expect(await down(request("getSlot", []))).toEqual({ result: 42n });
    const failures = [{ code: -32001 }, new TypeError("fetch failed"), new Error("429 Too Many Requests"), new Error("Transaction simulation failed: custom program error"), { code: -32016, message: "minimum context slot" }];
    expect(failures.map(isUnreachable)).toEqual(g("unreachable"));
  });

  it("asks the backup once when the main endpoint stays behind past every try, and keeps the main answer when it cannot help", async () => {
    const lagging = () => fake((method) => (method === "getBalance" ? { result: { context: { slot: 500n }, value: 1n } } : { error: { code: -32016, message: "Minimum context slot has not been reached" } }));
    const main = lagging();
    const spare = fake(() => ({ result: { context: { slot: 520n }, value: 7n } }));
    const m = createMonotonicTransport(main.t, { backup: spare.t, tries: 3, waitMs: 1 });
    await m(request("getBalance", ["x", { commitment: "confirmed" }]));
    const res = await m(request("getAccountInfo", ["y", { commitment: "confirmed" }])) as { result: { value: bigint } };
    expect(res.result.value).toBe(7n);
    expect(main.calls.filter((c) => c.method === "getAccountInfo")).toHaveLength(4);
    // Asked at the floor too, and its answer raises it.
    expect((spare.calls[0]!.params[1] as { minContextSlot: bigint }).minContextSlot).toBe(500n);
    expect([m.backupCalls, m.floor.confirmed]).toEqual([1, 520n]);
    // A backup as far behind (or failing) leaves the main endpoint's "behind" to the caller, as with no backup.
    const behindToo = createMonotonicTransport(lagging().t, { backup: lagging().t, tries: 1, waitMs: 1 });
    await behindToo(request("getBalance", ["x", { commitment: "confirmed" }]));
    expect(await behindToo(request("getAccountInfo", ["y", { commitment: "confirmed" }]))).toEqual({ error: { code: -32016, message: "Minimum context slot has not been reached" } });
    const broken = createMonotonicTransport(lagging().t, { backup: (async () => { throw new TypeError("fetch failed"); }) as RpcTransport, tries: 1, waitMs: 1 });
    await broken(request("getBalance", ["x", { commitment: "confirmed" }]));
    expect((await broken(request("getAccountInfo", ["y", { commitment: "confirmed" }])) as { error: { code: number } }).error.code).toBe(-32016);
  });
});

const http = (statusCode: number) => new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { statusCode, message: "", headers: new Headers() });

/** HTTP status -> what it is. */
const STATUSES: [number, RpcFailure][] = [
  [401, "unreachable"], [403, "unreachable"], [408, "unreachable"], [429, "unreachable"], [500, "unreachable"], [502, "unreachable"], [503, "unreachable"], [504, "unreachable"],
  [400, "refused"], [404, "refused"], [413, "refused"],
];
/** JSON-RPC code -> what it is, and the words a server sends with it. */
const CODES: [number, RpcFailure, string][] = [
  [-32429, "unreachable", "rate limited"], [-32603, "unreachable", "Internal error"], [-32011, "unreachable", "Transaction history is not available from this node"],
  [-32004, "unreachable", "Block not available for slot 5"], [-32005, "unreachable", "Node is behind by 42 slots"], [-32001, "unreachable", "Unable to complete request at this time"],
  [-32014, "unreachable", "Block status not yet available for slot 5"], [-32601, "unreachable", "Method not found"],
  [-32016, "behind", "Minimum context slot has not been reached"],
  [-32002, "refused", "Transaction simulation failed: custom program error: 0x177f"], [-32003, "refused", "Transaction signature verification failure"],
  [-32015, "refused", "Transaction version (1) is not supported by the requesting client"], [-32602, "refused", "Invalid params"], [-32600, "refused", "Invalid request"], [-32700, "refused", "Parse error"],
];

/** The error Kit throws for a JSON-RPC error answer (a failed preflight carries its transaction error). */
const thrownBy = (code: number, message: string) =>
  getSolanaErrorFromJsonRpcError({ code, message, data: code === -32002 ? { err: { InstructionError: [0, { Custom: 6015 }] }, logs: [] } : undefined });

afterEach(() => vi.unstubAllEnvs());

describe("what a failed RPC call is, by its status and its code", () => {
  it("reads an HTTP error by its status, whatever its words", () => {
    for (const [status, want] of STATUSES) expect([status, classifyRpcError(http(status))]).toEqual([status, want]);
  });

  it("reads a JSON-RPC error object by its code, with its message, without it, and with misleading words", () => {
    for (const [code, want, message] of CODES) {
      expect([code, classifyRpcError({ code, message })]).toEqual([code, want]);
      expect([code, classifyRpcError({ code })]).toEqual([code, want]);
      // The code decides, and words that say the opposite change nothing.
      const opposite = want === "refused" ? "429 Too Many Requests" : "custom program error";
      expect([code, classifyRpcError({ code, message: opposite })]).toEqual([code, want]);
    }
  });

  it("reads an error thrown by Kit by the code it carries, in a production build too (messages stripped)", () => {
    // Codes Kit has no message for (a provider's own, -32429) cannot be built in a development build.
    const known = CODES.filter(([code]) => code !== -32429);
    for (const [code, want, message] of known) expect([code, classifyRpcError(thrownBy(code, message))]).toEqual([code, want]);
    vi.stubEnv("NODE_ENV", "production");
    for (const [code, want, message] of CODES) {
      const thrown = thrownBy(code, message);
      expect(thrown.message.startsWith("Solana error #")).toBe(true);
      expect([code, classifyRpcError(thrown)]).toEqual([code, want]);
    }
    for (const [status, want] of STATUSES) {
      const thrown = http(status);
      expect(thrown.message.startsWith("Solana error #")).toBe(true);
      expect([status, classifyRpcError(thrown)]).toEqual([status, want]);
    }
    // A code nobody knows, stripped: never taken for "no answer" on the digits of its message.
    expect(classifyRpcError(thrownBy(-32099, "x"))).toBe("refused");
  });

  it("falls back on the words only where there is no status and no known code", () => {
    const words: [unknown, RpcFailure][] = [
      [new TypeError("fetch failed"), "unreachable"], [new Error("429 Too Many Requests"), "unreachable"], [new Error("503 Service Unavailable"), "unreachable"],
      [new Error("getTransaction: timed out after 5000 ms"), "unreachable"], [new Error("read ECONNRESET"), "unreachable"],
      [{ code: -32000, message: "max usage reached" }, "unreachable"], [{ code: -32000, message: "rate limit exceeded" }, "unreachable"],
      [new Error("Transaction simulation failed: custom program error"), "refused"], [{ code: 6015, message: "custom program error" }, "refused"],
      [new Error("Minimum context slot has not been reached"), "behind"],
      [new Error("failed to get transaction: Expected a version 1 transaction message"), "refused"], [null, "refused"], [undefined, "refused"],
    ];
    for (const [e, want] of words) expect([String((e as Error)?.message ?? e), classifyRpcError(e)]).toEqual([String((e as Error)?.message ?? e), want]);
  });

  it("isUnreachable is the first of the three, and what a backup is asked for", async () => {
    for (const [code, want] of CODES) expect([code, isUnreachable({ code })]).toEqual([code, want === "unreachable"]);
    for (const [status, want] of STATUSES) expect([status, isUnreachable(http(status))]).toEqual([status, want === "unreachable"]);
    // A key refused (403) or a rate limit answered as JSON-RPC (HTTP 200, -32429) goes to the backup; a refusal never does.
    const asked: string[] = [];
    const main = (async ({ payload }: { payload: { method: string } }) => {
      if (payload.method === "getTransaction") throw http(403);
      if (payload.method === "getSlot") return { error: { code: -32429, message: "rate limited" } };
      return { error: { code: -32602, message: "Invalid params" } };
    }) as never;
    const spare = (async ({ payload }: { payload: { method: string } }) => { asked.push(payload.method); return { result: 1 }; }) as never;
    const m = createMonotonicTransport(main, { backup: spare });
    const call = (method: string) => m({ payload: { jsonrpc: "2.0", id: 1, method, params: [] } });
    expect(await call("getTransaction")).toEqual({ result: 1 });
    expect(await call("getSlot")).toEqual({ result: 1 });
    expect(await call("getBalance")).toEqual({ error: { code: -32602, message: "Invalid params" } });
    expect(asked).toEqual(["getTransaction", "getSlot"]);
  });
});
