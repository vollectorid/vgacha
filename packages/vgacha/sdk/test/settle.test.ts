// getSettleInstructions against a fake RPC, for the depositor's USDC
// account in each state: there (paid into it), missing (made for them), and
// frozen by its issuer or handed to another owner (its earnings kept for it in
// its Owed, so the collectible still settles and the settler pays only its fee);
// and a drawn collectible with no position, skipped.
import { describe, expect, it } from "vitest";
import { address, generateKeyPairSigner, type Instruction } from "@solana/kit";
import { findOwedPda, findPositionPda, getSettleInstructions, tokenAccountOf, VGACHA_PROGRAM_ADDRESS } from "../src/index.js";
import { ATA_PROGRAM, fakeAccountsRpc, poolWith, positionBytes, pullBytes, stockedPool, tokenAccount, USDC } from "./pool-fixture.js";

const depositor = address("7mKcm2haFz5AHYgMCdaLXPyaAChWwYojavTyZhAsjafK");
const player = address("2onYCRd5ootpsHfrv8Q6J7mQkfdLKakrPM1HMQBLBNEi");
const collectible = address("9GHH1xoJMwhh3KwV9Tk63FqXX6ZzbrtSidUD7eyY7aBp");
const request = address("4jMTWBPMwkhTo4WoV6b5H3SvQ6yuwV4GCEJrGTQnfxMA");
const settler = { address: address("J2fbT7MRWNeSfef92MHFXfdUcmNsmsuAJwUVU3yPF2A8"), signTransactions: async () => [] } as never;

/** A pull of one drawn collectible, its depositor's USDC account in `depositorUsdc`'s state. */
async function pullOfOne(depositorUsdc: "live" | "missing" | "frozen" | "handed") {
  const accounts = await poolWith({});
  accounts.set(request, { owner: VGACHA_PROGRAM_ADDRESS, data: pullBytes(player, [collectible], { id: 3n, nonce: 1n, fallbackWindow: 512n }) });
  accounts.set((await findPositionPda({ asset: collectible }))[0], { owner: VGACHA_PROGRAM_ADDRESS, data: positionBytes({ depositor, asset: collectible, collection: USDC, value: 1n }) });
  if (depositorUsdc !== "missing") {
    accounts.set(await tokenAccountOf(depositor, USDC), tokenAccount(USDC, depositorUsdc === "handed" ? player : depositor, { frozen: depositorUsdc === "frozen" }));
  }
  return fakeAccountsRpc(accounts);
}

/** The one transaction a one-collectible pull settles in. */
async function settleIn(state: Parameters<typeof pullOfOne>[0]): Promise<Instruction[]> {
  const transactions = (await getSettleInstructions({ rpc: await pullOfOne(state), request, settler })).transactions;
  expect(transactions).toHaveLength(1);
  return transactions[0]!;
}
const settleOf = (ixs: Instruction[]) => ixs.find((i) => i.programAddress === VGACHA_PROGRAM_ADDRESS)!;
// The settle's depositor_usdc account (its seventh: settler, config, request, position, player, depositor, depositor_usdc), and its owed (the last).
const paidInto = (ixs: Instruction[]) => settleOf(ixs).accounts![6]!.address;
const owedOf = (ixs: Instruction[]) => settleOf(ixs).accounts!.at(-1)!.address;

describe("settling a drawn collectible", () => {
  it("pays into the depositor's USDC account when it is there", async () => {
    const ixs = await settleIn("live");
    expect(ixs).toHaveLength(1);
    expect(paidInto(ixs)).toBe(await tokenAccountOf(depositor, USDC));
  });
  it("leaves a closed account to the program, which makes it and pays the settler back", async () => {
    const ixs = await settleIn("missing");
    // No account made by the settler (whose cost the depositor could take back
    // by closing it again): the settle alone, into the depositor's own address,
    // with the mint and the associated token program the program makes it with.
    expect(ixs).toHaveLength(1);
    expect(paidInto(ixs)).toBe(await tokenAccountOf(depositor, USDC));
    const keys = ixs[0]!.accounts!.map((a) => a.address);
    expect(keys).toContain(USDC);
    expect(keys).toContain(ATA_PROGRAM);
  });
  it("carries no Owed when the account can take the payment", async () => {
    const ixs = await settleIn("live");
    expect(owedOf(ixs)).toBe(VGACHA_PROGRAM_ADDRESS); // absent (Anchor's: the program's own address)
  });
  for (const state of ["frozen", "handed"] as const) {
    it(`keeps the earnings in the depositor's Owed when its account is ${state === "frozen" ? "frozen by its issuer" : "another owner's"}`, async () => {
      const ixs = await settleIn(state);
      expect(ixs).toHaveLength(1); // no account made by the settler
      expect(paidInto(ixs)).toBe(await tokenAccountOf(depositor, USDC));
      expect(owedOf(ixs)).toBe((await findOwedPda({ depositor }))[0]);
    });
  }
  it("skips a drawn collectible with no position instead of throwing", async () => {
    const { m, request, live } = await stockedPool();
    m.delete((await findPositionPda({ asset: live }))[0]);
    const got = await getSettleInstructions({ rpc: fakeAccountsRpc(m), request, settler: await generateKeyPairSigner() });
    expect(got.transactions).toEqual([]);
    expect(got.skipped.map((s) => [s.asset, s.error.code])).toEqual([[live, "MISSING_ACCOUNT"]]);
  });
});
