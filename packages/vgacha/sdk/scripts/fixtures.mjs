// Write test/fixtures/*.json for the SDK's tests from sources independent of
// the SDK: the RFC 9381 vectors (as the program's Rust tests hold them),
// proofs by the program's Rust prover (examples/vrf_prove), and real mainnet
// collectible accounts (as the program's tests use them), and drand's own
// rounds (read once from its public API, with the draw seed each gives an
// input, computed with Node's crypto; kept as committed and checked against
// the program's own derivation, src/seed_vectors.rs).
//
// The pricing and draw-plan references (pricing.json, draws.json) were
// computed by the JavaScript client the SDK replaced, an independent
// implementation checked against the program on a validator; they are kept as
// committed and never computed again by the SDK they check. The seeded and
// fallback outputs in vrf.json are kept as committed too, and the program's
// own derivations check them (src/seed_vectors.rs). This script re-proves
// the seeds' inputs with the Rust prover and fails if they no longer match
// those references.
//
//   (cd programs/vgacha && cargo build --release --example vrf_prove)
//   node scripts/fixtures.mjs
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../../..");
const out = path.resolve(here, "../test/fixtures");
const PROVER = process.env.VRF_PROVE ?? path.join(repo, "programs/vgacha/target/release/examples/vrf_prove");
if (!fs.existsSync(PROVER)) throw new Error(`no Rust prover at ${PROVER}: cargo build --release --example vrf_prove in programs/vgacha (or set VRF_PROVE)`);
const hex = (b) => Buffer.from(b).toString("hex");
const rust = (args) => execFileSync(PROVER, args).toString().trim().split(" ");

// RFC 9381 Appendix B.3, from the program's own test file.
const tests = fs.readFileSync(path.join(repo, "programs/vgacha/tests/ecvrf.rs"), "utf8");
const block = tests.slice(tests.indexOf("const RFC_VECTORS"), tests.indexOf("];", tests.indexOf("const RFC_VECTORS")));
const strs = [...block.matchAll(/"([0-9a-f]*)"/g)].map((m) => m[1]);
const rfc = [];
for (let i = 0; i < strs.length; i += 4) rfc.push({ publicKey: strs[i], alpha: strs[i + 1], proof: strs[i + 2], beta: strs[i + 3] });

// Proofs by the Rust prover, on the same inputs as the committed seeds; their
// seeded and fallback outputs are the committed references.
const committed = JSON.parse(fs.readFileSync(path.join(out, "vrf.json"), "utf8"));
let x = 0x1234_5678;
const rnd = (n) => Uint8Array.from({ length: n }, () => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return x & 0xff; });
const seeds = [];
for (let i = 0; i < 8; i++) {
  const secret = rnd(32), alpha = rnd(32), hash = rnd(32);
  const slot = BigInt(1_000_000 + i * 7_919);
  const [proof, beta] = rust(["prove", hex(secret), hex(alpha)]);
  const [publicKey] = rust(["pubkey", hex(secret)]);
  const ref = committed.seeds[i];
  const fresh = { publicKey, alpha: hex(alpha), proof, beta, slot: String(slot), slotHash: hex(hash) };
  for (const k of Object.keys(fresh)) {
    if (!ref || ref[k] !== fresh[k]) throw new Error(`seed ${i}: ${k} is not the committed reference's (the inputs or the prover changed)`);
  }
  seeds.push({ ...fresh, seeded: ref.seeded, fallback: ref.fallback });
}

fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "vrf.json"), JSON.stringify({ rfc, seeds }, null, 1));
// Real mainnet collectibles (Core assets and collections, pNFT metadata) and the beacon's real rounds, as the program's tests use them.
for (const f of ["core_vectors.json", "tm_metadata.json", "beacon_rounds.json"]) fs.copyFileSync(path.join(repo, "programs/vgacha/tests/fixtures", f), path.join(out, f));
console.log(`fixtures written: ${rfc.length} RFC vectors, ${seeds.length} seeds proven by the Rust prover, mainnet collectibles, the beacon's rounds (pricing.json and draws.json kept as committed)`);
