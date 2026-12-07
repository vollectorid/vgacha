// The SDK's ECVRF verifier, held to the program's. RFC 9381's vectors, tampered proofs, strict point decoding, and the seeds derived from a draw.
import { describe, expect, it } from "vitest";
import { fallbackBeta, hashCandidateToPoint, seededBeta, stringToPoint, tryAndIncrement, verifyProof } from "../src/index.js";
import { fixture, hex, unhex } from "./helpers.js";

const { rfc, seeds } = fixture("vrf.json");

describe("verifying a VRF proof", () => {
  it("verifies the RFC 9381 vectors byte for byte", () => {
    for (const v of rfc) expect(hex(verifyProof(unhex(v.publicKey), unhex(v.alpha), unhex(v.proof))!)).toBe(v.beta);
  });

  it("refuses any tampered proof, another input or another key", () => {
    const v = rfc[1];
    for (let byte = 0; byte < 80; byte++) for (let bit = 0; bit < 8; bit += 3) {
      const bad = unhex(v.proof);
      bad[byte]! ^= 1 << bit;
      expect(verifyProof(unhex(v.publicKey), unhex(v.alpha), bad), `byte ${byte} bit ${bit}`).toBeNull();
    }
    expect(verifyProof(unhex(v.publicKey), unhex("73"), unhex(v.proof))).toBeNull();
    expect(verifyProof(unhex(rfc[0].publicKey), unhex(v.alpha), unhex(v.proof))).toBeNull();
    expect(verifyProof(new Uint8Array(32).fill(0), unhex(v.alpha), unhex(v.proof))).toBeNull(); // not a usable key
    expect(verifyProof(unhex(v.publicKey), unhex(v.alpha), unhex(v.proof).subarray(0, 79))).toBeNull();
  });

  // Strict decoding, as the program's verifier (tests/ecvrf.rs). RFC 9381's
  // string_to_point refuses every non-canonical encoding (y at or above p, a
  // sign bit on x = 0), for the key, Gamma and each hash-to-curve candidate.
  it("decodes points strictly, as RFC 9381 and the program do (no non-canonical encoding)", () => {
    const v = rfc[0];
    const nonCanonical: Uint8Array[] = [];
    for (let y = 0; y < 19; y++) {
      const b = new Uint8Array(32).fill(0xff); b[0] = 0xed + y; b[31] = 0x7f;
      nonCanonical.push(Uint8Array.from(b)); b[31]! |= 0x80; nonCanonical.push(Uint8Array.from(b));
    }
    const idSigned = new Uint8Array(32); idSigned[0] = 1; idSigned[31] = 0x80;
    const twoSigned = new Uint8Array(32).fill(0xff); twoSigned[0] = 0xec;
    nonCanonical.push(idSigned, twoSigned);
    for (const b of nonCanonical) {
      expect(stringToPoint(b)).toBeNull();
      expect(hashCandidateToPoint(b)).toBeNull();
      const bad = unhex(v.proof); bad.set(b, 0);
      expect(verifyProof(unhex(v.publicKey), unhex(v.alpha), bad)).toBeNull();
      expect(verifyProof(b, unhex(v.alpha), unhex(v.proof))).toBeNull();
    }
    const flipped = unhex(v.publicKey); flipped[31]! ^= 0x80;
    expect(stringToPoint(unhex(v.publicKey))).not.toBeNull();
    expect(stringToPoint(flipped)).not.toBeNull();
  });

  it("skips a small-order hash-to-curve candidate and tries the next counter (RFC 9381 5.4.1.1)", () => {
    // The eight small-order points: skipped by hash-to-curve, refused as keys.
    const small = ["0100000000000000000000000000000000000000000000000000000000000000",
      "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
      "0000000000000000000000000000000000000000000000000000000000000000",
      "0000000000000000000000000000000000000000000000000000000000000080",
      "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
      "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
      "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
      "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa"].map(unhex);
    for (const p of small) {
      expect(stringToPoint(p)).not.toBeNull();
      expect(hashCandidateToPoint(p)).toBeNull();
      expect(verifyProof(p, unhex(rfc[0].alpha), unhex(rfc[0].proof))).toBeNull();
    }
    const pk = unhex(rfc[0].publicKey);
    const notAPoint = new Uint8Array(32); notAPoint[0] = 2;
    const nonCanonical = new Uint8Array(32).fill(0xff); nonCanonical[0] = 0xee; nonCanonical[31] = 0x7f;
    const tried: number[] = [];
    const got = tryAndIncrement((ctr) => { tried.push(ctr); return ctr < 8 ? small[ctr]! : ctr === 8 ? nonCanonical : ctr === 9 ? notAPoint : pk; });
    expect(hex(got.toBytes())).toBe(hex(hashCandidateToPoint(pk)!.toBytes()));
    expect(tried).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(() => tryAndIncrement((ctr) => small[ctr % 8]!)).toThrow();
  });

  it("refuses an s that is not reduced (s >= L)", () => {
    const v = rfc[0]; const p = unhex(v.proof); p.fill(0xff, 48, 80);
    expect(verifyProof(unhex(v.publicKey), unhex(v.alpha), p)).toBeNull();
  });
});

describe("the seeds of a draw", () => {
  it("derives the program's seeds from a proof and from a fallback slot hash", () => {
    for (const s of seeds) {
      const beta = verifyProof(unhex(s.publicKey), unhex(s.alpha), unhex(s.proof))!;
      expect(hex(beta)).toBe(s.beta);
      expect(hex(seededBeta(beta, BigInt(s.slot), unhex(s.slotHash)))).toBe(s.seeded);
      expect(hex(fallbackBeta(unhex(s.alpha), BigInt(s.slot), unhex(s.slotHash)))).toBe(s.fallback);
    }
  });
});
