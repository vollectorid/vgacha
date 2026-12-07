/**
 * Account queries (positions, open pulls), each one filtered scan of the
 * program's accounts (fetchProgramAccounts, which uses the reader set with
 * useProgramAccountsReader, or else getProgramAccounts), and a live stream of
 * the program's events.
 */
import { getAddressEncoder, type Address, type GetProgramAccountsApi, type LogsNotificationsApi, type Rpc, type RpcSubscriptions, type Signature } from "@solana/kit";
import type { Position, PullRequest } from "./generated/accounts/index.js";
import { VGACHA_PROGRAM_ADDRESS } from "./generated/programs/index.js";
import { ACCOUNT_OFFSETS, fetchPoolAccounts, type AccountFilter } from "./accounts.js";
import { RequestStatus, type PositionStatus } from "./constants.js";
import { eventsFromLogs, type PoolEvent } from "./events.js";
import type { ProgramOptions } from "./pool.js";

const addressBytes = (a: Address) => getAddressEncoder().encode(a) as Uint8Array;

/**
 * Positions in the pool, optionally filtered by `owner` (collectibles it
 * deposited, and those it won that are held for it) and/or `status`. Without
 * an owner this scans every matching position, a large read on a large pool.
 */
export async function fetchPositions(
  rpc: Rpc<GetProgramAccountsApi>, { owner, status, programAddress = VGACHA_PROGRAM_ADDRESS }: { owner?: Address; status?: PositionStatus } & ProgramOptions = {},
): Promise<{ address: Address; data: Position }[]> {
  const filters: AccountFilter[] = [];
  if (owner) filters.push({ offset: ACCOUNT_OFFSETS.positionDepositor, bytes: addressBytes(owner) });
  if (status !== undefined) filters.push({ offset: ACCOUNT_OFFSETS.positionStatus, bytes: Uint8Array.of(status) });
  return (await fetchPoolAccounts(rpc, "Position", filters, { programAddress })).accounts;
}

/** A wallet's positions in the pool (fetchPositions with an owner). */
export const fetchPositionsByOwner = (rpc: Rpc<GetProgramAccountsApi>, owner: Address, options: { status?: PositionStatus } & ProgramOptions = {}) =>
  fetchPositions(rpc, { ...options, owner });

/**
 * Open pulls (awaiting their draw, or drawn with collectibles not yet
 * settled), all or one player's (`player`), all or of one `status` (a
 * filter of the scan). A pull's account closes once settled, so read a
 * closed one with fetchPullResult.
 */
export async function fetchOpenPulls(
  rpc: Rpc<GetProgramAccountsApi>, { player, status, programAddress = VGACHA_PROGRAM_ADDRESS }: { player?: Address; status?: RequestStatus } & ProgramOptions = {},
): Promise<{ address: Address; data: PullRequest }[]> {
  const filters: AccountFilter[] = player ? [{ offset: ACCOUNT_OFFSETS.requestPlayer, bytes: addressBytes(player) }] : [];
  if (status !== undefined) filters.push({ offset: ACCOUNT_OFFSETS.requestStatus, bytes: Uint8Array.of(status) });
  return (await fetchPoolAccounts(rpc, "PullRequest", filters, { programAddress })).accounts;
}

/**
 * Collectibles drawn by a pull and not settled yet, from one read of the open
 * pulls. Their positions keep their Live or Leaving status until settled, but
 * their slots are cleared at the draw, so the program refuses to claim,
 * withdraw, rest, evict or strand them (PositionDrawn). Settlement makes
 * them the player's within seconds.
 */
export async function fetchUnsettledAssets(rpc: Rpc<GetProgramAccountsApi>, { programAddress = VGACHA_PROGRAM_ADDRESS }: ProgramOptions = {}): Promise<Set<Address>> {
  const out = new Set<Address>();
  // Only the drawn ones, filtered by the scan.
  for (const pull of await fetchOpenPulls(rpc, { status: RequestStatus.Drawn, programAddress })) {
    if (pull.data.status !== RequestStatus.Drawn) continue;
    for (const d of pull.data.draws.slice(0, pull.data.count)) if (!d.settled) out.add(d.asset);
  }
  return out;
}

/**
 * The program's events as they happen, as an async iterator over each
 * successful transaction's events (only those the program emitted itself),
 * until `abortSignal` aborts. Log subscriptions are best effort, so for a
 * complete record, also read transactions (as fetchPullResult does).
 *
 *   for await (const { signature, events } of watchPoolEvents({ rpcSubscriptions, abortSignal })) { ... }
 */
export async function* watchPoolEvents({
  rpcSubscriptions, abortSignal, programAddress = VGACHA_PROGRAM_ADDRESS,
}: { rpcSubscriptions: RpcSubscriptions<LogsNotificationsApi>; abortSignal: AbortSignal } & ProgramOptions): AsyncGenerator<{ signature: Signature; slot: bigint; events: PoolEvent[] }> {
  const stream = await rpcSubscriptions.logsNotifications({ mentions: [programAddress] }, { commitment: "confirmed" }).subscribe({ abortSignal });
  for await (const n of stream) {
    if (n.value.err) continue;
    const events = eventsFromLogs(n.value.logs, programAddress);
    if (events.length) yield { signature: n.value.signature, slot: n.context.slot, events };
  }
}
