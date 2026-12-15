// Many settlements, claims, deposits and withdrawals packed into
// transactions the network takes (at version 1 and version 0), each
// collectible once, skipping what the program would refuse, and reading
// their accounts in batches rather than one by one.
import { describe, expect, it } from "vitest";
import { type Address, generateKeyPairSigner, getBase58Encoder, getBase64Encoder } from "@solana/kit";
import {
  ACCOUNT_OFFSETS, accountsLockedBy, estimateComputeUnits, estimateInstructionTrace, findAllowedPda, findPositionPda, getClaimManyInstructions, getDepositManyInstructions, getSettleInstructions, getWithdrawInstructions,
  getWithdrawManyInstructions, MAX_CLAIM_BATCH, metadataAddress, PositionStatus, RequestStatus, TOKEN_METADATA_PROGRAM_ADDRESS, tokenAccountOf, transactionSizeOf,
  VGACHA_PROGRAM_ADDRESS, WALLET_RESERVE,
} from "../src/index.js";
import { expectSendable, VERSIONS } from "./helpers.js";
import {
  allowedBytes, coreAsset, createsAta, fakeAccountsRpc, freshAddress, pageBytes, poolWith, positionBytes, pullBytes, recordingAccountsRpc, ROOT, rootBytes, stockedPool,
  tokenAccount, USDC,
} from "./pool-fixture.js";

describe.each(VERSIONS)("settling a pull of ten, at version %i", (version) => {
  it("packs one settle per collectible into transactions the network takes, each draw once", async () => {
    const settler = await generateKeyPairSigner();
    const player = (await generateKeyPairSigner()).address;
    const accounts = await poolWith({});
    const assets = await Promise.all(Array.from({ length: 10 }, async () => (await generateKeyPairSigner()).address));
    for (const asset of assets) {
      const depositor = (await generateKeyPairSigner()).address; // ten depositors: the most accounts a pull can name
      accounts.set((await findPositionPda({ asset }))[0], { owner: VGACHA_PROGRAM_ADDRESS, data: positionBytes({ depositor, asset }) });
      accounts.set(await tokenAccountOf(depositor, USDC), tokenAccount(USDC, depositor));
    }
    const request = (await generateKeyPairSigner()).address;
    accounts.set(request, { owner: VGACHA_PROGRAM_ADDRESS, data: pullBytes(player, assets) });
    const transactions = (await getSettleInstructions({ rpc: fakeAccountsRpc(accounts), request, settler, version })).transactions;
    // Ten settles of distinct depositors do not fit in one version 0 transaction (the reason to pack
    // them); a version 1 transaction holds all ten (their accounts and compute are within its limits).
    if (version === 0) expect(transactions.length).toBeGreaterThan(1);
    // At version 1 the trace bounds it: a settle can take 13 (creating a depositor's USDC account and paying it), four a transaction.
    else expect(transactions).toHaveLength(3);
    const indexes: number[] = [];
    for (const ixs of transactions) {
      expectSendable(ixs, settler, version);
      for (const ix of ixs) indexes.push(ix.data![8]!); // the index, after the 8-byte discriminator
    }
    expect(indexes.sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });
});

describe.each(VERSIONS)("claiming many collectibles, at version %i", (version) => {
  it("packs 100 claims, duplicates among them, into transactions the network takes, each collectible once", async () => {
    const owner = await generateKeyPairSigner();
    const accounts = await poolWith({});
    const pages = await Promise.all(Array.from({ length: 4 }, async () => (await generateKeyPairSigner()).address));
    accounts.set(ROOT, { owner: VGACHA_PROGRAM_ADDRESS, data: rootBytes(pages) });
    const distinct = await Promise.all(Array.from({ length: 80 }, async () => (await generateKeyPairSigner()).address));
    const positions = new Set<string>();
    for (const [i, asset] of distinct.entries()) {
      const [position] = await findPositionPda({ asset });
      positions.add(position);
      accounts.set(position, { owner: VGACHA_PROGRAM_ADDRESS, data: positionBytes({ depositor: owner.address, asset, value: 1n, page: i % pages.length, slot: i }) });
    }
    const assets = [...distinct, ...distinct.slice(0, 20)]; // 100, twenty of them twice
    const { transactions, skipped } = await getClaimManyInstructions({ rpc: fakeAccountsRpc(accounts), owner, assets, version });
    expect(skipped).toEqual([]);
    // Version 1: as many a transaction as one claim_many takes (MAX_CLAIM_BATCH); version 0: as fit 1,232 bytes.
    if (version === 1) expect(transactions).toHaveLength(Math.ceil(80 / MAX_CLAIM_BATCH));
    else expect(transactions.length).toBeGreaterThan(Math.ceil(80 / MAX_CLAIM_BATCH));
    const claimed: string[] = [];
    for (const ixs of transactions) {
      expectSendable(ixs, owner, version);
      const claims = ixs.flatMap((ix) => (ix.accounts ?? []).filter((a) => positions.has(a.address)).map((a) => a.address));
      expect(claims.length).toBeGreaterThan(0);
      expect(claims.length).toBeLessThanOrEqual(MAX_CLAIM_BATCH);
      claimed.push(...claims);
    }
    expect(claimed.length).toBe(80);
    expect(new Set(claimed).size).toBe(80);
    // The owner's missing USDC account is made once, in the first transaction.
    expect(transactions.length).toBeGreaterThan(1);
    expect(transactions.map(createsAta)).toEqual(transactions.map((_, i) => i === 0));
  });
  it("skips a collectible drawn and not settled yet (one would fail its whole batch), and makes no account that is there", async () => {
    const owner = await generateKeyPairSigner();
    const feePayer = await generateKeyPairSigner();
    const accounts = await poolWith({});
    const page = (await generateKeyPairSigner()).address;
    accounts.set(ROOT, { owner: VGACHA_PROGRAM_ADDRESS, data: rootBytes([page]) });
    const assets = await Promise.all(Array.from({ length: 3 }, async () => (await generateKeyPairSigner()).address));
    for (const [slot, asset] of assets.entries()) {
      accounts.set((await findPositionPda({ asset }))[0], { owner: VGACHA_PROGRAM_ADDRESS, data: positionBytes({ depositor: owner.address, asset, slot }) });
    }
    // The second was just drawn by a pull, so it is still Live but out of its slot until settled.
    const pull = (await generateKeyPairSigner()).address;
    accounts.set(pull, { owner: VGACHA_PROGRAM_ADDRESS, data: pullBytes((await generateKeyPairSigner()).address, [assets[1]!]) });
    accounts.set(await tokenAccountOf(owner.address, USDC), tokenAccount(USDC, owner.address));
    const { transactions, skipped } = await getClaimManyInstructions({ rpc: fakeAccountsRpc(accounts), owner, assets, feePayer, version });
    expect(skipped.map((s) => [s.asset, s.error.code])).toEqual([[assets[1], "POSITION_DRAWN"]]);
    expect(transactions).toHaveLength(1);
    expect(createsAta(transactions[0]!)).toBe(false);
    expectSendable(transactions[0]!, feePayer, version);
    const named = transactions[0]!.flatMap((ix) => ix.accounts ?? []).map((a) => a.address);
    expect(named).toContain((await findPositionPda({ asset: assets[0]! }))[0]);
    expect(named).not.toContain((await findPositionPda({ asset: assets[1]! }))[0]);
  });
});

describe.each(VERSIONS)("depositing and withdrawing many collectibles, at version %i", (version) => {
  it("packs twenty deposits into transactions the network takes, and skips what the SDK refuses", async () => {
    const depositor = await generateKeyPairSigner();
    const collection = (await generateKeyPairSigner()).address;
    const accounts = await poolWith({});
    accounts.set((await findAllowedPda({ collection }))[0], { owner: VGACHA_PROGRAM_ADDRESS, data: new Uint8Array(8) });
    const assets = await Promise.all(Array.from({ length: 20 }, async () => (await generateKeyPairSigner()).address));
    for (const asset of assets) accounts.set(asset, coreAsset(depositor.address, collection));
    const stranger = (await generateKeyPairSigner()).address;
    accounts.set(stranger, coreAsset(stranger, collection)); // another wallet's
    const nothing = (await generateKeyPairSigner()).address;
    const { transactions, skipped } = await getDepositManyInstructions({ rpc: fakeAccountsRpc(accounts), depositor, assets: [...assets, stranger, nothing, assets[0]!], version });
    expect(skipped.map((x) => [x.asset, x.error.code])).toEqual([[stranger, "NOT_IN_WALLET"], [nothing, "NOT_A_COLLECTIBLE"]]);
    // Twenty Core deposits pass 1,232 bytes; at version 1 they fit one transaction (bytes, accounts and compute).
    if (version === 0) expect(transactions.length).toBeGreaterThan(1);
    // At version 1 the trace bounds it (a Core deposit takes 6 at most, ten a transaction): one transaction of
    // twenty, within every other limit, failed on devnet at its seventeenth deposit.
    else expect(transactions).toHaveLength(2);
    const deposited: string[] = [];
    for (const ixs of transactions) {
      expectSendable(ixs, depositor, version);
      for (const ix of ixs) deposited.push(...(ix.accounts ?? []).filter((a) => assets.includes(a.address)).map((a) => a.address));
    }
    expect(deposited.sort()).toEqual([...assets].sort());
  });

  it("packs withdrawals, makes the USDC account once, and skips what the program would refuse", async () => {
    const owner = await generateKeyPairSigner();
    const accounts = await poolWith({});
    const page = (await generateKeyPairSigner()).address;
    const assets = await Promise.all(Array.from({ length: 24 }, async () => (await generateKeyPairSigner()).address));
    accounts.set(ROOT, { owner: VGACHA_PROGRAM_ADDRESS, data: rootBytes([page]) });
    accounts.set(page, { owner: VGACHA_PROGRAM_ADDRESS, data: pageBytes(0, assets.map((a, i) => (i === 1 ? null : a))) });
    // Half in the draw (one of them just drawn), half held for the owner.
    for (const [slot, asset] of assets.entries()) {
      const status = slot % 2 ? PositionStatus.Held : PositionStatus.Live;
      accounts.set((await findPositionPda({ asset }))[0], { owner: VGACHA_PROGRAM_ADDRESS, data: positionBytes({ depositor: owner.address, asset, slot, status: slot === 1 ? PositionStatus.Live : status }) });
    }
    accounts.set((await generateKeyPairSigner()).address, { owner: VGACHA_PROGRAM_ADDRESS, data: pullBytes((await generateKeyPairSigner()).address, [assets[1]!]) });
    const theirs = (await generateKeyPairSigner()).address;
    accounts.set((await findPositionPda({ asset: theirs }))[0], { owner: VGACHA_PROGRAM_ADDRESS, data: positionBytes({ depositor: theirs, asset: theirs, status: PositionStatus.Held }) });
    const gone = (await generateKeyPairSigner()).address;
    const { transactions, skipped } = await getWithdrawManyInstructions({ rpc: fakeAccountsRpc(accounts), owner, assets: [...assets, theirs, gone], version });
    expect(skipped.map((x) => [x.asset, x.error.code])).toEqual([[theirs, "NOT_YOURS"], [gone, "NOT_IN_POOL"], [assets[1], "POSITION_DRAWN"]]);
    expect(transactions.length).toBeGreaterThan(1);
    expect(transactions.map(createsAta)).toEqual(transactions.map((_, i) => i === 0));
    const out: string[] = [];
    for (const ixs of transactions) {
      expectSendable(ixs, owner, version);
      for (const ix of ixs) if (ix.programAddress === VGACHA_PROGRAM_ADDRESS) out.push(ix.accounts![5]!.address); // depositor, config, root, page, position, asset
    }
    expect(out.sort()).toEqual(assets.filter((_, i) => i !== 1).sort());
  });

  it("names no Token Metadata accounts for a pNFT in the draw (it only becomes Leaving)", async () => {
    const owner = await generateKeyPairSigner();
    const accounts = await poolWith({});
    const page = (await generateKeyPairSigner()).address;
    const [inDraw, held] = await Promise.all([generateKeyPairSigner(), generateKeyPairSigner()]).then((k) => k.map((x) => x.address));
    accounts.set(ROOT, { owner: VGACHA_PROGRAM_ADDRESS, data: rootBytes([page]) });
    accounts.set(page, { owner: VGACHA_PROGRAM_ADDRESS, data: pageBytes(0, [inDraw!]) });
    accounts.set((await findPositionPda({ asset: inDraw! }))[0], { owner: VGACHA_PROGRAM_ADDRESS, data: positionBytes({ depositor: owner.address, asset: inDraw, kind: 1 }) });
    accounts.set((await findPositionPda({ asset: held! }))[0], { owner: VGACHA_PROGRAM_ADDRESS, data: positionBytes({ depositor: owner.address, asset: held, kind: 1, status: PositionStatus.Held }) });
    const rpc = fakeAccountsRpc(accounts);
    // No metadata on chain. In the draw it is never read, and held, the transfer needs it.
    const ixs = await getWithdrawInstructions({ rpc, owner, asset: inDraw! });
    const withdraw = ixs.find((ix) => ix.programAddress === VGACHA_PROGRAM_ADDRESS)!;
    expect(withdraw.accounts!.some((a) => a.address === TOKEN_METADATA_PROGRAM_ADDRESS)).toBe(false);
    await expect(getWithdrawInstructions({ rpc, owner, asset: held! })).rejects.toMatchObject({ code: "MISSING_ACCOUNT" });
  });
});

describe("batches a person's wallet signs", () => {
  /** Thirty Core collectibles of one wallet, in an allowed collection. */
  async function thirtyCore() {
    const owner = await generateKeyPairSigner();
    const collection = await freshAddress();
    const accounts = await poolWith({});
    accounts.set((await findAllowedPda({ collection }))[0], { owner: VGACHA_PROGRAM_ADDRESS, data: new Uint8Array(8) });
    const assets = await Promise.all(Array.from({ length: 30 }, freshAddress));
    for (const asset of assets) accounts.set(asset, coreAsset(owner.address, collection));
    return { owner, assets, rpc: fakeAccountsRpc(accounts) };
  }
  /** Each limit with the wallet's room kept: size, accounts (version 0 adds the Compute Budget program), compute and trace. */
  const leavesRoom = (ixs: Parameters<typeof accountsLockedBy>[0], payer: Awaited<ReturnType<typeof generateKeyPairSigner>>, shape: Parameters<typeof transactionSizeOf>[2] & { version: 0 | 1 }) => {
    expect(transactionSizeOf(ixs, payer, shape)! + WALLET_RESERVE.bytes).toBeLessThanOrEqual(shape.version === 1 ? 4096 : 1232);
    expect(accountsLockedBy(ixs, payer.address) + (shape.version === 0 ? 1 : 0) + WALLET_RESERVE.accounts).toBeLessThanOrEqual(64);
    expect(estimateComputeUnits(ixs) + WALLET_RESERVE.computeUnits).toBeLessThanOrEqual(1_200_000);
    expect(estimateInstructionTrace(ixs) + WALLET_RESERVE.trace).toBeLessThanOrEqual(61);
  };

  it("keep the wallet's room, and stay as they are at version 1", async () => {
    const { owner, assets, rpc } = await thirtyCore();
    expect(Object.isFrozen(WALLET_RESERVE)).toBe(true);
    for (const version of VERSIONS) {
      const plain = await getDepositManyInstructions({ rpc, depositor: owner, assets, version });
      const kept = await getDepositManyInstructions({ rpc, depositor: owner, assets, version, reserve: WALLET_RESERVE });
      expect(kept.transactions.flat()).toHaveLength(plain.transactions.flat().length);
      // At version 1 the trace bounds them, ten a transaction either way; at version 0 size does, so the room costs batches.
      if (version === 1) expect(kept.transactions.length).toBe(plain.transactions.length);
      else expect(kept.transactions.length).toBeGreaterThan(plain.transactions.length);
      for (const ixs of kept.transactions) leavesRoom(ixs, owner, { version });
    }
  });

  it("carry more at version 0 with a lookup table of the pool's accounts, the room still kept", async () => {
    const { owner, assets, rpc } = await thirtyCore();
    const without = await getDepositManyInstructions({ rpc, depositor: owner, assets, version: 0, reserve: WALLET_RESERVE });
    // A table of every account the deposits share: all they name but the collectibles and the wallet.
    const own = new Set<string>([...assets, owner.address]);
    const shared = [...new Set(without.transactions.flat().flatMap((ix) => [ix.programAddress, ...(ix.accounts ?? []).map((a) => a.address)]))].filter((a) => !own.has(a));
    const addressLookupTables = { [await freshAddress()]: shared as Address[] };
    const shape = { version: 0 as const, addressLookupTables };
    const withTable = await getDepositManyInstructions({ rpc, depositor: owner, assets, ...shape, reserve: WALLET_RESERVE });
    expect(withTable.transactions.flat()).toHaveLength(without.transactions.flat().length);
    expect(withTable.transactions.length).toBeLessThan(without.transactions.length);
    for (const ixs of withTable.transactions) leavesRoom(ixs, owner, shape);
  });
});

describe("reads, batched", () => {
  it("reads the accounts of many deposits in a few batched calls, not one by one", async () => {
    const { m } = await stockedPool();
    const depositor = await generateKeyPairSigner();
    const collection = await freshAddress();
    m.set((await findAllowedPda({ collection }))[0], { owner: VGACHA_PROGRAM_ADDRESS, data: allowedBytes(collection) });
    const assets = await Promise.all(Array.from({ length: 30 }, freshAddress));
    for (const a of assets) m.set(a, coreAsset(depositor.address, collection));
    const { rpc, calls } = recordingAccountsRpc(m);
    const { transactions, skipped } = await getDepositManyInstructions({ rpc, depositor, assets });
    expect(skipped).toEqual([]);
    expect(transactions.flat().length).toBe(30);
    expect((calls.getMultipleAccounts ?? 0) + (calls.getAccountInfo ?? 0)).toBeLessThanOrEqual(4);
  });

  it("reads the metadata of many pNFT withdrawals in one batch", async () => {
    const { m, usdc } = await stockedPool();
    const owner = await generateKeyPairSigner();
    const mints = await Promise.all(Array.from({ length: 8 }, freshAddress));
    for (const mint of mints) m.set((await findPositionPda({ asset: mint }))[0], { owner: VGACHA_PROGRAM_ADDRESS, data: positionBytes({ depositor: owner.address, asset: mint, kind: 1, status: PositionStatus.Held }) });
    for (const mint of mints) m.set(await metadataAddress(mint), { owner: TOKEN_METADATA_PROGRAM_ADDRESS, data: new Uint8Array(679) });
    m.set(await tokenAccountOf(owner.address, usdc), tokenAccount(usdc, owner.address));
    const { rpc, calls } = recordingAccountsRpc(m);
    const { transactions, skipped } = await getWithdrawManyInstructions({ rpc, owner, assets: mints });
    expect(skipped).toEqual([]);
    expect(transactions.flat().length).toBe(8);
    expect(calls.getAccountInfo ?? 0).toBeLessThanOrEqual(2); // the config and the owner's USDC account: no metadata one by one
  });

  it("scans only the drawn pulls for claims", async () => {
    const { m, usdc, live } = await stockedPool();
    const owner = await generateKeyPairSigner();
    m.set((await findPositionPda({ asset: live }))[0], { owner: VGACHA_PROGRAM_ADDRESS, data: positionBytes({ depositor: owner.address, asset: live, slot: 1 }) });
    m.set(await tokenAccountOf(owner.address, usdc), tokenAccount(usdc, owner.address));
    const { rpc, scans } = recordingAccountsRpc(m);
    await getClaimManyInstructions({ rpc, owner, assets: [live] });
    const status = scans[0]!.find((f) => Number(f.memcmp?.offset) === ACCOUNT_OFFSETS.requestStatus)?.memcmp;
    const bytes = status && (status.encoding === "base64" ? getBase64Encoder() : getBase58Encoder()).encode(status.bytes);
    expect(bytes && [...bytes]).toEqual([RequestStatus.Drawn]);
  });
});
