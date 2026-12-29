// Pull, wait for the draw, and check it yourself.
//   RPC_URL=https://... WS_URL=wss://... KEYPAIR=./player.json COUNT=1 node examples/pull.ts
import { readFileSync } from "node:fs";
import { createKeyPairSignerFromBytes, createSolanaRpc, createSolanaRpcSubscriptions } from "@solana/kit";
import { createSender, explainError, fetchVrfKeyForPull, getPullInstructions, verifyPull, waitForDraw } from "@vollectorid/vgacha-sdk";

const rpc = createSolanaRpc(process.env.RPC_URL ?? "https://api.mainnet-beta.solana.com");
const rpcSubscriptions = createSolanaRpcSubscriptions(process.env.WS_URL ?? "wss://api.mainnet-beta.solana.com");
const player = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(process.env.KEYPAIR!, "utf8"))));
const send = createSender({ rpc, rpcSubscriptions });
const count = Number(process.env.COUNT ?? 1);

const plan = await getPullInstructions({ rpc, player, count });
console.log(`paying in ${plan.maxTotal} USDC base units for ${count} pull(s), ${plan.unitPrice} each at today's price: what is not charged comes back`);
try {
  const signature = await send(plan.instructions, player, { priorityFee: "auto" });
  console.log(`paid: ${signature}`);
} catch (e) {
  console.error(`not paid: ${explainError(e)}`);
  process.exit(1);
}
// Resolves once the draw is complete, with its proof (or what drew it past its timeout) read from the program's events.
const pull = await waitForDraw(rpc, plan.request);
console.log(`drawn: ${pull.collectibles.join(", ")}`);
// The check needs nothing but the chain. It verifies the proof against the VRF key in force when the pull was paid.
const { key } = await fetchVrfKeyForPull(rpc, pull);
const check = verifyPull(pull, key);
console.log(`${check.valid ? "verified" : "NOT VERIFIED"} (${check.how}): ${check.reason}`);
