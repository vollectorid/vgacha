// createSender against a stand-in RPC: the limits a transaction declares are
// what its simulation used plus headroom, in the message's config (version 1,
// the default) or as Compute Budget instructions (version 0); a transaction
// refused because it needed more is measured again and sent again, and
// nothing else is retried; the wire transaction goes out base64-encoded; a
// wallet that cannot sign version 1 gets version 0. And the sizes and
// account counts the many-builders pack to, at either version.
import { describe, expect, it } from "vitest";
import {
  AccountRole, address, blockhash, generateKeyPairSigner, getBase64Encoder, getSolanaErrorFromTransactionError, getTransactionMessageSize,
  type Instruction, type ReadonlyUint8Array,
} from "@solana/kit";
import {
  accountsLockedBy, computeUnitPriceFor, createSender, createVGachaTransactionMessage, DEFAULT_TRANSACTION_VERSION, estimateComputeUnits,
  DEPOSIT_DISCRIMINATOR, DEPOSIT_PNFT_DISCRIMINATOR, estimateInstructionTrace, estimateLogBytes, fitsInOneTransaction, MAX_INSTRUCTION_TRACE, MAX_LOG_BYTES, packInstructionGroups,
  SET_VALUE_DISCRIMINATOR, SETTLE_DISCRIMINATOR, VGACHA_PROGRAM_ADDRESS, getFulfillPullInstructionDataEncoder, isUserRejection, MAX_COMPUTE_UNITS, MAX_LOADED_DATA,
  MAX_TRANSACTION_ACCOUNTS, PACK_COMPUTE_BUDGET, priorityFeeLamportsFor, transactionSizeLimitOf, transactionSizeOf, transactionVersionFor,
  withDataHeadroom, withHeadroom, withVersionFallback, VGachaError, type CostedInstruction,
} from "../src/index.js";
import { SIZE_LIMIT } from "./helpers.js";
import { addresses, decodeWire, fakeSendRpc, instruction, naming, simulated, versionZeroOnly } from "./send-fixture.js";

/** What the fake RPC's first simulation measures, and its second (each simulation needs more). */
const [first, second] = [simulated(1), simulated(2)];

describe("sending at version 1 (the default)", () => {
  it("builds version 1 by default, its limits in the message's config: what the simulation used, each with headroom", async () => {
    expect(DEFAULT_TRANSACTION_VERSION).toBe(1);
    const { rpc, sent } = fakeSendRpc([]);
    await createSender({ rpc })([instruction()], await generateKeyPairSigner());
    expect(sent).toHaveLength(1);
    const tx = decodeWire(sent[0]!);
    expect(tx.version).toBe(1);
    expect(tx.budgetIxs).toBe(0); // no Compute Budget instructions
    expect(tx).toMatchObject({ units: withHeadroom(first.units), data: withDataHeadroom(first.loadedData), feeLamports: undefined, heap: undefined });
  });

  it("pays a priority fee as a total: the price per compute unit times the declared limit, rounded up", async () => {
    const { rpc, sent } = fakeSendRpc([]);
    await createSender({ rpc })([instruction()], await generateKeyPairSigner(), { priorityFee: 300 });
    const tx = decodeWire(sent[0]!);
    expect(tx.feeLamports).toBe(priorityFeeLamportsFor(300n, withHeadroom(first.units)));
    expect(tx.feeLamports).toBe(BigInt(Math.ceil((300 * withHeadroom(first.units)) / 1e6)));
    // Or a total given as such, and a heap frame.
    const given = fakeSendRpc([]);
    await createSender({ rpc: given.rpc })([instruction()], await generateKeyPairSigner(), { priorityFeeLamports: 12_345n, heapSize: 64 * 1024 });
    expect(decodeWire(given.sent[0]!)).toMatchObject({ version: 1, feeLamports: 12_345n, heap: 64 * 1024 });
  });

  it("sends the wire transaction base64-encoded, past 1,232 bytes", async () => {
    // 70 accounts of data would not fit, but 50 of them do at version 1: about 1,800 bytes.
    const big = naming(await addresses(50), new Uint8Array(400));
    const { rpc, sent, sendOptions } = fakeSendRpc([]);
    await createSender({ rpc })([big], await generateKeyPairSigner());
    expect(sendOptions[0]).toMatchObject({ encoding: "base64" });
    const tx = decodeWire(sent[0]!);
    expect(tx.version).toBe(1);
    expect(tx.bytes).toBeGreaterThan(SIZE_LIMIT[0]);
    expect(tx.bytes).toBeLessThanOrEqual(SIZE_LIMIT[1]);
  });

  it("signs at version 0 when the signer cannot sign version 1, and never retries a refusal", async () => {
    const ledger = await versionZeroOnly();
    const { rpc, sent, counts } = fakeSendRpc([]);
    await createSender({ rpc })([instruction()], ledger, { priorityFee: 300 });
    expect(ledger.attempts).toEqual([1, 0]);
    const tx = decodeWire(sent[0]!);
    expect(tx.version).toBe(0);
    expect(tx.price).toBe(300n); // the fee as a price per compute unit
    expect(counts().sends).toBe(1);
    // Without the fallback, the failure is the caller's.
    await expect(createSender({ rpc: fakeSendRpc([]).rpc })([instruction()], await versionZeroOnly(), { versionFallback: false })).rejects.toThrow(/unsupported/);
    // The person declined, so not asked again.
    const declined = await versionZeroOnly({ reject: true });
    await expect(createSender({ rpc: fakeSendRpc([]).rpc })([instruction()], declined)).rejects.toThrow(/rejected/);
    expect(declined.attempts).toEqual([1]);
  });

  it("takes no address lookup tables", async () => {
    const payer = await generateKeyPairSigner();
    const table = { [address("AddressLookupTab1e1111111111111111111111111")]: await addresses(3) };
    const failure = await createSender({ rpc: fakeSendRpc([]).rpc })([instruction()], payer, { addressLookupTables: table }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(VGachaError);
    expect((failure as VGachaError).code).toBe("INVALID_OPTIONS");
  });
});

describe("sending at version 0", () => {
  it("declares what the simulation used, the loaded data and the compute each with headroom, as Compute Budget instructions", async () => {
    const { rpc, sent } = fakeSendRpc([]);
    const send = createSender({ rpc });
    await send([instruction()], await generateKeyPairSigner(), { version: 0 });
    expect(sent).toHaveLength(1);
    const tx = decodeWire(sent[0]!);
    expect(tx.version).toBe(0);
    expect(tx.budgetIxs).toBe(2);
    expect(tx).toMatchObject({ units: withHeadroom(first.units), data: withDataHeadroom(first.loadedData) });
    expect(withHeadroom(first.units)).toBeGreaterThan(first.units);
    // The client's numbers: +10% and 16 KiB, at most 64 MiB, the ceiling when nothing was measured.
    expect(withDataHeadroom(first.loadedData)).toBe(Math.ceil(first.loadedData * 1.1) + 16_384);
    expect(withDataHeadroom(0)).toBe(64 * 1024 * 1024);
    expect(withDataHeadroom(63 * 1024 * 1024)).toBe(64 * 1024 * 1024);
  });

  it("carries a total priority fee as the price per compute unit it comes to, rounded up", async () => {
    const { rpc, sent } = fakeSendRpc([]);
    await createSender({ rpc })([instruction()], await generateKeyPairSigner(), { version: 0, priorityFeeLamports: 1_000n });
    const tx = decodeWire(sent[0]!);
    expect(tx.price).toBe(computeUnitPriceFor(1_000n, withHeadroom(first.units)));
    expect(priorityFeeLamportsFor(tx.price!, withHeadroom(first.units))).toBeGreaterThanOrEqual(1_000n);
  });

  it("compresses the message with the lookup tables given", async () => {
    const payer = await generateKeyPairSigner();
    const accounts = await addresses(20);
    const table = { [address("AddressLookupTab1e1111111111111111111111111")]: accounts };
    const plain = transactionSizeOf([naming(accounts)], payer, { version: 0 })!;
    const compressed = transactionSizeOf([naming(accounts)], payer, { version: 0, addressLookupTables: table })!;
    expect(compressed).toBeLessThan(plain - 20 * 28); // each account one byte instead of 32, the table named once
    const { rpc, sent } = fakeSendRpc([]);
    await createSender({ rpc })([naming(accounts)], payer, { version: 0, addressLookupTables: table, priorityFee: 1 });
    expect(getBase64Encoder().encode(sent[0]!).length).toBe(compressed);
  });
});

describe.each([1, 0] as const)("measuring again, at version %i", (version) => {
  it("measures again and sends again when the state moved and it needed more", async () => {
    // As Kit reports a preflight refusal: the transaction error, as the cause.
    const refused = new Error("preflight", { cause: getSolanaErrorFromTransactionError({ InstructionError: [2, "ComputationalBudgetExceeded"] }) });
    const { rpc, sent, counts } = fakeSendRpc([refused]);
    await createSender({ rpc })([instruction()], await generateKeyPairSigner(), { version });
    expect(counts()).toEqual({ simulations: 2, sends: 2 });
    expect(decodeWire(sent[0]!)).toMatchObject({ version, units: withHeadroom(second.units), data: withDataHeadroom(second.loadedData) }); // the second measurement, not the first
  });

  it("measures again after the loaded-data limit was exceeded, and sends the new measurement", async () => {
    const tooMuch = new Error("preflight", { cause: getSolanaErrorFromTransactionError("MaxLoadedAccountsDataSizeExceeded") });
    const { rpc, sent, counts } = fakeSendRpc([tooMuch]);
    await createSender({ rpc })([instruction()], await generateKeyPairSigner(), { version });
    expect(counts()).toEqual({ simulations: 2, sends: 2 });
    expect(decodeWire(sent[0]!).data).toBe(withDataHeadroom(second.loadedData));
  });

  it("gives up after `attempts` when it keeps needing more", async () => {
    const tooMuch = () => new Error("preflight", { cause: getSolanaErrorFromTransactionError("MaxLoadedAccountsDataSizeExceeded") });
    const { rpc, counts } = fakeSendRpc([tooMuch(), tooMuch()]);
    await expect(createSender({ rpc })([instruction()], await generateKeyPairSigner(), { attempts: 2, version })).rejects.toThrow();
    expect(counts().sends).toBe(2);
  });

  it("does not retry any other failure", async () => {
    const other = new Error("preflight", { cause: getSolanaErrorFromTransactionError({ InstructionError: [2, { Custom: 6012 }] }) });
    const { rpc, counts } = fakeSendRpc([other]);
    await expect(createSender({ rpc })([instruction()], await generateKeyPairSigner(), { version })).rejects.toThrow();
    expect(counts()).toEqual({ simulations: 1, sends: 1 });
  });

  it("tells running out of compute inside a program from other aborts, by the logs of what landed", async () => {
    const failed = { err: { InstructionError: [1, "ProgramFailedToComplete"] }, logs: ["Program X consumed 26627 of 26627 compute units", "Program X failed: exceeded CUs meter at BPF instruction"] };
    const outOfCompute = fakeSendRpc([], [failed]);
    await createSender({ rpc: outOfCompute.rpc })([instruction()], await generateKeyPairSigner(), { version });
    expect(outOfCompute.counts()).toEqual({ simulations: 2, sends: 2 }); // measured again and sent again
    const aborted = fakeSendRpc([], [{ err: failed.err, logs: ["Program X failed: Access violation in stack frame 5"] }]);
    await expect(createSender({ rpc: aborted.rpc })([instruction()], await generateKeyPairSigner(), { version })).rejects.toThrow();
    expect(aborted.counts().sends).toBe(1); // a real fault: reported, not retried
  });

  it("calls a transaction expired only once a node past the expiry has no record of it, and says to send the same instructions again", async () => {
    // Never confirmed, the chain past the blockhash's last valid height, and no record of it in the history.
    const { rpc, counts, historyReads } = fakeSendRpc([], [], { pending: true, blockHeight: 101n });
    const failure = await createSender({ rpc })([instruction()], await generateKeyPairSigner(), { version, attempts: 1 }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(VGachaError);
    expect((failure as VGachaError).code).toBe("TRANSACTION_EXPIRED");
    expect((failure as Error).message).toMatch(/nothing was charged. Send the same instructions again/);
    expect((failure as Error).message).not.toMatch(/build and send it again/);
    expect((failure as VGachaError).context.signature).toBeTypeOf("string");
    expect(historyReads()).toBe(1); // looked up once more
    expect(counts().sends).toBe(1);
  });
});

describe("what fits one transaction", () => {
  it("checks the size by compiling it, against the version's limit", async () => {
    const payer = await generateKeyPairSigner();
    expect(transactionSizeLimitOf(1)).toBe(4096);
    expect(transactionSizeLimitOf(0)).toBe(1232);
    expect(fitsInOneTransaction([instruction()], payer)).toBe(true);
    // 40 distinct accounts at 32 bytes each: past 1,232 bytes, well within 4,096.
    const many = naming(await addresses(40));
    expect(fitsInOneTransaction([many], payer, { version: 0 })).toBe(false);
    expect(fitsInOneTransaction([many], payer, { version: 1 })).toBe(true);
    expect(fitsInOneTransaction([many], payer)).toBe(true); // version 1 by default
  });

  it.each([0, 1] as const)("finds the byte boundary of version %i exactly", async (version) => {
    const payer = await generateKeyPairSigner();
    const accounts = await addresses(20);
    const limit = transactionSizeLimitOf(version);
    // Grow the data byte by byte. The last size that fits is the limit, to the byte.
    const sizeAt = (n: number) => transactionSizeOf([naming(accounts, new Uint8Array(n))], payer, { version })!;
    let n = Math.max(1, limit - sizeAt(1) - 8);
    while (sizeAt(n + 1) <= limit) n++;
    expect(sizeAt(n)).toBe(limit);
    expect(fitsInOneTransaction([naming(accounts, new Uint8Array(n))], payer, { version })).toBe(true);
    expect(fitsInOneTransaction([naming(accounts, new Uint8Array(n + 1))], payer, { version })).toBe(false);
    // The size reported is the size of the message the SDK builds.
    const message = createVGachaTransactionMessage({
      instructions: [naming(accounts, new Uint8Array(n))], feePayer: payer, version,
      lifetime: { blockhash: blockhash("11111111111111111111111111111111"), lastValidBlockHeight: 0n }, computeUnitLimit: 1, loadedAccountsDataSizeLimit: 1, ...(version === 1 ? { priorityFeeLamports: 5n } : { computeUnitPrice: 5n }),
    });
    expect(getTransactionMessageSize(message)).toBe(limit);
  });

  it.each([0, 1] as const)("locks at most 64 accounts at version %i, the compute budget program counted at version 0", async (version) => {
    const payer = await generateKeyPairSigner();
    // With the fee payer and the program besides, 62 named accounts lock 64.
    const at = async (n: number) => [naming(await addresses(n))];
    const top = version === 1 ? MAX_TRANSACTION_ACCOUNTS - 2 : MAX_TRANSACTION_ACCOUNTS - 3;
    const ok = await at(top);
    expect(accountsLockedBy(ok, payer.address)).toBe(top + 2);
    // At version 0, 61 accounts pass 1,232 bytes long before 64 locks, so the lookup tables are what makes them fit.
    const table = version === 0 ? { [address("AddressLookupTab1e1111111111111111111111111")]: ok[0]!.accounts!.map((a) => a.address) } : undefined;
    expect(fitsInOneTransaction(ok, payer, { version, addressLookupTables: table })).toBe(true);
    const over = [naming([...ok[0]!.accounts!.map((a) => a.address), ...(await addresses(1))])];
    const table2 = version === 0 ? { [address("AddressLookupTab1e1111111111111111111111111")]: over[0]!.accounts!.map((a) => a.address) } : undefined;
    expect(fitsInOneTransaction(over, payer, { version, addressLookupTables: table2 })).toBe(false);
  });

  it("estimates compute from what the program's runs measured, and packs within the budget", async () => {
    const payer = await generateKeyPairSigner();
    const pull: Instruction = { programAddress: VGACHA_PROGRAM_ADDRESS, accounts: [], data: getFulfillPullInstructionDataEncoder().encode({ proof: new Uint8Array(80) }) };
    expect(estimateComputeUnits([pull])).toBe(238_000);
    // Counted as a pull of ten, compute, not bytes, bounds a version 1 transaction of them (five fit 1.2M).
    expect(fitsInOneTransaction(Array.from({ length: 5 }, () => pull), payer)).toBe(true);
    expect(fitsInOneTransaction(Array.from({ length: 6 }, () => pull), payer)).toBe(false);
    expect(5 * 238_000).toBeLessThanOrEqual(PACK_COMPUTE_BUDGET);
    // One whose builder says what it takes is counted by that, and a copy of it keeps it.
    const known: CostedInstruction = { ...pull, cost: { computeUnits: 158_800, trace: 1, logBytes: 640 } };
    expect([estimateComputeUnits([{ ...known }]), estimateInstructionTrace([known]), estimateLogBytes([known])]).toEqual([158_800, 1, 640]);
    expect(fitsInOneTransaction(Array.from({ length: 7 }, () => known), payer)).toBe(true);
    expect(withHeadroom(PACK_COMPUTE_BUDGET)).toBeLessThanOrEqual(MAX_COMPUTE_UNITS);
    // A pNFT moved through Token Metadata, and an unknown program, counted high.
    const pnft: Instruction = { ...pull, data: DEPOSIT_PNFT_DISCRIMINATOR, accounts: [{ address: address("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s"), role: AccountRole.READONLY }] };
    expect(estimateComputeUnits([pnft])).toBe(315_000);
    expect(estimateComputeUnits([instruction()])).toBe(200_000);
    expect(MAX_LOADED_DATA).toBe(64 * 1024 * 1024);
  });
});

describe("choosing a version for a wallet", () => {
  it("takes version 1 only from a wallet that says it signs it", () => {
    expect(transactionVersionFor(["legacy", 0, 1])).toBe(1);
    expect(transactionVersionFor(["legacy", 0])).toBe(0);
    expect(transactionVersionFor([])).toBe(0);
    expect(transactionVersionFor(null)).toBe(0);
    // A Wallet Standard wallet: its signTransaction feature, else signAndSendTransaction.
    const wallet = (versions: unknown[], feature = "solana:signTransaction") => ({ features: { [feature]: { version: "1.0.0", supportedTransactionVersions: versions } } });
    expect(transactionVersionFor(wallet(["legacy", 0, 1]))).toBe(1);
    expect(transactionVersionFor(wallet(["legacy", 0]))).toBe(0);
    expect(transactionVersionFor(wallet([0, 1], "solana:signAndSendTransaction"))).toBe(1);
    expect(transactionVersionFor({ features: {} })).toBe(0);
  });

  it("retries the same build at version 0 when version 1 cannot be signed, never after a refusal", async () => {
    const tried: number[] = [];
    const seen: unknown[] = [];
    const result = await withVersionFallback(1, async (v) => { tried.push(v); if (v === 1) throw new Error("Ledger: unsupported"); return `signed v${v}`; }, (e) => seen.push(e));
    expect(result).toBe("signed v0");
    expect(tried).toEqual([1, 0]);
    expect(seen).toHaveLength(1);
    // Version 0 asked for: tried once, at 0.
    const once: number[] = [];
    await withVersionFallback(0, async (v) => { once.push(v); return v; });
    expect(once).toEqual([0]);
    // The person declined.
    const declined: number[] = [];
    const refusal = Object.assign(new Error("User rejected the request."), { code: 4001 });
    await expect(withVersionFallback(1, async (v) => { declined.push(v); throw refusal; })).rejects.toBe(refusal);
    expect(declined).toEqual([1]);
    expect(isUserRejection(new Error("wrapped", { cause: refusal }))).toBe(true);
    expect(isUserRejection(new Error("Transaction version 1 is not supported"))).toBe(false);
  });
});

/** Every send path names its version; the SDK's own signer type is the usual one. */

describe("the instruction trace", () => {
  // A pool instruction's data: its discriminator, all the facts table reads.
  const DISCRIMINATORS: Record<string, ReadonlyUint8Array> = { deposit: DEPOSIT_DISCRIMINATOR, deposit_pnft: DEPOSIT_PNFT_DISCRIMINATOR, settle: SETTLE_DISCRIMINATOR, set_value: SET_VALUE_DISCRIMINATOR };
  const dataOf = (name: string) => DISCRIMINATORS[name]!;
  const pool = (name: string, accounts: readonly string[]): Instruction => ({
    programAddress: VGACHA_PROGRAM_ADDRESS, accounts: accounts.map((a) => ({ address: address(a), role: AccountRole.WRITABLE })), data: dataOf(name),
  });

  it("counts each pool instruction's worst path, a pNFT's Token Metadata apart", async () => {
    const accounts = await addresses(3);
    expect(estimateInstructionTrace([pool("deposit", accounts)])).toBe(5);
    expect(estimateInstructionTrace([pool("settle", accounts)])).toBe(9);
    expect(estimateInstructionTrace([pool("set_value", accounts)])).toBe(1);
    expect(estimateInstructionTrace([pool("deposit_pnft", [...accounts, "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s"])])).toBe(20);
  });

  it("packs twenty Core deposits into transactions the runtime takes (64 instructions counting their calls) with their logs whole", async () => {
    // On devnet one transaction of twenty deposits, within every other limit, failed at its seventeenth: four each.
    // Before that its logs were cut, at 1,030 bytes a deposit of the 10,000 the runtime keeps.
    const payer = await generateKeyPairSigner();
    const accounts = await addresses(4);
    const deposits = Array.from({ length: 20 }, () => [pool("deposit", accounts)]);
    const transactions = packInstructionGroups(deposits, payer);
    expect(transactions.map((t) => t.length)).toEqual([9, 9, 2]);
    for (const t of transactions) {
      expect(estimateInstructionTrace(t)).toBeLessThanOrEqual(MAX_INSTRUCTION_TRACE - 3);
      expect(estimateLogBytes(t)).toBeLessThan(MAX_LOG_BYTES);
    }
    expect(fitsInOneTransaction(deposits.slice(0, 10).flat(), payer)).toBe(false);
  });
});
