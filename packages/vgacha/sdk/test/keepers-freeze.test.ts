// Every keeper builder returns nothing while the guardian's freeze holds, by
// the chain's clock (not the local one), and builds again once the chain's
// clock is past it.
import { describe, expect, it } from "vitest";
import { generateKeyPairSigner } from "@solana/kit";
import {
  getEvictBlockedInstructions, getFinishWithdrawInstructions, getReclaimRentInstructions, getRefillKeeperInstructions, getRefundPullInstructions, getReloadParkedInstructions,
  getRestInstructions, getSettleInstructions, getStrandLeavingInstructions, getStrandParkedInstructions, getSweepFeesInstructions, getTakeRentSurplusInstructions, STRAND_AFTER_SECS,
} from "../src/index.js";
import { fakeAccountsRpc, stockedPool } from "./pool-fixture.js";

const NOW = BigInt(Math.floor(Date.now() / 1000));

describe("keeper builders during the guardian's freeze", () => {
  it("each returns nothing while the chain's clock is within the freeze, whatever the local clock says", async () => {
    const caller = await generateKeyPairSigner();
    // Frozen until a day ago by the local clock, but the chain's clock (behind) is still within it.
    const { m, leaving, parked, live, request, keeper } = await stockedPool({ frozenUntil: NOW - 86_400n }, NOW - 90_000n);
    const rpc = fakeAccountsRpc(m);
    const keeperSigner = { ...(await generateKeyPairSigner()), address: keeper } as never;
    expect(await getFinishWithdrawInstructions({ rpc, caller, asset: leaving })).toEqual([]);
    expect(await getStrandLeavingInstructions({ rpc, caller, asset: leaving })).toEqual([]);
    expect(await getReloadParkedInstructions({ rpc, caller, asset: parked })).toEqual([]);
    expect(await getStrandParkedInstructions({ rpc, caller, asset: parked })).toEqual([]);
    expect(await getEvictBlockedInstructions({ rpc, caller, asset: live })).toEqual([]);
    expect(await getRestInstructions({ rpc, caller, asset: live })).toEqual([]);
    expect(await getRefundPullInstructions({ rpc, caller, request })).toBeNull();
    expect(await getSweepFeesInstructions({ rpc })).toBeNull();
    expect(await getSettleInstructions({ rpc, request, settler: caller })).toEqual({ transactions: [], skipped: [] });
    expect(await getReclaimRentInstructions({ rpc, feePayer: caller })).toEqual({ transactions: [], skipped: [] });
    expect(await getTakeRentSurplusInstructions({ rpc, keeper })).toBeNull();
    expect(await getRefillKeeperInstructions({ rpc, keeper: keeperSigner, amount: 1n })).toBeNull();
  });

  it("builds them once the chain's clock is past the freeze, even while the local clock says frozen", async () => {
    const caller = await generateKeyPairSigner();
    const { m, leaving, live, request } = await stockedPool({ frozenUntil: NOW + 3_600n, resumedAt: 0n }, NOW + 3_600n + STRAND_AFTER_SECS);
    const rpc = fakeAccountsRpc(m);
    expect((await getFinishWithdrawInstructions({ rpc, caller, asset: leaving })).length).toBeGreaterThan(0);
    expect((await getRestInstructions({ rpc, caller, asset: live })).length).toBeGreaterThan(0);
    expect(await getRefundPullInstructions({ rpc, caller, request })).toBeNull(); // the player's account is missing, so anyone else waits
    expect((await getSettleInstructions({ rpc, request, settler: caller })).transactions.length).toBe(1);
    expect(await getSweepFeesInstructions({ rpc })).not.toBeNull();
  });
});
