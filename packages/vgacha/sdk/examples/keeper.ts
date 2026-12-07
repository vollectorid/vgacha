// A keeper anyone can run beside the pool's own bot. It draws by the fallback
// any pull left past its timeout, settles drawn pulls and pays back what they
// were not charged, completes withdrawals waiting for a draw (or sets aside
// one that cannot complete), puts relisted collectibles back into the draw
// (or returns one that cannot go back to its owner), takes out of the draw
// any collectible its issuer froze, moved or burned, rests those valued under
// the resting line, sweeps the protocol's fees to its treasury and, once a
// day, returns the rent the root and the pages hold above their minimum to
// the pool's rent fund.
// Every payment goes where the program says, never to the keeper. It pays the
// network fees, the rent (about 0.002 SOL, the depositor's to keep) of a
// depositor's USDC account an eviction, a rest or a set-aside withdrawal has
// to create to pay earnings into, and fronts a new page's rent when a reload
// needs one (repaid by the program in the same transaction).
//   RPC_URL=https://... WS_URL=wss://... KEYPAIR=./keeper.json node examples/keeper.ts
import { readFileSync } from "node:fs";
import { createKeyPairSignerFromBytes, createSolanaRpc, createSolanaRpcSubscriptions } from "@solana/kit";
import {
  createSender, explainError, fetchOpenPulls, fetchPool, fetchPositions, findBlockedCollectibles, getEvictBlockedInstructions, getFinishWithdrawInstructions,
  getFulfillFallbackInstructions, getRefundPullInstructions, getReloadParkedInstructions, getRestInstructions, getSettleInstructions, getStrandLeavingInstructions,
  getReclaimRentInstructions, getStrandParkedInstructions, getSweepFeesInstructions, isUnderRestLine, PositionStatus, RequestStatus,
} from "@vollectorid/vgacha-sdk";

const rpc = createSolanaRpc(process.env.RPC_URL ?? "https://api.mainnet-beta.solana.com");
const send = createSender({ rpc, rpcSubscriptions: createSolanaRpcSubscriptions(process.env.WS_URL ?? "wss://api.mainnet-beta.solana.com") });
const keeper = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(process.env.KEYPAIR!, "utf8"))));
/**
 * Send one transaction and log `what` with its signature; a failed send is
 * logged and the round goes on (the fee sweep included). True when it landed.
 */
async function attempt(what: string, instructions: Parameters<typeof send>[0]): Promise<boolean> {
  try {
    console.log(`${what}: ${await send(instructions, keeper)}`);
    return true;
  } catch (e) {
    console.error(`${what} failed: ${explainError(e)}`);
    return false;
  }
}

// Fees are swept to the treasury once this much has built up (USDC base units), not each minute a fee comes in.
const SWEEP_FROM = 10_000_000n;
// When rent was last reclaimed (getReclaimRentInstructions), in ms.
let reclaimedAt = 0;
for (;;) {
  try {
    // A pull nobody proved within the timeout is drawn from a slot hash nobody chose.
    const fallback = await getFulfillFallbackInstructions({ rpc, submitter: keeper });
    if (fallback) await attempt(`drew pull ${fallback.requestId} by the fallback`, fallback.instructions);
    // Only the drawn pulls (the scan filters by status).
    for (const pull of await fetchOpenPulls(rpc, { status: RequestStatus.Drawn })) {
      // One transaction per batch, since a pull of ten collectibles may need two or more.
      for (const ixs of (await getSettleInstructions({ rpc, request: pull.address, settler: keeper })).transactions) await attempt(`settled pull ${pull.data.id}`, ixs);
      // What it paid in and was not charged, back to its player. The pull closes once both are done.
      const refund = await getRefundPullInstructions({ rpc, request: pull.address, caller: keeper });
      if (refund) await attempt(`paid back ${refund.amount} of pull ${pull.data.id}`, refund.instructions);
    }
    // Each status is scanned once a round. Leaving and Live serve the withdrawals, the evictions and the rests.
    const [leaving, live] = [await fetchPositions(rpc, { status: PositionStatus.Leaving }), await fetchPositions(rpc, { status: PositionStatus.Live })];
    for (const p of leaving) {
      const ixs = await getFinishWithdrawInstructions({ rpc, caller: keeper, asset: p.data.asset });
      if (!ixs.length || (await attempt(`completed the withdrawal of ${p.data.asset}`, ixs))) continue;
      // It could not complete (its issuer blocks the transfer, or its depositor made the delivery
      // fail), so once due it is set aside as stuck for its depositor, and pulls are not held back.
      const strand = await getStrandLeavingInstructions({ rpc, caller: keeper, asset: p.data.asset });
      if (strand.length) await attempt(`set aside the withdrawal of ${p.data.asset}`, strand);
    }
    // Relisted collectibles back into the draw (pulls wait for them once they have waited a minute).
    for (const p of await fetchPositions(rpc, { status: PositionStatus.Parked })) {
      const ixs = await getReloadParkedInstructions({ rpc, caller: keeper, asset: p.data.asset });
      if (!ixs.length || (await attempt(`put ${p.data.asset} back into the draw`, ixs))) continue;
      // One that cannot go back in is returned to its owner once due, held.
      const strand = await getStrandParkedInstructions({ rpc, caller: keeper, asset: p.data.asset });
      if (strand.length) await attempt(`gave ${p.data.asset} back to its owner`, strand);
    }
    // Collectibles in the draw whose issuer froze, moved or burned them (batched reads).
    for (const { asset, state } of await findBlockedCollectibles({ rpc, positions: [...live, ...leaving] })) {
      const ixs = await getEvictBlockedInstructions({ rpc, caller: keeper, asset });
      if (ixs.length) await attempt(`took ${asset} out of the draw (${state})`, ixs);
    }
    // Collectibles valued under the resting line (half the entry minimum), out of the draw until valued back.
    const { config } = await fetchPool(rpc);
    for (const p of live) {
      if (!isUnderRestLine(p.data.value, config)) continue;
      const ixs = await getRestInstructions({ rpc, caller: keeper, asset: p.data.asset });
      if (ixs.length) await attempt(`rested ${p.data.asset}`, ixs);
    }
    // The protocol's fees, to its treasury (the keeper's allowance stays owed), once 10 USDC has built up.
    const sweep = await getSweepFeesInstructions({ rpc, minAmount: SWEEP_FROM });
    if (sweep) await attempt(`swept ${sweep.amount} in fees`, sweep.instructions);
    // Rent above the root's and the pages' minimum, back to the rent fund. Rent moves in steps months apart, so once a day.
    if (Date.now() - reclaimedAt >= 24 * 3_600_000) {
      for (const ixs of (await getReclaimRentInstructions({ rpc, feePayer: keeper })).transactions) await attempt("reclaimed rent into the pool's rent fund", ixs);
      reclaimedAt = Date.now();
    }
  } catch (e) {
    console.error(`round failed, next in a minute: ${explainError(e)}`);
  }
  await new Promise((r) => setTimeout(r, 60_000));
}
