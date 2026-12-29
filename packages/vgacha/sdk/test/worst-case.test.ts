// Every builder at its worst: the most collectibles, each of its own
// depositor, collection, page and rule set, every optional account given,
// every token account to create, a fee payer of its own, a priority fee and a
// Sender tip. Each transaction must stay within what the network takes at
// version 1 and version 0, with the room a wallet needs kept, and a batch must
// fill each transaction up to the limit that bounds it. A new exported builder
// fails here until it has its worst case in the table.
import { beforeAll, describe, expect, it } from "vitest";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  AccountRole, createNoopSigner, generateKeyPairSigner, getUtf8Encoder,
  type Address, type AddressesByLookupTableAddress, type Instruction, type KeyPairSigner, type TransactionSigner,
} from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import idl from "../idl/vgacha.json" with { type: "json" };
import * as generated from "../src/generated/instructions/index.js";
import { VGACHA_INSTRUCTION_FACTS } from "../src/generated/instructionFacts.js";
import * as governance from "../src/governance.js";
import * as sdk from "../src/index.js";
import {
  accountsLockedBy, ACC_SCALE, CollectibleKind, decodePoolConfig, estimateComputeUnits, estimateInstructionTrace, estimateLogBytes, fetchRentFund, findAllowedPda, findAuthorityPda,
  findConfigPda, findOwedPda, findPositionPda, findRentFundPda, fitsInOneTransaction, getOwedEncoder, getPageSize, isVGachaError, MAX_CLAIM_BATCH, MAX_COMPUTE_UNITS,
  MAX_INSTRUCTION_TRACE, MAX_LOG_BYTES, MAX_PAGES, MAX_PULLS, MAX_TRANSACTION_ACCOUNTS, metadataAddress, packInstructionGroups, PACK_COMPUTE_BUDGET, PositionStatus, RequestStatus,
  SQUADS_VAULT_RESERVE, TOKEN_METADATA_PROGRAM_ADDRESS, tokenAccountOf, transactionSizeLimitOf, transactionSizeOf, VGACHA_PROGRAM_ADDRESS, WALLET_RESERVE, WEIGHT_SCALE, withHeadroom,
  type TransactionReserve, type TransactionShape,
} from "../src/index.js";
import { failure, VERSIONS } from "./helpers.js";
import {
  allowedBytes, clockAt, CLOCK, coreAsset, enc, fakeAccountsRpc, fenwick, freshAddress, lastRestartAt, LAST_RESTART_SLOT, NO_KEY, pageBytes, pageTree, poolWith, positionBytes,
  pullBytes, RENT, rentOf, rentSysvar, ROOT, rootBytes, tokenAccount, USDC, type Stored,
} from "./pool-fixture.js";

// ------------------------------------------------------------------ what a transaction takes

type Version = 0 | 1;
type Shape = TransactionShape & { version: Version };
const LIMITS = (version: Version) => ({
  accounts: MAX_TRANSACTION_ACCOUNTS, computeUnits: PACK_COMPUTE_BUDGET, trace: MAX_INSTRUCTION_TRACE, logBytes: MAX_LOG_BYTES, bytes: transactionSizeLimitOf(version),
});
type Limit = keyof ReturnType<typeof LIMITS>;
/** What the Compute Budget instructions `send` adds at version 0 take (three, and their program). */
const BUDGET: Record<Version, TransactionReserve> = { 0: { accounts: 1, trace: 3, logBytes: 375 }, 1: {} };
/** What `ixs` take of each limit in the transaction `send` builds of them. */
const usage = (ixs: readonly Instruction[], payer: TransactionSigner, shape: Shape): Record<Limit, number> => ({
  bytes: transactionSizeOf(ixs, payer, shape) ?? Number.POSITIVE_INFINITY, accounts: accountsLockedBy(ixs, payer.address) + (BUDGET[shape.version].accounts ?? 0),
  computeUnits: estimateComputeUnits(ixs), trace: estimateInstructionTrace(ixs) + (BUDGET[shape.version].trace ?? 0), logBytes: estimateLogBytes(ixs) + (BUDGET[shape.version].logBytes ?? 0),
});
/** The limits `ixs` pass with `room` kept of each. */
const passed = (ixs: readonly Instruction[], payer: TransactionSigner, shape: Shape, room: TransactionReserve = {}): Limit[] => {
  const used = usage(ixs, payer, shape), limits = LIMITS(shape.version);
  return (Object.keys(limits) as Limit[]).filter((k) => used[k] + (room[k] ?? 0) > limits[k]);
};

let tipAccount: Address;
beforeAll(async () => { tipAccount = await freshAddress(); });
/** A tip to whoever carries the transaction: a System transfer from `payer` to an account of its own. */
const tipFrom = (payer: TransactionSigner): Instruction => ({
  programAddress: NO_KEY, accounts: [{ address: payer.address, role: AccountRole.WRITABLE_SIGNER }, { address: tipAccount, role: AccountRole.WRITABLE }], data: new Uint8Array(12),
});
/** A tip's bytes, accounts and compute, which the bot keeps in a batch (packing itself leaves its trace and logs). */
const TIP_ROOM: TransactionReserve = { bytes: 82, accounts: 2, computeUnits: 1_000 };
/** The room the site keeps: a wallet's, and a tip's. */
const ROOM: TransactionReserve = { bytes: WALLET_RESERVE.bytes + 82, accounts: WALLET_RESERVE.accounts + 2, computeUnits: WALLET_RESERVE.computeUnits + 1_000, trace: WALLET_RESERVE.trace };

// ------------------------------------------------------------------ a pool at its fullest

const program = (data: Uint8Array, lamports?: bigint): Stored => ({ owner: VGACHA_PROGRAM_ADDRESS, data, lamports });
const fresh = (n: number) => Promise.all(Array.from({ length: n }, freshAddress));
const NOW = 1_900_000_000n;
/** Settings under which every builder below has something to do. */
const FIELDS = {
  pageSlots: 4, minValue: 1_000_000n, maxValue: 10n ** 12n, minEntryValue: 100_000_000n, accPerPosition: 5n * ACC_SCALE, feesOwed: 9_000_000n, keeperShareBps: 100, keeperMargin: 1_000_000n,
  keeperAllowance: 5_000_000n, leavingCount: 1, parkedCount: 1,
};

/** The pool, a wallet, another that pays the fees, and what puts collectibles, positions and pages in it. */
async function world(fields: Record<string, unknown> = {}) {
  const [owner, payer] = await Promise.all([generateKeyPairSigner(), generateKeyPairSigner()]);
  const m = await poolWith({ ...FIELDS, keeper: owner.address, ...fields });
  m.set(CLOCK, clockAt(NOW, 1_000n));
  m.set(RENT, rentSysvar());
  m.set(LAST_RESTART_SLOT, lastRestartAt(0n));
  const [authority] = await findAuthorityPda();
  /** The metadata of a pNFT in a verified `collection`, under a rule set of its own. */
  const metadata = async (mint: Address, collection: Address) => {
    const key = (a: Address) => [...enc.encode(a)];
    // Key, update authority, mint, no name, symbol or URI, fee, no creators, two flags, no edition nonce,
    // programmable (4), the collection, no uses or collection details, and the rule set.
    const bytes = [4, ...key(NO_KEY), ...key(mint), ...Array(12).fill(0), 0, 0, 0, 0, 0, 0, 1, 4, 1, 1, ...key(collection), 0, 0, 1, 0, 1, ...key(await freshAddress())];
    m.set(await metadataAddress(mint), { owner: TOKEN_METADATA_PROGRAM_ADDRESS, data: Uint8Array.from(bytes) });
  };
  /** `n` collectibles, each of a collection of its own, held by `holder` (the pool's authority when in custody). */
  const collectibles = async (n: number, kind: number, holder: Address = owner.address) => Promise.all((await fresh(n)).map(async (asset) => {
    const collection = await freshAddress();
    m.set((await findAllowedPda({ collection }))[0], program(allowedBytes(collection, kind)));
    if (kind === CollectibleKind.Core) m.set(asset, coreAsset(holder, collection));
    else {
      m.set(asset, { owner: TOKEN_PROGRAM_ADDRESS, data: new Uint8Array(82) });
      m.set(await tokenAccountOf(holder, asset), tokenAccount(asset, holder, { amount: 1n }));
      await metadata(asset, collection);
    }
    return { asset, collection };
  }));
  /** `n` positions of `depositor`'s (a wallet each when null), each on a page of its own unless `page` says one. */
  const positions = async (n: number, kind: number, status: number, { depositor = owner.address as Address | null, page = null as number | null, value = 150_000_000n } = {}) =>
    Promise.all((await collectibles(n, kind, authority)).map(async ({ asset, collection }, i) => {
      const who = depositor ?? await freshAddress();
      m.set((await findPositionPda({ asset }))[0], program(positionBytes({ depositor: who, asset, collection, kind, status, page: page ?? i, slot: 0, value, waitingSince: 1n })));
      return { asset, depositor: who };
    }));
  /** The root's pages, the first `occupants.length` holding one collectible each, and full. */
  const pages = async (n: number, occupants: Address[] = []) => {
    const keys = await fresh(n);
    m.set(ROOT, program(rootBytes(keys, fenwick(occupants.map(() => 1_000n), MAX_PAGES)), rentOf(400_000)));
    occupants.forEach((a, i) => { m.set(keys[i]!, program(pageBytes(i, [a], { nextUnused: 4, tree: pageTree([1_000n], 4) }), rentOf(getPageSize()) + 1n)); });
    return keys;
  };
  return { m, owner, payer, authority, collectibles, positions, pages, rpc: fakeAccountsRpc(m) as never };
}
/** One position in the draw, on the pool's only page, which is full. */
async function oneInTheDraw(kind: number, status: number, value?: bigint) {
  const w = await world();
  const depositor = await freshAddress();
  const [it] = await w.positions(1, kind, status, { depositor, page: 0, ...(value ? { value } : {}) });
  await w.pages(1, [it!.asset]);
  return { ...w, asset: it!.asset, depositor };
}
/** A drawn pull of ten, each collectible of a depositor of its own, with that depositor's USDC account as `account` makes it. */
async function drawnPull(account: ((depositor: Address) => Stored) | null, refund = 0n) {
  const w = await world();
  const drawn = await w.positions(MAX_PULLS, CollectibleKind.Core, PositionStatus.Live, { depositor: null });
  if (account) for (const { depositor } of drawn) w.m.set(await tokenAccountOf(depositor, USDC), account(depositor));
  const request = await freshAddress();
  w.m.set(request, program(pullBytes(w.owner.address, drawn.map((d) => d.asset), { refund })));
  return { ...w, request };
}
const ready = (d: Address) => tokenAccount(USDC, d), frozen = (d: Address) => tokenAccount(USDC, d, { frozen: true });

/** The oldest pull of ten past its timeout, over ten pages of one collectible each. */
async function latePull() {
  const occupants = await fresh(MAX_PULLS);
  const w = await world({ nextFulfillId: 4n, nextRequestId: 5n, activeCount: MAX_PULLS, totalWeight: 1_000n * BigInt(MAX_PULLS), fulfillTimeoutSecs: 90n });
  await w.pages(MAX_PULLS, occupants);
  w.m.set(await freshAddress(), program(pullBytes(w.owner.address, [], {
    id: 4n, count: MAX_PULLS, requestedCount: MAX_PULLS, status: RequestStatus.Awaiting, requestedAt: NOW - 200n, requestedSlot: 90n, maxUnitPrice: 10n ** 18n, fallbackSlot: 602n, fallbackWindow: 512n,
  })));
  return w;
}

const utf8 = getUtf8Encoder();
/** A Squads multisig whose one member may do everything, at once. */
function multisigOf(member: Address) {
  const disc = sha256(utf8.encode("account:Multisig") as Uint8Array).slice(0, 8);
  return Uint8Array.from([...disc, ...enc.encode(NO_KEY), ...enc.encode(NO_KEY), 1, 0, 0, 0, 0, 0, ...Array(16).fill(0), 0, 255, 1, 0, 0, 0, ...enc.encode(member), 7]);
}
/** An upgrade proposal's instructions with the longest version and notes the program takes, for `authority`. */
const longestUpgrade = async (authority: Address) => (await governance.getUpgradeProposalInstructions({
  authority, buffer: await freshAddress(), spill: await freshAddress(), releaseIndex: 9, version: "v".repeat(16), commit: "a".repeat(40), binaryHash: "b".repeat(64), notes: "n".repeat(280),
})).instructions;

// ------------------------------------------------------------------ the table

type Single = {
  /** The worst it can be asked for. */
  worst: string;
  build: () => Promise<{ ixs: Instruction[]; payer: TransactionSigner }>;
  /** Signed by a script or a multisig's member at a terminal, so it keeps no room for a wallet or a tip. */
  byScript?: true;
};
type Batch = {
  /** The builder's transactions for a shape, and who pays them. */
  build: (shape: TransactionShape) => Promise<{ transactions: Instruction[][]; payer: TransactionSigner }>;
  /** Accounts each collectible or page adds to the one instruction that carries them all; none when each has an instruction of its own. */
  merged?: { named: number; each: number };
  /** What it keeps free: a wallet's room and a tip's by default, only a tip's for what the bot sends. */
  room?: TransactionReserve;
  /**
   * By version (0 without a lookup table): the most a transaction carries,
   * how many transactions, and the limit the first would pass with one more.
   * `withTable`: the first two at version 0 with the pool's lookup table.
   */
  at: Record<Version, [most: number, transactions: number, bound: Limit | "MAX_CLAIM_BATCH" | null]> & { withTable: [most: number, transactions: number] };
};
const isPools = (ix: Instruction) => ix.programAddress === VGACHA_PROGRAM_ADDRESS;
/** How many a transaction of a batch carries. */
const carriedBy = (ixs: Instruction[], { merged }: Batch) => (merged ? (ixs.find(isPools)!.accounts!.length - merged.named) / merged.each : ixs.filter(isPools).length);
/** `ixs` with one more, the first the next transaction carries. */
function withOneMore(ixs: Instruction[], next: Instruction[], { merged }: Batch): Instruction[] {
  const first = next.find(isPools)!;
  return merged ? ixs.map((ix) => (isPools(ix) ? { ...ix, accounts: [...ix.accounts!, ...first.accounts!.slice(merged.named, merged.named + merged.each)] } : ix)) : [...ixs, first];
}

const SINGLE: Record<string, Single> = {
  getPullInstructions: {
    worst: "a wallet's first pull, of ten, from a USDC account of its own choice",
    build: async () => {
      const w = await world({ activeCount: 20, totalWeight: 20n * (WEIGHT_SCALE / 100_000_000n), minFreeCollectibles: 1, leavingCount: 0, parkedCount: 0 });
      const playerUsdc = await freshAddress();
      w.m.set(playerUsdc, tokenAccount(USDC, w.owner.address, { amount: 10n ** 12n }));
      w.m.set(w.owner.address, { owner: NO_KEY, data: new Uint8Array(0), lamports: 10n ** 10n });
      return { ixs: (await sdk.getPullInstructions({ rpc: w.rpc, player: w.owner, count: MAX_PULLS, playerUsdc, feePayer: w.payer })).instructions, payer: w.payer };
    },
  },
  getRefundPullInstructions: {
    worst: "the player's USDC account frozen, so a new one is made and signs",
    build: async () => {
      const w = await drawnPull(ready, 5n);
      w.m.set(await tokenAccountOf(w.owner.address, USDC), frozen(w.owner.address));
      return { ixs: (await sdk.getRefundPullInstructions({ rpc: w.rpc, request: w.request, caller: w.owner }))!.instructions, payer: w.payer };
    },
  },
  getSweepFeesInstructions: { worst: "fees owed", build: async () => { const w = await world(); return { ixs: (await sdk.getSweepFeesInstructions({ rpc: w.rpc }))!.instructions, payer: w.payer }; } },
  getDepositInstructions: {
    worst: "a pNFT with a rule set, its token account and records in the pool to make",
    build: async () => { const w = await world(); const [c] = await w.collectibles(1, CollectibleKind.Pnft); return { ixs: await sdk.getDepositInstructions({ rpc: w.rpc, depositor: w.owner, asset: c!.asset }), payer: w.payer }; },
  },
  getWithdrawInstructions: {
    worst: "a pNFT with a rule set out of the draw, and the owner's USDC account to make",
    build: async () => { const w = await world(); const [p] = await w.positions(1, CollectibleKind.Pnft, PositionStatus.Held); return { ixs: await sdk.getWithdrawInstructions({ rpc: w.rpc, owner: w.owner, asset: p!.asset }), payer: w.payer }; },
  },
  getClaimInstructions: {
    worst: "the owner's USDC account to make",
    build: async () => {
      const w = await world(); const [p] = await w.positions(1, CollectibleKind.Core, PositionStatus.Live, { page: 0 }); await w.pages(1, [p!.asset]);
      return { ixs: await sdk.getClaimInstructions({ rpc: w.rpc, owner: w.owner, asset: p!.asset }), payer: w.payer };
    },
  },
  getRelistInstructions: {
    worst: "a held collectible",
    build: async () => { const w = await world(); const [p] = await w.positions(1, CollectibleKind.Core, PositionStatus.Held); return { ixs: await sdk.getRelistInstructions({ rpc: w.rpc, owner: w.owner, asset: p!.asset }), payer: w.payer }; },
  },
  getFinishWithdrawInstructions: {
    worst: "a pNFT with a rule set, the depositor's USDC account frozen, so its Owed account goes along",
    build: async () => {
      const w = await oneInTheDraw(CollectibleKind.Pnft, PositionStatus.Leaving); w.m.set(await tokenAccountOf(w.depositor, USDC), frozen(w.depositor));
      return { ixs: await sdk.getFinishWithdrawInstructions({ rpc: w.rpc, caller: w.owner, asset: w.asset }), payer: w.payer };
    },
  },
  getStrandLeavingInstructions: {
    worst: "earnings to pay and the depositor's USDC account to make",
    build: async () => { const w = await oneInTheDraw(CollectibleKind.Core, PositionStatus.Leaving); return { ixs: await sdk.getStrandLeavingInstructions({ rpc: w.rpc, caller: w.owner, asset: w.asset }), payer: w.payer }; },
  },
  getReloadParkedInstructions: {
    worst: "a pNFT with a rule set, every page full, so the next one is made and signs",
    build: async () => {
      const w = await world(); const [p] = await w.positions(1, CollectibleKind.Pnft, PositionStatus.Parked); await w.pages(1, [await freshAddress()]);
      return { ixs: await sdk.getReloadParkedInstructions({ rpc: w.rpc, caller: w.owner, asset: p!.asset }), payer: w.payer };
    },
  },
  getStrandParkedInstructions: {
    worst: "a collectible parked past its wait",
    build: async () => { const w = await world(); const [p] = await w.positions(1, CollectibleKind.Core, PositionStatus.Parked); return { ixs: await sdk.getStrandParkedInstructions({ rpc: w.rpc, caller: w.owner, asset: p!.asset }), payer: w.payer }; },
  },
  getEvictBlockedInstructions: {
    worst: "a pNFT its issuer took, with earnings to pay and the depositor's USDC account to make",
    build: async () => {
      const w = await oneInTheDraw(CollectibleKind.Pnft, PositionStatus.Live); w.m.delete(await tokenAccountOf(w.authority, w.asset));
      return { ixs: await sdk.getEvictBlockedInstructions({ rpc: w.rpc, caller: w.owner, asset: w.asset }), payer: w.payer };
    },
  },
  getRestInstructions: {
    worst: "earnings to pay and the depositor's USDC account to make",
    build: async () => { const w = await oneInTheDraw(CollectibleKind.Core, PositionStatus.Live, 1_000_000n); return { ixs: await sdk.getRestInstructions({ rpc: w.rpc, caller: w.owner, asset: w.asset }), payer: w.payer }; },
  },
  getClaimOwedInstructions: {
    worst: "the owner's USDC account to make",
    build: async () => {
      const w = await world(); const depositor = w.owner.address;
      w.m.set((await findOwedPda({ depositor }))[0], program(new Uint8Array(getOwedEncoder().encode({ depositor, amount: 5n, bump: 255, reserved: new Uint8Array(32) }))));
      return { ixs: await sdk.getClaimOwedInstructions({ rpc: w.rpc, owner: w.owner }), payer: w.payer };
    },
  },
  getLateDrawInstructions: {
    worst: "a pull of ten over ten pages, by the beacon",
    build: async () => { const w = await latePull(); return { ixs: (await sdk.getLateDrawInstructions({ rpc: w.rpc, submitter: w.owner, beaconSignature: async () => new Uint8Array(64) }))!.instructions, payer: w.payer }; },
  },
  getSetValueInstructions: {
    worst: "a first value with every page full, so the next one is made (planPages) and signs",
    build: async () => {
      const w = await world(); await w.pages(1, [await freshAddress()]);
      const spot = (await (await sdk.planPages({ rpc: w.rpc, payer: w.payer })).next())!;
      const set = await sdk.getSetValueInstructions({ priceAuthority: w.owner, asset: await freshAddress(), collection: await freshAddress(), expectedValue: 0n, value: 1n, root: ROOT, page: spot.page });
      expect(spot.instructions).toHaveLength(2);
      return { ixs: [...spot.instructions, ...set], payer: w.payer };
    },
  },
  getTakeRentSurplusInstructions: { worst: "with the refill in the same transaction (getRefillKeeperInstructions)", build: () => SINGLE.getRefillKeeperInstructions!.build() },
  getRefillKeeperInstructions: {
    worst: "after take_rent_surplus in the same transaction, the keeper's USDC account to make",
    build: async () => {
      const w = await world(); const keeper = w.owner;
      const [fund] = await findRentFundPda();
      const config = decodePoolConfig(w.m.get((await findConfigPda())[0])!.data);
      w.m.set(fund, { owner: NO_KEY, data: new Uint8Array(0), lamports: (await fetchRentFund(w.rpc, config)).reserve + 1_000n });
      w.m.set(keeper.address, { owner: NO_KEY, data: new Uint8Array(0), lamports: 5n });
      const take = (await sdk.getTakeRentSurplusInstructions({ rpc: w.rpc, keeper: keeper.address }))!;
      const refill = (await sdk.getRefillKeeperInstructions({ rpc: w.rpc, keeper, amount: 1_000_000n, surplusTaken: take.amount }))!;
      return { ixs: [...take.instructions, ...refill.instructions], payer: w.payer };
    },
  },
  createAccountInstruction: { worst: "an account whose key signs", build: async () => { const w = await world(); return { ixs: [sdk.createAccountInstruction(w.owner, await generateKeyPairSigner(), 1n, 165, TOKEN_PROGRAM_ADDRESS)], payer: w.payer }; } },
  freshTokenAccountInstructions: {
    worst: "a token account whose key signs",
    build: async () => { const w = await world(); return { ixs: (await sdk.freshTokenAccountInstructions({ payer: w.owner, owner: w.owner.address, mint: USDC, lamports: 1n })).instructions, payer: w.payer }; },
  },
  getGuardianActionInstructions: {
    worst: "a freeze proposed, approved and executed at once",
    build: async () => {
      const [multisig, member] = await fresh(2) as [Address, Address];
      const { m } = await world({ guardian: await governance.findMultisigVaultPda(multisig) });
      m.set(multisig, { owner: governance.SQUADS_V4_PROGRAM_ADDRESS, data: multisigOf(member) });
      return { ixs: (await governance.getGuardianActionInstructions({ rpc: fakeAccountsRpc(m), multisig, member, action: "freeze" })).instructions, payer: createNoopSigner(member) };
    },
  },
  getVaultProposalInstructions: { worst: "an upgrade with the longest version and notes (getUpgradeProposalInstructions)", byScript: true, build: () => SINGLE.getUpgradeProposalInstructions!.build() },
  getUpgradeProposalInstructions: {
    worst: "the longest version and notes, proposed and approved by a member who pays", byScript: true,
    build: async () => {
      const [multisig, member] = await fresh(2) as [Address, Address];
      const instructions = await longestUpgrade(await governance.findMultisigVaultPda(multisig));
      return { ixs: (await governance.getVaultProposalInstructions({ multisig, member, transactionIndex: 2n ** 63n, instructions })).instructions, payer: createNoopSigner(member) };
    },
  },
  getExtendProgramInstruction: { worst: "any growth", build: async () => { const w = await world(); return { ixs: [await governance.getExtendProgramInstruction({ payer: w.payer.address, bytes: 1_000_000 })], payer: w.payer }; } },
};

/** `n` pulls to draw, each of `draws` collectibles on pages of its own, with a proof. */
async function pullsToDraw(submitter: TransactionSigner, n: number, draws: number, told = true) {
  return Promise.all(Array.from({ length: n }, async () => sdk.getFulfillPullInstructions({
    submitter, root: ROOT, request: await freshAddress(), proof: new Uint8Array(80), pages: await fresh(draws), ...(told ? { draws } : {}),
  })));
}
/** The same past their timeout, by their beacon round. */
async function pullsDrawnLate(submitter: TransactionSigner, n: number, draws: number) {
  return Promise.all(Array.from({ length: n }, async () => sdk.getFulfillLateInstructions({
    submitter, root: ROOT, request: await freshAddress(), randomness: { how: "beacon", round: 1n, signature: new Uint8Array(64) }, pages: await fresh(draws), draws,
  })));
}
const depositsOf = (kind: number, n: number): Batch["build"] => async (shape) => {
  const w = await world(); const assets = (await w.collectibles(n, kind)).map((c) => c.asset);
  const { transactions, skipped } = await sdk.getDepositManyInstructions({ rpc: w.rpc, depositor: w.owner, assets, feePayer: w.payer, ...shape });
  expect(skipped).toEqual([]);
  return { transactions, payer: w.payer };
};
const withdrawalsOf = (kind: number, status: number, n: number): Batch["build"] => async (shape) => {
  const w = await world(); const assets = (await w.positions(n, kind, status)).map((p) => p.asset); await w.pages(n);
  const { transactions, skipped } = await sdk.getWithdrawManyInstructions({ rpc: w.rpc, owner: w.owner, assets, feePayer: w.payer, ...shape });
  expect(skipped).toEqual([]);
  return { transactions, payer: w.payer };
};
const settlesOf = (account: Parameters<typeof drawnPull>[0]): Batch["build"] => async (shape) => {
  const w = await drawnPull(account);
  return { transactions: (await sdk.getSettleInstructions({ rpc: w.rpc, request: w.request, settler: w.owner, ...shape })).transactions, payer: w.owner };
};
/** What the bot and the site pack with packInstructionGroups. */
const packed = (groups: (payer: KeyPairSigner) => Promise<Instruction[][]>): Batch["build"] => async (shape) => {
  const payer = await generateKeyPairSigner();
  return { transactions: packInstructionGroups(await groups(payer), payer, [], shape), payer };
};

/** By builder, then case. What each transaction carries was worked out from the limits, so a change here is a change of what a batch costs its sender. */
const BATCHES: Record<string, Record<string, Batch>> = {
  getDepositManyInstructions: {
    "thirty Core, each of a collection of its own": { build: depositsOf(CollectibleKind.Core, 30), at: { 1: [9, 4, "logBytes"], 0: [2, 15, "bytes"], withTable: [3, 10] } },
    "eight pNFTs, each of a collection and rule set of its own": { build: depositsOf(CollectibleKind.Pnft, 8), at: { 1: [2, 4, "logBytes"], 0: [1, 8, "bytes"], withTable: [1, 8] } },
  },
  getWithdrawManyInstructions: {
    "thirty Core in custody, the USDC account to make": { build: withdrawalsOf(CollectibleKind.Core, PositionStatus.Held, 30), at: { 1: [11, 3, "logBytes"], 0: [3, 11, "bytes"], withTable: [4, 8] } },
    "thirty in the draw, each on a page of its own": { build: withdrawalsOf(CollectibleKind.Core, PositionStatus.Live, 30), at: { 1: [11, 3, "logBytes"], 0: [2, 16, "bytes"], withTable: [3, 10] } },
    "eight pNFTs in custody": { build: withdrawalsOf(CollectibleKind.Pnft, PositionStatus.Held, 8), at: { 1: [2, 4, "trace"], 0: [1, 8, "bytes"], withTable: [1, 8] } },
  },
  getClaimManyInstructions: {
    "a hundred, each on a page of its own": {
      merged: { named: 6, each: 2 }, at: { 1: [26, 4, "accounts"], 0: [6, 17, "bytes"], withTable: [8, 13] },
      build: async (shape) => {
        const w = await world(); const assets = (await w.positions(100, CollectibleKind.Core, PositionStatus.Live)).map((p) => p.asset); await w.pages(100);
        return { transactions: (await sdk.getClaimManyInstructions({ rpc: w.rpc, owner: w.owner, assets, feePayer: w.payer, ...shape })).transactions, payer: w.payer };
      },
    },
    "a hundred on one page": {
      merged: { named: 6, each: 2 }, at: { 1: [32, 4, "MAX_CLAIM_BATCH"], 0: [12, 9, "bytes"], withTable: [14, 8] },
      build: async (shape) => {
        const w = await world(); const assets = (await w.positions(100, CollectibleKind.Core, PositionStatus.Live, { page: 0 })).map((p) => p.asset); await w.pages(1);
        return { transactions: (await sdk.getClaimManyInstructions({ rpc: w.rpc, owner: w.owner, assets, feePayer: w.payer, ...shape })).transactions, payer: w.payer };
      },
    },
  },
  getSettleInstructions: {
    "ten depositors, every USDC account ready": { build: settlesOf(ready), at: { 1: [10, 1, null], 0: [3, 4, "bytes"], withTable: [5, 2] } },
    "ten depositors, every USDC account to make": { build: settlesOf(null), at: { 1: [5, 2, "logBytes"], 0: [3, 4, "bytes"], withTable: [5, 2] } },
    "ten depositors, every USDC account frozen": { build: settlesOf(frozen), at: { 1: [10, 1, null], 0: [3, 4, "bytes"], withTable: [4, 3] } },
  },
  getReclaimRentInstructions: {
    "a hundred and fifty pages": {
      merged: { named: 3, each: 1 }, at: { 1: [55, 3, "accounts"], 0: [18, 9, "bytes"], withTable: [20, 8] },
      build: async (shape) => {
        const w = await world(); const keys = await w.pages(150);
        const head = pageBytes(0, []).subarray(0, 64);
        for (const k of keys) w.m.set(k, program(head, rentOf(getPageSize()) + 1n));
        return { transactions: (await sdk.getReclaimRentInstructions({ rpc: w.rpc, feePayer: w.payer, ...shape })).transactions, payer: w.payer };
      },
    },
  },
  getFulfillPullInstructions: {
    "pulls of ten, each over ten pages": { room: TIP_ROOM, build: packed((p) => pullsToDraw(p, 12, MAX_PULLS)), at: { 1: [5, 3, "accounts"], 0: [1, 12, "bytes"], withTable: [1, 12] } },
    "pulls of one": { room: TIP_ROOM, build: packed((p) => pullsToDraw(p, 16, 1)), at: { 1: [7, 3, "computeUnits"], 0: [5, 4, "bytes"], withTable: [5, 4] } },
    "pulls whose count is not given": { room: TIP_ROOM, build: packed((p) => pullsToDraw(p, 12, 1, false)), at: { 1: [5, 3, "computeUnits"], 0: [5, 3, "computeUnits"], withTable: [5, 3] } },
  },
  getFulfillLateInstructions: {
    "late pulls of ten, each over ten pages": { room: TIP_ROOM, build: packed((p) => pullsDrawnLate(p, 12, MAX_PULLS)), at: { 1: [4, 3, "computeUnits"], 0: [1, 12, "bytes"], withTable: [2, 6] } },
    "late pulls of one": { room: TIP_ROOM, build: packed((p) => pullsDrawnLate(p, 12, 1)), at: { 1: [5, 3, "computeUnits"], 0: [5, 3, "computeUnits"], withTable: [5, 3] } },
  },
  // What the site and the bot pack themselves.
  packInstructionGroups: {
    "relists (the site)": {
      at: { 1: [25, 2, "logBytes"], 0: [12, 4, "bytes"], withTable: [12, 4] },
      build: async (shape) => {
        const w = await world(); const held = await w.positions(40, CollectibleKind.Core, PositionStatus.Held);
        const groups = await Promise.all(held.map(({ asset }) => sdk.getRelistInstructions({ rpc: w.rpc, owner: w.owner, asset })));
        return { transactions: packInstructionGroups(groups, w.payer, [], shape), payer: w.payer };
      },
    },
    "prices, each on a page and in a collection of its own (the bot)": {
      room: TIP_ROOM,
      at: { 1: [19, 3, "accounts"], 0: [6, 7, "bytes"], withTable: [6, 7] },
      build: packed(async (p) => Promise.all(Array.from({ length: 40 }, async () => sdk.getSetValueInstructions({
        priceAuthority: p, asset: await freshAddress(), collection: await freshAddress(), expectedValue: 0n, value: 1n, root: ROOT, page: await freshAddress(),
      })))),
    },
    "refunds, each to a player of its own (the bot)": {
      room: TIP_ROOM,
      at: { 1: [18, 3, "accounts"], 0: [6, 7, "bytes"], withTable: [7, 6] },
      build: packed(async (p) => Promise.all(Array.from({ length: 40 }, async () => [await sdk.getRefundPullInstructionAsync({
        caller: p, request: await freshAddress(), player: await freshAddress(), playerUsdc: await freshAddress(),
      })]))),
    },
  },
};

// ------------------------------------------------------------------ the checks

describe("the table", () => {
  /** Exports named after instructions that build none. */
  const NOT_BUILDERS = new Set([
    "MAX_INSTRUCTION_TRACE", "SQUADS_INSTRUCTION_DISCRIMINATORS", "SYSVAR_INSTRUCTIONS_ADDRESS", "VGachaInstruction", "decodePoolInstruction", "estimateInstructionTrace", "identifyVGachaInstruction",
    "parseVGachaInstruction", "poolInstructionName",
  ]);
  it("holds every exported builder of instructions", () => {
    const exported = [...Object.keys(sdk), ...Object.keys(governance)].filter((name) => /Instruction/i.test(name) && !(name in generated) && !NOT_BUILDERS.has(name));
    expect(exported.length).toBeGreaterThan(30);
    expect(exported.filter((name) => !(name in SINGLE) && !(name in BATCHES))).toEqual([]);
    // And names no builder that is gone.
    expect([...Object.keys(SINGLE), ...Object.keys(BATCHES)].filter((name) => !(name in sdk) && !(name in governance))).toEqual([]);
  });
});

/**
 * The lookup table a pool keeps, for version 0: the accounts two builds of
 * the same case both name (each has a pool of its own, at the same addresses).
 */
async function poolTable(build: () => Promise<readonly Instruction[]>): Promise<AddressesByLookupTableAddress> {
  const named = async () => new Set((await build()).flatMap((ix) => ix.accounts ?? []).map((a) => a.address));
  const [one, two] = [await named(), await named()];
  return { [await freshAddress()]: [...one].filter((a) => two.has(a)) };
}

describe("one of each builder's worst", () => {
  it.each(Object.entries(SINGLE))("%s", async (name, { build, byScript }) => {
    const { ixs, payer } = await build();
    expect(ixs.length).toBeGreaterThan(0);
    // Another account pays the fee, with a tip and a wallet's room, all at once: at version 1, and at version 0 with the pool's lookup table.
    const kept = byScript ? {} : WALLET_RESERVE;
    for (const shape of [{ version: 1 as const }, { version: 0 as const, addressLookupTables: await poolTable(async () => (await build()).ixs) }]) {
      expect(passed(byScript ? ixs : [...ixs, tipFrom(payer)], payer, shape, kept), `version ${shape.version}`).toEqual([]);
      expect(fitsInOneTransaction(ixs, payer, { ...shape, reserve: kept })).toBe(true);
    }
    // At version 0 without a table the network takes it whoever pays, so `send` can always fall back from version 1.
    expect(passed(ixs, payer, { version: 0 })).toEqual([]);
    // And with a wallet's room when the wallet that signs pays, but for the pool's own completion of a pNFT's withdrawal.
    const wallet = ixs.flatMap((ix) => ix.accounts ?? []).find((a) => a.role === AccountRole.WRITABLE_SIGNER && "signer" in a) as { signer: TransactionSigner } | undefined;
    if (!byScript && wallet && name !== "getFinishWithdrawInstructions") expect(passed(ixs, wallet.signer, { version: 0 }, WALLET_RESERVE)).toEqual([]);
  });
});

const CASES = Object.entries(BATCHES).flatMap(([builder, cases]) => Object.entries(cases).map(([name, batch]) => [builder, name, batch] as const));
/** Each transaction of a batch within every limit, and none with room for the next one's first. */
function expectFilled(transactions: Instruction[][], payer: TransactionSigner, batch: Batch, shape: Shape) {
  const { room = ROOM } = batch;
  transactions.forEach((ixs, i) => {
    // A tip and a wallet's room with it, but where one collectible alone leaves no room at version 0.
    const kept = room === TIP_ROOM || (shape.version === 0 && carriedBy(ixs, batch) === 1) ? {} : WALLET_RESERVE;
    expect(passed([...ixs, tipFrom(payer)], payer, shape, kept)).toEqual([]);
    const next = transactions[i + 1];
    if (next && carriedBy(ixs, batch) < MAX_CLAIM_BATCH) expect(fitsInOneTransaction(withOneMore(ixs, next, batch), payer, { ...shape, reserve: room })).toBe(false);
  });
}

describe.each(VERSIONS)("each batch at its worst, at version %i", (version) => {
  it.each(CASES)("%s: %s", async (_builder, _name, batch) => {
    const { room = ROOM } = batch;
    const { transactions, payer } = await batch.build({ version, reserve: room });
    expectFilled(transactions, payer, batch, { version });
    const [first, second] = transactions;
    // What packing keeps, with what a send adds: the tip's trace and logs, and the Compute Budget's (in `passed` at version 0).
    const packing: TransactionReserve = { ...room, trace: (room.trace ?? 0) + (version ? 3 : 1), logBytes: version ? 500 : 125 };
    const bound = second ? (passed(withOneMore(first!, second, batch), payer, { version }, packing)[0] ?? "MAX_CLAIM_BATCH") : null;
    expect([Math.max(...transactions.map((ixs) => carriedBy(ixs, batch))), transactions.length, bound]).toEqual(batch.at[version]);
  });
});

describe("each batch at its worst, at version 0 with the pool's lookup table", () => {
  it.each(CASES)("%s: %s", async (_builder, _name, batch) => {
    const { room = ROOM } = batch;
    const addressLookupTables = await poolTable(async () => (await batch.build({ version: 0 })).transactions.flat());
    const { transactions, payer } = await batch.build({ version: 0, reserve: room, addressLookupTables });
    expectFilled(transactions, payer, batch, { version: 0, addressLookupTables });
    expect([Math.max(...transactions.map((ixs) => carriedBy(ixs, batch))), transactions.length]).toEqual(batch.at.withTable);
  });
});

describe("the program's own instructions, as the generated builders make them", () => {
  const { instructions, types } = fixtureIdl();
  /** The most bytes an argument of `type` takes (its one string, a release's notes, holds 280 at most). */
  const sizeOf = (type: unknown): number => {
    const plain: Record<string, number> = { bool: 1, u8: 1, u16: 2, u32: 4, u64: 8, i64: 8, u128: 16, pubkey: 32, string: 4 + 280 };
    if (typeof type === "string") return plain[type] ?? Number.NaN;
    const t = type as { array?: [unknown, number]; option?: unknown; defined?: { name: string } };
    if (t.array) return sizeOf(t.array[0]) * t.array[1];
    if (t.option) return 1 + sizeOf(t.option);
    return types.find((x) => x.name === t.defined!.name)!.type.fields.reduce((n, f) => n + sizeOf(f.type), 0);
  };
  /** The most accounts past the named ones: a page a draw, a pNFT's Token Metadata accounts. claim_many and reclaim_rent are split by their builders. */
  const remainingOf: Record<string, number> = {
    fulfill_pull: MAX_PULLS, fulfill_beacon: MAX_PULLS, fulfill_fallback: MAX_PULLS, deposit_pnft: 11, withdraw: 11, finish_withdraw: 11, evict_blocked: 11, reload_parked: 11, claim_many: 2, reclaim_rent: 1,
  };

  it("have a generated builder each, and none has another", () => {
    const builders = Object.keys(generated).filter((name) => /^get[A-Z]\w*Instruction(Async)?$/.test(name)).map((name) => name.replace(/^get|Instruction(Async)?$/g, ""));
    const named = instructions.map((ix) => ix.name.replace(/(^|_)([a-z])/g, (_, __, c: string) => c.toUpperCase()));
    expect([...new Set(builders)].sort()).toEqual(named.sort());
  });

  it.each(instructions.map((ix) => [ix.name, ix] as const))("%s fits alone at either version, every account its own, with a wallet's room", async (name, ix) => {
    const payer = await generateKeyPairSigner();
    const named = await Promise.all(ix.accounts.map(async (a) => ({ address: a.address ?? await freshAddress(), role: ((a.signer ? 2 : 0) + (a.writable ? 1 : 0)) as AccountRole })));
    const accounts = [...named, ...(await fresh(remainingOf[name] ?? 0)).map((address) => ({ address, role: AccountRole.WRITABLE }))];
    const data = new Uint8Array(8 + ix.args.reduce((n, a) => n + sizeOf(a.type), 0));
    data.set(ix.discriminator);
    expect(Number.isFinite(data.length)).toBe(true);
    for (const version of VERSIONS) expect(passed([{ programAddress: VGACHA_PROGRAM_ADDRESS, accounts, data }], payer, { version }, version ? WALLET_RESERVE : {})).toEqual([]);
  });
});

/** The program's IDL, as the package ships it. */
function fixtureIdl() {
  return idl as unknown as {
    instructions: { name: string; discriminator: number[]; accounts: { name: string; address?: Address; signer?: boolean; writable?: boolean }[]; args: { type: unknown }[] }[];
    types: { name: string; type: { fields: { type: unknown }[] } }[];
  };
}

describe("what packing counts for each instruction", () => {
  /**
   * The most each took of compute, the instruction trace and the logs in the
   * program's sequence fuzzer (programs/vgacha/tests/fuzz_sequences), on its
   * binary and mainnet's Core, SPL Token, Token Metadata and Token Auth
   * Rules, each run again with lamports already at every address it creates.
   * A draw is of ten collectibles on pages of 4,096 slots, claim_many of 32
   * positions, reclaim_rent of 58 pages. fulfill_pull is with a proof of
   * average length (the test after next has the others).
   */
  const MEASURED: Record<string, [computeUnits: number, trace: number, logBytes: number]> = {
    initialize: [226_416, 5, 759], set_params: [16_214, 1, 250], record_release: [27_551, 2, 519], set_vrf_key: [115_797, 1, 361], set_guardian: [12_712, 1, 362], sweep_fees: [22_127, 2, 537],
    set_keeper: [27_071, 1, 344], refill_keeper: [33_149, 2, 564], claim_owed: [28_549, 2, 537], take_rent_surplus: [14_449, 2, 457], reclaim_rent: [116_370, 1, 306], grow_account: [5_330, 2, 428],
    guardian_pause: [12_816, 1, 324], guardian_freeze: [13_105, 1, 333], lift_freeze: [13_170, 1, 329], propose_admin: [13_154, 1, 363], accept_admin: [13_096, 1, 362], allow_collection: [19_975, 2, 425],
    disallow_collection: [13_054, 1, 329], add_page: [16_749, 2, 421], deposit: [59_680, 4, 1_030], deposit_pnft: [306_105, 18, 3_436], set_value: [25_949, 1, 347], open_reprice_window: [13_719, 1, 348],
    end_reprice_window: [13_663, 1, 335], claim: [27_653, 2, 533], claim_many: [285_628, 2, 2_956], withdraw: [47_221, 2, 813], finish_withdraw: [77_022, 9, 1_939], strand_leaving: [48_118, 3, 710],
    evict_blocked: [49_687, 4, 713], rest: [46_564, 4, 722], reload_parked: [38_130, 1, 367], strand_parked: [19_586, 1, 367], request_pull: [66_431, 5, 944], fulfill_pull: [199_000, 1, 1_426],
    fulfill_beacon: [293_215, 1, 1_350], fulfill_fallback: [124_292, 1, 1_288], settle: [94_967, 9, 1_842], refund_pull: [33_773, 2, 506], relist: [20_077, 1, 369],
  };
  /** The most of a pNFT's withdrawal and its completion, moved through Token Metadata. */
  const MEASURED_PNFT: typeof MEASURED = { withdraw: [286_583, 17, 3_425], finish_withdraw: [303_480, 18, 3_640] };
  const discriminatorOf = (name: string) => Uint8Array.from(fixtureIdl().instructions.find((ix) => ix.name === name)!.discriminator);
  const counted = (name: string, extra: Address[] = []) => {
    const facts = Object.values(VGACHA_INSTRUCTION_FACTS).find((f) => f.name === name)!;
    const accounts = [...Array.from({ length: facts.accounts }, () => NO_KEY), ...extra].map((address) => ({ address, role: AccountRole.READONLY }));
    const ix = [{ programAddress: VGACHA_PROGRAM_ADDRESS, accounts, data: discriminatorOf(name) }];
    return [estimateComputeUnits(ix), estimateInstructionTrace(ix), estimateLogBytes(ix)];
  };
  const EXTRA: Record<string, number> = { claim_many: 2 * MAX_CLAIM_BATCH, reclaim_rent: 58 };

  it("is measured for every instruction, never under what it took", () => {
    expect(Object.keys(MEASURED).sort()).toEqual(Object.values(VGACHA_INSTRUCTION_FACTS).map((f) => f.name).sort());
    for (const [name, took] of Object.entries(MEASURED)) {
      const extra = name === "deposit_pnft" ? [TOKEN_METADATA_PROGRAM_ADDRESS] : Array(EXTRA[name] ?? 0).fill(NO_KEY);
      counted(name, extra).forEach((n, i) => { expect(n, `${name}, ${["compute", "trace", "logs"][i]}`).toBeGreaterThanOrEqual(took[i]!); });
    }
    for (const [name, took] of Object.entries(MEASURED_PNFT)) counted(name, [TOKEN_METADATA_PROGRAM_ADDRESS]).forEach((n, i) => { expect(n, `${name} of a pNFT`).toBeGreaterThanOrEqual(took[i]!); });
  });

  it("is close to it for what goes in batches, so none leaves half empty", () => {
    for (const name of ["deposit", "deposit_pnft", "withdraw", "settle", "relist", "set_value", "refund_pull", "fulfill_pull", "fulfill_beacon", "fulfill_fallback", "claim_many", "reload_parked"]) {
      const extra = name === "deposit_pnft" ? [TOKEN_METADATA_PROGRAM_ADDRESS] : Array(EXTRA[name] ?? 0).fill(NO_KEY);
      const [units, , logs] = counted(name, extra), [tookUnits, , tookLogs] = MEASURED[name]!;
      expect(units! / tookUnits, `${name}, compute`).toBeLessThan(1.4);
      expect(logs! / tookLogs, `${name}, logs`).toBeLessThan(1.1);
    }
  });

  it("packs draws so that the length of their proofs never takes a batch past the ceiling", () => {
    // Checking a proof searches for a point: 103,000 units with the first try, 12,300 more for each other, each as
    // likely to fail as not (700 proofs measured: 115,000 on average, 201,000 at most). A draw takes 8,300.
    const beyond = (pulls: number, draws: number) => {
      const most = Math.floor((MAX_COMPUTE_UNITS - pulls * (103_000 + 8_300 * draws)) / 12_300);
      // The chance of over `most` failed tries in all before `pulls` that succeed.
      let within = 0;
      for (let failed = 0, p = 0.5 ** pulls; failed <= most; failed++, p = (p / 2) * ((failed + pulls - 1) / failed)) within += p;
      return 1 - within;
    };
    const { at: ten } = BATCHES.getFulfillPullInstructions!["pulls of ten, each over ten pages"]!, { at: one } = BATCHES.getFulfillPullInstructions!["pulls of one"]!;
    expect(beyond(ten[1][0], 10)).toBeLessThan(1e-6);
    expect(beyond(one[1][0], 1)).toBeLessThan(1e-6);
    // One pull more of ten, and one batch in three thousand would not go through.
    expect(beyond(ten[1][0] + 1, 10)).toBeGreaterThan(1e-4);
  });

  it("counts a pNFT as moved only where the instruction moves it", () => {
    for (const name of ["reload_parked", "evict_blocked"]) expect(counted(name, [TOKEN_METADATA_PROGRAM_ADDRESS])).toEqual(counted(name));
    expect(counted("withdraw", [TOKEN_METADATA_PROGRAM_ADDRESS])[0]).toBe(counted("withdraw")[0]! + 240_000);
  });

  it("leaves a full batch under the runtime's ceiling with a send's headroom", () => {
    expect(withHeadroom(PACK_COMPUTE_BUDGET)).toBeLessThanOrEqual(MAX_COMPUTE_UNITS);
  });
});

describe("what cannot be split is refused before anything is signed", () => {
  it("a vault proposal past its transaction, or past the one that executes it", async () => {
    const [multisig, member] = await fresh(2) as [Address, Address];
    const vault = await governance.findMultisigVaultPda(multisig);
    const propose = (instructions: Instruction[], version?: Version) => governance.getVaultProposalInstructions({ multisig, member, transactionIndex: 1n, instructions, version });
    const upgrade = await longestUpgrade(vault);
    await expect(propose(upgrade)).resolves.toBeTruthy();
    // Two upgrades' bytes pass version 0 and fit version 1.
    const twice = [...upgrade, ...(await longestUpgrade(vault)).slice(0, 1)];
    const refused = await failure(propose(twice));
    expect(isVGachaError(refused, "TOO_LARGE")).toBe(true);
    expect(refused.message).toMatch(/of 1232 bytes/);
    await expect(propose(twice, 1)).rejects.toThrow(/executes it/); // two hashes of the code pass a transaction's compute
    // Fifty-five accounts of their own fit a version 1 proposal, and not the execute, which locks five more.
    const wide = async (n: number): Promise<Instruction[]> => [{ programAddress: NO_KEY, accounts: (await fresh(n)).map((address) => ({ address, role: AccountRole.WRITABLE })) }];
    await expect(propose(await wide(57), 1)).resolves.toBeTruthy();
    await expect(propose(await wide(58), 1)).rejects.toThrow(/executes it/);
    // What a many-builder packs for a vault goes in a proposal.
    const w = await world();
    const signer = createNoopSigner(vault);
    const assets = (await w.collectibles(12, CollectibleKind.Core, vault)).map((c) => c.asset);
    const { transactions } = await sdk.getDepositManyInstructions({ rpc: w.rpc, depositor: signer, assets, version: 0, reserve: SQUADS_VAULT_RESERVE });
    for (const ixs of transactions) await expect(propose(ixs)).resolves.toBeTruthy();
  });

  it("a draw given more pages than it can land on", async () => {
    const submitter = await generateKeyPairSigner();
    const draw = async (pages: number, draws?: number) => sdk.getFulfillPullInstructions({ submitter, root: ROOT, request: ROOT, proof: new Uint8Array(80), pages: await fresh(pages), draws });
    await expect(draw(MAX_PULLS, MAX_PULLS)).resolves.toHaveLength(1);
    expect((await failure(draw(MAX_PULLS + 1))).code).toBe("INVALID_OPTIONS");
    for (const draws of [0, 11, 1.5]) expect((await failure(draw(1, draws))).code).toBe("INVALID_OPTIONS");
  });

  it("instructions that must lead a batch go ahead of it when the first group leaves them no room", async () => {
    const payer = await generateKeyPairSigner();
    const wide = async (n: number): Promise<Instruction[]> => [{ programAddress: NO_KEY, accounts: (await fresh(n)).map((address) => ({ address, role: AccountRole.WRITABLE })) }];
    const [lead, one, two] = [await wide(30), await wide(40), await wide(10)];
    expect(packInstructionGroups([one, two], payer, lead)).toEqual([lead, [...one, ...two]]);
    // With room for both they travel together, though the wallet's room is short of it.
    const [small, rest] = [await wide(10), await wide(51)];
    expect(packInstructionGroups([rest], payer, small, { reserve: WALLET_RESERVE })).toEqual([[...small, ...rest]]);
    expect(packInstructionGroups([], payer, lead)).toEqual([]);
  });
});
