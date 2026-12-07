// Interoperability with Collector Crypt's cc-vrf (@collectorcrypt/ecvrf, an
// independent RFC 9381 ECVRF-EDWARDS25519-SHA512-TAI implementation): its
// proofs verify with the SDK's verifier to the same output, the pool's own
// prover's proofs verify with its verifier, and neither accepts the other's
// tampered proofs. The vectors the program's own verifier is checked against
// (programs/vgacha/tests/fixtures/ccvrf-interop.json) are cc-vrf's proofs of
// these cases; WRITE_CCVRF_VECTORS=1 writes them again.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { proveVRF, publicKeyFromSeed, verifyVRF, vrfProofToHash } from "@collectorcrypt/ecvrf";
import { describe, expect, it } from "vitest";
import { prove, vrfPublicKey } from "../src/prover.js";
import { verifyProof } from "../src/vrf.js";
import { hex, rng } from "./helpers.js";

const fixtures = new URL("../../../../programs/vgacha/tests/fixtures/ccvrf-interop.json", import.meta.url);
/** Deterministic bytes, so a test that fails replays. */
const bytes = (seed: number, n: number) => rng(seed).bytes(n);

const cases = Array.from({ length: 64 }, (_, i) => {
  const sk = bytes(1000 + i, 32);
  const alpha = bytes(5000 + i, i % 5 === 0 ? 0 : 1 + ((i * 7) % 96));
  return { sk, alpha };
});

describe("cc-vrf interoperability", () => {
  it("cc-vrf's proofs verify with the SDK's verifier, to the same output", () => {
    for (const { sk, alpha } of cases) {
      const pk = publicKeyFromSeed(sk);
      const { proof } = proveVRF(sk, alpha);
      const beta = verifyProof(pk, alpha, proof);
      expect(beta).not.toBeNull();
      expect(hex(beta!)).toBe(hex(vrfProofToHash(proof)));
    }
  });

  it("the SDK's prover's proofs (the pool's bot proves with it) verify with cc-vrf's verifier, byte for byte the same proofs", () => {
    for (const { sk, alpha } of cases) {
      const pk = publicKeyFromSeed(sk);
      expect(hex(vrfPublicKey(sk))).toBe(hex(pk));
      const { proof } = prove(sk, alpha);
      expect(verifyVRF(pk, alpha, proof)).toBe(true);
      // TAI proofs are deterministic, so both implementations give the same bytes.
      expect(hex(proof)).toBe(hex(proveVRF(sk, alpha).proof));
    }
  });

  it("neither accepts a tampered proof, another key or another input", () => {
    for (const { sk, alpha } of cases.slice(0, 16)) {
      const pk = publicKeyFromSeed(sk);
      const { proof } = proveVRF(sk, alpha);
      for (const i of [0, 31, 32, 47, 48, 79]) {
        const bad = proof.slice();
        bad[i]! ^= 1;
        expect(verifyProof(pk, alpha, bad)).toBeNull();
        expect(verifyVRF(pk, alpha, bad)).toBe(false);
      }
      const other = publicKeyFromSeed(bytes(9, 32));
      expect(verifyProof(other, alpha, proof)).toBeNull();
      expect(verifyProof(pk, Uint8Array.from([...alpha, 1]), proof)).toBeNull();
    }
  });

  it("the program's vectors are cc-vrf's proofs, as committed", () => {
    const vectors = cases.slice(0, 32).map(({ sk, alpha }) => {
      const { proof } = proveVRF(sk, alpha);
      return { pk: hex(publicKeyFromSeed(sk)), alpha: hex(alpha), proof: hex(proof), beta: hex(vrfProofToHash(proof)) };
    });
    const text = `${JSON.stringify({ source: "@collectorcrypt/ecvrf 0.1.1", vectors }, null, 1)}\n`;
    if (process.env.WRITE_CCVRF_VECTORS) writeFileSync(fixtures, text);
    expect(existsSync(fixtures), `${fixtures.pathname} is missing; WRITE_CCVRF_VECTORS=1 writes it`).toBe(true);
    expect(readFileSync(fixtures, "utf8")).toBe(text);
  });
});
