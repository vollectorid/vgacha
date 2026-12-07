// Test vectors for programs/vgacha/src/core_state.rs, from real mainnet
// Core accounts (the fixtures), with the expected freeze state computed by
// Metaplex's own deserializer (@metaplex-foundation/mpl-core).
//
//   CLONE_RPC=<mainnet rpc url> node scripts/vgacha/core-vectors.mjs <fixtures-dir> <out.json>

import fs from "node:fs";
import path from "node:path";
import { deserializeAssetV1, deserializeCollectionV1 } from "@metaplex-foundation/mpl-core";
import { publicKey } from "@metaplex-foundation/umi";

const [fix, out] = process.argv.slice(2);
const manifest = JSON.parse(fs.readFileSync(path.join(fix, "manifest.json"), "utf8"));
const MPL_CORE = "CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d";

const rpcAccount = (id, data, owner) => ({
  publicKey: publicKey(id), data: new Uint8Array(data), executable: false, owner: publicKey(owner),
  lamports: { basisPoints: 1n, identifier: "SOL", decimals: 9 },
});
const read = (id) => {
  const j = JSON.parse(fs.readFileSync(path.join(fix, "accounts", `${id}.json`), "utf8"));
  return Buffer.from(j.account.data[0], "base64");
};

// The collections are cloned by the validator, not dumped, so fetch them here.
const rpc = process.env.CLONE_RPC;
const collections = {};
for (const c of Object.values(manifest.collections)) {
  const r = await (await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [c, { encoding: "base64" }] }) })).json();
  const data = Buffer.from(r.result.value.data[0], "base64");
  const col = deserializeCollectionV1(rpcAccount(c, data, MPL_CORE));
  collections[c] = { data: data.toString("base64"), frozen: Boolean(col.permanentFreezeDelegate?.frozen) };
}

const vectors = manifest.assets.map((a) => {
  const data = read(a.id);
  const asset = deserializeAssetV1(rpcAccount(a.id, data, MPL_CORE));
  return {
    id: a.id, issuer: a.issuer, collection: a.collection, data: data.toString("base64"),
    frozen: Boolean(asset.freezeDelegate?.frozen || asset.permanentFreezeDelegate?.frozen),
  };
});
fs.writeFileSync(out, JSON.stringify({ collections, vectors }, null, 1));
console.log(`${vectors.length} asset vectors (${vectors.filter((v) => v.frozen).length} frozen), ${Object.keys(collections).length} collections -> ${out}`);
