// A pull built from a stocked pool computes its network fee locally, pays
// from the USDC account given, and refuses options taken for mistakes.
import { describe, expect, it } from "vitest";
import { generateKeyPairSigner } from "@solana/kit";
import { findPlayerStatePda, getPullInstructions, SIGNATURE_FEE_REFERENCE, signatureFeeOf, VGACHA_PROGRAM_ADDRESS, WEIGHT_SCALE } from "../src/index.js";
import { failure } from "./helpers.js";
import { fakeAccountsRpc, freshAddress, NO_KEY, recordingAccountsRpc, stockedPool, tokenAccount } from "./pool-fixture.js";

describe("building a pull", () => {
  /** A pool open for pulls, the player's wallet funded, its USDC account given. */
  async function pullable({ frozenUsdc = false } = {}) {
    const { m, usdc } = await stockedPool({ activeCount: 20, totalWeight: 20n * (WEIGHT_SCALE / 100_000_000n), minFreeCollectibles: 1, leavingCount: 0, parkedCount: 0 });
    const player = await generateKeyPairSigner();
    m.set(player.address, { owner: NO_KEY, data: new Uint8Array(0), lamports: 10n ** 10n });
    const other = await freshAddress();
    m.set(other, tokenAccount(usdc, player.address, { amount: 10n ** 12n, frozen: frozenUsdc }));
    m.set((await findPlayerStatePda({ player: player.address }))[0], { owner: VGACHA_PROGRAM_ADDRESS, data: new Uint8Array(8 + 8 + 1 + 64) });
    return { m, player, other, usdc };
  }

  it("computes its network fee locally: no blockhash, no fee quote", async () => {
    const { m, player, other } = await pullable();
    const { rpc, calls } = recordingAccountsRpc(m);
    const plan = await getPullInstructions({ rpc, player, count: 1, playerUsdc: other });
    expect(calls.getLatestBlockhash ?? 0).toBe(0);
    expect(calls.getFeeForMessage ?? 0).toBe(0);
    expect(plan.tip).toBe(2n * SIGNATURE_FEE_REFERENCE); // one signature
    expect(signatureFeeOf(plan.instructions, player.address)).toBe(SIGNATURE_FEE_REFERENCE);
    expect(plan.instructions[0]!.accounts!.some((a) => a.address === other)).toBe(true); // pays from the account given
  });

  it("refuses a frozen USDC account, and a maximum or a relist threshold taken for a mistake", async () => {
    const frozen = await pullable({ frozenUsdc: true });
    expect((await failure(getPullInstructions({ rpc: fakeAccountsRpc(frozen.m), player: frozen.player, count: 1, playerUsdc: frozen.other }))).code).toBe("USDC_ACCOUNT_UNUSABLE");
    const ok = await pullable();
    const rpc = fakeAccountsRpc(ok.m);
    const plan = await getPullInstructions({ rpc, player: ok.player, count: 1, playerUsdc: ok.other });
    expect((await failure(getPullInstructions({ rpc, player: ok.player, count: 1, playerUsdc: ok.other, maxUnitPrice: plan.unitPrice * 3n }))).code).toBe("INVALID_OPTIONS");
    expect((await failure(getPullInstructions({ rpc, player: ok.player, count: 1, playerUsdc: ok.other, maxUnitPrice: 0n }))).code).toBe("INVALID_OPTIONS");
    expect((await failure(getPullInstructions({ rpc, player: ok.player, count: 1, playerUsdc: ok.other, autoRelistMax: 10n ** 13n }))).code).toBe("INVALID_OPTIONS");
    expect((await getPullInstructions({ rpc, player: ok.player, count: 1, playerUsdc: ok.other, autoRelistMax: 10n ** 12n })).instructions).toHaveLength(1);
  });
});
