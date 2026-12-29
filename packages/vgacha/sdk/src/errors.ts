/**
 * The SDK's own errors (raised before anything is signed, each with a stable
 * code), and readable explanations of program errors from a failed
 * transaction or simulation.
 */
import {
  getSolanaErrorFromTransactionError, isSolanaError, SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM, SOLANA_ERROR__JSON_RPC__INTERNAL_ERROR,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_NODE_UNHEALTHY, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, type Address,
} from "@solana/kit";
import { getVGachaErrorMessage, getVGachaErrorName, type VGachaProgramErrorCode } from "./generated/errors/index.js";
import { VGACHA_PROGRAM_ADDRESS } from "./generated/programs/index.js";

/**
 * Every code a VGachaError can carry, so a client can check at run time that
 * it handles each one (the README's Errors table says when each is raised).
 */
export const VGACHA_ERROR_CODES = [
  "POOL_NOT_FOUND", "POOL_PAUSED", "POOL_FROZEN", "NO_LIVE_COLLECTIBLES", "NOT_ENOUGH_COLLECTIBLES",
  "NOT_ENOUGH_USDC", "NOT_ENOUGH_SOL", "EXITS_FIRST", "PARKED_FIRST", "REPRICES_FIRST", "POOL_TOO_SMALL",
  "INVALID_COUNT", "INVALID_TIP", "INVALID_OPTIONS", "NOT_A_POOL_ACCOUNT", "NOT_A_COLLECTIBLE", "NOT_IN_WALLET",
  "NO_COLLECTION", "COLLECTION_NOT_ADMITTED", "COLLECTIBLE_FROZEN", "COLLECTIBLE_LOCKED", "NOT_IN_POOL", "NOT_YOURS",
  "NOT_EARNING", "NOT_HELD", "POSITION_DRAWN", "MISSING_ACCOUNT", "USDC_ACCOUNT_UNUSABLE", "POOL_MOVED",
  "RPC_UNTRUSTED", "TIMEOUT", "TRANSACTION_EXPIRED", "SIGNING_FAILED", "REPACK_AT_V0", "TOO_LARGE", "ABORTED",
  "HISTORY_TOO_LONG", "BEACON_UNAVAILABLE",
] as const;

/** Why the SDK refused to build something, before anything was signed. */
export type VGachaErrorCode = (typeof VGACHA_ERROR_CODES)[number];

/**
 * An error the SDK raises itself, with a stable `code` to branch on, and for
 * some codes a `context` with what the caller needs to act on it (the
 * signature of a sent transaction, the instructions to repack).
 */
export class VGachaError extends Error {
  readonly code: VGachaErrorCode;
  readonly context: Readonly<Record<string, unknown>>;
  constructor(code: VGachaErrorCode, message: string, options?: { cause?: unknown; context?: Record<string, unknown> }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "VGachaError";
    this.code = code;
    this.context = Object.freeze({ ...(options?.context ?? {}) });
  }
}

/** True for an error the SDK raised, with this code when given. */
export function isVGachaError(e: unknown, code?: VGachaErrorCode): e is VGachaError {
  return e instanceof VGachaError && (code === undefined || e.code === code);
}

/**
 * User-facing messages for the program errors players, depositors and
 * keepers commonly hit, by the error's name in the program (worded for any
 * application). Others read as the program's own.
 */
const FRIENDLY: Partial<Record<string, string>> = {
  Paused: "The pool is paused for maintenance. Withdrawals still work.",
  ValueTooLow: "This collectible is valued below the pool's minimum.",
  ValueTooHigh: "This collectible is valued above the pool's maximum.",
  NotEnoughCollectibles: "There are not enough collectibles in the pool for that many pulls.",
  PoolTooSmall: "The pool needs more collectibles before pulls open.",
  NotAssetOwner: "This collectible is no longer in this wallet.",
  PageFull: "The pool changed while this was being signed, because another transaction got there first. Build it again.",
  MissingPage: "The pool changed while this was being signed, because another transaction got there first. Build it again.",
  PriceMoved: "The price rose past the most you agreed to pay while you signed, so the pull was refused and nothing was charged. Read the price again and retry.",
  DrawPending: "A draw is being resolved right now. Try again in a few seconds.",
  StillFrozen: "Its issuer still has this collectible frozen, so it waits in custody until they unfreeze it.",
  NotAllowedCollection: "The pool does not take this collection.",
  BadRequestState: "This pull is not in the state this needs, because it was drawn already or is not drawn yet. Read it again.",
  AlreadySettled: "This draw was already settled.",
  OutOfOrder: "Pulls are drawn in the order they were paid, and an earlier one is still waiting.",
  WrongPosition: "This collectible's position changed since this was built (it was drawn, withdrawn or relisted). Read it again.",
  NotInDraw: "This collectible is no longer in the draw (it was drawn, withdrawn or is leaving). Read it again.",
  PositionDrawn: "This collectible was just drawn, and leaves the draw once its pull settles. Read it again.",
  NotLeaving: "No withdrawal is waiting on this collectible. It may have gone through already.",
  NotHeld: "This collectible is no longer held for this wallet. It was relisted or taken out already.",
  ExitsFirst: "Withdrawals are going through first. Pulls resume in a moment.",
  FallbackNotReady: "This pull's draw is not due yet. Try again in a few seconds.",
  BadBeacon: "This is not the beacon's signature of the round that draws this pull.",
  BeaconUnsettled: "This pull was paid soon after Solana restarted, so it is drawn from a slot hash instead of the beacon.",
  SeedNotReady: "This pull's draw is not ready yet. Try again in a second.",
  ProofTooLate: "This pull is now drawn by the beacon. A moment more.",
  TooSoonToStrand: "This withdrawal is still going through normally.",
  NotGuardian: "Only the pool's guardian can pause it.",
  BelowAsk: "The pool's price for this collectible is under the least you accepted, so it stays out, and you can take it back.",
  CollectibleNotBlocked: "This collectible is still in the pool and free to move. Only one its issuer froze or took can be taken out this way.",
  StaleNonce: "This pull was already paid. The first time it was sent, it landed (or another pull of this wallet built at the same moment went first). Nothing more was charged. Look at the wallet's pulls before making a new one.",
  NothingToRefund: "There is nothing to pay back on this pull. It is not drawn yet, or its refund was already paid.",
  ParkedFirst: "Relisted collectibles are going back into the draw first. Pulls resume in a moment.",
  FreedSlotFirst: "The pool changed while this was being signed, because another transaction got there first. Build it again.",
  NoRentSurplus: "The rent fund holds nothing above the reserve it keeps (two pages' rent, the slot shares already paid by collectibles not in the draw, and its own minimum).",
  WrongOwedAccount: "This wallet's USDC account cannot take the payment. Send it again with the wallet's Owed account, where it is kept for them.",
  NothingOwed: "Nothing is owed to this wallet.",
  Frozen: "The pool is frozen by its guardian while a security issue is fixed. Nothing moves until the freeze ends (at most 10 days), withdrawals and claims included. Your collectibles and earnings stay in custody, as they were.",
  RepricesFirst: "Prices in the pool are being updated first. Nothing was charged, and pulls resume within a few minutes.",
  NotUnderRestLine: "This collectible's price is not under half the pool's entry minimum, so it stays in the draw.",
  NothingToReclaim: "Neither the root nor any page named holds anything above its rent-exempt minimum, so there is no rent to reclaim.",
  NotCoreProgram: "The account given as Metaplex Core is not Metaplex Core's program. Build the transaction again with the SDK.",
  TotalsMismatch: "The pool's totals and its draw tree disagree, so the transaction was refused and nothing moved. Report it to the pool's maintainers.",
};

/** The program's code for an error name ("StaleNonce"), or null; built on first use. */
let codesByName: Map<string, number> | null = null;
function codeOfName(name: string): number | null {
  if (!codesByName) {
    codesByName = new Map();
    for (let code = 6000; code < 6000 + 1024; code++) {
      const n = getVGachaErrorName(code as VGachaProgramErrorCode);
      if (!n) break;
      codesByName.set(n, code);
    }
  }
  return codesByName.get(name) ?? null;
}

/** A program error by code, with its code, its name in the program and a readable message. */
export type ProgramErrorInfo = { code: number; name: string; message: string };

/**
 * A program error by code (6000 on) or by name (as the program's logs give
 * it, for example "StaleNonce"): { code, name,
 * message }, the message as explainErrorCode gives it. Null when it is none of
 * the program's.
 */
export function programErrorInfo(codeOrName: number | string): ProgramErrorInfo | null {
  const code = typeof codeOrName === "number" ? codeOrName : /^\d+$/.test(codeOrName) ? Number(codeOrName) : codeOfName(codeOrName);
  if (code == null || code < 6000) return null;
  const name = getVGachaErrorName(code as VGachaProgramErrorCode);
  if (!name) return null;
  return { code, name, message: explainErrorCode(code)! };
}

/**
 * The program error a failed transaction's logs name ("Error Code: <name>",
 * as Anchor logs it), counted only when the first program to fail is this
 * one, or null otherwise. It is for a failure whose error carries no custom
 * code.
 */
export function programErrorFromLogs(logs: readonly string[] | null | undefined, programAddress: Address = VGACHA_PROGRAM_ADDRESS): ProgramErrorInfo | null {
  const lines = logs ?? [];
  const failed = lines.map((l) => /^Program (\w+) failed: /.exec(l)).find((m) => m != null);
  if (failed && failed[1] !== programAddress) return null;
  for (const l of lines) {
    const m = /Error Code: (\w+)/.exec(l);
    if (m) return programErrorInfo(m[1]!);
  }
  return null;
}

/**
 * What tells whose a custom error code is, namely the transaction's message
 * (its instructions, as Kit's transaction messages carry them) and the
 * program's address (default: the deployed program's).
 */
export type ProgramErrorOptions = {
  transactionMessage?: { instructions: Record<number, { programAddress: Address }> };
  programAddress?: Address;
};

/**
 * The program's custom error code in a failed transaction or simulation
 * (searching Kit's SolanaError cause chain), or null. Another program's code
 * (a token or Metaplex program called in the same transaction, or from the
 * program) is not the program's. With `transactionMessage`, the code counts
 * only when the failing instruction is the program's. Otherwise, when the
 * error carries the transaction's logs (a refused preflight does), it counts
 * only when the first program to fail in them is the program. Without either (a landed
 * transaction's status), any custom code is returned.
 */
export function programErrorCode(e: unknown, options: ProgramErrorOptions = {}): number | null {
  return customCodeOf(e, [], options);
}

/** programErrorCode, with logs that came apart from the error counted as its own. */
function customCodeOf(e: unknown, logsApart: readonly string[], options: ProgramErrorOptions): number | null {
  const { transactionMessage, programAddress = VGACHA_PROGRAM_ADDRESS } = options;
  let found: { code: number; index: number } | null = null;
  const logs: string[] = [...logsApart];
  let cur: unknown = e;
  for (let depth = 0; cur && depth < 8; depth++) {
    if (!found && isSolanaError(cur, SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM)) found = { code: cur.context.code, index: cur.context.index };
    const context = (cur as { context?: { logs?: unknown } }).context;
    if (Array.isArray(context?.logs)) logs.push(...context.logs.filter((l): l is string => typeof l === "string"));
    cur = (cur as { cause?: unknown }).cause;
  }
  if (!found) return null;
  if (transactionMessage) return transactionMessage.instructions[found.index]?.programAddress === programAddress ? found.code : null;
  // The first program to fail raised the error (an inner one, when a call into another program failed).
  const failed = logs.map((l) => /^Program (\w+) failed: /.exec(l)).find((m) => m != null);
  if (failed) return failed[1] === programAddress ? found.code : null;
  return found.code;
}

/**
 * A failure as Kit's errors carry it, with any logs that came apart from it.
 * An error passes as it is, and a transaction error as the RPC reports it (a
 * simulation's or a landed transaction's `err`, such as
 * `{ InstructionError: [0, { Custom: 6015 }] }`, or `{ err, logs }`) becomes
 * the SolanaError Kit makes of it.
 */
export function asTransactionFailure(e: unknown): { error: unknown; logs: string[] } {
  let error = e;
  let logs: string[] = [];
  if (error && typeof error === "object" && !(error instanceof Error) && "err" in error) {
    const { err, logs: l } = error as { err: unknown; logs?: unknown };
    logs = Array.isArray(l) ? l.filter((x): x is string => typeof x === "string") : [];
    error = err;
  }
  if (typeof error === "string" || (error && typeof error === "object" && !(error instanceof Error))) {
    try { error = getSolanaErrorFromTransactionError(error as Parameters<typeof getSolanaErrorFromTransactionError>[0]); } catch { /* not a transaction error, so kept as it is */ }
  }
  return { error, logs };
}

/**
 * The program error in a failure, as { code, name, message }, or null when it
 * is none of the program's. It reads a custom code (programErrorCode, with
 * the same `options`), or else an "Error Code: <name>" line in the logs (the
 * error's own, or `options.logs`) when the first program to fail in them is
 * this one. `e` is an error Kit threw, or a transaction error as the RPC
 * reports it (see asTransactionFailure).
 */
export function programErrorFrom(e: unknown, options: ProgramErrorOptions & { logs?: readonly string[] | null } = {}): ProgramErrorInfo | null {
  const { error, logs } = failureWithLogs(e, options.logs);
  if (failedElsewhere(logs, options.programAddress)) return null;
  const code = customCodeOf(error, logs, options);
  if (code != null) return programErrorInfo(code);
  return programErrorFromLogs(logs, options.programAddress);
}

/** Whether the first program to fail in the logs is another one (an inner one, when a call into it failed). */
function failedElsewhere(logs: readonly string[], programAddress: Address = VGACHA_PROGRAM_ADDRESS): boolean {
  const failed = logs.map((l) => /^Program (\w+) failed: /.exec(l)).find((m) => m != null);
  return !!failed && failed[1] !== programAddress;
}

/** asTransactionFailure, with the logs given apart added to those it carried. */
function failureWithLogs(e: unknown, logsApart: readonly string[] | null | undefined): { error: unknown; logs: string[] } {
  const { error, logs } = asTransactionFailure(e);
  return { error, logs: [...logs, ...(logsApart ?? [])] };
}

/** A readable reason for a program error code (including Anchor's account-check ranges), or null if unknown. */
export function explainErrorCode(code: number): string | null {
  if (code >= 6000) {
    const name = getVGachaErrorName(code as VGachaProgramErrorCode);
    if (!name) return null;
    return FRIENDLY[name] ?? getVGachaErrorMessage(code as VGachaProgramErrorCode);
  }
  if (code >= 2000 && code < 3000) return "An account given does not satisfy the program's checks (wrong owner, wrong address or not yours).";
  if (code >= 3000 && code < 4000) return "An account it names is missing or not what the program expects. Most often another transaction has just closed or changed it (someone else got there first). Read the state again.";
  return null;
}

/** Kit's errors for an RPC that turned a request down or failed it. */
const NETWORK_ERROR_CODES = [SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_NODE_UNHEALTHY, SOLANA_ERROR__JSON_RPC__INTERNAL_ERROR] as const;
/** How runtimes word a request that never reached its server (each browser its own way), and an RPC's refusal as text. */
const UNREACHED = /Failed to fetch|fetch failed|NetworkError when attempting|Load failed|Network request failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|socket hang up|HTTP error \((?:429|5\d\d)\)/i;
/** A transaction's own failure as text: a custom program error, in a preflight's words or a status's. */
const TRANSACTION_FAILURE = /custom program error|"Custom":/i;

/**
 * Whether a failure is the network's rather than the transaction's: an HTTP
 * error from the RPC (a rate limit, a server error), a node reporting itself
 * unhealthy, or a request that never reached it (offline, a dropped
 * connection, a timeout). One that carries a program's error code or logs is
 * the transaction's, whatever its text says. Sending again is safe after
 * either kind, as the program refuses an instruction that already ran.
 */
export function isNetworkError(e: unknown): boolean {
  const texts: string[] = [];
  let cur: unknown = e;
  for (let depth = 0; cur && depth < 8; depth++) {
    if (NETWORK_ERROR_CODES.some((code) => isSolanaError(cur, code))) return true;
    if (isSolanaError(cur, SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM)) return false;
    const c = cur as { name?: unknown; message?: unknown; logs?: unknown; context?: { logs?: unknown } };
    if (Array.isArray(c.logs) || Array.isArray(c.context?.logs)) return false;
    if (c.name === "TimeoutError") return true;
    if (typeof c.message === "string") texts.push(c.message);
    else if (typeof cur === "string") texts.push(cur);
    cur = (cur as { cause?: unknown }).cause;
  }
  const text = texts.join(" ");
  return !TRANSACTION_FAILURE.test(text) && UNREACHED.test(text);
}

/**
 * A readable reason for any error thrown by a read, a build, a send or a
 * simulation, or for a transaction error as the RPC reports it (`options` as
 * for programErrorFrom). The program's own error is found by its code, or by
 * the "Error Code:" line of its logs when there is no code.
 */
export function explainError(e: unknown, options: ProgramErrorOptions & { logs?: readonly string[] | null } = {}): string {
  if (e instanceof VGachaError) return e.message;
  const { error, logs } = failureWithLogs(e, options.logs);
  // Anchor's own account checks have codes under 6000 and no name of the program's, so the code is read first.
  const code = failedElsewhere(logs, options.programAddress) ? null : (customCodeOf(error, logs, options) ?? programErrorFromLogs(logs, options.programAddress)?.code ?? null);
  const known = code == null ? null : explainErrorCode(code);
  if (known) return known;
  if (isNetworkError(error)) return "The network did not answer, because the RPC is busy or the connection dropped. Try again in a moment.";
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : (JSON.stringify(error, (_, v) => (typeof v === "bigint" ? String(v) : v)) ?? String(error));
}
