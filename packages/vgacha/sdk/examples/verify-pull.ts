// Check any pull from its request address, with nothing but an RPC.
//   RPC_URL=https://... node examples/verify-pull.ts <request address>
import { address, createSolanaRpc } from "@solana/kit";
import { fetchPullResult, fetchVrfKeyForPull, verifyPull } from "@vollectorid/vgacha-sdk";

const rpc = createSolanaRpc(process.env.RPC_URL ?? "https://api.mainnet-beta.solana.com");
const pull = await fetchPullResult(rpc, address(process.argv[2]!));
if (!pull) throw new Error("no pull at that address");
// The key in force when it was paid (the pool's now, unless it changed since).
const { key } = await fetchVrfKeyForPull(rpc, pull);
const check = verifyPull(pull, key);
console.log({
  id: pull.id, player: pull.player, collectibles: pull.collectibles, paidIn: pull.paidIn, drawnIn: pull.drawnIn,
  valid: check.valid, how: check.how, checks: check.checks, reason: check.reason, seed: check.seed && Buffer.from(check.seed).toString("hex"),
});
