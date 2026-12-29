// The program's instructions, family by family, in a version 1 and a
// version 0 transaction as the SDK builds them: each compiles, goes out as
// base64 on the wire and decodes back to the same instructions, its limits
// and priority fee in the message's config (version 1) or as Compute Budget
// instructions (version 0); and batches of draws packed per version (compute
// bounds a version 1 batch, size a version 0 one).
import { describe, expect, it } from "vitest";
import {
  AccountRole, address, blockhash, compileTransaction, createNoopSigner, decompileTransactionMessage, generateKeyPairSigner, getBase64EncodedWireTransaction,
  getBase64Encoder, getCompiledTransactionMessageDecoder, getTransactionDecoder, getTransactionMessageComputeUnitLimit, getTransactionMessageComputeUnitPrice,
  getTransactionMessageHeapSize, getTransactionMessageLoadedAccountsDataSizeLimit, getTransactionMessagePriorityFeeLamports, isSignerRole, isWritableRole,
  type Address, type Instruction, type TransactionSigner,
} from "@solana/kit";
import {
  createVGachaTransactionMessage, estimateComputeUnits, findConfigPda, fitsInOneTransaction, getClaimManyInstructionAsync, getDepositInstructionAsync,
  getDepositPnftInstructionAsync, getFulfillBeaconInstructionAsync, getFulfillFallbackInstructionAsync, getFulfillPullInstructions, getReclaimRentInstructionAsync, getRefundPullInstructionAsync,
  getRequestPullInstructionAsync, getSetParamsInstruction, getSetValueInstructionAsync, getSettleInstructionAsync, getWithdrawInstructionAsync, MAX_COMPUTE_UNITS,
  packInstructionGroups, PACK_COMPUTE_BUDGET, paramsOf, decodePoolConfig, pnftTransferAccounts, transactionSizeLimitOf, transactionSizeOf, withHeadroom,
} from "../src/index.js";
import { getExtendProgramInstruction } from "../src/governance.js";
import { configBytes, freshAddress } from "./pool-fixture.js";

const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
const LIFETIME = { blockhash: blockhash("4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM"), lastValidBlockHeight: 100n };
const addrs = (n: number) => Promise.all(Array.from({ length: n }, freshAddress));
/** An instruction as compared; the fee payer, wherever it appears, as the message makes it (a writable signer). */
const view = (ix: Instruction, payer?: Address) => ({
  program: ix.programAddress,
  accounts: (ix.accounts ?? []).map((a) => (a.address === payer ? `${a.address} s w` : `${a.address}${isSignerRole(a.role) ? " s" : ""}${isWritableRole(a.role) ? " w" : ""}`)),
  data: Buffer.from(ix.data ?? []).toString("hex"),
});

/** One of the program's instructions of each family, as the SDK's builders make them. */
async function families(payer: TransactionSigner) {
  const s = (a: Address) => createNoopSigner(a);
  const [player, depositor, asset, mint, collection, root, page, request, usdc, owner] = await addrs(10);
  const [config] = await findConfigPda();
  const pages = await addrs(6);
  const tail = await pnftTransferAccounts(mint!, depositor!, await freshAddress(), await freshAddress());
  const withTail = (ix: Instruction, t: Instruction["accounts"]) => ({ ...ix, accounts: [...(ix.accounts ?? []), ...(t ?? [])] });
  const claimPairs = (await addrs(28)).flatMap((p, i) => [{ address: pages[i % 6]!, role: AccountRole.READONLY }, { address: p, role: AccountRole.WRITABLE }]);
  return {
    pull: [await getRequestPullInstructionAsync({ player: s(player!), request: request!, playerUsdc: usdc!, count: 10, maxUnitPrice: 9n, nonce: 3n, autoRelistMax: 0n, tip: 10_000n })],
    refund: [await getRefundPullInstructionAsync({ caller: payer, request: request!, player: player!, playerUsdc: usdc! })],
    settle: await Promise.all([0, 1, 2].map(async (index) => getSettleInstructionAsync({
      settler: payer, request: request!, player: player!, depositor: depositor!, depositorUsdc: usdc!, usdcMint: mint!, index, position: (await addrs(1))[0]!,
    }))),
    deposit: [await getDepositInstructionAsync({ depositor: s(depositor!), asset: asset!, collection: collection!, acceptMin: 5n })],
    depositPnft: [withTail(await getDepositPnftInstructionAsync({ depositor: s(depositor!), mint: mint!, collection: collection!, acceptMin: 0n }), tail)],
    withdraw: [await getWithdrawInstructionAsync({ depositor: s(depositor!), root: root!, page: page!, position: (await addrs(1))[0]!, asset: asset!, collection: collection!, depositorUsdc: usdc! })],
    claimMany: [withTail(await getClaimManyInstructionAsync({ depositor: s(depositor!), depositorUsdc: usdc! }), claimPairs)],
    fulfill: await getFulfillPullInstructions({ submitter: payer, root: root!, request: request!, proof: new Uint8Array(80).fill(7), pages: pages.slice(0, 3) }),
    beacon: [withTail(await getFulfillBeaconInstructionAsync({ submitter: payer, root: root!, request: request!, signature: new Uint8Array(64) }), pages.slice(0, 10).map((p) => ({ address: p, role: AccountRole.WRITABLE })))],
    fallback: [withTail(await getFulfillFallbackInstructionAsync({ submitter: payer, root: root!, request: request! }), pages.slice(0, 2).map((p) => ({ address: p, role: AccountRole.WRITABLE })))],
    reclaim: [withTail(await getReclaimRentInstructionAsync({ root: root! }), pages.map((p) => ({ address: p, role: AccountRole.WRITABLE })))],
    setValue: [await getSetValueInstructionAsync({ priceAuthority: s(owner!), root: root!, page: page!, position: (await addrs(1))[0]!, allowed: (await addrs(1))[0]!, value: 7n, expectedValue: 0n })],
    admin: [getSetParamsInstruction({ admin: s(owner!), config, params: paramsOf(decodePoolConfig(configBytes({ treasury: owner, priceAuthority: owner }))), expectedVersion: 1 })],
    // Sent directly (an upgrade itself executes through the code multisig, at version 0).
    extendProgram: [await getExtendProgramInstruction({ payer: payer.address, bytes: 20_000 })],
  };
}

/** A message of `instructions` at `version` with set limits and fee, out on the wire as base64, and back. */
function roundTrip(instructions: Instruction[], feePayer: TransactionSigner, version: 0 | 1, heapSize?: number) {
  const message = createVGachaTransactionMessage({
    instructions, feePayer, lifetime: LIFETIME, version, computeUnitLimit: 250_000, loadedAccountsDataSizeLimit: 3_000_000, computeUnitPrice: 40_000n, heapSize,
  });
  const wire = getBase64EncodedWireTransaction(compileTransaction(message));
  const bytes = getBase64Encoder().encode(wire);
  const back = decompileTransactionMessage(getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(bytes).messageBytes));
  return { wire, bytes: bytes.length, back };
}

describe("each family of the program's instructions at both versions", () => {
  it("round-trips through the wire at version 1: its limits and fee in the config, no Compute Budget instruction", async () => {
    const payer = await generateKeyPairSigner();
    for (const [name, ixs] of Object.entries(await families(payer))) {
      const { back, wire, bytes } = roundTrip(ixs, payer, 1, 64 * 1024);
      expect(back.version, name).toBe(1);
      expect((back.instructions as readonly Instruction[]).map((ix) => view(ix)), name).toEqual(ixs.map((ix) => view(ix, payer.address)));
      expect(back.instructions.some((ix) => ix.programAddress === COMPUTE_BUDGET), name).toBe(false);
      expect([getTransactionMessageComputeUnitLimit(back), getTransactionMessageLoadedAccountsDataSizeLimit(back), getTransactionMessageHeapSize(back)], name).toEqual([250_000, 3_000_000, 64 * 1024]);
      // 40,000 micro-lamports a unit over 250,000 units: 10,000 lamports in all.
      expect(getTransactionMessagePriorityFeeLamports(back as never), name).toBe(10_000n);
      expect(/^[A-Za-z0-9+/]+=*$/.test(wire), name).toBe(true);
      expect(bytes, name).toBeLessThanOrEqual(transactionSizeLimitOf(1));
    }
  });

  it("round-trips through the wire at version 0: the same limits and the price as Compute Budget instructions after its own", async () => {
    const payer = await generateKeyPairSigner();
    for (const [name, ixs] of Object.entries(await families(payer))) {
      // Those over 1,232 bytes without lookup tables (28 claims in one) are left to the size tests.
      if ((transactionSizeOf(ixs, payer, { version: 0 }) ?? Infinity) > transactionSizeLimitOf(0)) continue;
      const { back } = roundTrip(ixs, payer, 0);
      expect(back.version, name).toBe(0);
      const own = (back.instructions as readonly Instruction[]).filter((ix) => ix.programAddress !== COMPUTE_BUDGET);
      expect(own.map((ix) => view(ix)), name).toEqual(ixs.map((ix) => view(ix, payer.address)));
      expect((back.instructions as readonly Instruction[]).slice(0, ixs.length).map((ix) => view(ix)), name).toEqual(ixs.map((ix) => view(ix, payer.address)));
      expect([getTransactionMessageComputeUnitLimit(back), getTransactionMessageLoadedAccountsDataSizeLimit(back)], name).toEqual([250_000, 3_000_000]);
      expect(getTransactionMessageComputeUnitPrice(back as never), name).toBe(40_000n);
    }
  });

  it("fits at version 1 what version 0 fits only with lookup tables", async () => {
    const payer = await generateKeyPairSigner();
    const { claimMany } = await families(payer);
    for (const ixs of [claimMany]) {
      expect(fitsInOneTransaction(ixs, payer, { version: 1 })).toBe(true);
      expect(fitsInOneTransaction(ixs, payer, { version: 0 })).toBe(false);
      const table = { [address("AddressLookupTab1e1111111111111111111111111")]: [...new Set(ixs.flatMap((ix) => (ix.accounts ?? []).filter((a) => !isSignerRole(a.role)).map((a) => a.address)))] };
      expect(fitsInOneTransaction(ixs, payer, { version: 0, addressLookupTables: table })).toBe(true);
    }
  });
});

describe("batches of draws, packed per version", () => {
  /** Pulls drawn on a large pool. Each lands on `pagesEach` pages of `pool`, with a request of its own. */
  async function draws(n: number, pagesEach: number, pool: Address[], payer: TransactionSigner, root: Address) {
    return Promise.all(Array.from({ length: n }, async (_, i) => getFulfillPullInstructions({
      submitter: payer, root, request: (await addrs(1))[0]!, proof: new Uint8Array(80).fill(i), pages: Array.from({ length: pagesEach }, (_, k) => pool[(i * pagesEach + k) % pool.length]!), draws: pagesEach,
    })));
  }

  it("at version 1, compute bounds a batch: seven pulls of two, about 168,000 units each, within the 1.4M ceiling with headroom", async () => {
    const payer = await generateKeyPairSigner();
    const pool = await addrs(40), root = (await addrs(1))[0]!;
    const batches = packInstructionGroups(await draws(20, 2, pool, payer, root), payer, [], { version: 1 });
    expect(batches.map((b) => b.length)).toEqual([7, 7, 6]);
    for (const b of batches) {
      expect(estimateComputeUnits(b)).toBeLessThanOrEqual(PACK_COMPUTE_BUDGET);
      expect(withHeadroom(estimateComputeUnits(b))).toBeLessThanOrEqual(MAX_COMPUTE_UNITS);
      expect(transactionSizeOf(b, payer, { version: 1 })!).toBeLessThanOrEqual(4096);
    }
    expect(fitsInOneTransaction(batches[0]!, payer, { version: 1 })).toBe(true);
    expect(fitsInOneTransaction([...batches[0]!, batches[1]![0]!], payer, { version: 1 })).toBe(false);
  });

  it("at version 0, size bounds a batch without lookup tables, and the shared accounts in a table let more in", async () => {
    const payer = await generateKeyPairSigner();
    const pool = await addrs(40), root = (await addrs(1))[0]!;
    const groups = await draws(20, 2, pool, payer, root);
    const bare = packInstructionGroups(groups, payer, [], { version: 0 });
    expect(Math.max(...bare.map((b) => b.length))).toBeLessThan(7);
    for (const b of bare) expect(transactionSizeOf(b, payer, { version: 0 })!).toBeLessThanOrEqual(1232);
    // The pool's table: its root, config, sysvars and pages (requests are new each time).
    const [config] = await findConfigPda();
    const table = { [address("AddressLookupTab1e1111111111111111111111111")]: [root, config, address("SysvarS1otHashes111111111111111111111111111"), ...pool] };
    const tabled = packInstructionGroups(groups, payer, [], { version: 0, addressLookupTables: table });
    expect(Math.max(...tabled.map((b) => b.length))).toBeGreaterThan(Math.max(...bare.map((b) => b.length)));
    expect(Math.max(...tabled.map((b) => b.length))).toBeLessThanOrEqual(7);
    // A group too large alone still gets a transaction of its own, and `first` leads the first batch.
    const lead = groups[0]!;
    const packed = packInstructionGroups(groups.slice(1, 3), payer, lead, { version: 1 });
    expect(packed[0]!.slice(0, lead.length)).toEqual(lead);
  });

  it("a version 1 batch is refused lookup tables", async () => {
    const payer = await generateKeyPairSigner();
    expect(() => createVGachaTransactionMessage({ instructions: [], feePayer: payer, lifetime: LIFETIME, version: 1, addressLookupTables: { [address("AddressLookupTab1e1111111111111111111111111")]: [payer.address] } }))
      .toThrow(/no address lookup tables/);
  });
});
