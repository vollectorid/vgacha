/**
 * A round's signature from drand's `evmnet` network: its check, by the
 * program's own equation, and a reader of the network's public endpoints.
 */
import { bn254 } from "@noble/curves/bn254.js";
import { expand_message_xmd } from "@noble/curves/abstract/hash-to-curve.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { BEACON } from "./beacon.js";
import { VGachaError } from "./errors.js";

const unhex = (s: string) => Uint8Array.from(s.match(/../g)!, (b) => Number.parseInt(b, 16));

const DOMAIN = "BLS_SIG_BN254G1_XMD:KECCAK-256_SVDW_RO_NUL_";
const toInt = (b: Uint8Array) => b.reduce((n, x) => (n << 8n) | BigInt(x), 0n);

/** RFC 9380's map_to_curve_svdw (section 6.6.1) for y^2 = x^3 + 3 with Z = 1. */
function mapToCurve(u: bigint) {
  const { Fp } = bn254.fields;
  const g = (x: bigint) => Fp.create(x * x * x + 3n);
  const evenRoot = (n: bigint) => { const r = Fp.sqrt(n); return r & 1n ? Fp.neg(r) : r; };
  const t1 = Fp.create(u * u * g(1n));
  const [more, less] = [Fp.create(1n + t1), Fp.create(1n - t1)];
  const both = Fp.mul(more, less);
  const t3 = both ? Fp.inv(both) : 0n;
  const t4 = Fp.create(Fp.create(u * less) * Fp.create(t3 * evenRoot(Fp.create(-3n * g(1n)))));
  const half = Fp.inv(2n);
  const candidates = [Fp.create(-half - t4), Fp.create(-half + t4), Fp.create(1n - Fp.create(4n * g(1n) * Fp.inv(3n)) * Fp.sqr(Fp.create(more * more * t3)))];
  for (const x of candidates) {
    const y = squareRoot(g(x));
    if (y != null) return bn254.G1.Point.fromAffine({ x, y: (y & 1n) === (u & 1n) ? y : Fp.neg(y) });
  }
  throw new Error("map_to_curve: no candidate is on the curve");
}
/** A square root modulo the field's prime, or null when there is none. */
function squareRoot(n: bigint): bigint | null {
  try { return bn254.fields.Fp.sqrt(n); } catch { return null; }
}

/** The curve point a round's signature signs. */
function roundPoint(round: bigint) {
  const message = new Uint8Array(8);
  new DataView(message.buffer).setBigUint64(0, round);
  const uniform = expand_message_xmd(keccak_256(message), new TextEncoder().encode(DOMAIN), 96, keccak_256);
  const element = (at: number) => bn254.fields.Fp.create(toInt(uniform.subarray(at, at + 48)));
  return mapToCurve(element(0)).add(mapToCurve(element(48)));
}

/** Whether `signature` (64 bytes) is the network's signature of `round`, by the program's own check: e(S, G2) = e(H(round), key). */
export function verifyBeacon(round: bigint, signature: Uint8Array): boolean {
  if (signature.length !== 64) return false;
  try {
    const { G1, G2 } = bn254;
    const [x1, x0, y1, y0] = [0, 32, 64, 96].map((at) => toInt(unhex(BEACON.publicKey).subarray(at, at + 32))) as [bigint, bigint, bigint, bigint];
    const key = G2.Point.fromAffine({ x: { c0: x0, c1: x1 }, y: { c0: y0, c1: y1 } });
    // A coordinate at or above the prime is refused, as the program does.
    const point = G1.Point.fromAffine({ x: toInt(signature.subarray(0, 32)), y: toInt(signature.subarray(32)) });
    point.assertValidity();
    const { Fp12 } = bn254.fields;
    return Fp12.eql(bn254.pairing(point, G2.Point.BASE), bn254.pairing(roundPoint(round), key));
  } catch {
    return false;
  }
}

/** What drand's API answers for a round still to come. */
const TOO_EARLY = 425;

/** Options of fetchBeaconSignature. */
export type BeaconOptions = {
  /** Endpoints of drand's HTTP API to read (default BEACON.endpoints), all at once. */
  endpoints?: readonly string[];
  /** Give up on an endpoint after this long (default 10 seconds). */
  timeoutMs?: number;
  /** Stands in for the platform's `fetch`. */
  fetch?: typeof fetch;
};

/**
 * A round's signature from the network's public endpoints. Every endpoint is
 * asked at once and the first valid answer wins, so one that is down, late or
 * wrong changes nothing. Null when none gave it and one answers that the round
 * is not out yet (never judged by this device's clock, which can be wrong).
 * Throws BEACON_UNAVAILABLE when no endpoint answered with either.
 */
export async function fetchBeaconSignature(round: bigint, options: BeaconOptions = {}): Promise<Uint8Array | null> {
  const { endpoints = BEACON.endpoints, timeoutMs = 10_000, fetch: get = fetch } = options;
  // One signal for all: an answer that wins, or the time up, ends the others.
  const done = new AbortController();
  const timer = setTimeout(() => done.abort(new Error(`no answer in ${timeoutMs} ms`)), timeoutMs);
  let early = false;
  const ask = async (endpoint: string): Promise<Uint8Array> => {
    const response = await get(`${endpoint}/${BEACON.chainHash}/public/${round}`, { signal: done.signal });
    if (response.status === TOO_EARLY) early = true;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const text = String(((await response.json()) as { signature?: unknown }).signature);
    const signature = /^[0-9a-f]{128}$/.test(text) ? unhex(text) : null;
    if (!signature || !verifyBeacon(round, signature)) throw new Error("not the round's signature");
    return signature;
  };
  try {
    return await Promise.any(endpoints.map((endpoint) => ask(endpoint).catch((e) => { throw new Error(`${endpoint}: ${(e as Error).message}`); })));
  } catch (e) {
    if (early) return null;
    const why = e instanceof AggregateError ? e.errors.map((x: Error) => x.message).join("; ") : String(e);
    throw new VGachaError("BEACON_UNAVAILABLE", `no endpoint gave the signature of the beacon's round ${round} (${why})`, { cause: e, context: { round } });
  } finally {
    clearTimeout(timer);
    done.abort();
  }
}
