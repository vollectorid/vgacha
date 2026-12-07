// Mainnet fixtures for the VGacha local validator.
//
// Copies real mainnet accounts so the program runs against the bytes Metaplex
// Core and SPL Token actually hold, not test-made ones:
//
//   - Core assets from three issuers (Collector Crypt, Rip Cars, Beezie),
//     with only the owner field rewritten to a local test wallet. Plugins,
//     collections and royalties are unchanged.
//   - Collector Crypt pNFTs (Token Metadata): mint, metadata and master
//     edition unchanged; the token account and token record moved to a test
//     wallet's associated token account (only the owner field and record bump
//     rewritten).
//   - The USDC mint, with only the mint authority rewritten so the test can
//     fund its wallets. Decimals and the freeze authority are unchanged.
//
// The collections, rule sets and the Core, Token Metadata and Token Auth Rules
// programs are used unmodified (scripts/vgacha/fuzz-prepare.sh fetches them for
// the sequence fuzzer).
//
//   CLONE_RPC=<mainnet rpc url> node scripts/vgacha/fixtures.mjs <out-dir>

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getAddressDecoder, getAddressEncoder, getProgramDerivedAddress } from "./kit.mjs";
import { deserializeAssetV1 } from "@metaplex-foundation/mpl-core";
import { publicKey as umiKey } from "@metaplex-foundation/umi";

const RPC = process.env.CLONE_RPC;
if (!RPC) throw new Error("CLONE_RPC (a mainnet RPC URL with DAS) is required");
const OUT = process.argv[2];
fs.mkdirSync(path.join(OUT, "keys"), { recursive: true });
// The accounts are written afresh, because a file left by an earlier run (a
// pNFT's token account under the wallet it was given then) would load beside
// this run's and hold the same collectible twice. The keys are kept, since
// they are the test wallets.
fs.rmSync(path.join(OUT, "accounts"), { recursive: true, force: true });
fs.mkdirSync(path.join(OUT, "accounts"), { recursive: true });

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const MPL_CORE = "CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d";
const COLLECTIONS = {
  collectorCrypt: "CCryptUfeFSZ3Fgc9FLeKrhLVAP67FSqi1GuVoj9CRac",
  ripCars: "DiRqf7eyipQ7nPKtjWzFUZRyWT3M63GC75qyMDHe9Z81",
  // Rip Cars' LEGO pieces: a second Core collection of the same issuer.
  ripCarsBricks: "R9y4zxC5Kwh1MwJq7siy6yAWxGu97LDPuGu9ndB19P3",
  beezie: "FCQ2tF7vz9jpAKtLa9Eup8aV6PNatEnHADUWjefJBLE3",
};
// Collector Crypt's pNFT collection (Token Metadata, verified collection).
const CC_PNFT_COLLECTION = "CCryptWBYktukHDQ2vHGtVcmtjXxYzvw8XNVY64YN2Yf";
const TOKEN_METADATA = "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s";
const SPL_TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const addressBytes = (a) => Buffer.from(getAddressEncoder().encode(a));
const addressOf = (bytes) => getAddressDecoder().decode(Uint8Array.from(bytes));
const PNFT_SUITE = 3, PNFT_STRESS = Number(process.env.PNFT_STRESS ?? 20);

// Retries 429 and 5xx responses, honouring Retry-After, else with exponential
// backoff; any other response is final.
async function rpc(method, params, tries = 8) {
  for (let i = 0; ; i++) {
    const r = await fetch(RPC, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if ((r.status === 429 || r.status >= 500) && i < tries) {
      const after = Number(r.headers.get("retry-after"));
      await r.body?.cancel();
      await new Promise((res) => setTimeout(res, Number.isFinite(after) && after > 0 ? after * 1000 : 500 * 2 ** i));
      continue;
    }
    if (!r.ok) throw new Error(`${method}: HTTP ${r.status} ${(await r.text()).slice(0, 120)}`);
    const j = await r.json();
    if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
    return j.result;
  }
}

async function rawAccount(pubkey) {
  const r = await rpc("getAccountInfo", [pubkey, { encoding: "base64" }]);
  if (!r.value) throw new Error(`missing account ${pubkey}`);
  return { lamports: r.value.lamports, owner: r.value.owner, data: Buffer.from(r.value.data[0], "base64") };
}

function writeAccount(pubkey, acc) {
  const file = path.join(OUT, "accounts", `${pubkey}.json`);
  fs.writeFileSync(file, JSON.stringify({
    pubkey,
    account: {
      lamports: acc.lamports,
      data: [acc.data.toString("base64"), "base64"],
      owner: acc.owner,
      executable: false,
      rentEpoch: 0,
      space: acc.data.length,
    },
  }));
  return file;
}

/** A fresh Ed25519 keypair as a Solana CLI file holds it: 64 bytes, the seed then the public key. */
function newSecretKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const seed = Buffer.from(privateKey.export({ format: "jwk" }).d, "base64url");
  const pub = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  return Uint8Array.from([...seed, ...pub]);
}
/** A test wallet, made on first use: its address and its public key's bytes. */
function key(name) {
  const file = path.join(OUT, "keys", `${name}.json`);
  if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify(Array.from(newSecretKey())));
  const publicKey = Buffer.from(Uint8Array.from(JSON.parse(fs.readFileSync(file, "utf8"))).subarray(32, 64));
  return { address: addressOf(publicKey), publicKey };
}

// Stress phase: STRESS_PER_ISSUER more collectibles per issuer (default 40)
// spread over 12 depositors, and 6 more players.
const STRESS_PER_ISSUER = Number(process.env.STRESS_PER_ISSUER ?? 40);
const STRESS_DEPOSITORS = Array.from({ length: 12 }, (_, i) => `d${String(i + 1).padStart(2, "0")}`);
const STRESS_PLAYERS = Array.from({ length: 6 }, (_, i) => `p${String(i + 1).padStart(2, "0")}`);
const wallets = Object.fromEntries(
  ["admin", "treasuryOwner", "depositorA", "depositorB", "depositorC", "playerA", "playerB", "attacker", "issuer",
    ...STRESS_DEPOSITORS, ...STRESS_PLAYERS].map((n) => [n, key(n)]),
);

async function rawAccounts(pubkeys) {
  const out = new Map();
  for (let i = 0; i < pubkeys.length; i += 100) {
    const r = await rpc("getMultipleAccounts", [pubkeys.slice(i, i + 100), { encoding: "base64" }]);
    r.value.forEach((v, j) => v && out.set(pubkeys[i + j], { lamports: v.lamports, owner: v.owner, data: Buffer.from(v.data[0], "base64") }));
  }
  return out;
}

/** DAS pages to read: the spread pages first (so the sample is not just the
 *  earliest mints), then every other page up to `max`. */
function pageOrder(spread, max = 200) {
  const out = [...spread];
  for (let p = 1; p <= max; p++) if (!out.includes(p)) out.push(p);
  return out;
}

/** Live, uncompressed Core assets of a collection. */
async function candidates(collection, want) {
  const seen = new Map();
  for (const page of pageOrder([1, 3, 9, 27])) {
    const r = await rpc("getAssetsByGroup", { groupKey: "collection", groupValue: collection, page, limit: 100 });
    for (const a of r.items) {
      if (a.interface === "MplCoreAsset" && !a.burnt && !a.compression?.compressed) seen.set(a.id, a);
    }
    if (seen.size >= want * 3 || (r.items.length < 100 && page > 27)) break;
  }
  return [...seen.values()];
}

function patchOwner(acc, owner, collection, id) {
  if (acc.owner !== MPL_CORE || acc.data[0] !== 1) throw new Error(`${id} is not a Core AssetV1`);
  if (acc.data[33] !== 2 || addressOf(acc.data.subarray(34, 66)) !== collection) {
    throw new Error(`${id} does not belong to ${collection}`);
  }
  wallets[owner].publicKey.copy(acc.data, 1); // AssetV1.owner
}

// Suite Core assets: two per issuer, assigned to the depositors round-robin,
// plus a third Collector Crypt asset for the attacker (whose deposit must be
// refused while a draw is pending).
const owners = ["depositorA", "depositorB", "depositorC"];
const assets = [];
let turn = 0, stressTurn = 0;
for (const [issuer, collection] of Object.entries(COLLECTIONS)) {
  // The integration suite's figures are set for its six collectibles; Rip Cars' LEGO pieces join the stress run.
  const suiteWant = issuer === "collectorCrypt" ? 3 : issuer === "ripCarsBricks" ? 0 : 2;
  const stressWant = STRESS_PER_ISSUER;
  const pool = await candidates(collection, suiteWant + stressWant);
  const raw = await rawAccounts(pool.map((a) => a.id));
  const usable = pool.filter((a) => raw.has(a.id));
  // Assets frozen on mainnet are kept separate: deposit must refuse them,
  // since the pool could never hand them over. Frozen state is read from the
  // Core plugins in the account data, because the DAS flag ignores the
  // permanent freeze delegate.
  const isFrozen = (a) => {
    const acc = raw.get(a.id);
    const asset = deserializeAssetV1({ publicKey: umiKey(a.id), data: new Uint8Array(acc.data), executable: false, owner: umiKey(acc.owner), lamports: { basisPoints: BigInt(acc.lamports), identifier: "SOL", decimals: 9 } });
    return Boolean(asset.freezeDelegate?.frozen || asset.permanentFreezeDelegate?.frozen);
  };
  const frozenAll = usable.filter(isFrozen);
  console.log(`  ${issuer}: ${usable.length} collectibles sampled, ${frozenAll.length} frozen by a freeze plugin`);
  const frozen = frozenAll.slice(0, 2);
  const live = usable.filter((a) => !isFrozen(a));
  if (live.length < suiteWant + stressWant) {
    console.warn(`  ${issuer}: only ${live.length} usable collectibles, wanted ${suiteWant + stressWant}`);
  }
  for (const [i, a] of live.slice(0, suiteWant + stressWant).entries()) {
    const role = i < suiteWant ? "suite" : "stress";
    const owner = role === "suite"
      ? (i === 2 ? "attacker" : owners[turn++ % owners.length])
      : STRESS_DEPOSITORS[stressTurn++ % STRESS_DEPOSITORS.length];
    const acc = raw.get(a.id);
    patchOwner(acc, owner, collection, a.id);
    writeAccount(a.id, acc);
    assets.push({ id: a.id, issuer, collection, owner, role, name: a.content?.metadata?.name ?? "" });
  }
  // One more Beezie asset with its permanent freeze delegate rewritten to a
  // test "issuer" key, so the test can freeze it inside the pool as Beezie
  // could (with Core's UpdatePlugin).
  if (issuer === "beezie") {
    const BEEZIE_FREEZER = addressBytes("EhbSxWH9dPD8r1xMvWTVf9AxQ9Ykz7qo2hrtKNaFCwU4");
    const a = live[suiteWant + stressWant];
    const acc = raw.get(a.id);
    patchOwner(acc, "depositorC", collection, a.id);
    const at = acc.data.indexOf(BEEZIE_FREEZER);
    if (at < 0) throw new Error(`${a.id}: Beezie freeze authority not found`);
    wallets.issuer.publicKey.copy(acc.data, at);
    writeAccount(a.id, acc);
    assets.push({ id: a.id, issuer, collection, owner: "depositorC", role: "freezable", name: a.content?.metadata?.name ?? "" });
  }
  for (const a of frozen) {
    const acc = raw.get(a.id);
    patchOwner(acc, STRESS_DEPOSITORS[0], collection, a.id);
    writeAccount(a.id, acc);
    assets.push({ id: a.id, issuer, collection, owner: STRESS_DEPOSITORS[0], role: "frozen", name: a.content?.metadata?.name ?? "" });
  }
}

// USDC: only the mint authority changes (COption tag at 0, key at 4..36).
const usdc = await rawAccount(USDC);
usdc.data.writeUInt32LE(1, 0);
wallets.admin.publicKey.copy(usdc.data, 4);
writeAccount(USDC, usdc);

// Collector Crypt pNFTs. A pNFT's token account is always frozen and moves
// only through Token Metadata's Transfer, which checks the token record (a PDA
// of the token account) and the rule set. Both accounts are moved to the new
// owner's associated token account; everything else is unchanged.
/** A Token Metadata PDA ("metadata", the program, then `seeds`): [address, bump]. */
const tmPda = (...seeds) => getProgramDerivedAddress({ programAddress: TOKEN_METADATA, seeds: [Buffer.from("metadata"), addressBytes(TOKEN_METADATA), ...seeds] });
/** An associated token account. */
const ataOf = async (owner, mint) => (await getProgramDerivedAddress({ programAddress: ATA_PROGRAM, seeds: [addressBytes(owner), addressBytes(SPL_TOKEN), addressBytes(mint)] }))[0];
const pnfts = [];
const ruleSets = new Set();
{
  const seen = new Map();
  for (const page of pageOrder([1, 4, 16])) {
    const r = await rpc("getAssetsByGroup", { groupKey: "collection", groupValue: CC_PNFT_COLLECTION, page, limit: 100 });
    for (const a of r.items) if (a.interface === "ProgrammableNFT" && !a.burnt && !a.ownership.delegated) seen.set(a.id, a);
    if (seen.size >= (PNFT_SUITE + PNFT_STRESS) * 2 || (r.items.length < 100 && page > 16)) break;
  }
  const cands = [...seen.values()];
  const keysFor = async (a) => {
    const mint = a.id;
    const token = await ataOf(a.ownership.owner, mint);
    return { mint, token, metadata: (await tmPda(addressBytes(mint)))[0], edition: (await tmPda(addressBytes(mint), Buffer.from("edition")))[0],
      record: (await tmPda(addressBytes(mint), Buffer.from("token_record"), addressBytes(token)))[0] };
  };
  const k = await Promise.all(cands.map(keysFor));
  const raw = await rawAccounts(k.flatMap((x) => [x.mint, x.token, x.metadata, x.edition, x.record]));
  let stressTurnP = 0;
  for (const [i, a] of cands.entries()) {
    if (pnfts.length >= PNFT_SUITE + PNFT_STRESS) break;
    const x = k[i];
    const [mint, token, metadata, edition, record] = [x.mint, x.token, x.metadata, x.edition, x.record].map((p) => raw.get(p));
    if (!mint || !token || !metadata || !edition || !record) continue;
    // Usable: one unit in an undelegated account, record unlocked, no delegate.
    if (token.data.readBigUInt64LE(64) !== 1n || token.data.readUInt32LE(72) !== 0) continue;
    if (record.data[0] !== 11 || record.data[2] !== 0) continue;
    const role = pnfts.length < PNFT_SUITE ? "suite" : "stress";
    const owner = role === "suite" ? ["depositorA", "depositorB", "attacker"][pnfts.length] : STRESS_DEPOSITORS[stressTurnP++ % STRESS_DEPOSITORS.length];
    const ownerKey = wallets[owner];
    const newToken = await ataOf(ownerKey.address, x.mint);
    const [newRecord, recordBump] = await tmPda(addressBytes(x.mint), Buffer.from("token_record"), addressBytes(newToken));
    ownerKey.publicKey.copy(token.data, 32); // token account owner
    record.data[1] = recordBump; // TokenRecord.bump
    writeAccount(x.mint, mint);
    writeAccount(x.metadata, metadata);
    writeAccount(x.edition, edition);
    writeAccount(newToken, token);
    writeAccount(newRecord, record);
    // The rule set, read from ProgrammableConfig at the end of the metadata.
    const rs = ruleSetOf(metadata.data);
    if (rs) ruleSets.add(rs);
    pnfts.push({ id: x.mint, issuer: "collectorCryptPnft", collection: CC_PNFT_COLLECTION, owner, role,
      name: a.content?.metadata?.name ?? "", ruleSet: rs });
  }
  if (pnfts.length < PNFT_SUITE + PNFT_STRESS) console.warn(`  pNFTs: only ${pnfts.length} usable`);
}

/** The rule set in a Metadata account (borsh, walked field by field). */
function ruleSetOf(d) {
  let o = 1 + 32 + 32;
  for (let i = 0; i < 3; i++) o += 4 + d.readUInt32LE(o); // name, symbol, uri
  o += 2;
  if (d[o++] === 1) o += 4 + 34 * d.readUInt32LE(o); // creators
  o += 2;
  if (d[o++] === 1) o += 1; // edition nonce
  if (d[o++] === 1) o += 1; // token standard
  if (d[o++] === 1) o += 33; // collection
  if (d[o++] === 1) o += 17; // uses
  if (d[o++] === 1) o += 9; // collection details
  if (o >= d.length || d[o++] !== 1) return null; // programmable config
  o++; // V1
  return d[o] === 1 ? addressOf(d.subarray(o + 1, o + 33)) : null;
}

// The VRF operator's secret key (32 bytes, hex), kept apart from the wallets.
const vrfFile = path.join(OUT, "keys", "vrf-operator.hex");
if (!fs.existsSync(vrfFile)) fs.writeFileSync(vrfFile, crypto.randomBytes(32).toString("hex"));

fs.writeFileSync(path.join(OUT, "manifest.json"), JSON.stringify({
  usdc: USDC,
  collections: COLLECTIONS,
  pnftCollection: CC_PNFT_COLLECTION,
  ruleSets: [...ruleSets],
  assets,
  pnfts,
  wallets: Object.fromEntries(Object.entries(wallets).map(([n, k]) => [n, k.address])),
}, null, 2));
const count = (f) => assets.filter(f).length;
console.log(`fixtures -> ${OUT}: ${assets.length} real Core collectibles, ${pnfts.length} real pNFTs (rule sets ${[...ruleSets].join(", ")}), USDC mint`);
for (const issuer of Object.keys(COLLECTIONS)) {
  console.log(`  ${issuer.padEnd(15)} suite ${count((a) => a.issuer === issuer && a.role === "suite")}, ` +
    `stress ${count((a) => a.issuer === issuer && a.role === "stress")}, frozen ${count((a) => a.issuer === issuer && a.role === "frozen")}`);
}
