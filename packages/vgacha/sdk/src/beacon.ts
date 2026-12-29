/**
 * drand's `evmnet` beacon, which draws a pull whose VRF proof did not come in
 * time. The network signs the number of a round every three seconds. A round
 * has one signature, unknown to anyone before it is out and served for good
 * after, so a pull whose round is fixed when it is paid has one possible draw,
 * whoever sends it and whenever. Here are the network and the round a pull is
 * drawn from. Reading and checking a round's signature is in
 * beacon-signature.ts, apart so that what only needs the round does not load
 * the curve.
 */
import { BEACON_GRACE_SECS, RESTART_SETTLE_SLOTS } from "./constants.js";
import type { PullRequest } from "./generated/accounts/index.js";

/** The network the program verifies, as its `/info` describes it. */
export const BEACON = Object.freeze({
  chainHash: "04f1e9062b8a81f848fded9c12306733282b2727ecced50032187751166ec8c3",
  publicKey: "07e1d1d335df83fa98462005690372c643340060d205306a9aa8106b6bd0b3820557ec32c2ad488e4d4f6008f89a346f18492092ccc0d594610de2732c8b808f"
    + "0095685ae3a85ba243747b1b2f426049010f6b73a0cf1d389351d5aaaa1047f6297d3a4f9749b33eb2d904c9d9ebf17224150ddd7abd7567a9bec6c74480ee0b",
  /** When its first round was due (Unix seconds). */
  genesis: 1_727_521_075n,
  /** Seconds between rounds. */
  period: 3n,
  /** Public endpoints of its HTTP API, by two operators. */
  endpoints: Object.freeze(["https://api.drand.sh", "https://api2.drand.sh", "https://api3.drand.sh", "https://drand.cloudflare.com"]) as readonly string[],
});

/** When a round is due (Unix seconds). */
export const beaconRoundTime = (round: bigint): bigint => BEACON.genesis + (round - 1n) * BEACON.period;

/** The round that draws a pull not proven in time (the program's beacon_round): the first one due once its timeout is over. */
export function beaconRoundOf(request: Pick<PullRequest, "requestedAt">, config: { fulfillTimeoutSecs: bigint }): bigint {
  const since = request.requestedAt + config.fulfillTimeoutSecs - BEACON.genesis;
  return since > 0n ? (since + BEACON.period - 1n) / BEACON.period + 1n : 1n;
}

/**
 * Whether the beacon draws a pull, given the slot the cluster last restarted at
 * (the LastRestartSlot sysvar, 0 for never). One paid within
 * RESTART_SETTLE_SLOTS after a restart, or before it, is drawn by the fallback,
 * since the chain's clock lags after a halt and the pull's round could be out
 * before the pull is paid.
 */
export const beaconDraws = (request: Pick<PullRequest, "requestedSlot">, lastRestartSlot: bigint): boolean =>
  lastRestartSlot === 0n || request.requestedSlot >= lastRestartSlot + RESTART_SETTLE_SLOTS;

/** Whether a pull may still be drawn by its proof at the chain's clock (the program's can_be_proven): until its beacon round is due, and before its fallback slot. Past it, the beacon draws it. */
export const canBeProven = (
  request: Pick<PullRequest, "requestedAt" | "fallbackSlot">, config: { fulfillTimeoutSecs: bigint }, clock: { slot: bigint; unixTimestamp: bigint },
): boolean => clock.slot < request.fallbackSlot && clock.unixTimestamp < beaconRoundTime(beaconRoundOf(request, config));

/**
 * When the fallback may draw a pull past its fallback slot (Unix seconds):
 * BEACON_GRACE_SECS after its timeout, or after the end of a freeze that
 * outlasted it, and at once where the beacon does not draw it.
 */
export function fallbackOpensAt(
  request: Pick<PullRequest, "requestedAt" | "requestedSlot">, config: { fulfillTimeoutSecs: bigint; frozenUntil: bigint }, lastRestartSlot: bigint,
): bigint {
  if (!beaconDraws(request, lastRestartSlot)) return request.requestedAt;
  let opens = request.requestedAt + config.fulfillTimeoutSecs;
  if (opens < config.frozenUntil) opens = config.frozenUntil;
  return opens + BEACON_GRACE_SECS;
}
