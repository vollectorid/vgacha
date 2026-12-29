/**
 * Draw verification, with the ECVRF verifier the program runs on chain (RFC
 * 9381, ECVRF-EDWARDS25519-SHA512-TAI, suite 0x03) and the seed derivations
 * that turn a proof (or, past the timeout, a beacon round's signature or a
 * slot hash) into the draw seed.
 * These are pure functions with no network access.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256, sha512 } from "@noble/hashes/sha2.js";

const SUITE = 0x03;
const Point = ed25519.Point;
const L = Point.Fn.ORDER;
type Pt = InstanceType<typeof Point>;

const enc = (s: string) => new TextEncoder().encode(s);
const SEED_DOMAIN = enc("vgacha-seed-v1");
const BEACON_DOMAIN = enc("vgacha-beacon-v1");
const FALLBACK_DOMAIN = enc("vgacha-fallback-v1");

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
function leToInt(b: Uint8Array): bigint {
  let x = 0n;
  for (let i = b.length - 1; i >= 0; i--) x = (x << 8n) | BigInt(b[i]!);
  return x;
}
function u64le(n: bigint): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n, true);
  return b;
}

/**
 * RFC 9381's string_to_point (section 5.5, RFC 8032 5.1.3), which gives the
 * point a 32-byte string encodes, or null unless it is the canonical encoding of a
 * point on the curve (y under p; no sign bit on x = 0), as the program's
 * verifier decodes it. noble's strict decoding (zip215 off) refuses every
 * other string.
 */
export function stringToPoint(bytes: Uint8Array): Pt | null {
  try { return Point.fromBytes(Uint8Array.from(bytes), false); } catch { return null; }
}

/**
 * One try of RFC 9381 5.4.1.1's loop, giving cofactor x string_to_point(candidate),
 * or null when the candidate is no point or its cofactor multiple is the
 * identity (a small-order candidate), so the next counter is tried (step 5).
 */
export function hashCandidateToPoint(candidate: Uint8Array): Pt | null {
  const p = stringToPoint(candidate);
  if (!p) return null;
  const h = p.multiplyUnsafe(8n); // cofactor clearing
  return h.is0() ? null : h;
}

/** RFC 9381 5.4.1.1's loop over the counter (0 to 255), returning the first candidate hashCandidateToPoint takes. */
export function tryAndIncrement(candidate: (ctr: number) => Uint8Array): Pt {
  for (let ctr = 0; ctr <= 255; ctr++) {
    const h = hashCandidateToPoint(candidate(ctr));
    if (h) return h;
  }
  throw new Error("encode_to_curve: no valid point");
}

/** RFC 9381 5.4.1.1: try-and-increment, salted with the public key. */
function encodeToCurve(pk: Uint8Array, alpha: Uint8Array): Pt {
  return tryAndIncrement((ctr) => sha512(concat(Uint8Array.of(SUITE, 0x01), pk, alpha, Uint8Array.of(ctr, 0x00))).subarray(0, 32));
}

/** beta = Hash(suite || 0x03 || cofactor * Gamma || 0x00). */
function proofToHash(gamma: Pt): Uint8Array {
  return sha512(concat(Uint8Array.of(SUITE, 0x03), gamma.multiplyUnsafe(8n).toBytes(), Uint8Array.of(0x00)));
}

/**
 * Verify an 80-byte proof of `alpha` under a 32-byte VRF public key. Returns
 * the 64-byte VRF output (beta), or null if it does not verify. Same steps
 * and result as the program's verifier.
 */
export function verifyProof(publicKey: Uint8Array, alpha: Uint8Array, proof: Uint8Array): Uint8Array | null {
  if (publicKey.length !== 32 || proof.length !== 80) return null;
  try {
    // Both decoded strictly (stringToPoint), as the program decodes them.
    const Y = stringToPoint(publicKey);
    if (!Y || Y.multiplyUnsafe(8n).is0()) return null; // a small-order key proves nothing
    const gamma = stringToPoint(proof.subarray(0, 32));
    if (!gamma) return null;
    const c = leToInt(proof.subarray(32, 48));
    const s = leToInt(proof.subarray(48, 80));
    if (s >= L) return null;
    const H = encodeToCurve(publicKey, alpha);
    const U = Point.BASE.multiplyUnsafe(s).subtract(Y.multiplyUnsafe(c));
    const V = H.multiplyUnsafe(s).subtract(gamma.multiplyUnsafe(c));
    const c2 = leToInt(sha512(concat(Uint8Array.of(SUITE, 0x02), publicKey, H.toBytes(), gamma.toBytes(), U.toBytes(), V.toBytes(), Uint8Array.of(0x00))).subarray(0, 16));
    return c2 === c ? proofToHash(gamma) : null;
  } catch {
    return null;
  }
}

/** 64 bytes of draw seed: `random`, numbered `number`, mixed with `input` under `domain` (the program's draw_seed). */
function drawSeed(domain: Uint8Array, input: Uint8Array, number: bigint, random: Uint8Array): Uint8Array {
  const half = (k: number) => sha256(concat(domain, input, u64le(number), random, Uint8Array.of(k)));
  return concat(half(0), half(1));
}

/**
 * Draw seed of a proven pull (the program's seeded_beta). It is the VRF output
 * mixed with the hash of the slot the pull was paid in, which nobody (including
 * the VRF key holder) knew when the pull was signed.
 */
export function seededBeta(beta: Uint8Array, slot: bigint, slotHash: Uint8Array): Uint8Array {
  return drawSeed(SEED_DOMAIN, beta, slot, slotHash);
}

/** Draw seed of a pull the beacon draws (the program's beacon_beta), which is the VRF input mixed with its round's signature. */
export function beaconBeta(alpha: Uint8Array, round: bigint, signature: Uint8Array): Uint8Array {
  return drawSeed(BEACON_DOMAIN, alpha, round, signature);
}

/** Draw seed of a pull the fallback draws (the program's fallback_beta), which is the VRF input mixed with a slot hash. */
export function fallbackBeta(alpha: Uint8Array, slot: bigint, slotHash: Uint8Array): Uint8Array {
  return drawSeed(FALLBACK_DOMAIN, alpha, slot, slotHash);
}
