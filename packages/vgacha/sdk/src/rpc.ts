/**
 * Reads that never go back in time, and a backup endpoint for calls the main
 * one cannot answer, by wrapping a Kit RPC transport.
 *
 * An RPC endpoint balances its calls across nodes that can lag each other by
 * a few slots, so a read can show the state from before an action that
 * already confirmed, and a transaction built on it fails. The wrapper keeps
 * the highest slot each answer reports (a read's or a simulation's context,
 * a confirmed signature status) and asks later reads, simulations and
 * preflights for at least that slot (`minContextSlot`). A node behind it
 * answers -32016 and the call is retried; one still behind after every try is
 * passed over for the backup, once.
 *
 *   const transport = createMonotonicTransport(createDefaultRpcTransport({ url }), { backup: createDefaultRpcTransport({ url: spare }) });
 *   const rpc = createSolanaRpcFromTransport(transport);
 */
import { isSolanaError, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, type RpcTransport } from "@solana/kit";

/** The highest slots seen, at confirmed (or finalized) and at processed. Share one between transports to share the floor. */
export type SlotFloor = { confirmed: bigint; processed: bigint };

/** A transport made monotonic, exposing its floor to read or raise from elsewhere (raiseSlotFloor) and how many calls went to the backup. */
export type MonotonicTransport = RpcTransport & { readonly floor: SlotFloor; backupCalls: number };

/** Index of the config argument, in the calls that take a minimum context slot. */
const FLOORED: Record<string, number> = {
  getAccountInfo: 1, getMultipleAccounts: 1, getProgramAccounts: 1, getLatestBlockhash: 0, simulateTransaction: 1, sendTransaction: 1,
};

type JsonRpcError = { code?: unknown; message?: unknown };

/** What an RPC failure is: no usable answer (down, rate-limited, a key refused, a node that cannot serve it now), a node behind the floor, or an answer about the request itself. */
export type RpcFailure = "unreachable" | "behind" | "refused";

/** HTTP statuses by which a provider refuses or fails a call whatever it asks: a key refused or over its plan, a timeout, a rate limit, a server error. */
const httpUnreachable = (status: number) => status === 401 || status === 403 || status === 408 || status === 429 || status >= 500;
/**
 * JSON-RPC codes by which a node or its provider says it cannot serve the
 * call now, though another node or a later try may: -32001 unable to
 * complete (or a block cleaned up), -32004 block not available, -32005 node
 * unhealthy or behind, -32011 no transaction history, -32014 block status
 * not available yet, -32429 rate limited, -32601 a method not served,
 * -32603 internal error.
 */
const UNREACHABLE_CODES = new Set([-32001, -32004, -32005, -32011, -32014, -32429, -32601, -32603]);
/** JSON-RPC codes that answer the request itself: a failed preflight or signature check, a transaction version not asked for, a malformed request. */
const REFUSED_CODES = new Set([-32002, -32003, -32013, -32015, -32600, -32602, -32700]);

/**
 * What a failed call is, read from its HTTP status and its JSON-RPC code
 * first, since both survive a production build, where Kit strips its messages.
 * The words are read only where there is neither (a network failure, a
 * timeout, a gateway's own error) or the code is not a known one. Takes a
 * thrown error or a JSON-RPC error object.
 */
export function classifyRpcError(e: unknown): RpcFailure {
  const err = e as JsonRpcError | null | undefined;
  if (isSolanaError(e, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR)) {
    return httpUnreachable(Number((e.context as { statusCode?: unknown }).statusCode)) ? "unreachable" : "refused";
  }
  const kit = isSolanaError(e) ? (e.context as { __code?: unknown; __serverMessage?: unknown }) : null;
  const code = typeof err?.code === "number" ? err.code : kit ? Number(kit.__code) : null;
  if (code === -32016) return "behind";
  if (code != null && UNREACHABLE_CODES.has(code)) return "unreachable";
  if (code != null && REFUSED_CODES.has(code)) return "refused";
  // A stripped Kit message ("Solana error #...") says nothing, so only the server's own words are read, where Kit kept them.
  const own = String(err?.message ?? e);
  const m = kit && own.startsWith("Solana error #") ? String(kit.__serverMessage ?? "") : `${own} ${kit?.__serverMessage ?? ""}`;
  if (/Unable to complete request at this time|Node is (unhealthy|behind)/i.test(m)) return "unreachable";
  if (/is not available on the \w+ tier|Method not found|-32601/i.test(m)) return "unreachable";
  if (/-32016|minimum context slot/i.test(m)) return "behind";
  if (/custom program error|InstructionError|Simulation failed|Transaction simulation|blockhash not found/i.test(m)) return "refused";
  return /\b(429|5\d\d)\b|Too Many Requests|rate.?limit|max usage reached|fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network|timed? ?out|aborted/i.test(m)
    ? "unreachable" : "refused";
}

/**
 * Whether an error means no answer at all (down, rate-limited, a key
 * refused, a server or network error, a method the endpoint does not
 * serve), as opposed to a refusal (a program error, a node behind the
 * floor), which is an answer and is never sent to a backup. Takes a thrown
 * error or a JSON-RPC error object (see classifyRpcError).
 */
export function isUnreachable(e: unknown): boolean {
  return classifyRpcError(e) === "unreachable";
}

/** Raise `floor` to `slot` at `commitment`, for a slot learned elsewhere (a subscription's notification), so the next reads do not land on a node that has not seen it. */
export function raiseSlotFloor(floor: SlotFloor, slot: bigint | number | null | undefined, commitment: string = "confirmed"): void {
  if (slot == null) return;
  const s = BigInt(slot);
  if (commitment === "processed") { if (s > floor.processed) floor.processed = s; } else if (s > floor.confirmed) floor.confirmed = s;
}

const asSlot = (v: unknown): bigint | null => (typeof v === "bigint" ? v : typeof v === "number" && Number.isSafeInteger(v) ? BigInt(v) : null);
const behind = (error: unknown) => {
  const e = error as JsonRpcError | undefined;
  return e?.code === -32016 || /-32016|minimum context slot has not been reached/i.test(String(e?.message ?? ""));
};

/**
 * `transport`, its reads made monotonic (see the module's description), and
 * with `backup` for calls it cannot answer at all (isUnreachable). Calls at
 * "processed" wait for the highest slot seen at any level, and others only
 * for the highest confirmed one. A node behind the floor is asked again up to
 * `tries` times, `waitMs` apart, then the backup once (its answer stands if it
 * has one). Pass `floor` to share one floor between transports (a scanning
 * endpoint and the main one).
 */
export function createMonotonicTransport(
  transport: RpcTransport,
  { tries = 25, waitMs = 200, backup = null, floor = { confirmed: 0n, processed: 0n } }: { tries?: number; waitMs?: number; backup?: RpcTransport | null; floor?: SlotFloor } = {},
): MonotonicTransport {
  const spare = backup && backup !== transport ? backup : null;
  const out = (async <T>(config: Parameters<RpcTransport>[0]): Promise<T> => {
    const payload = config.payload as { method?: unknown; params?: unknown } | null;
    const method = typeof payload?.method === "string" ? payload.method : "";
    const params = Array.isArray(payload?.params) ? [...payload.params] : null;
    const at = FLOORED[method];
    const isConfig = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
    // The call's config: at its index for a floored call, else its last object argument (for the level its answer is at).
    const cfgAt = at != null ? params?.[at] : [...(params ?? [])].reverse().find(isConfig);
    const cfg = isConfig(cfgAt) ? cfgAt : {};
    const level = String(cfg.commitment ?? cfg.preflightCommitment ?? "confirmed");
    // One call through `via` (the main transport; the backup when the main one lags for long).
    const call = async (via: RpcTransport = transport): Promise<T> => {
      let body = config;
      if (at != null && params) {
        const want = level === "processed" && floor.processed > floor.confirmed ? floor.processed : floor.confirmed;
        const asked = asSlot(cfg.minContextSlot);
        if (want > 0n && !(asked != null && asked >= want)) {
          const next = [...params];
          while (next.length < at) next.push(null);
          next[at] = { ...cfg, minContextSlot: want };
          body = { ...config, payload: { ...(payload as object), params: next } };
        }
      }
      if (via !== transport) return (await via(body)) as T;
      try {
        const res = (await transport(body)) as { error?: unknown };
        if (spare && res && typeof res === "object" && res.error && isUnreachable(res.error)) {
          out.backupCalls++;
          return (await spare(body)) as T;
        }
        return res as T;
      } catch (e) {
        if (!spare || !isUnreachable(e)) throw e;
        out.backupCalls++;
        return (await spare(body)) as T;
      }
    };
    for (let i = 0; ; i++) {
      let res = (await call()) as { result?: unknown; error?: unknown };
      if (res && typeof res === "object" && res.error && behind(res.error)) {
        if (i < tries) {
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
        // Still behind after every try: a node that lags for long is passed over for the backup, once
        // (its answer stands if it has one; else the main node's "behind" is returned as before).
        if (spare) {
          out.backupCalls++;
          const alt = (await call(spare).catch(() => null)) as { result?: unknown; error?: unknown } | null;
          if (alt && typeof alt === "object" && !alt.error) res = alt;
        }
      }
      const result = res?.result as { context?: { slot?: unknown }; value?: unknown } | undefined;
      raiseSlotFloor(floor, asSlot(result?.context?.slot), level);
      // A confirmed signature status proves its slot is confirmed.
      if (method === "getSignatureStatuses" && Array.isArray(result?.value)) {
        for (const v of result.value as ({ slot?: unknown; confirmationStatus?: unknown; err?: unknown } | null)[]) {
          if (v?.confirmationStatus && v.confirmationStatus !== "processed" && !v.err) raiseSlotFloor(floor, asSlot(v.slot), "confirmed");
        }
      }
      return res as T;
    }
  }) as MonotonicTransport;
  Object.defineProperty(out, "floor", { value: floor, enumerable: true });
  out.backupCalls = 0;
  return out;
}
