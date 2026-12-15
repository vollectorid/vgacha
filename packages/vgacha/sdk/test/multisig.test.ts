// What a multisig's vault needs from the builders: pulls proposed ahead of
// time get the nonces after the ones still pending, a member who pays the
// fee leaves the vault's SOL alone, a refund's new USDC account can be the
// vault transaction's own signer, and batches leave what the proposal that
// carries them and its execute take.
import { describe, expect, it } from "vitest";
import { type Address, generateKeyPairSigner, type Instruction } from "@solana/kit";
import {
  accountsLockedBy, estimateComputeUnits, estimateInstructionTrace, findAllowedPda, findPlayerStatePda, getDepositManyInstructions, findRequestPda, fitsInOneTransaction,
  getPlayerStateEncoder, getPullInstructions, getRefundPullInstructions, packInstructionGroups, SQUADS_VAULT_RESERVE, tokenAccountOf, transactionSizeOf,
  VGACHA_PROGRAM_ADDRESS, type VGachaError, WEIGHT_SCALE,
} from "../src/index.js";
import { failure } from "./helpers.js";
import { coreAsset, fakeAccountsRpc, freshAddress, NO_KEY, poolWith, pullBytes, stockedPool, tokenAccount } from "./pool-fixture.js";

/** A pool open for pulls and a vault with USDC, SOL and `nextNonce` pulls behind it. */
async function vaultWorld(nextNonce = 7n, lamports = 10n ** 10n) {
  const { m, usdc } = await stockedPool({ activeCount: 20, totalWeight: 20n * (WEIGHT_SCALE / 100_000_000n), minFreeCollectibles: 1, leavingCount: 0, parkedCount: 0 });
  const vault = await generateKeyPairSigner();
  m.set(vault.address, { owner: NO_KEY, data: new Uint8Array(0), lamports });
  const vaultUsdc = await freshAddress();
  m.set(vaultUsdc, tokenAccount(usdc, vault.address, { amount: 10n ** 12n }));
  m.set((await findPlayerStatePda({ player: vault.address }))[0], { owner: VGACHA_PROGRAM_ADDRESS, data: new Uint8Array(getPlayerStateEncoder().encode({ nextNonce, bump: 255 })) });
  return { m, vault, vaultUsdc, usdc, rpc: fakeAccountsRpc(m) };
}

describe("a pull proposed by a multisig", () => {
  it("takes the nonce after its pulls still pending", async () => {
    const { rpc, vault, vaultUsdc } = await vaultWorld(7n);
    const first = await getPullInstructions({ rpc, player: vault, count: 1, playerUsdc: vaultUsdc });
    const third = await getPullInstructions({ rpc, player: vault, count: 1, playerUsdc: vaultUsdc, unsentPulls: 2 });
    expect(first.nonce).toBe(7n);
    expect(third.nonce).toBe(9n);
    expect(third.request).toBe((await findRequestPda({ player: vault.address, nonce: 9n }))[0]);
    expect((await getPullInstructions({ rpc, player: vault, count: 1, playerUsdc: vaultUsdc, unsentPulls: 0 })).nonce).toBe(7n);
  });

  it("refuses a pending count that is not a whole number, or one given with a nonce", async () => {
    const { rpc, vault, vaultUsdc } = await vaultWorld();
    for (const unsentPulls of [-1, 1.5, Number.NaN]) {
      expect((await failure(getPullInstructions({ rpc, player: vault, count: 1, playerUsdc: vaultUsdc, unsentPulls }))).code).toBe("INVALID_OPTIONS");
    }
    expect((await failure(getPullInstructions({ rpc, player: vault, count: 1, playerUsdc: vaultUsdc, unsentPulls: 1, nonce: 3n }))).code).toBe("INVALID_OPTIONS");
  });

  it("leaves the network fee to the member who pays it", async () => {
    const short = await vaultWorld(0n, 1n);
    const err = await failure(getPullInstructions({ rpc: short.rpc, player: short.vault, count: 1, playerUsdc: short.vaultUsdc }));
    expect(err.code).toBe("NOT_ENOUGH_SOL");
    const needs = (err as VGachaError).context!.needs as bigint;
    const member = await generateKeyPairSigner();
    // Exactly what the pull needs, less the fee: enough only when a member pays it.
    const { rpc, vault, vaultUsdc } = await vaultWorld(0n, needs - 5_000n);
    expect((await failure(getPullInstructions({ rpc, player: vault, count: 1, playerUsdc: vaultUsdc }))).code).toBe("NOT_ENOUGH_SOL");
    expect((await failure(getPullInstructions({ rpc, player: vault, count: 1, playerUsdc: vaultUsdc, feePayer: vault }))).code).toBe("NOT_ENOUGH_SOL");
    const plan = await getPullInstructions({ rpc, player: vault, count: 1, playerUsdc: vaultUsdc, feePayer: member });
    expect(plan.instructions).toHaveLength(1);
  });
});

describe("a refund to a vault whose USDC account cannot receive", () => {
  it("creates the new account at the signer the vault gives", async () => {
    const { m, vault, usdc } = await vaultWorld();
    m.set(await tokenAccountOf(vault.address, usdc), tokenAccount(usdc, vault.address, { frozen: true }));
    const request = await freshAddress();
    m.set(request, { owner: VGACHA_PROGRAM_ADDRESS, data: pullBytes(vault.address, [await freshAddress()], { refund: 5n }) });
    const ephemeral = await generateKeyPairSigner();
    const plan = await getRefundPullInstructions({ rpc: fakeAccountsRpc(m), request, caller: vault, newPlayerUsdc: ephemeral });
    expect(plan!.playerUsdc).toBe(ephemeral.address);
    expect(plan!.instructions).toHaveLength(3);
    const create = plan!.instructions[0]!;
    expect(create.accounts!.map((a) => a.address)).toEqual([vault.address, ephemeral.address]);
    // Without one, a fresh keypair as before.
    const fresh = await getRefundPullInstructions({ rpc: fakeAccountsRpc(m), request, caller: vault });
    expect(fresh!.playerUsdc).not.toBe(ephemeral.address);
  });
});

describe("batches for a vault transaction", () => {
  const BYTES = SQUADS_VAULT_RESERVE.bytes;
  /** An instruction of 120 bytes of data and one writable account of its own, so batches are bounded by size. */
  async function filler(): Promise<Instruction> {
    return { programAddress: VGACHA_PROGRAM_ADDRESS, accounts: [{ address: await freshAddress(), role: 1 }], data: new Uint8Array(120) } as Instruction;
  }

  it("leave the bytes the proposal takes", async () => {
    const payer = await generateKeyPairSigner();
    const groups = await Promise.all(Array.from({ length: 40 }, () => filler().then((ix) => [ix])));
    const plain = packInstructionGroups(groups, payer, [], { version: 0 });
    const vault = packInstructionGroups(groups, payer, [], { version: 0, reserve: { bytes: BYTES } });
    expect(vault.length).toBeGreaterThan(plain.length);
    expect(vault.flat()).toHaveLength(groups.length);
    for (const batch of vault) {
      expect(transactionSizeOf(batch, payer, { version: 0 })! + BYTES).toBeLessThanOrEqual(1232);
    }
    // A batch that fits plainly but not with the room kept.
    const tight = plain.find((b) => transactionSizeOf(b, payer, { version: 0 })! + BYTES > 1232)!;
    expect(fitsInOneTransaction(tight, payer, { version: 0 })).toBe(true);
    expect(fitsInOneTransaction(tight, payer, { version: 0, reserve: { bytes: BYTES } })).toBe(false);
    // Nothing kept, or a negative amount, is the plain limit.
    expect(fitsInOneTransaction(tight, payer, { version: 0, reserve: {} })).toBe(true);
    expect(fitsInOneTransaction(tight, payer, { version: 0, reserve: { bytes: -100, accounts: -1, computeUnits: -1, trace: -1 } })).toBe(true);
  });

  it("leave the accounts, compute and trace its execute takes, at version 1", async () => {
    const payer = await generateKeyPairSigner();
    const SYSTEM = "11111111111111111111111111111111" as Address;
    const shared = await freshAddress();
    const other = await freshAddress();
    const own = async (n: number) => Promise.all(Array.from({ length: n }, async () => ({ address: await freshAddress(), role: 1 as const })));
    const cases: [string, Instruction[][], (b: Instruction[]) => number, number, number][] = [
      // A System instruction with three accounts of its own: bounded by accounts.
      ["accounts", await Promise.all(Array.from({ length: 40 }, async () => [{ programAddress: SYSTEM, accounts: await own(3) }])), (b) => accountsLockedBy(b, payer.address), 64, SQUADS_VAULT_RESERVE.accounts],
      // Another program's instruction, estimated at 200,000 units: bounded by compute.
      ["compute", Array.from({ length: 12 }, () => [{ programAddress: other, accounts: [{ address: shared, role: 1 }] }]), (b) => estimateComputeUnits(b), 1_200_000, SQUADS_VAULT_RESERVE.computeUnits],
      // A System instruction on a shared account, one entry of the trace: bounded by the trace (64 less the send's 3).
      ["trace", Array.from({ length: 122 }, () => [{ programAddress: SYSTEM, accounts: [{ address: shared, role: 1 }] }]), (b) => estimateInstructionTrace(b), 61, SQUADS_VAULT_RESERVE.trace],
    ];
    for (const [what, groups, measure, limit, kept] of cases) {
      const plain = packInstructionGroups(groups, payer, [], { version: 1 });
      const vault = packInstructionGroups(groups, payer, [], { version: 1, reserve: SQUADS_VAULT_RESERVE });
      expect(vault.length, what).toBeGreaterThan(plain.length);
      expect(vault.flat(), what).toHaveLength(groups.length);
      expect(Math.max(...plain.map(measure)) + kept, what).toBeGreaterThan(limit);
      for (const batch of vault) {
        expect(measure(batch) + kept, what).toBeLessThanOrEqual(limit);
        expect(transactionSizeOf(batch, payer, { version: 1 })! + BYTES, what).toBeLessThanOrEqual(4096);
      }
    }
  });

  it("are packed with that room by the many-builders", async () => {
    const vault = await generateKeyPairSigner();
    const collection = await freshAddress();
    const accounts = await poolWith({});
    accounts.set((await findAllowedPda({ collection }))[0], { owner: VGACHA_PROGRAM_ADDRESS, data: new Uint8Array(8) });
    const assets = await Promise.all(Array.from({ length: 30 }, freshAddress));
    for (const asset of assets) accounts.set(asset, coreAsset(vault.address, collection));
    const rpc = fakeAccountsRpc(accounts);
    for (const version of [0, 1] as const) {
      const plain = await getDepositManyInstructions({ rpc, depositor: vault, assets, version });
      const kept = await getDepositManyInstructions({ rpc, depositor: vault, assets, version, reserve: SQUADS_VAULT_RESERVE });
      // At version 0 size bounds them, so the reserve splits them further. At version 1 the trace does, ten a batch either way.
      if (version === 0) expect(kept.transactions.length).toBeGreaterThan(plain.transactions.length);
      expect(kept.transactions.flat().length).toBe(plain.transactions.flat().length);
      for (const ixs of kept.transactions) {
        expect(transactionSizeOf(ixs, vault, { version })! + BYTES).toBeLessThanOrEqual(version === 1 ? 4096 : 1232);
        expect(accountsLockedBy(ixs, vault.address) + (version === 0 ? 1 : 0) + SQUADS_VAULT_RESERVE.accounts).toBeLessThanOrEqual(64);
        expect(estimateInstructionTrace(ixs) + SQUADS_VAULT_RESERVE.trace).toBeLessThanOrEqual(61);
        expect(estimateComputeUnits(ixs) + SQUADS_VAULT_RESERVE.computeUnits).toBeLessThanOrEqual(1_200_000);
      }
    }
  });
});
