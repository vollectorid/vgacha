/**
 * The program's events, read from a transaction's logs. Only lines logged
 * while the program itself is executing count (tracked through the invoke
 * stack), so another program cannot forge an event.
 */
import type { Address } from "@solana/kit";
import { getBase64Encoder } from "@solana/kit";
import { VGACHA_PROGRAM_ADDRESS, VGachaEvent, identifyVGachaEvent } from "./generated/programs/index.js";
import * as ev from "./generated/events/index.js";

const PROGRAM_DATA = "Program data: ";

/** Event decoders by name. */
const DECODERS = {
  AdminChanged: ev.getAdminChangedEventDecoder, AdminProposed: ev.getAdminProposedEventDecoder, CollectibleDrawn: ev.getCollectibleDrawnEventDecoder,
  CollectibleSettled: ev.getCollectibleSettledEventDecoder, Claimed: ev.getClaimedEventDecoder, CollectionAllowed: ev.getCollectionAllowedEventDecoder,
  CollectionDisallowed: ev.getCollectionDisallowedEventDecoder, Deposited: ev.getDepositedEventDecoder, Evicted: ev.getEvictedEventDecoder, Rested: ev.getRestedEventDecoder,
  GuardianChanged: ev.getGuardianChangedEventDecoder, PoolPaused: ev.getPoolPausedEventDecoder, PageAdded: ev.getPageAddedEventDecoder,
  PullCharged: ev.getPullChargedEventDecoder, PullDrawn: ev.getPullDrawnEventDecoder,
  PullDrawnBeacon: ev.getPullDrawnBeaconEventDecoder, PullDrawnFallback: ev.getPullDrawnFallbackEventDecoder, PullRefunded: ev.getPullRefundedEventDecoder,
  PullRequested: ev.getPullRequestedEventDecoder, PullSeeded: ev.getPullSeededEventDecoder, ReleaseRecorded: ev.getReleaseRecordedEventDecoder,
  Relisted: ev.getRelistedEventDecoder, Reloaded: ev.getReloadedEventDecoder, Stranded: ev.getStrandedEventDecoder, ValueSet: ev.getValueSetEventDecoder,
  VrfKeyChanged: ev.getVrfKeyChangedEventDecoder, WithdrawRequested: ev.getWithdrawRequestedEventDecoder, Withdrawn: ev.getWithdrawnEventDecoder,
  AccountGrown: ev.getAccountGrownEventDecoder, EarningsOwed: ev.getEarningsOwedEventDecoder, FeesSwept: ev.getFeesSweptEventDecoder,
  KeeperRefilled: ev.getKeeperRefilledEventDecoder, KeeperRefilledFromRent: ev.getKeeperRefilledFromRentEventDecoder, KeeperSet: ev.getKeeperSetEventDecoder,
  OwedClaimed: ev.getOwedClaimedEventDecoder, ParkedReturned: ev.getParkedReturnedEventDecoder,
  PoolFrozen: ev.getPoolFrozenEventDecoder, FreezeLifted: ev.getFreezeLiftedEventDecoder,
  RepriceWindowOpened: ev.getRepriceWindowOpenedEventDecoder, RepriceWindowEnded: ev.getRepriceWindowEndedEventDecoder,
  RentReclaimed: ev.getRentReclaimedEventDecoder,
} as const;

type Decoded = { [K in keyof typeof DECODERS]: { name: K; data: ReturnType<ReturnType<(typeof DECODERS)[K]>["decode"]> } };
/** A decoded event, with its name and its typed fields. */
export type PoolEvent = Decoded[keyof Decoded];

/**
 * Decode one event's bytes (discriminator first), or null if they are not
 * one of the program's events. Events emitted before a field was appended
 * read the missing fields as zero, so old history still decodes.
 */
export function decodeEvent(bytes: Uint8Array): PoolEvent | null {
  let kind: number;
  try { kind = identifyVGachaEvent(bytes); } catch { return null; }
  const name = VGachaEvent[kind as VGachaEvent] as keyof typeof DECODERS;
  const decoder = DECODERS[name];
  if (!decoder) return null;
  try {
    return { name, data: decoder().decode(bytes) } as PoolEvent;
  } catch (e) {
    const padded = new Uint8Array(bytes.length + EVENT_PAD);
    padded.set(bytes);
    try { return { name, data: decoder().decode(padded) } as PoolEvent; } catch { throw e; }
  }
}
// Larger than any event's fixed-size part (the largest is a few hundred bytes).
const EVENT_PAD = 4096;

/** The program's events in a transaction's log messages, in order. */
export function eventsFromLogs(logs: readonly string[] | null | undefined, programAddress: Address = VGACHA_PROGRAM_ADDRESS): PoolEvent[] {
  const b64 = getBase64Encoder();
  const stack: string[] = [];
  const out: PoolEvent[] = [];
  for (const line of logs ?? []) {
    const invoke = /^Program (\w+) invoke \[\d+\]$/.exec(line);
    if (invoke) { stack.push(invoke[1]!); continue; }
    if (/^Program \w+ (success|failed)/.test(line)) { stack.pop(); continue; }
    if (stack.at(-1) === programAddress && line.startsWith(PROGRAM_DATA)) {
      try {
        const e = decodeEvent(new Uint8Array(b64.encode(line.slice(PROGRAM_DATA.length))));
        if (e) out.push(e);
      } catch { /* not base64, so not an event */ }
    }
  }
  return out;
}
