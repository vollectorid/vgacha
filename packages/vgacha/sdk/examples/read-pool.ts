// Read the pool: what a pull costs now and what it draws on average.
//   RPC_URL=https://... node examples/read-pool.ts
import { createSolanaRpc } from "@solana/kit";
import { fetchPool, USDC_DECIMALS } from "@vollectorid/vgacha-sdk";

const usd = (v: bigint | null) => (v == null ? "-" : "$" + (Number(v) / 10 ** USDC_DECIMALS).toFixed(2));
const rpc = createSolanaRpc(process.env.RPC_URL ?? "https://api.mainnet-beta.solana.com");
const pool = await fetchPool(rpc);
console.log(`pool ${pool.open ? "open" : "closed"}: ${pool.liveCollectibles} collectibles in the draw`);
console.log(`one pull: ${usd(pool.quote)} (average collectible drawn ${usd(pool.expectedValue)}), agreeing to at most ${usd(pool.maxUnitPrice)}`);
console.log(`depositors' premium ${pool.config.premiumBps / 100}%, protocol fee ${pool.config.protocolFeeBps / 100}%`);
