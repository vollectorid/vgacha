// Priority fees, offline: the pool's shared accounts each instruction family
// writes (claims and refunds included, since they write the vault), the statistic
// over the RPC's per-slot minimums, the floor, the ceiling, a failing read,
// an application's own estimator, the fee read for the accounts a transaction
// writes, and a price per compute unit against a total.
import { describe, expect, it } from "vitest";
import { AccountRole, address, generateKeyPairSigner, type Address, type Instruction } from "@solana/kit";
import {
  contendedAccountsOf, createSender, DEFAULT_MAX_PRIORITY_FEE, DEFAULT_MIN_PRIORITY_FEE, findConfigPda, findRentFundPda, findVaultPda,
  getAddPageInstructionAsync, getClaimInstructionAsync, getClaimManyInstructionAsync, getDepositInstructionAsync, getFulfillPullInstructionAsync,
  getReclaimRentInstructionAsync, getRefundPullInstructionAsync, getRequestPullInstructionAsync, getSettleInstructionAsync, getSweepFeesInstructionAsync,
  computeUnitPriceFor, getFulfillPullInstructionDataEncoder, priorityFeeFromSamples, priorityFeeLamportsFor, recentPriorityFee, VGACHA_PROGRAM_ADDRESS, writableAccountsOf,
  type PriorityFeeContext,
} from "../src/index.js";
import { OTHER_PROGRAM, SLOT_HASHES } from "./pool-fixture.js";
import { addresses, decodeWire, fakeSendRpc, instruction } from "./send-fixture.js";

const pages = (list: Address[]) => list.map((address) => ({ address, role: AccountRole.WRITABLE }));
const withTail = (ix: Instruction, tail: Instruction["accounts"]): Instruction => ({ ...ix, accounts: [...(ix.accounts ?? []), ...(tail ?? [])] });

describe("the accounts a pool transaction bids for", () => {
  it("names the config, root, pages, vault and rent fund each family writes, and nothing of a wallet's own", async () => {
    const signer = await generateKeyPairSigner();
    const [a, b, c, d, e, f] = await addresses(6);
    const [config] = await findConfigPda();
    const [vault] = await findVaultPda();
    const [rentFund] = await findRentFundPda();
    const cases: [string, Instruction, Address[]][] = [
      // Claims and refunds write the vault and no other pool account. Before, they read the fee network-wide.
      ["claim", await getClaimInstructionAsync({ depositor: signer, page: a!, position: b!, depositorUsdc: c! }), [vault]],
      ["claim_many", await getClaimManyInstructionAsync({ depositor: signer, depositorUsdc: c! }), [vault]],
      ["refund_pull", await getRefundPullInstructionAsync({ caller: signer, request: a!, player: b!, playerUsdc: c! }), [vault]],
      ["request_pull", await getRequestPullInstructionAsync({ player: signer, playerUsdc: c!, count: 1, maxUnitPrice: 1n, nonce: 0n, autoRelistMax: 0n, tip: 0n }), [config, vault]],
      ["settle", await getSettleInstructionAsync({ settler: signer, request: a!, position: b!, player: c!, depositor: d!, depositorUsdc: e!, usdcMint: f!, index: 0 }), [config, vault]],
      ["fulfill_pull", withTail(await getFulfillPullInstructionAsync({ submitter: signer, root: a!, request: b!, proof: new Uint8Array(80) }), pages([c!, d!])), [config, a!, c!, d!]],
      ["reclaim_rent", withTail(await getReclaimRentInstructionAsync({ root: a! }), pages([c!])), [a!, rentFund, c!]],
      ["add_page", await getAddPageInstructionAsync({ payer: signer, root: a!, lastPage: b!, newPage: await generateKeyPairSigner() }), [a!, rentFund]],
      ["deposit", await getDepositInstructionAsync({ depositor: signer, asset: a!, collection: b!, acceptMin: 0n }), [config, rentFund]],
      ["sweep_fees", await getSweepFeesInstructionAsync({ treasury: a! }), [config, vault]],
    ];
    for (const [name, ix, want] of cases) expect(new Set(contendedAccountsOf([ix])), name).toEqual(new Set(want));
    // Each once, across instructions; none for another program's.
    expect(contendedAccountsOf([cases[0]![1], cases[2]![1]])).toEqual([vault]);
    expect(contendedAccountsOf([instruction()])).toEqual([]);
  });
});

describe("the fee the recent slots call for", () => {
  const slots = (fees: number[]) => fees.map((prioritizationFee, slot) => ({ slot, prioritizationFee }));
  it("is the floor on a quiet market, however high a lone bidder went", () => {
    expect(priorityFeeFromSamples([])).toBe(DEFAULT_MIN_PRIORITY_FEE);
    expect(priorityFeeFromSamples(slots(Array(150).fill(0)))).toBe(DEFAULT_MIN_PRIORITY_FEE);
    // Three slots of 150 at the ceiling: not a market.
    const lone = Array(150).fill(0);
    lone[10] = lone[80] = lone[149] = 5_000_000;
    expect(priorityFeeFromSamples(slots(lone))).toBe(DEFAULT_MIN_PRIORITY_FEE);
  });

  it("is a high percentile of the busy slots, the recent ones weighing more", () => {
    // Steady competition: every slot's minimum from 10,000 to 19,900.
    const steady = slots(Array.from({ length: 100 }, (_, i) => 10_000 + 100 * (i % 100)));
    const fee = priorityFeeFromSamples(steady);
    expect(fee).toBeGreaterThan(17_000n);
    expect(fee).toBeLessThanOrEqual(19_900n);
    // A spike in the last 30 slots outweighs 120 older quiet-but-busy ones.
    const spike = slots([...Array(120).fill(2_000), ...Array(30).fill(50_000)]);
    expect(priorityFeeFromSamples(spike)).toBe(50_000n);
    // The same spike 120 slots ago has faded.
    const old = slots([...Array(30).fill(50_000), ...Array(120).fill(2_000)]);
    expect(priorityFeeFromSamples(old)).toBe(2_000n);
    // The top few bidders (one slot in fifteen, the newest among them) do not set it.
    const outliers = slots(Array.from({ length: 150 }, (_, i) => (i % 15 === 14 ? 4_000_000 : 8_000)));
    expect(priorityFeeFromSamples(outliers)).toBe(8_000n);
  });

  it("is never past the ceiling, whatever the RPC says", () => {
    expect(priorityFeeFromSamples(slots(Array(150).fill(10 ** 12)))).toBe(DEFAULT_MAX_PRIORITY_FEE);
    expect(priorityFeeFromSamples(slots(Array(150).fill(10 ** 12)), { max: 50_000n })).toBe(50_000n);
  });
});

describe("priority fees in a send", () => {
  it("uses the floor on a quiet network, never 0", async () => {
    const { rpc, sent } = fakeSendRpc([], [], { fees: Array(150).fill(0) });
    await createSender({ rpc })([instruction()], await generateKeyPairSigner(), { version: 0, priorityFee: "auto" });
    expect(decodeWire(sent[0]!).price).toBe(DEFAULT_MIN_PRIORITY_FEE);
    const lower = fakeSendRpc([], [], { fees: [] });
    await createSender({ rpc: lower.rpc })([instruction()], await generateKeyPairSigner(), { version: 0, priorityFee: "auto", minPriorityFee: 300n });
    expect(decodeWire(lower.sent[0]!).price).toBe(300n);
  });

  it("falls back to the floor when the fee read fails, and says so", async () => {
    const seen: unknown[] = [];
    const { rpc, sent } = fakeSendRpc([], [], { feeError: new Error("429 Too Many Requests") });
    await createSender({ rpc })([instruction()], await generateKeyPairSigner(), { version: 0, priorityFee: "auto", onPriorityFeeError: (e) => seen.push(e) });
    expect(decodeWire(sent[0]!).price).toBe(DEFAULT_MIN_PRIORITY_FEE);
    expect(seen).toHaveLength(1);
  });

  it("asks an application's estimator, within the floor and the ceiling, and the floor when it fails", async () => {
    const asked: PriorityFeeContext[] = [];
    const estimator = async (ctx: PriorityFeeContext) => { asked.push(ctx); return 25_000n; };
    const { rpc, sent, feeQueries } = fakeSendRpc([]);
    const [vault] = await findVaultPda();
    const claim = await getClaimInstructionAsync({ depositor: await generateKeyPairSigner(), ...Object.fromEntries((await addresses(3)).map((x, i) => [["page", "position", "depositorUsdc"][i], x])) } as never);
    const payer = await generateKeyPairSigner();
    await createSender({ rpc })([claim], payer, { priorityFee: estimator });
    expect(asked).toEqual([{ accounts: [vault], instructions: [claim], attempt: 1, version: 1 }]);
    expect(feeQueries).toEqual([]); // the RPC's fees are not read
    expect(decodeWire(sent[0]!).feeLamports).toBeGreaterThan(0n);
    // Past the ceiling: the ceiling.
    const high = fakeSendRpc([]);
    await createSender({ rpc: high.rpc })([instruction()], payer, { version: 0, priorityFee: async () => 10n ** 15n });
    expect(decodeWire(high.sent[0]!).price).toBe(DEFAULT_MAX_PRIORITY_FEE);
    // Throws, or answers nonsense: the floor.
    for (const broken of [async () => { throw new Error("provider down"); }, async () => -5n, async () => "fast" as never]) {
      const s = fakeSendRpc([]);
      await createSender({ rpc: s.rpc })([instruction()], payer, { version: 0, priorityFee: broken });
      expect(decodeWire(s.sent[0]!).price).toBe(DEFAULT_MIN_PRIORITY_FEE);
    }
  });

  it("keeps a fixed price as given", async () => {
    const { rpc, sent, feeQueries } = fakeSendRpc([], [], { fees: [50_000] });
    await createSender({ rpc })([instruction()], await generateKeyPairSigner(), { version: 0, priorityFee: 300 });
    expect(decodeWire(sent[0]!).price).toBe(300n);
    expect(feeQueries).toEqual([]);
  });
});

describe("the fee read for what a transaction writes, and its two forms", () => {
  it("with priority fee auto, reads the fees of the pool's shared accounts the transaction writes", async () => {
    const config = address("Config1111111111111111111111111111111111111");
    const root = address("Root111111111111111111111111111111111111111");
    const request = address("Request111111111111111111111111111111111111");
    const payer = await generateKeyPairSigner();
    // The pool's fulfill_pull writes the config, the root and the request.
    const writes: Instruction = {
      programAddress: VGACHA_PROGRAM_ADDRESS,
      accounts: [
        { address: payer.address, role: AccountRole.READONLY_SIGNER }, { address: config, role: AccountRole.WRITABLE },
        { address: root, role: AccountRole.WRITABLE }, { address: request, role: AccountRole.WRITABLE },
        { address: SLOT_HASHES, role: AccountRole.READONLY },
      ],
      data: getFulfillPullInstructionDataEncoder().encode({ proof: new Uint8Array(80) }),
    };
    expect(writableAccountsOf([writes])).toEqual([config, root, request]);
    // Only the shared accounts, since a fee read for all three would report only transactions writing that one request.
    expect(contendedAccountsOf([writes])).toEqual([config, root]);
    expect(contendedAccountsOf([{ ...writes, programAddress: OTHER_PROGRAM }])).toEqual([]);
    expect(contendedAccountsOf([{ ...writes, programAddress: OTHER_PROGRAM }], OTHER_PROGRAM)).toEqual([config, root]);
    expect(contendedAccountsOf([{ ...writes, data: new Uint8Array(1) }])).toEqual([]);
    for (const version of [0, 1] as const) {
      const { rpc, sent, feeQueries } = fakeSendRpc([], [], { fees: [0, 10_000, 30_000, 20_000] });
      await createSender({ rpc })([writes], payer, { priorityFee: "auto", version });
      expect(feeQueries).toEqual([[config, root]]);
      // The 90th percentile of what was paid to write them: 30,000, as a compute-unit price (version 0) or the total it comes to (version 1).
      const tx = decodeWire(sent[0]!);
      if (version === 0) expect(tx.price).toBe(30_000n);
      else expect(tx.feeLamports).toBe(priorityFeeLamportsFor(30_000n, tx.units!));
    }
    // Without accounts, the network-wide figures; nothing paid: the floor.
    const bare = fakeSendRpc([]);
    expect(await recentPriorityFee(bare.rpc)).toBe(DEFAULT_MIN_PRIORITY_FEE);
    expect(await recentPriorityFee(bare.rpc, [], { min: 0n })).toBe(0n);
    expect(bare.feeQueries).toEqual([undefined, undefined]);
    // A floor, a ceiling and another percentile.
    const some = fakeSendRpc([], [], { fees: [10, 20, 30, 40] });
    expect(await recentPriorityFee(some.rpc, [config], { min: 0n })).toBe(40n);
    expect(await recentPriorityFee(some.rpc, [config], { min: 45n })).toBe(45n);
    expect(await recentPriorityFee(some.rpc, [config], { min: 0n, max: 35n })).toBe(35n);
    expect(await recentPriorityFee(some.rpc, [config], { min: 0n, percentile: 0 })).toBe(10n);
    expect(await recentPriorityFee(fakeSendRpc([]).rpc, [config], { min: 7n })).toBe(7n);
  });

  it("converts between a price per compute unit and a total, rounding up", () => {
    expect(priorityFeeLamportsFor(1n, 1)).toBe(1n);
    expect(priorityFeeLamportsFor(1_000_000n, 200_000)).toBe(200_000n);
    expect(priorityFeeLamportsFor(0n, 200_000)).toBe(0n);
    expect(computeUnitPriceFor(1n, 1_400_000)).toBe(1n);
    expect(computeUnitPriceFor(200_000n, 200_000)).toBe(1_000_000n);
    expect(computeUnitPriceFor(5n, 0)).toBe(0n);
  });
});
