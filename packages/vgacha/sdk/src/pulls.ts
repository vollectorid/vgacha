/**
 * Reading a pull: its VRF input (fixed at payment), the proof (or what drew it
 * past its timeout, a beacon round's signature or a slot hash) and the
 * collectibles drawn, all from the program's own events in the pull's
 * transactions, and the VRF key in force for it. verify.ts checks what is read
 * here, apart so that reading a pull does not load the curves.
 */
import {
  isSolanaError, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  type Address, type GetAccountInfoApi, type GetSignaturesForAddressApi, type GetTransactionApi, type Rpc, type Signature,
} from "@solana/kit";
import { VGachaError } from "./errors.js";
import { fetchMaybePullRequestAnyLayout as fetchMaybePullRequest } from "./pull-request.js";
import { findConfigPda } from "./generated/pdas/index.js";
import { VGACHA_PROGRAM_ADDRESS } from "./generated/programs/index.js";
import { RequestStatus } from "./constants.js";
import { eventsFromLogs } from "./events.js";
import { fetchPoolConfig, type ProgramOptions } from "./pool.js";

type HistoryRpc = Rpc<GetAccountInfoApi & GetSignaturesForAddressApi & GetTransactionApi>;

/** A pull as fetchPullResult reads it, with what it paid, its randomness and the collectibles drawn. */
export type PullResult = {
  request: Address;
  /** The pull's position in the draw queue. */
  id: bigint;
  player: Address;
  /** Draws made, which is `requested`, or fewer when the price rose past the maximum before the last. */
  count: number;
  requested: number;
  /** The pool's unit price when the pull was paid. */
  unitPrice: bigint;
  /** Price charged for each draw (null where the draw's event is missing from the history read). */
  prices: (bigint | null)[];
  /** Total charged and amount refunded, or null until drawn. */
  charged: bigint | null;
  refund: bigint | null;
  /** The VRF input fixed when the pull was paid. */
  alpha: Uint8Array;
  /** "awaiting": paid, not drawn yet. "drawn": drawn (being settled, or settled and closed). */
  status: "awaiting" | "drawn";
  /** For a proven draw, the proof and the slot hash mixed into the seed. */
  proof: Uint8Array | null;
  seedSlot: { slot: bigint; hash: Uint8Array } | null;
  /** For a draw by the beacon, its round and the round's signature, with when the pull was paid by the chain's clock and the pool's timeout then, which fix that round. */
  beacon: { round: bigint; signature: Uint8Array; requestedAt: bigint; fulfillTimeoutSecs: bigint } | null;
  /** For a fallback draw, the slot hash that seeded it. */
  fallback: { slot: bigint; hash: Uint8Array } | null;
  /** Collectibles drawn, in order. */
  collectibles: Address[];
  /** Signatures of the payment and the draw, and the slots they landed in. */
  paidIn: Signature | null;
  drawnIn: Signature | null;
  paidSlot: bigint | null;
  drawnSlot: bigint | null;
};

/**
 * Whether a pull's result is all there, meaning it is drawn, every
 * collectible is named, and the randomness is read (a proof and its seed's
 * slot hash, a beacon round's signature, or a fallback's slot hash). A result
 * filled from the open request account while the history lags is drawn but
 * not complete, since it has no proof yet.
 */
export function isPullComplete(r: PullResult): boolean {
  return r.status === "drawn" && r.collectibles.length === r.count && r.collectibles.every(Boolean) && ((r.proof !== null && r.seedSlot !== null) || r.beacon !== null || r.fallback !== null);
}

/** Options of fetchPullResult. */
export type PullHistoryOptions = ProgramOptions & {
  /**
   * The pull's payment and draw signatures, when known (an indexer, the
   * site, the send that paid it). They are read first, so no history search
   * is needed. Only the program's own events in them count, as in the history.
   */
  signatures?: { paidIn?: Signature | null; drawnIn?: Signature | null };
  /** Transactions read at most from the history (default 100), oldest first. */
  maxTransactions?: number;
  /** Signatures listed at most from the history (default 20,000), newest first, so the payment is the oldest. */
  maxSignatures?: number;
};

/**
 * Read a pull from its request address's transaction history (the account
 * closes once settled, but the history remains), oldest first, stopping once
 * complete, or from its payment and draw transactions when `signatures`
 * gives them. Anyone can add transactions mentioning the address, so the
 * read is bounded (`maxSignatures` listed, `maxTransactions` read; the
 * payment and draw come first). Null if no pull was ever made at that
 * address. Throws HISTORY_TOO_LONG when more transactions mention it than
 * the bounds reach and the payment is past them. In that case pass
 * `signatures`, or raise `maxSignatures`. While the history lags behind the
 * account (a just drawn pull), the status and collectibles are filled from
 * the open account, which holds no proof, and isPullComplete tells you so.
 */
export async function fetchPullResult(rpc: HistoryRpc, request: Address, options: PullHistoryOptions = {}): Promise<PullResult | null> {
  const { programAddress = VGACHA_PROGRAM_ADDRESS, maxTransactions = 100, maxSignatures = 20_000 } = options;
  // Transactions read, by signature.
  const read = new Map<Signature, Omit<ReadTransaction, "signature"> | null>();
  const readOne = async (signature: Signature) => {
    if (read.has(signature)) return;
    const tx = await transactionOf(rpc, signature);
    read.set(signature, tx && !tx.meta?.err ? { slot: tx.slot != null ? BigInt(tx.slot) : null, time: tx.blockTime != null ? BigInt(tx.blockTime) : null, logs: tx.meta?.logMessages ?? [] } : null);
  };
  const assemble = () => fromEvents([...read].flatMap(([signature, t]) => (t ? [{ signature, ...t }] : [])), request, programAddress);
  for (const s of [options.signatures?.paidIn, options.signatures?.drawnIn]) if (s) await readOne(s);
  let result = read.size ? assemble() : null;
  if (!result || !isPullComplete(result)) {
    // Signatures come newest first; page back to reach the payment.
    const sigs: { signature: Signature; err: unknown }[] = [];
    let before: Signature | undefined;
    let cut = false;
    for (;;) {
      const limit = Math.min(1000, maxSignatures - sigs.length);
      if (limit <= 0) { cut = true; break; }
      const got = await rpc.getSignaturesForAddress(request, { commitment: "confirmed", limit, ...(before ? { before } : {}) }).send();
      sigs.push(...got);
      if (got.length < limit) break;
      before = got[got.length - 1]!.signature;
    }
    let taken = 0;
    for (const s of [...sigs].reverse()) {
      if (s.err || read.has(s.signature)) continue;
      if (taken++ >= maxTransactions) break;
      await readOne(s.signature);
      result = assemble();
      if (result && isPullComplete(result)) break;
    }
    if (!result && cut) {
      throw new VGachaError(
        "HISTORY_TOO_LONG",
        `more than ${maxSignatures} transactions mention ${request} and its payment is not among them: pass its payment and draw signatures (signatures), or raise maxSignatures`,
        { context: { request } },
      );
    }
  }
  if (result && !(result.collectibles.length === result.count && result.collectibles.every(Boolean))) {
    // History incomplete (or the RPC's index lags), so the status and collectibles come from the account while it is open (it holds no proof).
    const acc = await fetchMaybePullRequest(rpc, request, { commitment: "confirmed", programAddress });
    if (acc.exists && acc.data.status === RequestStatus.Drawn) {
      result.status = "drawn";
      result.count = acc.data.count;
      result.charged = acc.data.price;
      result.refund ??= acc.data.refund;
      result.collectibles = acc.data.draws.slice(0, acc.data.count).map((d) => d.asset);
    }
  }
  return result;
}

/** What a pull is put together from: a transaction's slot, its block's time and its logs. */
type ReadTransaction = { signature: Signature; slot: bigint | null; time: bigint | null; logs: readonly string[] };

/** A pull put together from the program's events in its transactions, oldest first. */
function fromEvents(txs: ReadTransaction[], request: Address, programAddress: Address): PullResult | null {
  let result: PullResult | null = null;
  // By slot; in the order read where a slot is not known (they were read oldest first).
  for (const t of [...txs].sort((a, b) => (a.slot == null || b.slot == null ? 0 : a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : 0))) {
    for (const e of eventsFromLogs(t.logs, programAddress)) {
      if (e.name === "PullRequested" && e.data.request === request && !result) {
        result = {
          request, id: e.data.id, player: e.data.player, count: e.data.count, requested: e.data.count, unitPrice: e.data.unitPrice, prices: [],
          charged: null, refund: null, alpha: new Uint8Array(e.data.alpha), status: "awaiting", proof: null, seedSlot: null, beacon: null, fallback: null,
          collectibles: [], paidIn: t.signature, drawnIn: null, paidSlot: t.slot, drawnSlot: null,
        };
      }
      if (!result || !("id" in e.data) || e.data.id !== result.id) continue;
      if (e.name === "PullDrawn") result.proof = new Uint8Array(e.data.proof);
      if (e.name === "PullDrawnBeacon") result.beacon = { round: e.data.round, signature: new Uint8Array(e.data.signature), requestedAt: e.data.requestedAt, fulfillTimeoutSecs: e.data.fulfillTimeoutSecs };
      if (e.name === "PullDrawnFallback") result.fallback = { slot: e.data.slot, hash: new Uint8Array(e.data.slotHash) };
      if (e.name === "PullDrawn" || e.name === "PullDrawnBeacon" || e.name === "PullDrawnFallback") { result.status = "drawn"; result.drawnIn = t.signature; result.drawnSlot = t.slot; }
      if (e.name === "PullSeeded") result.seedSlot = { slot: e.data.slot, hash: new Uint8Array(e.data.slotHash) };
      if (e.name === "CollectibleDrawn") { result.collectibles[e.data.index] = e.data.asset; result.prices[e.data.index] = e.data.price; }
      // Draws made (fewer when the price rose past the maximum), total charged, refund.
      if (e.name === "PullCharged") { result.count = e.data.drawn; result.charged = e.data.charged; result.refund = e.data.refund; }
      // Settlements also name their collectible, filling gaps where the draw's
      // logs were truncated (the runtime cuts logs past 10 KB).
      if (e.name === "CollectibleSettled") result.collectibles[e.data.index] ??= e.data.asset;
    }
  }
  return result;
}

/**
 * A confirmed transaction, retried for a few seconds while the RPC indexes
 * it (a just-confirmed transaction can read as missing).
 */
export async function transactionOf(rpc: Rpc<GetTransactionApi>, signature: Signature, { attempts = 8, intervalMs = 750 } = {}) {
  for (let i = 0; ; i++) {
    const tx = await rpc.getTransaction(signature, { commitment: "confirmed", encoding: "json", maxSupportedTransactionVersion: 1 }).send();
    if (tx || i + 1 >= attempts) return tx;
    await new Promise((res) => setTimeout(res, intervalMs));
  }
}

/** Whether an RPC failure will not pass by waiting (refused: 401, 403, 404...; a 429 or a 5xx passes). */
function refusedForGood(e: unknown): boolean {
  if (!isSolanaError(e, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR)) return false;
  const status = Number((e.context as { statusCode?: unknown }).statusCode);
  return status >= 400 && status < 500 && status !== 429;
}

/**
 * Wait until a pull is drawn and resolve with its complete result, with its
 * proof, its beacon round's signature or its fallback slot hash
 * (isPullComplete). The VRF proof normally arrives within seconds, and past the
 * timeout anyone may draw it by the beacon (getLateDrawInstructions). While the account shows it drawn and the history
 * lags, the history is read again every `intervalMs`. Throws TIMEOUT after
 * `timeoutMs` (its `context.pull` is the result read so far, if any). A read
 * the RPC answers with an HTTP 4xx other than 429 fails it at once, as does
 * an error of the SDK's own (a VGachaError). Any other failed read is tried
 * again, and the fifth in a row fails it with its own error, never as a
 * TIMEOUT. `signatures`, `maxTransactions` and `maxSignatures` work as
 * fetchPullResult takes them.
 */
export async function waitForDraw(
  rpc: HistoryRpc, request: Address,
  { timeoutMs = 120_000, intervalMs = 1_500, ...history }: { timeoutMs?: number; intervalMs?: number } & PullHistoryOptions = {},
): Promise<PullResult> {
  const end = Date.now() + timeoutMs;
  // Poll the request account every 400 ms (cheap). Read the history (costly)
  // once it shows drawn, or while the account is missing (not landed yet, or
  // already settled and closed), at most every `intervalMs`.
  let historyAt = 0;
  let failures = 0;
  let last: PullResult | null = null;
  const attempt = async <T>(read: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> => {
    try {
      const value = await read();
      failures = 0;
      return { ok: true, value };
    } catch (e) {
      if (refusedForGood(e) || e instanceof VGachaError || ++failures >= 5) throw e;
      return { ok: false };
    }
  };
  for (;;) {
    const acc = await attempt(() => fetchMaybePullRequest(rpc, request, { commitment: "confirmed", programAddress: history.programAddress }));
    const drawn = acc.ok ? (acc.value.exists ? acc.value.data.status === RequestStatus.Drawn : null) : undefined;
    if ((drawn === true || drawn === null) && Date.now() - historyAt >= intervalMs) {
      historyAt = Date.now();
      const r = await attempt(() => fetchPullResult(rpc, request, history));
      if (r.ok) {
        last = r.value;
        if (r.value && isPullComplete(r.value)) return r.value;
      }
    }
    if (Date.now() >= end) {
      const why = !last
        ? "no pull at this address yet"
        : last.status === "drawn"
          ? "the pull is drawn, but the RPC's history does not show its proof yet: pass its draw signature (signatures), or read it again later"
          : "the pull is not drawn yet";
      throw new VGachaError("TIMEOUT", why, { context: last ? { pull: last } : {} });
    }
    await new Promise((res) => setTimeout(res, Math.min(400, intervalMs)));
  }
}

// ------------------------------------------------------------------ the VRF key in force

/** A change of the pool's VRF key, with the slot it landed in, the key before and the key after. */
export type VrfKeyChange = { slot: bigint; previous: Uint8Array; key: Uint8Array; signature: Signature };

/**
 * The VRF key in force at `slot`, from the key now and the changes since:
 * the key before the first change after `slot`, else the current one. The
 * program changes the key only while no pull is pending (set_vrf_key), so
 * the key in force when a pull was paid is the one its proof is under.
 */
export function vrfKeyAt(slot: bigint, current: Uint8Array, changes: readonly Pick<VrfKeyChange, "slot" | "previous">[]): Uint8Array {
  const after = changes.filter((c) => c.slot > slot).sort((a, b) => (a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : 0));
  return new Uint8Array(after[0]?.previous ?? current);
}

/**
 * The pool's VRF key changes since `since` (a slot), from the program's
 * VrfKeyChanged events. Only the admin can change the key, so the admin's
 * history is read (short, unlike the Config's), and for each admin handover
 * since then (AdminChanged) the previous admin's too, newest first, at most
 * `maxSignatures` per admin. `admin`: the current one, when known (else read
 * from the Config).
 */
export async function fetchVrfKeyChanges(
  rpc: HistoryRpc,
  { since, programAddress = VGACHA_PROGRAM_ADDRESS, maxSignatures = 1_000, admin }: { since: bigint; maxSignatures?: number; admin?: Address } & ProgramOptions,
): Promise<VrfKeyChange[]> {
  let current = admin;
  if (!current) {
    const [configAddress] = await findConfigPda({ programAddress });
    const config = await fetchPoolConfig(rpc, configAddress);
    if (!config) throw new VGachaError("POOL_NOT_FOUND", `no pool at ${programAddress} on this cluster`);
    current = config.admin;
  }
  const changes: VrfKeyChange[] = [];
  const admins = [current];
  const seen = new Set<Address>();
  while (admins.length) {
    const admin = admins.shift()!;
    if (seen.has(admin)) continue;
    seen.add(admin);
    let before: Signature | undefined;
    let listed = 0;
    for (let more = true; more && listed < maxSignatures;) {
      const limit = Math.min(1000, maxSignatures - listed);
      const got = await rpc.getSignaturesForAddress(admin, { commitment: "confirmed", limit, ...(before ? { before } : {}) }).send();
      listed += got.length;
      more = got.length === limit;
      for (const s of got) {
        if (BigInt(s.slot) <= since) { more = false; break; }
        if (s.err) continue;
        const tx = await transactionOf(rpc, s.signature);
        if (!tx || tx.meta?.err) continue;
        for (const e of eventsFromLogs(tx.meta?.logMessages ?? [], programAddress)) {
          if (e.name === "VrfKeyChanged") changes.push({ slot: BigInt(tx.slot), previous: new Uint8Array(e.data.previous), key: new Uint8Array(e.data.key), signature: s.signature });
          if (e.name === "AdminChanged" && e.data.admin === admin) admins.push(e.data.previous);
        }
      }
      before = got.at(-1)?.signature;
    }
  }
  return changes.sort((a, b) => (a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : 0));
}

/**
 * The VRF key in force for a pull (the one its proof must verify under):
 * the pool's key now, unless it changed since the pull was paid
 * (fetchVrfKeyChanges, vrfKeyAt). `pull`: a PullResult (its paying slot, or
 * its seed's slot), or the slot it was paid in.
 */
export async function fetchVrfKeyForPull(
  rpc: HistoryRpc, pull: Pick<PullResult, "paidSlot" | "seedSlot"> | bigint, options: ProgramOptions & { maxSignatures?: number } = {},
): Promise<{ key: Uint8Array; changes: VrfKeyChange[] }> {
  const programAddress = options.programAddress ?? VGACHA_PROGRAM_ADDRESS;
  const slot = typeof pull === "bigint" ? pull : (pull.paidSlot ?? pull.seedSlot?.slot ?? null);
  if (slot == null) throw new VGachaError("INVALID_OPTIONS", "the pull's paying slot is not known: read it with fetchPullResult first");
  const [configAddress] = await findConfigPda({ programAddress });
  const config = await fetchPoolConfig(rpc, configAddress);
  if (!config) throw new VGachaError("POOL_NOT_FOUND", `no pool at ${programAddress} on this cluster`);
  const changes = await fetchVrfKeyChanges(rpc, { since: slot, programAddress, admin: config.admin, ...(options.maxSignatures ? { maxSignatures: options.maxSignatures } : {}) });
  return { key: vrfKeyAt(slot, new Uint8Array(config.vrfPublicKey), changes), changes };
}
