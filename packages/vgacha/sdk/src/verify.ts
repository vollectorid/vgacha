/**
 * Verifying a pull: its input, its randomness (the proof, or a beacon round's
 * signature, or a slot hash), the seed and the collectibles drawn, from what
 * fetchPullResult reads, so nothing off chain has to be trusted.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { getAddressEncoder, type Address } from "@solana/kit";
import { beaconRoundOf } from "./beacon.js";
import { verifyBeacon } from "./beacon-signature.js";
import { planDraws, slotHashBefore, slotHashIn, type DrawPricing, type DrawState } from "./draw.js";
import type { PullRequest } from "./generated/accounts/index.js";
import { VGACHA_PROGRAM_ADDRESS } from "./generated/programs/index.js";
import type { ProgramOptions } from "./pool.js";
import type { PullResult } from "./pulls.js";
import { beaconBeta, fallbackBeta, seededBeta, verifyProof } from "./vrf.js";

/** The program's domain for a pull's VRF input (ALPHA_DOMAIN). */
const ALPHA_DOMAIN = new TextEncoder().encode("vgacha-v3");
const u64le = (n: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, n, true); return b; };

/**
 * A pull's VRF input as the program fixes it at payment, which is the sha256
 * of its domain, the program's address, the pull's queue id, the player, the count
 * asked for, the slot it was paid in, and the newest slot hash the SlotHashes
 * sysvar held then (the paying slot's parent).
 */
export function pullAlpha(args: { programAddress?: Address; id: bigint; player: Address; count: number; slot: bigint; recentSlotHash: Uint8Array }): Uint8Array {
  const enc = getAddressEncoder();
  const parts = [ALPHA_DOMAIN, enc.encode(args.programAddress ?? VGACHA_PROGRAM_ADDRESS), u64le(args.id), enc.encode(args.player), Uint8Array.of(args.count), u64le(args.slot), args.recentSlotHash];
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.length; }
  return sha256(all);
}

/** A check's outcome, saying whether it ran and held, ran and failed, or lacked the data it needs. */
export type CheckResult = "passed" | "failed" | "unchecked";

/** What verifyPull (or verifyPullDraw) found. */
export type PullCheck = {
  /**
   * True only when the randomness is proven and nothing checked failed. A
   * proven draw needs the proof to verify for `pull.alpha` under the key. A
   * draw by the beacon needs the signature to be the network's for its round,
   * and the round to be the one its payment fixed. A fallback draw needs its
   * slot to be at or past the request's fallback slot and its hash to be the
   * SlotHashes sysvar's (checking both needs `request` and `slotHashes`).
   * Without them a fallback draw is not proven here, though the program
   * checked it on chain. `checks` says what ran.
   */
  valid: boolean;
  how: "proof" | "beacon" | "fallback" | "none";
  checks: {
    /** The VRF proof verifies for the pull's input under the key. */
    proof: CheckResult;
    /** Whether the pull's input is this pull's, compared with the request account's or recomputed from its fields and the paying slot's parent hash. */
    alpha: CheckResult;
    /** Whether a proven draw's seed is mixed with the hash of the slot it was paid in (the request's slot, the sysvar's hash). */
    seedSlot: CheckResult;
    /** A beacon draw's signature is the network's, for its round. */
    beacon: CheckResult;
    /** A beacon draw's round is the one fixed when the pull was paid. */
    beaconRound: CheckResult;
    /** A fallback draw's slot is at or past the request's fallback slot. */
    fallbackSlot: CheckResult;
    /** A fallback draw's slot hash is the sysvar's. */
    fallbackHash: CheckResult;
    /** The collectibles listed are the ones the seed draws from the pool's state before the draw. */
    collectibles: CheckResult;
  };
  /** The VRF output (proven pulls) and the 64-byte seed the draw used. */
  beta: Uint8Array | null;
  seed: Uint8Array | null;
  reason: string;
};

/** What verifyPull can check a pull against, besides the VRF key. */
export type VerifyPullOptions = ProgramOptions & {
  /** The pull's request account, read while it is open (fetchMaybePullRequestAnyLayout), for its input, slots and fallback slot. */
  request?: Pick<PullRequest, "id" | "player" | "requestedCount" | "requestedSlot" | "requestedAt" | "fallbackSlot" | "alpha">;
  /** The SlotHashes sysvar's bytes, read while they still hold the pull's slots (about three and a half minutes). */
  slotHashes?: Uint8Array;
};

/**
 * The pool's draw state just before a pull's draw (its root's tree and total
 * weight, or a DrawState), its pages and a reader of their bytes then, to
 * replay the draw from the seed (planDraws). With `pricing`, each draw priced
 * as the program priced it.
 */
export type PullReplay = { pageAddresses: Address[]; pageSlots: number; loadPage: (address: Address) => Promise<Uint8Array>; pricing?: DrawPricing }
  & ({ state: DrawState } | { rootTree: bigint[]; totalWeight: bigint });

const equal = (a: Uint8Array | ArrayLike<number>, b: Uint8Array | ArrayLike<number>) => a.length === b.length && Array.from(a).every((x, i) => x === b[i]);
/** One result of several comparisons: failed if any failed, passed if any ran. */
const combine = (...results: (boolean | null)[]): CheckResult => (results.includes(false) ? "failed" : results.includes(true) ? "passed" : "unchecked");

/** `valid` and `reason` from what ran. */
function concluded(how: PullCheck["how"], checks: PullCheck["checks"], seedSlotRead: boolean): Pick<PullCheck, "valid" | "reason"> {
  const failed = (Object.entries(checks) as [keyof PullCheck["checks"], CheckResult][]).filter(([, r]) => r === "failed").map(([k]) => k);
  const needed: Record<PullCheck["how"], (keyof PullCheck["checks"])[]> = { proof: ["proof"], beacon: ["beacon", "beaconRound"], fallback: ["fallbackSlot", "fallbackHash"], none: [] };
  const proven = how !== "none" && needed[how].every((k) => checks[k] === "passed");
  const valid = proven && !failed.length;
  let reason: string;
  if (how === "none") reason = "not drawn yet (or the history read holds nothing that drew it)";
  else if (failed.length) reason = `failed: ${failed.join(", ")}`;
  else if (how === "proof") {
    reason = `the proof verifies under this key${checks.alpha === "passed" ? ", for this pull's input" : " (its input not tied to this pull: pass request or slotHashes)"}`
      + (seedSlotRead ? "" : "; the seed's slot hash was not in the history read");
  } else if (how === "beacon") {
    reason = `drawn past its timeout by drand's beacon, whose signature verifies for the round fixed when it was paid${checks.alpha === "passed" ? "" : " (its input not tied to this pull: pass request)"}`;
  } else if (valid) reason = "drawn past its timeout by the fallback, from the slot hash the sysvar holds, at or past its fallback slot";
  else reason = "drawn past its timeout by the fallback: not proven here (pass request and slotHashes while they hold its slots); the program checked it on chain";
  return { valid, reason };
}

/**
 * Verify a pull's randomness, and whatever else the data given allows (see
 * PullCheck, where `valid` means only what was proven and `checks` gives each
 * step). A proven pull's proof must verify for its input under
 * `vrfPublicKey` (the pool's key at draw time, from fetchVrfKeyForPull), and
 * its seed is the VRF output mixed with the hash of the slot it was paid in.
 * A draw by the beacon has its input mixed with the signature of the round
 * its payment fixed, which verifies under drand's public key for good. A
 * fallback draw's seed is its input mixed with the slot hash the program
 * read. With `request` and `slotHashes`, the input, the slots and the hashes
 * are checked too, and verifyPullDraw also replays the collectibles.
 */
export function verifyPull(pull: PullResult, vrfPublicKey: Uint8Array, options: VerifyPullOptions = {}): PullCheck {
  const { request, slotHashes, programAddress = VGACHA_PROGRAM_ADDRESS } = options;
  const checks: PullCheck["checks"] = { proof: "unchecked", alpha: "unchecked", seedSlot: "unchecked", beacon: "unchecked", beaconRound: "unchecked", fallbackSlot: "unchecked", fallbackHash: "unchecked", collectibles: "unchecked" };
  // The input: the open account's, and recomputed where the paying slot's parent hash is still in the sysvar.
  const paidAt = request?.requestedSlot ?? pull.seedSlot?.slot ?? null;
  const parent = slotHashes && paidAt != null ? slotHashBefore(slotHashes, paidAt) : null;
  checks.alpha = combine(
    request ? equal(request.alpha, pull.alpha) && request.id === pull.id && request.player === pull.player : null,
    parent && paidAt != null
      ? equal(pullAlpha({ programAddress, id: pull.id, player: pull.player, count: request?.requestedCount ?? pull.requested, slot: paidAt, recentSlotHash: parent.hash }), pull.alpha)
      : null,
  );
  let how: PullCheck["how"] = "none";
  let beta: Uint8Array | null = null;
  let seed: Uint8Array | null = null;
  if (pull.beacon) {
    how = "beacon";
    const { round, signature, requestedAt } = pull.beacon;
    checks.beacon = combine(verifyBeacon(round, signature));
    checks.beaconRound = combine(round === beaconRoundOf(pull.beacon, pull.beacon), request ? requestedAt === request.requestedAt : null);
    seed = beaconBeta(pull.alpha, round, signature);
  } else if (pull.fallback) {
    how = "fallback";
    checks.fallbackSlot = combine(request ? pull.fallback.slot >= request.fallbackSlot : null);
    const inSysvar = slotHashes ? slotHashIn(slotHashes, pull.fallback.slot) : null;
    checks.fallbackHash = combine(inSysvar ? equal(inSysvar, pull.fallback.hash) : null);
    seed = fallbackBeta(pull.alpha, pull.fallback.slot, pull.fallback.hash);
  } else if (pull.proof) {
    how = "proof";
    beta = verifyProof(vrfPublicKey, pull.alpha, pull.proof);
    checks.proof = beta ? "passed" : "failed";
    if (pull.seedSlot) {
      const inSysvar = slotHashes ? slotHashIn(slotHashes, pull.seedSlot.slot) : null;
      checks.seedSlot = combine(request ? pull.seedSlot.slot === request.requestedSlot : null, inSysvar ? equal(inSysvar, pull.seedSlot.hash) : null);
      if (beta) seed = seededBeta(beta, pull.seedSlot.slot, pull.seedSlot.hash);
    }
  }
  return { ...concluded(how, checks, !!pull.seedSlot), how, checks, beta, seed };
}

/**
 * verifyPull, plus the draw replayed from the seed on the pool's state just
 * before it (`replay`). `checks.collectibles` says whether the collectibles
 * listed are the ones the seed draws, and a mismatch makes the check
 * invalid. It is for whoever kept that state (a keeper, an indexer), since
 * the state after the draw is no use.
 */
export async function verifyPullDraw(pull: PullResult, vrfPublicKey: Uint8Array, options: VerifyPullOptions & { replay: PullReplay }): Promise<PullCheck> {
  const check = verifyPull(pull, vrfPublicKey, options);
  const { replay } = options;
  if (!check.seed) return check;
  let collectibles: CheckResult;
  try {
    const plan = await planDraws({
      ...("state" in replay ? { state: replay.state } : { rootTree: replay.rootTree, totalWeight: replay.totalWeight }),
      seed: check.seed, count: replay.pricing ? pull.requested : pull.count, pageAddresses: replay.pageAddresses, pageSlots: replay.pageSlots, loadPage: replay.loadPage,
      ...(replay.pricing ? { pricing: replay.pricing } : {}),
    });
    collectibles = combine(plan.draws.length === pull.count && plan.draws.every((d, i) => d.asset === pull.collectibles[i]));
  } catch {
    collectibles = "failed"; // the state given cannot draw this pull
  }
  const checks = { ...check.checks, collectibles };
  return { ...check, checks, ...concluded(check.how, checks, !!pull.seedSlot) };
}
