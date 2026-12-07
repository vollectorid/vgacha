/**
 * The ECVRF prover (RFC 9381, ECVRF-EDWARDS25519-SHA512-TAI, suite 0x03), the
 * proving side of the verifier the program runs on chain, for whoever holds
 * the pool's VRF key (its fulfillment bot) and for test pools.
 *
 * Published apart, as `@vollectorid/vgacha-sdk/prover`, so applications never
 * ship it. Players and depositors only verify (verifyProof, verifyPull in the
 * main entry), and a VRF secret has no place in a page. It is deterministic,
 * so one secret and one input give exactly one proof, the only one that
 * verifies. It is checked against RFC 9381's vectors and an independent Rust
 * implementation's output, byte for byte.
 *
 * The secret is the 32-byte Ed25519 seed. A cloud KMS cannot run this (it
 * needs the secret scalar itself), so the key lives in an isolated worker or
 * enclave whose only job is proving.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha512 } from "@noble/hashes/sha2.js";
import { tryAndIncrement } from "./vrf.js";

const SUITE = 0x03;
const Point = ed25519.Point;
const L = Point.Fn.ORDER;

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
function intToLe(x: bigint, n: number): Uint8Array {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) { b[i] = Number(x & 0xffn); x >>= 8n; }
  return b;
}
const mod = (a: bigint) => ((a % L) + L) % L;

/** Key material from the 32-byte seed (RFC 8032 key expansion): the secret scalar, the nonce prefix and the public key. */
function expand(secret: Uint8Array) {
  if (!(secret instanceof Uint8Array) || secret.length !== 32) throw new Error("the VRF secret must be 32 bytes");
  const { scalar, prefix, pointBytes } = ed25519.utils.getExtendedPublicKey(secret);
  return { x: scalar, prefix, pk: pointBytes };
}

/** The 32-byte VRF public key of a secret, which is the key the pool is set with (initialize, set_vrf_key), as Config.vrfPublicKey holds it. */
export const vrfPublicKey = (secret: Uint8Array): Uint8Array => expand(secret).pk;

/**
 * Prove `alpha` (a pull's VRF input, or vrfKeyAlpha for a new key) with the
 * 32-byte secret, giving the 80-byte proof the program verifies and the
 * 64-byte VRF output (beta) it yields.
 */
export function prove(secret: Uint8Array, alpha: Uint8Array): { proof: Uint8Array; beta: Uint8Array } {
  const { x, prefix, pk } = expand(secret);
  // RFC 9381 5.4.1.1: try-and-increment, salted with the public key.
  const H = tryAndIncrement((ctr) => sha512(concat(Uint8Array.of(SUITE, 0x01), pk, alpha, Uint8Array.of(ctr, 0x00))).subarray(0, 32));
  const hBytes = H.toBytes();
  const gamma = H.multiply(x);
  // RFC 9381 5.4.2.2: the nonce from the key's prefix and H, as in RFC 8032.
  const k = mod(leToInt(sha512(concat(prefix, hBytes))));
  const U = Point.BASE.multiply(k), V = H.multiply(k);
  const gBytes = gamma.toBytes();
  const c = leToInt(sha512(concat(Uint8Array.of(SUITE, 0x02), pk, hBytes, gBytes, U.toBytes(), V.toBytes(), Uint8Array.of(0x00))).subarray(0, 16));
  const s = mod(k + c * x);
  const proof = concat(gBytes, intToLe(c, 16), intToLe(s, 32));
  // beta = Hash(suite || 0x03 || cofactor * Gamma || 0x00)
  const beta = sha512(concat(Uint8Array.of(SUITE, 0x03), gamma.multiplyUnsafe(8n).toBytes(), Uint8Array.of(0x00)));
  return { proof, beta };
}
