// Read a deployed pool through the built SDK: its config, price and pages.
//   SDK_RPC=<rpc url> node scripts/devnet-probe.mjs
import { createSolanaRpc } from "@solana/kit";
import { fetchPool, fetchPageAddresses } from "../dist/index.js";

const rpc = createSolanaRpc(process.env.SDK_RPC);
const pool = await fetchPool(rpc);
const c = pool.config;
console.log({
  open: pool.open, liveCollectibles: pool.liveCollectibles, pricing: c.pricingCount, pendingRequests: c.pendingRequests, paused: c.paused,
  unitPrice: pool.unitPrice, quote: pool.quote, maxUnitPrice: pool.maxUnitPrice, minFreeCollectibles: c.minFreeCollectibles,
  usdcMint: c.usdcMint, admin: c.admin, priceAuthority: c.priceAuthority, guardian: c.guardian, timeout: c.fulfillTimeoutSecs, pageSlots: c.pageSlots,
});
console.log("page 0:", (await fetchPageAddresses(rpc, c.root, [0])).get(0));
