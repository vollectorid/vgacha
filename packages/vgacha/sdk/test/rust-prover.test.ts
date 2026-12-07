// The SDK's prover (/prover) against RFC 9381's vectors and, byte for byte,
// against an independent Rust implementation: the program's
// examples/vrf_prove (vrf-rfc9381), the prover the program's own tests use.
// (The verifier's refusals are in vrf.test.ts.)
//
//   (cd programs/vgacha && cargo build --release --example vrf_prove)
//   VRF_PROVE=programs/vgacha/target/release/examples/vrf_prove npx vitest run test/rust-prover.test.ts
// Without the binary (VRF_PROVE unset and none at that default path) the
// comparison with Rust is skipped; with VRF_PROVE set it is required.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { prove, vrfPublicKey } from "../src/prover.js";
import { verifyProof } from "../src/vrf.js";
import { hex, rng, unhex } from "./helpers.js";

const DEFAULT = fileURLToPath(new URL("../../../../programs/vgacha/target/release/examples/vrf_prove", import.meta.url));
const PROVER = process.env.VRF_PROVE ?? DEFAULT;
const HAVE_RUST = existsSync(PROVER);
if (process.env.VRF_PROVE && !HAVE_RUST) throw new Error(`VRF_PROVE names no file: ${process.env.VRF_PROVE}`);
/** Deterministic bytes, so a failing case replays. */
const bytes = (seed: number, n: number) => rng(seed).bytes(n);

// RFC 9381 Appendix B.3 (secret keys from RFC 8032 section 7.1).
const RFC = [
  ["9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a", "",
    "8657106690b5526245a92b003bb079ccd1a92130477671f6fc01ad16f26f723f26f8a57ccaed74ee1b190bed1f479d9727d2d0f9b005a6e456a35d4fb0daab1268a1b0db10836d9826a528ca76567805",
    "90cf1df3b703cce59e2a35b925d411164068269d7b2d29f3301c03dd757876ff66b71dda49d2de59d03450451af026798e8f81cd2e333de5cdf4f3e140fdd8ae"],
  ["4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb", "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c", "72",
    "f3141cd382dc42909d19ec5110469e4feae18300e94f304590abdced48aed5933bf0864a62558b3ed7f2fea45c92a465301b3bbf5e3e54ddf2d935be3b67926da3ef39226bbc355bdc9850112c8f4b02",
    "eb4440665d3891d668e7e0fcaf587f1b4bd7fbfe99d0eb2211ccec90496310eb5e33821bc613efb94db5e5b54c70a848a0bef4553a41befc57663b56373a5031"],
  ["c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7", "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025", "af82",
    "9bc0f79119cc5604bf02d23b4caede71393cedfbb191434dd016d30177ccbf8096bb474e53895c362d8628ee9f9ea3c0e52c7a5c691b6c18c9979866568add7a2d41b00b05081ed0f58ee5e31b3a970e",
    "645427e5d00c62a23fb703732fa5d892940935942101e456ecca7bb217c61c452118fec1219202a0edcf038bb6373241578be7217ba85a2687f7a0310b2df19f"],
] as const;

describe("the SDK's ECVRF prover", () => {
  it("proves RFC 9381's vectors, and its verifier accepts them", () => {
    for (const [sk, pk, alpha, pi, beta] of RFC) {
      expect(hex(vrfPublicKey(unhex(sk)))).toBe(pk);
      const out = prove(unhex(sk), unhex(alpha));
      expect(hex(out.proof)).toBe(pi);
      expect(hex(out.beta)).toBe(beta);
      expect(hex(verifyProof(unhex(pk), unhex(alpha), unhex(pi))!)).toBe(beta);
    }
  });

  it.skipIf(!HAVE_RUST)("gives byte for byte the Rust prover's proofs and outputs (300 random keys and inputs)", () => {
    for (let i = 0; i < 300; i++) {
      const sk = bytes(70_000 + i, 32), alpha = bytes(90_000 + i, i % 3 === 0 ? 0 : 1 + (i % 97));
      const [rpi, rbeta] = execFileSync(PROVER, ["prove", hex(sk), hex(alpha)]).toString().trim().split(" ");
      const [rpk] = execFileSync(PROVER, ["pubkey", hex(sk)]).toString().trim().split(" ");
      const ours = prove(sk, alpha);
      expect(hex(vrfPublicKey(sk)), `case ${i}: public key`).toBe(rpk);
      expect(hex(ours.proof), `case ${i}: proof`).toBe(rpi);
      expect(hex(ours.beta), `case ${i}: output`).toBe(rbeta);
    }
  });
});
