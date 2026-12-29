// Keeper and owner builders that read the chain, against a fake RPC. The fee
// sweep around the keeper's reserve, which USDC accounts can take a payment,
// the keepers' payouts (making no account nobody needs, and leaving a
// collectible drawn and not settled yet alone), the page a parked collectible
// goes back into, when a strand is due, refunds to a player's account, the
// late draw of a pull (by the beacon, or by the fallback) paid before an upgrade grew its account (and none
// while the pool is frozen), the rent the root and pages hold above their
// minimum going back to the rent fund in packed transactions, and the
// keeper's refills. Packing many settlements, claims, deposits and
// withdrawals is in packing.test.ts, the freeze across every builder in
// keepers-freeze.test.ts.
import { describe, expect, it } from "vitest";
import { AccountRole, address, generateKeyPairSigner, type Address, type Instruction } from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import {
  ACC_SCALE, findAllowedPda, findAuthorityPda, findPositionPda, findRentFundPda, getClaimInstructions, getEvictBlockedInstructions, getFinishWithdrawInstructions,
  getLateDrawInstructions, getPageSize, getPullRequestSize, getReclaimRentInstructions, getRefillKeeperInstructions, getRefundPullInstructions, getReloadParkedInstructions,
  getRestInstructions, getRootSize, getStrandLeavingInstructions, getStrandParkedInstructions, getSweepFeesInstructions, getTakeRentSurplusInstructions, getWithdrawInstructions,
  MAX_PAGES, MAX_TRANSACTION_ACCOUNTS, parseFulfillBeaconInstruction, PositionStatus, RequestStatus, STRAND_AFTER_SECS, strandDue, tokenAccountOf, tokenAccountUsable, VGACHA_PROGRAM_ADDRESS, VGachaError, WEIGHT_SCALE,
} from "../src/index.js";
import { expectSendable, SIZE_LIMIT, VERSIONS, wireSize } from "./helpers.js";
import {
  allowedBytes, CLOCK, clockAt, coreAsset, createsAta, enc, fakeAccountsRpc, fenwick, freshAddress, LAST_RESTART_SLOT, lastRestartAt, NO_KEY, pageBytes, pageTree, poolWith, positionBytes, pullBytes,
  recordingAccountsRpc, rentOf, ROOT, rootBytes, SLOT_HASHES, slotHashes, stockedPool, tokenAccount, TREASURY, USDC,
} from "./pool-fixture.js";

describe("sweeping the protocol's fees", () => {
  const keeper = address("J2fbT7MRWNeSfef92MHFXfdUcmNsmsuAJwUVU3yPF2A8");
  it("keeps the keeper's allowance owed: nothing to sweep while the fees are below it", async () => {
    const rpc = fakeAccountsRpc(await poolWith({ keeper, keeperAllowance: 5_000_000n, feesOwed: 4_000_000n }));
    expect(await getSweepFeesInstructions({ rpc })).toBeNull();
  });
  it("sweeps what is above the allowance", async () => {
    const rpc = fakeAccountsRpc(await poolWith({ keeper, keeperAllowance: 5_000_000n, feesOwed: 12_000_000n }));
    const sweep = await getSweepFeesInstructions({ rpc });
    expect(sweep?.amount).toBe(7_000_000n);
    expect(sweep!.instructions[0]!.accounts!.some((a) => a.address === TREASURY)).toBe(true);
  });
  it("waits until what is above the allowance reaches minAmount", async () => {
    const rpc = fakeAccountsRpc(await poolWith({ keeper, keeperAllowance: 5_000_000n, feesOwed: 6_000_000n }));
    expect((await getSweepFeesInstructions({ rpc }))?.amount).toBe(1_000_000n);
    expect(await getSweepFeesInstructions({ rpc, minAmount: 10_000_000n })).toBeNull();
  });
  it("sweeps everything when no keeper is set, whatever the allowance says", async () => {
    const rpc = fakeAccountsRpc(await poolWith({ keeper: NO_KEY, keeperAllowance: 5_000_000n, feesOwed: 4_000_000n }));
    expect((await getSweepFeesInstructions({ rpc }))?.amount).toBe(4_000_000n);
    const none = fakeAccountsRpc(await poolWith({ keeper: NO_KEY, feesOwed: 0n }));
    expect(await getSweepFeesInstructions({ rpc: none })).toBeNull();
  });
});

describe("which USDC accounts can take a payment", () => {
  const owner = address("7mKcm2haFz5AHYgMCdaLXPyaAChWwYojavTyZhAsjafK");
  const other = address("2onYCRd5ootpsHfrv8Q6J7mQkfdLKakrPM1HMQBLBNEi");
  const account = ({ mint = USDC as Address, holder = owner as Address, state = 1, program = TOKEN_PROGRAM_ADDRESS as Address, length = 165 } = {}) => {
    const d = new Uint8Array(length);
    if (length >= 64) { d.set(enc.encode(mint), 0); d.set(enc.encode(holder), 32); }
    if (length > 108) d[108] = state;
    return { programAddress: program, data: d };
  };
  it("takes an initialized, unfrozen account of the mint owned by the owner", () => {
    expect(tokenAccountUsable(account(), owner, USDC)).toBe(true);
  });
  it("refuses a frozen or uninitialized one, another mint's, another owner's, a Token-2022 one, or one cut short", () => {
    expect(tokenAccountUsable(account({ state: 2 }), owner, USDC)).toBe(false);
    expect(tokenAccountUsable(account({ state: 0 }), owner, USDC)).toBe(false);
    expect(tokenAccountUsable(account({ mint: other }), owner, USDC)).toBe(false);
    expect(tokenAccountUsable(account({ holder: other }), owner, USDC)).toBe(false);
    expect(tokenAccountUsable(account({ program: address("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb") }), owner, USDC)).toBe(false);
    expect(tokenAccountUsable(account({ length: 100 }), owner, USDC)).toBe(false);
  });
});

describe("the keepers' payouts", () => {
  // A Core collectible in the draw, valued under the resting line (half the
  // $100 entry minimum) and gone from the chain (burned): restable and
  // evictable. `drawn`: its slot cleared by a draw not settled yet. `earned`:
  // what it has earned. `ata`: whether its depositor's USDC account exists.
  async function poolHolding({ pendingRequests = 0, drawn = false, earned = 0n, ata = false, status = PositionStatus.Live as number } = {}) {
    const [depositor, asset, page] = [await freshAddress(), await freshAddress(), await freshAddress()];
    const accounts = await poolWith({ minEntryValue: 100_000_000n, pendingRequests, accPerPosition: earned * ACC_SCALE, leavingCount: status === PositionStatus.Leaving ? 1 : 0 });
    accounts.set(ROOT, { owner: VGACHA_PROGRAM_ADDRESS, data: rootBytes([page]) });
    accounts.set(page, { owner: VGACHA_PROGRAM_ADDRESS, data: pageBytes(0, [drawn ? null : asset]) });
    const [position] = await findPositionPda({ asset });
    accounts.set(position, { owner: VGACHA_PROGRAM_ADDRESS, data: positionBytes({ depositor, asset, status }) });
    if (ata) accounts.set(await tokenAccountOf(depositor, USDC), tokenAccount(USDC, depositor));
    return { rpc: fakeAccountsRpc(accounts), asset, depositor };
  }
  it("rest and evict with no draw pending", async () => {
    const caller = await generateKeyPairSigner();
    const { rpc, asset } = await poolHolding();
    expect((await getRestInstructions({ rpc, caller, asset })).length).toBeGreaterThan(0);
    expect((await getEvictBlockedInstructions({ rpc, caller, asset })).length).toBeGreaterThan(0);
  });
  it("build neither while a draw is pending (the program refuses both, DrawPending)", async () => {
    const caller = await generateKeyPairSigner();
    const { rpc, asset } = await poolHolding({ pendingRequests: 1 });
    expect(await getRestInstructions({ rpc, caller, asset })).toEqual([]);
    expect(await getEvictBlockedInstructions({ rpc, caller, asset })).toEqual([]);
  });
  it("make no USDC account at the caller's cost when nothing is owed: the program takes the bare address", async () => {
    const caller = await generateKeyPairSigner();
    const { rpc, asset, depositor } = await poolHolding({ earned: 0n });
    for (const ixs of [await getRestInstructions({ rpc, caller, asset }), await getEvictBlockedInstructions({ rpc, caller, asset })]) {
      expect(ixs).toHaveLength(1);
      expect(createsAta(ixs)).toBe(false);
      expect(ixs[0]!.accounts!.some((a) => a.address === depositor)).toBe(true);
    }
    const owedNothing = await poolHolding({ earned: 0n });
    const ata = await tokenAccountOf(owedNothing.depositor, USDC);
    const rest = await getRestInstructions({ rpc: owedNothing.rpc, caller, asset: owedNothing.asset });
    expect(rest[0]!.accounts!.some((a) => a.address === ata)).toBe(true);
  });
  it("make the depositor's missing USDC account only when there are earnings to pay into it", async () => {
    const caller = await generateKeyPairSigner();
    const owed = await poolHolding({ earned: 5n });
    for (const ixs of [await getRestInstructions({ rpc: owed.rpc, caller, asset: owed.asset }), await getEvictBlockedInstructions({ rpc: owed.rpc, caller, asset: owed.asset })]) {
      expect(ixs).toHaveLength(2);
      expect(createsAta(ixs)).toBe(true);
    }
    const there = await poolHolding({ earned: 5n, ata: true });
    expect(createsAta(await getRestInstructions({ rpc: there.rpc, caller, asset: there.asset }))).toBe(false);
  });
  it("leave a collectible drawn and not settled alone (it is the player's at settlement), and refuse to claim or withdraw it", async () => {
    const caller = await generateKeyPairSigner();
    const { rpc, asset, depositor } = await poolHolding({ drawn: true });
    expect(await getRestInstructions({ rpc, caller, asset })).toEqual([]);
    expect(await getEvictBlockedInstructions({ rpc, caller, asset })).toEqual([]);
    const owner = { address: depositor, signTransactions: async () => [] } as never;
    await expect(getClaimInstructions({ rpc, owner, asset })).rejects.toMatchObject({ code: "POSITION_DRAWN" });
    await expect(getWithdrawInstructions({ rpc, owner, asset })).rejects.toMatchObject({ code: "POSITION_DRAWN" });
    const leaving = await poolHolding({ drawn: true, status: PositionStatus.Leaving });
    expect(await getFinishWithdrawInstructions({ rpc: leaving.rpc, caller, asset: leaving.asset })).toEqual([]);
  });
  it("complete a withdrawal only once no draw is pending (the program refuses it before, DrawPending)", async () => {
    const caller = await generateKeyPairSigner();
    const pending = await poolHolding({ status: PositionStatus.Leaving, pendingRequests: 1 });
    expect(await getFinishWithdrawInstructions({ rpc: pending.rpc, caller, asset: pending.asset })).toEqual([]);
    const idle = await poolHolding({ status: PositionStatus.Leaving });
    expect(await getFinishWithdrawInstructions({ rpc: idle.rpc, caller, asset: idle.asset })).toHaveLength(1);
  });
  it("never throw for a collectible with no position (the program would refuse it)", async () => {
    const caller = await generateKeyPairSigner();
    const { m } = await stockedPool();
    const rpc = fakeAccountsRpc(m);
    const stranger = await freshAddress();
    for (const build of [getFinishWithdrawInstructions, getStrandLeavingInstructions, getReloadParkedInstructions, getStrandParkedInstructions, getEvictBlockedInstructions, getRestInstructions]) {
      expect(await build({ rpc, caller, asset: stranger })).toEqual([]);
    }
  });
});

describe("putting parked collectibles back into the draw", () => {
  const pageSlots = 4;
  // A parked Core collectible worth `value`, and pages with `heads` ({ nextUnused, freeLen } each).
  async function parkedWith(
    heads: { nextUnused: number; freeLen: number }[],
    { value = 150_000_000n, pendingRequests = 0, paused = false, admitted = true, taken = false, burned = false } = {},
  ) {
    const caller = await generateKeyPairSigner();
    const asset = (await generateKeyPairSigner()).address;
    const accounts = await poolWith({ pageSlots, minValue: 1_000_000n, maxValue: 10n ** 12n, minEntryValue: 100_000_000n, pendingRequests, paused });
    accounts.set(CLOCK, clockAt(0n));
    // Its collection admitted (its Allowed account) unless asked, and the Core asset held by the pool, unless taken by its issuer or burned.
    const collection = await freshAddress();
    const [authority] = await findAuthorityPda();
    if (admitted) accounts.set((await findAllowedPda({ collection }))[0], { owner: VGACHA_PROGRAM_ADDRESS, data: allowedBytes(collection) });
    if (!burned) accounts.set(asset, coreAsset(taken ? caller.address : authority, collection));
    const pages = await Promise.all(heads.map(async () => (await generateKeyPairSigner()).address));
    accounts.set(ROOT, { owner: VGACHA_PROGRAM_ADDRESS, data: rootBytes(pages) });
    for (const [i, h] of heads.entries()) accounts.set(pages[i]!, { owner: VGACHA_PROGRAM_ADDRESS, data: pageBytes(i, [], h) });
    accounts.set((await findPositionPda({ asset }))[0], {
      owner: VGACHA_PROGRAM_ADDRESS, data: positionBytes({ depositor: caller.address, asset, value, status: PositionStatus.Parked, waitingSince: 1n, collection }),
    });
    return { rpc: fakeAccountsRpc(accounts), caller, asset, pages };
  }
  // reload_parked's accounts: caller, config, root, page, ...
  const pageOf = (ixs: Instruction[]) => ixs.find((ix) => ix.programAddress === VGACHA_PROGRAM_ADDRESS && ix.accounts!.length > 6)!.accounts![3]!.address;

  it("takes a freed slot first, on any page", async () => {
    const { rpc, caller, asset, pages } = await parkedWith([{ nextUnused: 4, freeLen: 0 }, { nextUnused: 4, freeLen: 1 }, { nextUnused: 2, freeLen: 0 }]);
    const ixs = await getReloadParkedInstructions({ rpc, caller, asset });
    expect(ixs).toHaveLength(1);
    expect(pageOf(ixs)).toBe(pages[1]);
  });
  it("else a never-used slot of the last page", async () => {
    const { rpc, caller, asset, pages } = await parkedWith([{ nextUnused: 4, freeLen: 0 }, { nextUnused: 3, freeLen: 0 }]);
    const ixs = await getReloadParkedInstructions({ rpc, caller, asset });
    expect(ixs).toHaveLength(1);
    expect(pageOf(ixs)).toBe(pages[1]);
  });
  it("else opens the next page in the same transaction, as the pool's bot does", async () => {
    const { rpc, caller, asset, pages } = await parkedWith([{ nextUnused: 4, freeLen: 0 }, { nextUnused: 4, freeLen: 0 }]);
    const ixs = await getReloadParkedInstructions({ rpc, caller, asset });
    expect(ixs).toHaveLength(3);
    const [create, add, reload] = ixs as [Instruction, Instruction, Instruction];
    // The caller creates the page account (owned by the program, a page's size) and add_page registers it after the last page.
    expect(create.programAddress).toBe(NO_KEY);
    expect(create.accounts!.map((a) => a.address)).toEqual([caller.address, create.accounts![1]!.address]);
    const fresh = create.accounts![1]!.address;
    expect(new DataView(create.data!.buffer, create.data!.byteOffset).getBigUint64(12, true)).toBe(BigInt(getPageSize()));
    expect(add.programAddress).toBe(VGACHA_PROGRAM_ADDRESS);
    expect(add.accounts!.map((a) => a.address)).toEqual(expect.arrayContaining([caller.address, ROOT, pages[1], fresh]));
    expect(pageOf([reload])).toBe(fresh);
    expect(wireSize(ixs, caller)).toBeLessThanOrEqual(SIZE_LIMIT[0]);
  });
  it("opens no page for one that will rest (valued under the line) rather than take a slot", async () => {
    const { rpc, caller, asset, pages } = await parkedWith([{ nextUnused: 4, freeLen: 0 }, { nextUnused: 4, freeLen: 0 }], { value: 40_000_000n });
    const ixs = await getReloadParkedInstructions({ rpc, caller, asset });
    expect(ixs).toHaveLength(1);
    expect(pageOf(ixs)).toBe(pages[1]);
  });
  it("opens no page (about 1.2 SOL of the rent fund) for one going back to its owner: its collection no longer admitted, taken by its issuer, or burned", async () => {
    for (const opts of [{ admitted: false }, { taken: true }, { burned: true }]) {
      const { rpc, caller, asset } = await parkedWith([{ nextUnused: 4, freeLen: 0 }, { nextUnused: 4, freeLen: 0 }], opts);
      expect(await getReloadParkedInstructions({ rpc, caller, asset }), JSON.stringify(opts)).toHaveLength(1);
    }
  });
  it("builds nothing while a draw is pending or the pool is paused (the program refuses it)", async () => {
    for (const opts of [{ pendingRequests: 1 }, { paused: true }]) {
      const { rpc, caller, asset } = await parkedWith([{ nextUnused: 1, freeLen: 0 }], opts);
      expect(await getReloadParkedInstructions({ rpc, caller, asset })).toEqual([]);
    }
  });
});

describe("setting aside what waited too long", () => {
  const w = STRAND_AFTER_SECS;
  it("counts the wait as the program's strand_due: from the latest of its start, the last unpause and the end of the last freeze", () => {
    const at = (resumedAt: bigint, frozenUntil: bigint) => ({ resumedAt, frozenUntil });
    expect(strandDue(1_000n, at(0n, 0n), 1_000n + w - 1n)).toBe(false);
    expect(strandDue(1_000n, at(0n, 0n), 1_000n + w)).toBe(true);
    expect(strandDue(1_000n, at(5_000n, 0n), 5_000n)).toBe(false);
    expect(strandDue(1_000n, at(5_000n, 0n), 5_000n + w - 1n)).toBe(false);
    expect(strandDue(1_000n, at(5_000n, 0n), 5_000n + w)).toBe(true);
    expect(strandDue(1_000n, at(0n, 9_000n), 9_000n + w - 1n)).toBe(false);
    expect(strandDue(1_000n, at(0n, 9_000n), 9_000n + w)).toBe(true);
    expect(strandDue(10_000n, at(2_000n, 3_000n), 10_000n + w)).toBe(true);
    // Never due while frozen, since the freeze's end is ahead of now.
    expect(strandDue(0n, at(0n, 20_000n), 19_999n)).toBe(false);
  });

  async function waiting(status: number, { waitingSince = 1_000n, now = 1_000n + w, resumedAt = 0n, frozenUntil = 0n, paused = false, pendingRequests = 0, keeper = NO_KEY as Address } = {}) {
    const caller = await generateKeyPairSigner();
    const asset = (await generateKeyPairSigner()).address;
    const page = (await generateKeyPairSigner()).address;
    const accounts = await poolWith({ resumedAt, frozenUntil, paused, pendingRequests, keeper, leavingCount: 1, parkedCount: 1 });
    accounts.set(ROOT, { owner: VGACHA_PROGRAM_ADDRESS, data: rootBytes([page]) });
    accounts.set(page, { owner: VGACHA_PROGRAM_ADDRESS, data: pageBytes(0, [asset]) });
    accounts.set((await findPositionPda({ asset }))[0], { owner: VGACHA_PROGRAM_ADDRESS, data: positionBytes({ depositor: caller.address, asset, status, waitingSince }) });
    accounts.set(CLOCK, clockAt(now));
    return { rpc: fakeAccountsRpc(accounts), caller, asset };
  }
  it("returns a parked collectible to its owner once due by the chain's clock, never while paused or frozen", async () => {
    const strand = async (opts: Parameters<typeof waiting>[1]) => {
      const { rpc, caller, asset } = await waiting(PositionStatus.Parked, opts);
      return getStrandParkedInstructions({ rpc, caller, asset });
    };
    expect(await strand({ now: 1_000n + w - 1n })).toEqual([]);
    expect(await strand({})).toHaveLength(1);
    expect(await strand({ resumedAt: 1_500n })).toEqual([]);
    expect(await strand({ resumedAt: 1_500n, now: 1_500n + w })).toHaveLength(1);
    expect(await strand({ paused: true })).toEqual([]);
    expect(await strand({ frozenUntil: 1_000n + w + 1n })).toEqual([]);
  });
  it("sets aside a withdrawal once due with no draw pending, and at once for the pool's keeper", async () => {
    const strand = async (opts: Parameters<typeof waiting>[1], asKeeper = false) => {
      const { rpc, caller, asset } = await waiting(PositionStatus.Leaving, opts);
      if (!asKeeper) return getStrandLeavingInstructions({ rpc, caller, asset });
      // The same pool with the caller as its keeper.
      const k = await waiting(PositionStatus.Leaving, { ...opts, keeper: caller.address });
      return getStrandLeavingInstructions({ rpc: k.rpc, caller, asset: k.asset });
    };
    expect(await strand({ now: 1_000n + w - 1n })).toEqual([]);
    expect((await strand({})).length).toBeGreaterThan(0);
    expect((await strand({ now: 1_001n }, true)).length).toBeGreaterThan(0);
    expect(await strand({ pendingRequests: 1 })).toEqual([]);
    expect(await strand({ frozenUntil: 1_000n + w + 1n })).toEqual([]);
  });
});

describe("refunding a pull", () => {
  async function drawnPull(playerAta: "usable" | "missing" | "frozen") {
    const player = await generateKeyPairSigner();
    const accounts = await poolWith({});
    const request = (await generateKeyPairSigner()).address;
    accounts.set(request, { owner: VGACHA_PROGRAM_ADDRESS, data: pullBytes(player.address, [], { refund: 7n }) });
    if (playerAta !== "missing") accounts.set(await tokenAccountOf(player.address, USDC), tokenAccount(USDC, player.address, { frozen: playerAta === "frozen" }));
    return { rpc: fakeAccountsRpc(accounts), player, request };
  }
  it("pays a usable account of the player's, whoever sends it", async () => {
    const anyone = await generateKeyPairSigner();
    const { rpc, player, request } = await drawnPull("usable");
    const refund = await getRefundPullInstructions({ rpc, request, caller: anyone });
    expect(refund?.instructions).toHaveLength(1);
    expect(refund?.playerUsdc).toBe(await tokenAccountOf(player.address, USDC));
    expect(refund?.amount).toBe(7n);
  });
  it("is null for anyone else while the player's account is missing or cannot receive", async () => {
    const anyone = await generateKeyPairSigner();
    for (const state of ["missing", "frozen"] as const) {
      const { rpc, request } = await drawnPull(state);
      expect(await getRefundPullInstructions({ rpc, request, caller: anyone })).toBeNull();
    }
  });
  it("makes the player's own account when the player sends it: its associated one if missing, a new one if that cannot receive", async () => {
    const missing = await drawnPull("missing");
    const own = await getRefundPullInstructions({ rpc: missing.rpc, request: missing.request, caller: missing.player });
    expect(own?.instructions).toHaveLength(2);
    expect(createsAta(own!.instructions)).toBe(true);
    const frozen = await drawnPull("frozen");
    const fresh = await getRefundPullInstructions({ rpc: frozen.rpc, request: frozen.request, caller: frozen.player });
    expect(fresh?.instructions).toHaveLength(3);
    expect(fresh!.instructions[0]!.programAddress).toBe(NO_KEY); // create_account, then the token program's initialize
    expect(fresh!.instructions[1]!.programAddress).toBe(TOKEN_PROGRAM_ADDRESS);
    expect(fresh!.playerUsdc).not.toBe(await tokenAccountOf(frozen.player.address, USDC));
    expect(fresh!.instructions[2]!.accounts!.some((a) => a.address === fresh!.playerUsdc)).toBe(true);
  });
});

describe("the draw of a pull past its timeout", () => {
  const PAID_AT = 1_798_546_392n;
  /** The clock once the pull's round is out (its timeout and up to a round after it was paid). */
  const OUT = PAID_AT + 91n;
  const HOUR_LATE = PAID_AT + 90n + 3_600n;
  /**
   * A pull awaiting its draw, its time to be proven over at slot 100, paid before
   * an upgrade grew its account; the clock at slot 110 and `unix`, the cluster last restarted at `restart`.
   */
  async function latePull({ fields = {}, unix = OUT, restart = 0n }: { fields?: Record<string, unknown>; unix?: bigint; restart?: bigint } = {}) {
    const submitter = await generateKeyPairSigner();
    const page = await freshAddress();
    const occupants = await Promise.all(Array.from({ length: 3 }, freshAddress));
    const weights = [100n, 200n, 400n].map((usd) => WEIGHT_SCALE / (usd * 1_000_000n));
    const total = weights.reduce((a, b) => a + b, 0n);
    const pageSlots = 8;
    const accounts = await poolWith({ nextFulfillId: 4n, nextRequestId: 5n, activeCount: 3, totalWeight: total, pageSlots, fulfillTimeoutSecs: 90n, ...fields });
    accounts.set(ROOT, { owner: VGACHA_PROGRAM_ADDRESS, data: rootBytes([page], fenwick([total], MAX_PAGES)) });
    accounts.set(page, { owner: VGACHA_PROGRAM_ADDRESS, data: pageBytes(0, occupants, { tree: pageTree(weights, pageSlots) }) });
    const full = pullBytes(submitter.address, [], {
      id: 4n, count: 2, status: RequestStatus.Awaiting, alpha: new Uint8Array(32).fill(9), requestedAt: PAID_AT, requestedSlot: 90n, maxUnitPrice: 10n ** 15n, requestedCount: 2,
      fallbackSlot: 100n, fallbackWindow: 512n,
    });
    expect(full.length).toBe(getPullRequestSize());
    // As paid before the last fields were appended, with the fallback window and the reserved bytes missing.
    const request = (await generateKeyPairSigner()).address;
    accounts.set(request, { owner: VGACHA_PROGRAM_ADDRESS, data: full.subarray(0, full.length - 72) });
    // The clock at slot 110 and SlotHashes holding 110 down to 105.
    accounts.set(CLOCK, clockAt(unix, 110n));
    accounts.set(LAST_RESTART_SLOT, lastRestartAt(restart));
    accounts.set(SLOT_HASHES, slotHashes([110n, 109n, 108n, 107n, 106n, 105n]));
    return { accounts, submitter, request, page, occupants };
  }
  const signature = new Uint8Array(64).fill(7);
  const beaconSignature = async () => signature;
  const unavailable = async () => { throw new VGachaError("BEACON_UNAVAILABLE", "down"); };

  it("draws by the beacon, from the round fixed at payment, a pull shorter than the layout now", async () => {
    const { accounts, submitter, request, page, occupants } = await latePull();
    const { rpc, scans } = recordingAccountsRpc(accounts);
    const asked: bigint[] = [];
    const drawn = await getLateDrawInstructions({ rpc, submitter, beaconSignature: async (round) => { asked.push(round); return signature; } });
    expect(asked).toEqual([23_675_137n]);
    expect(drawn!.randomness).toEqual({ how: "beacon", round: 23_675_137n, signature });
    expect(drawn!.requestId).toBe(4n);
    expect(drawn!.collectibles).toHaveLength(2);
    expect(drawn!.collectibles.every((c) => occupants.includes(c))).toBe(true);
    const ix = drawn!.instructions[0]!;
    expect(parseFulfillBeaconInstruction(ix as never).data.signature).toEqual(signature);
    expect(ix.accounts!.some((a) => a.address === request)).toBe(true);
    expect(ix.accounts!.at(-1)!.address).toBe(page);
    // Found by its discriminator and id, not by the size of the layout now.
    expect(scans).toHaveLength(1);
    expect(scans[0]!.some((f) => f.dataSize != null)).toBe(false);
  });

  it("keeps to the beacon for an hour, and falls back to a slot hash only then and only without its signature", async () => {
    const early = await latePull({ unix: HOUR_LATE - 1n });
    await expect(getLateDrawInstructions({ rpc: fakeAccountsRpc(early.accounts), submitter: early.submitter, beaconSignature: unavailable })).rejects.toThrow(/down/);
    expect(await getLateDrawInstructions({ rpc: fakeAccountsRpc(early.accounts), submitter: early.submitter, beaconSignature: async () => null })).toBeNull();
    const late = await latePull({ unix: HOUR_LATE });
    const how = async (read: () => Promise<Uint8Array | null>) => (await getLateDrawInstructions({ rpc: fakeAccountsRpc(late.accounts), submitter: late.submitter, beaconSignature: read }))!.randomness.how;
    expect(await how(beaconSignature)).toBe("beacon");
    expect(await how(unavailable)).toBe("fallback");
    expect(await how(async () => null)).toBe("fallback");
    // A freeze that ended since keeps the hour for the beacon.
    const thawed = await latePull({ unix: HOUR_LATE, fields: { frozenUntil: HOUR_LATE - 1n } });
    await expect(getLateDrawInstructions({ rpc: fakeAccountsRpc(thawed.accounts), submitter: thawed.submitter, beaconSignature: unavailable })).rejects.toThrow(/down/);
  });

  it("draws by the fallback at once a pull paid near a cluster restart, asking the beacon nothing", async () => {
    const { accounts, submitter } = await latePull({ restart: 80n });
    const drawn = await getLateDrawInstructions({ rpc: fakeAccountsRpc(accounts), submitter, beaconSignature: unavailable });
    expect(drawn!.randomness).toMatchObject({ how: "fallback", slot: 110n });
  });

  it("builds nothing while the guardian's freeze holds (the program refuses it, Frozen)", async () => {
    const frozen = await latePull({ fields: { frozenUntil: OUT + 1n } });
    const { rpc, scans } = recordingAccountsRpc(frozen.accounts);
    expect(await getLateDrawInstructions({ rpc, submitter: frozen.submitter, beaconSignature })).toBeNull();
    expect(scans).toHaveLength(0);
    // The freeze over by the chain's clock: drawn.
    const over = await latePull({ fields: { frozenUntil: OUT } });
    expect(await getLateDrawInstructions({ rpc: fakeAccountsRpc(over.accounts), submitter: over.submitter, beaconSignature })).not.toBeNull();
  });

  it("reads the root and asks the beacon only once the pull's round is out", async () => {
    const { m } = await stockedPool({ nextFulfillId: 3n, nextRequestId: 4n, fulfillTimeoutSecs: 90n });
    const request = await freshAddress();
    m.set(LAST_RESTART_SLOT, lastRestartAt(0n));
    m.set(request, { owner: VGACHA_PROGRAM_ADDRESS, data: pullBytes(await freshAddress(), [], { id: 3n, status: RequestStatus.Awaiting, requestedAt: PAID_AT, fallbackSlot: 10_000n, count: 1 }) });
    const nothingYet = async (unix: bigint, slot: bigint) => {
      m.set(CLOCK, clockAt(unix, slot));
      const { rpc, calls } = recordingAccountsRpc(m);
      expect(await getLateDrawInstructions({ rpc, submitter: await generateKeyPairSigner(), beaconSignature: unavailable })).toBeNull();
      // The config, the clock and the last restart, then the scan for the queue head: nothing more.
      expect([calls.getMultipleAccounts, calls.getProgramAccounts]).toEqual([1, 1]);
    };
    await nothingYet(PAID_AT + 1n, 9_000n);
    await nothingYet(OUT - 1n, 9_000n); // still to be proven, to the last second
    await nothingYet(OUT - 1n, 20_000n); // too late to be proven by slots, its round not out
  });
});

describe("reclaiming rent the root and pages hold above their minimum", () => {
  async function poolOfPages(rootLamports: bigint, pageLamports: bigint[], fields: Record<string, unknown> = {}) {
    const feePayer = await generateKeyPairSigner();
    const accounts = await poolWith({ pageSlots: 4096, ...fields });
    const pages = await Promise.all(pageLamports.map(freshAddress));
    accounts.set(ROOT, { owner: VGACHA_PROGRAM_ADDRESS, data: rootBytes(pages), lamports: rootLamports });
    for (const [i, l] of pageLamports.entries()) accounts.set(pages[i]!, { owner: VGACHA_PROGRAM_ADDRESS, data: pageBytes(i, []), lamports: l });
    accounts.set(CLOCK, clockAt(1_000n));
    return { rpc: fakeAccountsRpc(accounts), feePayer, pages };
  }
  const pageMin = rentOf(getPageSize()), rootMin = rentOf(getRootSize());
  const pagesOf = (ix: Instruction) => ix.accounts!.slice(3).map((a) => a.address);
  it("builds nothing while every account is at or under its minimum", async () => {
    const { rpc, feePayer } = await poolOfPages(rootMin, [pageMin, pageMin - 5n, pageMin]);
    expect((await getReclaimRentInstructions({ rpc, feePayer })).transactions).toEqual([]);
  });
  it("takes the root's excess alone, with no page named", async () => {
    const { rpc, feePayer } = await poolOfPages(rootMin + 1n, [pageMin, pageMin]);
    const txs = (await getReclaimRentInstructions({ rpc, feePayer })).transactions;
    expect(txs).toHaveLength(1);
    expect(txs[0]).toHaveLength(1);
    expect(pagesOf(txs[0]![0]!)).toEqual([]);
  });
  it.each(VERSIONS)("names only the pages above their minimum, each once and writable, in packed transactions the network takes (version %i)", async (version) => {
    // 150 pages after a rent cut, every other one above its minimum.
    const lamports = Array.from({ length: 150 }, (_, i) => (i % 2 ? pageMin + 1_000n * BigInt(i) : pageMin));
    const { rpc, feePayer, pages } = await poolOfPages(rootMin + 7n, lamports);
    const txs = (await getReclaimRentInstructions({ rpc, feePayer, version })).transactions;
    expect(txs.length).toBeGreaterThan(1);
    // Version 1: as many pages as 64 accounts allow (config, root, rent fund, program and fee payer besides).
    if (version === 1) expect(pagesOf(txs[0]![0]!)).toHaveLength(MAX_TRANSACTION_ACCOUNTS - 5);
    const named = txs.flatMap((t) => { expect(t).toHaveLength(1); expectSendable(t, feePayer, version); return pagesOf(t[0]!); });
    expect(named).toEqual(pages.filter((_, i) => i % 2));
    for (const t of txs) {
      const ix = t[0]!;
      expect(ix.programAddress).toBe(VGACHA_PROGRAM_ADDRESS);
      expect(ix.accounts![1]!.address).toBe(ROOT);
      expect(ix.accounts!.slice(3).every((a) => a.role === AccountRole.WRITABLE)).toBe(true);
    }
  });
  it("builds nothing while the pool is frozen (the program refuses it)", async () => {
    const { rpc, feePayer } = await poolOfPages(rootMin + 1_000n, [pageMin + 1_000n], { frozenUntil: 5_000n });
    expect((await getReclaimRentInstructions({ rpc, feePayer })).transactions).toEqual([]);
  });
});

describe("the pool's keeper refills", () => {
  it("takes the rent fund's surplus first, and refills from fees only once it is spent", async () => {
    const { m, keeper } = await stockedPool();
    const keeperSigner = { ...(await generateKeyPairSigner()), address: keeper } as never;
    // The fund holds five pages' rent, above its reserve.
    expect(await getRefillKeeperInstructions({ rpc: fakeAccountsRpc(m), keeper: keeperSigner, amount: 3_000_000n })).toBeNull();
    const take = await getTakeRentSurplusInstructions({ rpc: fakeAccountsRpc(m), keeper });
    expect(take?.amount).toBe(rentOf(getPageSize()) + 2n * 1_000_000n); // to its floor and one margin
    // At its reserve: no surplus, and the refill pays the least of the ask, the allowance and the fees owed.
    m.set((await findRentFundPda())[0], { owner: NO_KEY, data: new Uint8Array(0), lamports: rentOf(getPageSize()) * 2n });
    expect(await getTakeRentSurplusInstructions({ rpc: fakeAccountsRpc(m), keeper })).toBeNull();
    expect((await getRefillKeeperInstructions({ rpc: fakeAccountsRpc(m), keeper: keeperSigner, amount: 30_000_000n }))?.amount).toBe(5_000_000n);
    // A keeper over its floor, another wallet, or a paused pool: refused.
    expect(await getTakeRentSurplusInstructions({ rpc: fakeAccountsRpc(m), keeper: await freshAddress() })).toBeNull();
    m.set(keeper, { owner: NO_KEY, data: new Uint8Array(0), lamports: 10n ** 12n });
    expect(await getRefillKeeperInstructions({ rpc: fakeAccountsRpc(m), keeper: keeperSigner, amount: 1n })).toBeNull();
    const paused = await stockedPool({ paused: true });
    expect(await getTakeRentSurplusInstructions({ rpc: fakeAccountsRpc(paused.m), keeper: paused.keeper })).toBeNull();
  });

  it("refills in the same transaction as a take that spends the whole surplus, not with part of it left", async () => {
    const { m, keeper } = await stockedPool();
    const keeperSigner = { ...(await generateKeyPairSigner()), address: keeper } as never;
    const fund = (await findRentFundPda())[0];
    const setFund = (lamports: bigint) => m.set(fund, { owner: NO_KEY, data: new Uint8Array(0), lamports });
    // The fund's reserve: the most it can hold with no surplus to take.
    let lo = 0n, hi = 10n ** 12n;
    while (lo + 1n < hi) {
      const mid = (lo + hi) / 2n;
      setFund(mid);
      if (await getTakeRentSurplusInstructions({ rpc: fakeAccountsRpc(m), keeper })) hi = mid; else lo = mid;
    }
    // A small surplus over the reserve, which alone does not bring the keeper to its floor.
    setFund(lo + 1_000n);
    expect(await getRefillKeeperInstructions({ rpc: fakeAccountsRpc(m), keeper: keeperSigner, amount: 30_000_000n })).toBeNull();
    // Taking all of it first: the refill follows in the same transaction.
    expect((await getRefillKeeperInstructions({ rpc: fakeAccountsRpc(m), keeper: keeperSigner, amount: 30_000_000n, surplusTaken: 1_000n }))?.amount).toBe(5_000_000n);
    // Taking part of it: still refused (RentSurplusFirst).
    expect(await getRefillKeeperInstructions({ rpc: fakeAccountsRpc(m), keeper: keeperSigner, amount: 30_000_000n, surplusTaken: 999n })).toBeNull();
    // More than the surplus: a caller error.
    await expect(getRefillKeeperInstructions({ rpc: fakeAccountsRpc(m), keeper: keeperSigner, amount: 1n, surplusTaken: 1_001n })).rejects.toMatchObject({ code: "INVALID_OPTIONS" });
  });
});
