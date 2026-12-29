// Parity with the JavaScript client the SDK replaced: from one pool's chain
// state (test/pool-fixture.ts), each SDK builder makes the instruction the
// client made for the same inputs, recorded before the client was removed
// (fixtures/parity/instructions.json, see golden.ts): the same program, the
// same accounts with the same roles, and the same data, byte for byte. Where
// the SDK differs on purpose, the test says so and why.
import { describe, expect, it } from "vitest";
import {createNoopSigner, isWritableRole, type Address,
} from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import {
  ACC_SCALE, BPF_LOADER_UPGRADEABLE_ADDRESS, CollectibleKind, VGACHA_PROGRAM_ADDRESS, MPL_CORE_PROGRAM_ADDRESS, PositionStatus, RequestStatus, WEIGHT_SCALE,
  findAllowedPda, findAuthorityPda, findConfigPda, findOwedPda, findPositionPda, findRentFundPda, findRequestPda, findPlayerStatePda, findVaultPda,
  getClaimInstructions, getClaimManyInstructions, getClaimOwedInstructions, getDepositManyInstructions, getEndRepriceWindowInstruction,
  getEvictBlockedInstructions, getFinishWithdrawInstructions, getFulfillPullInstructions, getGrowAccountInstruction, getLateDrawInstructions,
  getOpenRepriceWindowInstructionAsync, getOwedEncoder, getPageSize, getPullInstructions, getReclaimRentInstructions, getRefillKeeperInstructions, getTakeRentSurplusInstructions,
  getRefundPullInstructions, getRelistInstructions, getRestInstructions, getPlayerStateEncoder, getRootSize, getSetKeeperInstructionAsync, getSetValueInstructions,
  getSettleInstructions, getStrandLeavingInstructions, getStrandParkedInstructions, getSweepFeesInstructions, getTakeRentSurplusInstructionAsync,
  getWithdrawManyInstructions, metadataAddress, planPages, pnftTransferAccounts, ruleSetOf, TOKEN_METADATA_PROGRAM_ADDRESS, tokenAccountOf, tokenRecordAddress,
} from "../src/index.js";
import {
  allowedBytes, CLOCK, clockAt, configBytes, coreAsset, enc, fakeAccountsRpc, fenwick, fixedAddress, NO_KEY, pageBytes, pageTree, positionBytes, pullBytes, RENT, rentOf,
  rentSysvar, rootBytes, SLOT_HASHES, slotHashes, tokenAccount, type Stored,
} from "./pool-fixture.js";
import { goldens, instructionView as kitView, type InstructionView as View } from "./golden.js";
import { hex } from "./helpers.js";

const PROGRAM = VGACHA_PROGRAM_ADDRESS;
const USD = 1_000_000n;
/** What the client built for the same inputs. */
const g = goldens(new URL("./fixtures/parity/instructions.json", import.meta.url));
const signer = (a: Address) => createNoopSigner(a);

/** Only the program's own instructions. */
const ofPool = (list: View[]): View[] => list.filter((x) => x.program === PROGRAM);

// ------------------------------------------------------------------ the pool

let n = 0;
const addr = () => fixedAddress(`parity ${++n}`);
const now = BigInt(Math.floor(Date.now() / 1000));
const PAGE_SLOTS = 4;

// Everyone and everything in the pool, the same on every run (the recorded instructions name them). Each test builds its own copy of the accounts.
const who = {
  admin: await addr(), usdc: await addr(), treasury: await addr(), pricer: await addr(), keeper: await addr(), root: await addr(),
  page0: await addr(), page1: await addr(), depositor: await addr(), depositor2: await addr(), player: await addr(), puller: await addr(), stranger: await addr(),
  collection: await addr(), ruleSet: await addr(),
  // In the draw: A1 Core Live, A2 pNFT Live, A3 Core Leaving, A4 Core Live under the resting line (page 0); A5 Core Live, taken away by its issuer (page 1).
  a1: await addr(), a2: await addr(), a3: await addr(), a4: await addr(), a5: await addr(),
  // Out of it: A6 held for the player, A7 parked; S1 and S2 drawn in a pull, not settled; C1 (Core) and P1 (pNFT) in the depositor's wallet.
  a6: await addr(), a7: await addr(), s1: await addr(), s2: await addr(), c1: await addr(), p1: await addr(),
  drawnRequest: await addr(), awaitingRequest: await addr(),
};
const [authority] = await findAuthorityPda();
const values: Record<string, bigint> = { a1: 100n * USD, a2: 200n * USD, a3: 300n * USD, a4: 3n * USD, a5: 50n * USD };
const weight = (k: string) => WEIGHT_SCALE / values[k]!;
const page0Weights = ["a1", "a2", "a3", "a4"].map(weight);
const page1Weights = ["a5"].map(weight);
const totalWeight = [...page0Weights, ...page1Weights].reduce((a, b) => a + b, 0n);

/** Token Metadata bytes: a verified collection and a rule set. */
function metadataBytes(mint: Address, collection: Address, ruleSet: Address) {
  const parts: number[] = [4, ...enc.encode(NO_KEY), ...enc.encode(mint)];
  for (let i = 0; i < 3; i++) parts.push(0, 0, 0, 0); // name, symbol, uri
  parts.push(0, 0); // seller fee
  parts.push(0); // no creators
  parts.push(1, 1); // primary sale, mutable
  parts.push(0); // no edition nonce
  parts.push(1, 4); // token standard: ProgrammableNonFungible
  parts.push(1, 1, ...enc.encode(collection)); // verified collection
  parts.push(0, 0); // no uses, no collection details
  parts.push(1, 0, 1, ...enc.encode(ruleSet)); // programmable config V1 with a rule set
  return Uint8Array.from(parts);
}
/** A Core collection with no plugins. */
const coreCollection = (): Stored => ({ owner: MPL_CORE_PROGRAM_ADDRESS, data: Uint8Array.from([5, ...enc.encode(NO_KEY), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]) });
/** A mint of supply 1. */
const mintAccount = (): Stored => { const d = new Uint8Array(82); new DataView(d.buffer).setBigUint64(36, 1n, true); d[44] = 0; d[45] = 1; return { owner: TOKEN_PROGRAM_ADDRESS, data: d }; };

/** The pool's accounts, the config with `fields` changed. */
async function world(fields: Record<string, unknown> = {}): Promise<Map<string, Stored>> {
  const m = new Map<string, Stored>();
  const program = (data: Uint8Array, lamports?: bigint): Stored => ({ owner: PROGRAM, data, lamports });
  m.set((await findConfigPda())[0], program(configBytes({
    admin: who.admin, usdcMint: who.usdc, treasury: who.treasury, priceAuthority: who.pricer, root: who.root, pageSlots: PAGE_SLOTS,
    premiumBps: 500, protocolFeeBps: 200, minValue: USD, maxValue: 100_000n * USD, fulfillTimeoutSecs: 60n, activeCount: 5, totalWeight,
    accPerPosition: 5n * USD * ACC_SCALE, nextRequestId: 8n, nextFulfillId: 7n, minFreeCollectibles: 1, minEntryValue: 10n * USD,
    keeper: who.keeper, keeperMargin: USD, keeperAllowance: 2n * USD, keeperAllowanceMax: 5n * USD, keeperShareBps: 100, feesOwed: 10n * USD,
    leavingCount: 1, leavingSince: now - 10_000n, parkedCount: 1, parkedSince: now - 10_000n, heldCount: 1, settingsVersion: 3, ...fields,
  })));
  m.set(who.root, program(rootBytes([who.page0, who.page1], fenwick([page0Weights.reduce((a, b) => a + b, 0n), page1Weights[0]!], 4096)), rentOf(getRootSize()) + 7_000n));
  m.set(who.page0, program(pageBytes(0, [who.a1, who.a2, who.a3, who.a4], { tree: pageTree(page0Weights, PAGE_SLOTS) }), rentOf(getPageSize()) + 5_000n));
  m.set(who.page1, program(pageBytes(1, [who.a5], { tree: pageTree(page1Weights, PAGE_SLOTS) }), rentOf(getPageSize())));
  const position = async (asset: Address, f: Record<string, unknown>) =>
    m.set((await findPositionPda({ asset }))[0], program(positionBytes({ depositor: who.depositor, asset, collection: who.collection, ...f })));
  await position(who.a1, { value: values.a1, weight: weight("a1"), page: 0, slot: 0, status: PositionStatus.Live });
  await position(who.a2, { value: values.a2, weight: weight("a2"), page: 0, slot: 1, status: PositionStatus.Live, kind: CollectibleKind.Pnft });
  await position(who.a3, { value: values.a3, weight: weight("a3"), page: 0, slot: 2, status: PositionStatus.Leaving, waitingSince: now - 10_000n });
  await position(who.a4, { value: values.a4, weight: weight("a4"), page: 0, slot: 3, status: PositionStatus.Live });
  await position(who.a5, { value: values.a5, weight: weight("a5"), page: 1, slot: 0, status: PositionStatus.Live });
  await position(who.a6, { depositor: who.player, status: PositionStatus.Held });
  await position(who.a7, { status: PositionStatus.Parked, waitingSince: now - 10_000n });
  await position(who.s1, { depositor: who.depositor2, status: PositionStatus.Live });
  await position(who.s2, { status: PositionStatus.Live });
  // The collectibles: in custody, gone (A5), in the wallet (C1, P1).
  for (const a of [who.a1, who.a3, who.a4, who.a6, who.a7, who.s1, who.s2]) m.set(a, coreAsset(authority, who.collection));
  m.set(who.a5, coreAsset(who.stranger, who.collection));
  m.set(who.c1, coreAsset(who.depositor, who.collection));
  m.set(who.collection, coreCollection());
  m.set((await findAllowedPda({ collection: who.collection }))[0], program(allowedBytes(who.collection)));
  for (const mint of [who.a2, who.p1]) {
    m.set(mint, mintAccount());
    m.set(await metadataAddress(mint), { owner: TOKEN_METADATA_PROGRAM_ADDRESS, data: metadataBytes(mint, who.collection, who.ruleSet) });
  }
  m.set(await tokenAccountOf(authority, who.a2), tokenAccount(who.a2, authority, { amount: 1n }));
  m.set(await tokenAccountOf(who.depositor, who.p1), tokenAccount(who.p1, who.depositor, { amount: 1n }));
  // USDC accounts: the second depositor's frozen by the issuer.
  for (const [owner, amount] of [[who.depositor, 0n], [who.player, 0n], [who.puller, 1_000n * USD], [who.keeper, 0n]] as const) {
    m.set(await tokenAccountOf(owner, who.usdc), tokenAccount(who.usdc, owner, { amount }));
  }
  m.set(await tokenAccountOf(who.depositor2, who.usdc), tokenAccount(who.usdc, who.depositor2, { frozen: true }));
  m.set(who.puller, { owner: NO_KEY, data: new Uint8Array(0), lamports: 10_000_000_000n });
  m.set((await findPlayerStatePda({ player: who.puller }))[0], program(new Uint8Array(getPlayerStateEncoder().encode({ nextNonce: 3n, bump: 255 }))));
  m.set((await findOwedPda({ depositor: who.depositor }))[0], program(new Uint8Array(getOwedEncoder().encode({ depositor: who.depositor, amount: 4n * USD, bump: 255, reserved: new Uint8Array(32) }))));
  m.set((await findRentFundPda())[0], { owner: NO_KEY, data: new Uint8Array(0), lamports: rentOf(getPageSize()) * 3n });
  m.set((await findVaultPda())[0], tokenAccount(who.usdc, authority, { amount: 100n * USD }));
  // Pulls: one drawn (S1, S2; a refund owed), one awaiting its draw, hours past its timeout and slot 100.
  m.set(who.drawnRequest, program(pullBytes(who.player, [who.s1, who.s2], { id: 6n, refund: 3n * USD, price: 20n * USD })));
  m.set(who.awaitingRequest, program(pullBytes(who.player, [], {
    id: 7n, count: 2, requestedCount: 2, status: RequestStatus.Awaiting, alpha: new Uint8Array(32).fill(9), requestedSlot: 90n, maxUnitPrice: 10n ** 15n,
    fallbackSlot: 100n, fallbackWindow: 512n,
  })));
  // Sysvars: the clock at slot 110 now, SlotHashes from 110 down to 105, Rent.
  m.set(CLOCK, clockAt(now, 110n));
  m.set(SLOT_HASHES, slotHashes([110n, 109n, 108n, 107n, 106n, 105n]));
  m.set(RENT, rentSysvar());
  return m;
}

/** A Kit RPC over a world. */
async function readers(fields: Record<string, unknown> = {}) {
  const accounts = await world(fields);
  return { accounts, rpc: fakeAccountsRpc(accounts) };
}

// ------------------------------------------------------------------ players and depositors

describe("the same instructions as the JavaScript client", () => {
  it("request_pull: the same request, nonce, maximum and tip", async () => {
    const { rpc } = await readers({ leavingCount: 0, parkedCount: 0 });
    const tip = 12_345n;
    const ours = await getPullInstructions({ rpc, player: signer(who.puller), count: 3, tip });
    expect(ours.instructions.map(kitView)).toEqual(g("request_pull"));
    expect(ours.request).toBe(g("request_pull: request"));
    expect([ours.nonce, ours.maxUnitPrice, ours.marginBps, ours.unitPrice, ours.expectedTotal, ours.inBand])
      .toEqual(g("request_pull: nonce, maximum, margin, price, expected total, in band"));
    // A price the player was shown, lower and higher than the live one.
    for (const [i, shown] of [ours.unitPrice / 2n, ours.unitPrice * 2n].entries()) {
      const o = await getPullInstructions({ rpc, player: signer(who.puller), count: 1, tip, shownUnitPrice: shown });
      expect(o.instructions.map(kitView)).toEqual(g(`request_pull, shown price ${i ? "higher" : "lower"}`));
      expect([o.maxUnitPrice, o.inBand]).toEqual(g(`request_pull, shown price ${i ? "higher" : "lower"}: maximum, in band`));
    }
  });

  it("request_pull refused before signing: the figures to tell the player in the error's context", async () => {
    const refused = async (fields: Record<string, unknown>, player: Address, count = 1) => {
      const { rpc } = await readers({ leavingCount: 0, parkedCount: 0, ...fields });
      return getPullInstructions({ rpc, player: signer(player), count }).then(() => null, (e) => e);
    };
    // The player holds no USDC.
    const usdc = await refused({}, who.player);
    expect(usdc.code).toBe("NOT_ENOUGH_USDC");
    expect(usdc.context.held).toBe(0n);
    expect(usdc.context.maxTotal).toBeGreaterThan(0n);
    const frozen = await refused({ frozenUntil: now + 3_600n }, who.puller);
    expect([frozen.code, frozen.context.until]).toEqual(["POOL_FROZEN", now + 3_600n]);
    const small = await refused({ minFreeCollectibles: 50 }, who.puller);
    expect([small.code, small.context.minFreeCollectibles, small.context.free]).toEqual(["POOL_TOO_SMALL", 50, 5]);
    const many = await refused({}, who.puller, 9);
    expect([many.code, many.context.free]).toEqual(["NOT_ENOUGH_COLLECTIBLES", 5]);
    // SOL short: the puller's lamports below what the pull sets aside.
    const { accounts } = await readers({ leavingCount: 0, parkedCount: 0 });
    accounts.set(who.puller, { owner: NO_KEY, data: new Uint8Array(0), lamports: 1_000n });
    const sol = await getPullInstructions({ rpc: fakeAccountsRpc(accounts), player: signer(who.puller), count: 1 }).then(() => null, (e) => e);
    expect([sol.code, sol.context.lamports]).toEqual(["NOT_ENOUGH_SOL", 1_000n]);
    expect(sol.context.needs).toBeGreaterThan(1_000n);
  });

  it("refund_pull: paid to the player's USDC account, whoever sends it", async () => {
    const { rpc } = await readers();
    const ours = await getRefundPullInstructions({ rpc, request: who.drawnRequest, caller: signer(who.keeper) });
    expect(ours!.instructions.map(kitView)).toEqual(g("refund_pull"));
    expect(ours!.amount).toBe(g("refund_pull: amount"));
  });

  it("settle: each draw, the Owed account for a depositor whose USDC account cannot receive", async () => {
    const { rpc } = await readers();
    const ours = (await getSettleInstructions({ rpc, request: who.drawnRequest, settler: signer(who.keeper), indexes: [0, 1] })).transactions;
    expect(ours.flat().map(kitView)).toEqual(g("settle"));
    // The frozen account's depositor is paid into its Owed account.
    const [owed] = await findOwedPda({ depositor: who.depositor2 });
    expect(ours.flat()[0]!.accounts!.some((a) => a.address === owed)).toBe(true);
  });

  it("relist: a collectible held for its winner", async () => {
    const { rpc } = await readers();
    const ours = await getRelistInstructions({ rpc, owner: signer(who.player), asset: who.a6 });
    expect(ours.map(kitView)).toEqual(g("relist"));
  });

  it("deposit and deposit_pnft: the collection, and a pNFT's Token Metadata accounts with its rule set", async () => {
    const { rpc } = await readers();
    const ours = await getDepositManyInstructions({ rpc, depositor: signer(who.depositor), assets: [who.c1, who.p1], acceptMin: 7n });
    expect(ours.skipped).toEqual([]);
    expect(ours.transactions.flat().map(kitView)).toEqual(g("deposit and deposit_pnft"));
    // Each collectible its own least value (`acceptMins`), as the client took it per collectible; the others `acceptMin`.
    const mins = await getDepositManyInstructions({ rpc, depositor: signer(who.depositor), assets: [who.c1, who.p1], acceptMin: 7n, acceptMins: new Map([[who.c1, 11n]]) });
    expect(mins.transactions.flat().map(kitView)).toEqual(g("deposit and deposit_pnft, each its own least value"));
    await expect(getDepositManyInstructions({ rpc, depositor: signer(who.depositor), assets: [who.c1], acceptMins: new Map([[who.c1, -1n]]) })).rejects.toMatchObject({ code: "INVALID_OPTIONS" });
  });

  it("withdraw: one in the draw (Core and pNFT) with its page; one parked, at once", async () => {
    const { rpc } = await readers();
    const assets = [who.a1, who.a2, who.a7];
    const ours = await getWithdrawManyInstructions({ rpc, owner: signer(who.depositor), assets });
    const theirIxs = ofPool(g("withdraw_many"));
    const ourIxs = ofPool(ours.transactions.flat().map(kitView));
    expect(ourIxs).toHaveLength(3);
    // On purpose: a pNFT in the draw only becomes Leaving, so the SDK names no
    // Token Metadata accounts for it (the program reads them only when the
    // collectible moves, in finish_withdraw); the client added them anyway.
    expect(ourIxs[1]).toEqual({ ...theirIxs[1], accounts: theirIxs[1]!.accounts.slice(0, ourIxs[1]!.accounts.length) });
    expect(theirIxs[1]!.accounts).toHaveLength(ourIxs[1]!.accounts.length + 11);
    expect([ourIxs[0], ourIxs[2]]).toEqual([theirIxs[0], theirIxs[2]]);
  });

  it("claim and claim_many: the page and position of each collectible", async () => {
    const { rpc } = await readers();
    expect(ofPool((await getClaimInstructions({ rpc, owner: signer(who.depositor), asset: who.a1 })).map(kitView))).toEqual(ofPool(g("claim")));
    const ours = await getClaimManyInstructions({ rpc, owner: signer(who.depositor), assets: [who.a1, who.a2, who.a4, who.a7] });
    expect(ofPool(ours.transactions.flat().map(kitView))).toEqual(ofPool(g("claim_many")));
    expect(ours.skipped.map((s) => s.asset)).toEqual(g("claim_many: skipped"));
  });

  it("claim_owed: what the Owed account keeps, to the depositor's USDC account", async () => {
    const { rpc } = await readers();
    const ours = await getClaimOwedInstructions({ rpc, owner: signer(who.depositor) });
    expect(ours.map(kitView)).toEqual(g("claim_owed"));
  });
});

// ------------------------------------------------------------------ keepers

describe("the same keeper instructions as the JavaScript client", () => {
  it("finish_withdraw and strand_leaving: a Leaving withdrawal", async () => {
    const { rpc } = await readers();
    expect((await getFinishWithdrawInstructions({ rpc, caller: signer(who.keeper), asset: who.a3 })).map(kitView)).toEqual(g("finish_withdraw"));
    const ours = await getStrandLeavingInstructions({ rpc, caller: signer(who.keeper), asset: who.a3 });
    // On purpose: the SDK creates the depositor's USDC account only when it is missing (it exists here), the client always.
    expect(ofPool(ours.map(kitView))).toEqual(ofPool(g("strand_leaving")));
  });

  it("evict_blocked and rest: a collectible taken away, one under the resting line", async () => {
    const { rpc } = await readers();
    expect(ofPool((await getEvictBlockedInstructions({ rpc, caller: signer(who.keeper), asset: who.a5 })).map(kitView))).toEqual(ofPool(g("evict_blocked")));
    expect(ofPool((await getRestInstructions({ rpc, caller: signer(who.keeper), asset: who.a4 })).map(kitView))).toEqual(ofPool(g("rest")));
  });

  it("strand_parked, sweep_fees, reclaim_rent", async () => {
    const { rpc } = await readers();
    expect((await getStrandParkedInstructions({ rpc, caller: signer(who.keeper), asset: who.a7 })).map(kitView))
      .toEqual(g("strand_parked"));
    const ours = await getSweepFeesInstructions({ rpc });
    expect(ours!.instructions.map(kitView)).toEqual(g("sweep_fees"));
    expect(ours!.amount).toBe(g("sweep_fees: amount"));
    const back = (await getReclaimRentInstructions({ rpc, feePayer: signer(who.keeper) })).transactions;
    expect(back.flat().map(kitView)).toEqual(g("reclaim_rent"));
  });

  it("set_value, the reprice window, refill_keeper, take_rent_surplus, set_keeper, grow_account", async () => {
    const { rpc } = await readers();
    expect((await getSetValueInstructions({ rpc, asset: who.a1, value: 120n * USD, priceAuthority: signer(who.pricer), root: who.root, page: who.page0 })).map(kitView))
      .toEqual(g("set_value"));
    expect(kitView(await getOpenRepriceWindowInstructionAsync({ priceAuthority: signer(who.pricer) })))
      .toEqual(g("open_reprice_window"));
    expect(kitView(getEndRepriceWindowInstruction({ priceAuthority: signer(who.pricer), config: (await findConfigPda())[0] })))
      .toEqual(g("end_reprice_window"));
    // The rent fund holds a surplus, so the program refuses refill_keeper (RentSurplusFirst), and take_rent_surplus goes first.
    expect(await getRefillKeeperInstructions({ rpc, keeper: signer(who.keeper), amount: 2n * USD })).toBeNull();
    expect((await getTakeRentSurplusInstructions({ rpc, keeper: who.keeper }))?.amount).toBeGreaterThan(0n);
    // Once the fund is at its reserve, the refill is the client's.
    const { accounts: spent } = await readers();
    spent.set((await findRentFundPda())[0], { owner: NO_KEY, data: new Uint8Array(0), lamports: rentOf(getPageSize()) * 2n });
    expect((await getRefillKeeperInstructions({ rpc: fakeAccountsRpc(spent), keeper: signer(who.keeper), amount: 2n * USD }))!.instructions.map(kitView)).toEqual(g("refill_keeper"));
    expect(kitView(await getTakeRentSurplusInstructionAsync({ keeper: signer(who.keeper), amount: 9n })))
      .toEqual(g("take_rent_surplus"));
    expect(kitView(await getSetKeeperInstructionAsync({ admin: signer(who.admin), keeper: who.keeper, margin: 7n, shareBps: 150, allowanceMax: 8n })))
      .toEqual(g("set_keeper"));
    const target = (await findPositionPda({ asset: who.a1 }))[0];
    expect(kitView(getGrowAccountInstruction({ payer: signer(who.keeper), target })))
      .toEqual(g("grow_account"));
  });

  it("add_page: a new page once the last is full, the same instructions but for its fresh address", async () => {
    // Full: page 1 has no slot left.
    const { accounts } = await readers();
    accounts.set(who.page1, { owner: PROGRAM, data: pageBytes(1, [who.a5, who.a5, who.a5, who.a5]) });
    const ours = await (await planPages({ rpc: fakeAccountsRpc(accounts), payer: signer(who.keeper) })).next();
    // The new page's address is a fresh key each time, so it is named "PAGE" here.
    const fresh = (v: View, page: string) => ({ ...v, accounts: v.accounts.map((a) => (a.address === page ? { ...a, address: "PAGE" } : a)) });
    expect(ours!.instructions.map(kitView).map((v) => fresh(v, ours!.page))).toEqual(g("add_page"));
  });

  it("fulfill_fallback: the same seed, pages and draws", async () => {
    const { rpc } = await readers({ leavingCount: 0, parkedCount: 0 });
    const ours = await getLateDrawInstructions({ rpc, submitter: signer(who.keeper), beaconSignature: async () => null });
    expect(ours!.instructions.map(kitView)).toEqual(g("fulfill_fallback"));
    expect(ours!.collectibles).toEqual(g("fulfill_fallback: collectibles drawn"));
    if (ours!.randomness.how !== "fallback") throw new Error("drawn by the beacon, whose signature could not be had");
    expect([ours!.randomness.slot, hex(ours!.randomness.hash), ours!.plan.charged]).toEqual(g("fulfill_fallback: seed slot, seed hash, charged"));
  });

  it("fulfill_pull: the proof and the pages after the named accounts", async () => {
    const proof = Uint8Array.from({ length: 80 }, (_, i) => i);
    const ours = await getFulfillPullInstructions({ submitter: signer(who.keeper), root: who.root, request: who.awaitingRequest, proof, pages: [who.page1, who.page0] });
    expect(ours.map(kitView)).toEqual(g("fulfill_pull"));
  });
});

// ------------------------------------------------------------------ helpers both have

describe("the same accounts and helpers as the JavaScript client", () => {
  it("derives the same addresses", async () => {
    const ours = [
      (await findConfigPda())[0], authority, (await findVaultPda())[0], (await findRentFundPda())[0], (await findPositionPda({ asset: who.a1 }))[0],
      (await findRequestPda({ player: who.player, nonce: 5n }))[0], (await findPlayerStatePda({ player: who.player }))[0], (await findAllowedPda({ collection: who.collection }))[0],
      (await findOwedPda({ depositor: who.depositor }))[0], await tokenAccountOf(who.depositor, who.usdc), await metadataAddress(who.p1),
    ];
    expect(ours).toEqual(g("addresses: config, authority, vault, rent fund, position, pull, player state, allowed, owed, token account, metadata"));
    expect(BPF_LOADER_UPGRADEABLE_ADDRESS).toBe(g("BPF upgradeable loader"));
  });

  it("names a pNFT's Token Metadata accounts in the same order, with its rule set", async () => {
    const md = metadataBytes(who.p1, who.collection, who.ruleSet);
    expect(ruleSetOf(md)).toBe(g("rule set"));
    const ours = await pnftTransferAccounts(who.p1, who.depositor, authority, ruleSetOf(md));
    expect(ours.map((a) => ({ address: a.address, writable: isWritableRole(a.role) })))
      .toEqual(g("a pNFT's Token Metadata accounts"));
    expect(await tokenRecordAddress(who.p1, await tokenAccountOf(who.depositor, who.p1)))
      .toBe(g("token record"));
  });
});
