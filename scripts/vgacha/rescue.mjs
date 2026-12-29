#!/usr/bin/env node
// Shows a wallet's pulls and collectibles in the pool and completes them
// directly against the program, without the site or its bot.
//
//   node scripts/vgacha/rescue.mjs status   <wallet>
//   node scripts/vgacha/rescue.mjs finish   <wallet> --keypair <any funded keypair.json>
//   node scripts/vgacha/rescue.mjs claim    --keypair <the wallet's keypair.json>
//   node scripts/vgacha/rescue.mjs withdraw <asset ...|all> --keypair <the wallet's keypair.json>
//
// Options: --rpc <url> (default RPC_URL, else Solana's public mainnet RPC),
// --dry-run (build and simulate, send nothing).
//
// finish does the bot's work for one wallet: draws paid but undrawn pulls past
// their timeout (from the round of drand's public beacon fixed at payment, so
// the outcome does not depend on the sender), settles drawn collectibles to the
// player, refunds what was paid but not charged, and completes pending
// withdrawals. The program always pays the owner, never the signer, so any
// wallet with SOL for fees can run finish for any other wallet.
// claim and withdraw move the wallet's own funds and collectibles, so they
// must be signed by its key.
//
// It runs on Solana Kit and the VGacha SDK (its build: npm ci && npm run build
// in packages/vgacha/sdk). Every transaction is built by the SDK, simulated,
// and sent with the limits the simulation measured.
import {
  compileTransaction, createDefaultRpcTransport, createSolanaRpcFromTransport, getAddressEncoder, getBase64EncodedWireTransaction, isAddress,
} from "./kit.mjs";
import { signerFromFile } from "./chain.mjs";
import {
  ACCOUNT_OFFSETS, beaconRoundOf, beaconRoundTime, createMonotonicTransport, createSender, createVGachaTransactionMessage, decodePoolConfig, explainError, fetchOpenPulls, fetchPoolAccounts,
  fetchRawAccount, findConfigPda, VGACHA_PROGRAM_ADDRESS, getClaimManyInstructions, getFinishWithdrawInstructions, getLateDrawInstructions,
  getRefundPullInstructions, getSettleInstructions, getWithdrawInstructions, PositionStatus, programErrorFromLogs, RequestStatus,
} from "./sdk.mjs";

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : null; };
const dryRun = args.includes("--dry-run") && !!args.splice(args.indexOf("--dry-run"), 1);
const url = flag("--rpc") ?? process.env.RPC_URL ?? "https://api.mainnet-beta.solana.com";
const keypairFile = flag("--keypair");
const [command, ...rest] = args;
const usage = () => {
  console.error("usage: rescue.mjs status <wallet> | finish <wallet> --keypair <file> | claim --keypair <file> | withdraw <asset ...|all> --keypair <file>  [--rpc <url>] [--dry-run]");
  process.exit(2);
};
if (!command) usage();
const walletArg = (w) => { if (!w || !isAddress(w)) usage(); return w; };

// Reads never older than what this run has seen land (createMonotonicTransport).
const rpc = createSolanaRpcFromTransport(createMonotonicTransport(createDefaultRpcTransport({ url })));
const sender = createSender({ rpc });
const programAddress = VGACHA_PROGRAM_ADDRESS;
const signer = keypairFile ? await signerFromFile(keypairFile) : null;
const usd = (base) => `$${(Number(base) / 1e6).toFixed(2)}`;
const STATUS_NAME = Object.fromEntries(Object.entries(PositionStatus).map(([k, v]) => [v, k.toLowerCase()]));

/** Simulates (a dry run) or sends through the SDK's sender, with measured compute and loaded-data limits, confirmed. */
async function send(label, instructions) {
  if (dryRun) {
    const { value: lifetime } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
    const message = createVGachaTransactionMessage({ instructions, feePayer: signer, lifetime });
    const sim = await rpc.simulateTransaction(getBase64EncodedWireTransaction(compileTransaction(message)), {
      encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed",
    }).send();
    if (sim.value.err) {
      const why = programErrorFromLogs(sim.value.logs ?? [], programAddress)?.message ?? (sim.value.logs ?? []).find((l) => /Error|failed/.test(l)) ?? "refused";
      throw new Error(`${label}: the program refuses it: ${why}`);
    }
    console.log(`  [dry run] ${label}: simulated, ${sim.value.unitsConsumed} compute units`);
    return null;
  }
  try {
    const sig = await sender(instructions, signer);
    console.log(`  ${label}: ${sig}`);
    return sig;
  } catch (e) {
    throw new Error(`${label}: ${explainError(e)}`);
  }
}

async function configOf() {
  const raw = await fetchRawAccount(rpc, (await findConfigPda({ programAddress }))[0]);
  if (!raw) throw new Error(`no pool at ${programAddress} on this RPC's cluster`);
  return decodePoolConfig(raw.data);
}
/** The wallet's open pulls. */
const pullsOf = (wallet) => fetchOpenPulls(rpc, { player: wallet, programAddress });
/** The wallet's collectibles in the pool, whatever their state. */
async function positionsOf(wallet) {
  const bytes = new Uint8Array(getAddressEncoder().encode(wallet));
  return (await fetchPoolAccounts(rpc, "Position", [{ offset: ACCOUNT_OFFSETS.positionDepositor, bytes }], { programAddress })).accounts;
}

async function status(wallet) {
  const [config, pulls, positions] = await Promise.all([configOf(), pullsOf(wallet), positionsOf(wallet)]);
  const now = Math.floor(Date.now() / 1000);
  console.log(`Program ${programAddress}, wallet ${wallet}${config.paused ? " (the pool is paused: no new pulls or deposits; everything below still works)" : ""}`);
  console.log(`\nOpen pulls: ${pulls.length || "none"}`);
  for (const { address, data: r } of pulls) {
    if (r.status === RequestStatus.Awaiting) {
      const due = Number(beaconRoundTime(beaconRoundOf(r, config)));
      console.log(`  pull ${r.id} (${address}): paid, not drawn yet; ${now > due ? "anyone can draw it now: finish" : `anyone can draw it from ${new Date(due * 1000).toISOString()} if the bot has not`}`);
    } else {
      const open = Array.from({ length: Number(r.count) }, (_, i) => i).filter((i) => !r.draws[i].settled);
      console.log(`  pull ${r.id} (${address}): drawn; ${open.length} of ${r.count} collectibles to settle, then what was not charged refunded: finish`);
    }
  }
  console.log(`\nCollectibles in the pool: ${positions.length || "none"}`);
  for (const { data: p } of positions) {
    const name = STATUS_NAME[p.status] ?? p.status;
    const next = { live: "claim (its earnings), withdraw (collectible and earnings)", leaving: "finish (once no draw is pending)", held: "withdraw (it is yours: won in a pull)",
      parked: "withdraw", pricing: "withdraw (waiting for its value)", stuck: "withdraw once its issuer lets it move",
      resting: "withdraw (out of the draw, earning nothing; it rejoins once priced at half the entry minimum or more)" }[name] ?? "";
    console.log(`  ${p.asset}: ${name}${p.value ? `, valued ${usd(p.value)}` : ""}${next ? ` -> ${next}` : ""}`);
  }
}

async function finish(wallet) {
  if (!signer) usage();
  // 1. Paid, undrawn pulls. The program draws pulls in order, so earlier pulls
  // (possibly other players') are drawn first. Each call draws the next due pull.
  for (let i = 0; i < 200; i++) {
    const waiting = (await pullsOf(wallet)).filter(({ data: r }) => r.status === RequestStatus.Awaiting);
    if (!waiting.length) break;
    const built = await getLateDrawInstructions({ rpc, submitter: signer, programAddress });
    if (!built) { console.log(`  pull ${waiting[0].data.id} is not due yet (or its turn has not come): run finish again in a minute`); break; }
    await send(`draw pull ${built.requestId} past its timeout, by the ${built.randomness.how}`, built.instructions);
    if (dryRun) break;
  }
  // 2. Drawn pulls: settle each collectible to the player, then refund.
  for (const { address, data: r } of await pullsOf(wallet)) {
    if (r.status !== RequestStatus.Drawn) continue;
    const { transactions } = await getSettleInstructions({ rpc, request: address, settler: signer, programAddress });
    for (const [k, ixs] of transactions.entries()) await send(`settle pull ${r.id} (${k + 1} of ${transactions.length})`, ixs);
    const refund = await getRefundPullInstructions({ rpc, request: address, caller: signer, programAddress });
    if (refund) await send(`refund ${usd(refund.amount)} of pull ${r.id}`, refund.instructions);
  }
  // 3. Withdrawals asked for (a collectible in the draw leaves in two steps:
  // withdraw marks it leaving, then anyone completes it once no draw is pending).
  for (const { data: p } of await positionsOf(wallet)) {
    if (p.status !== PositionStatus.Leaving) continue;
    const ixs = await getFinishWithdrawInstructions({ rpc, caller: signer, asset: p.asset, programAddress });
    if (!ixs.length) { console.log(`  ${p.asset}: a draw is pending (or the pool is frozen): run finish again in a minute`); continue; }
    try { await send(`finish the withdrawal of ${p.asset}`, ixs); } catch (e) {
      console.log(`  ${p.asset}: ${e.message} (a draw is pending: run finish again in a minute)`);
    }
  }
  console.log("done: run status to see what is left");
}

async function claim() {
  if (!signer) usage();
  const mine = (await positionsOf(signer.address)).map(({ data: p }) => p.asset);
  const { transactions, skipped } = await getClaimManyInstructions({ rpc, owner: signer, assets: mine, programAddress });
  if (!transactions.length) { console.log("nothing to claim (no live collectible of this wallet's)"); return; }
  for (const [k, ixs] of transactions.entries()) await send(`claim earnings (${k + 1} of ${transactions.length})`, ixs);
  if (skipped.length) console.log(`  ${skipped.length} not claimable now: ${skipped.map((s) => s.asset).join(", ")}`);
}

async function withdraw(which) {
  if (!signer || !which.length) usage();
  const mine = (await positionsOf(signer.address)).map(({ data: p }) => p.asset);
  const assets = which[0] === "all" ? mine : which.map(walletArg);
  let failed = 0;
  for (const asset of assets) {
    // A collectible that cannot move now (e.g. frozen by its issuer) does not stop the rest.
    try {
      await send(`withdraw ${asset}`, await getWithdrawInstructions({ rpc, owner: signer, asset, programAddress }));
    } catch (e) { failed++; console.log(`  ${asset}: ${e.message}`); }
  }
  if (failed) console.log(`${failed} not withdrawn: run status to see why`);
  console.log("done: a collectible in the draw is marked leaving and completes once no draw is pending (finish, or the bot)");
}

try {
  if (command === "status") await status(walletArg(rest[0]));
  else if (command === "finish") await finish(walletArg(rest[0]));
  else if (command === "claim") await claim();
  else if (command === "withdraw") await withdraw(rest);
  else usage();
} catch (e) {
  console.error(`error: ${e.message}`);
  process.exit(1);
}
process.exit(0);
