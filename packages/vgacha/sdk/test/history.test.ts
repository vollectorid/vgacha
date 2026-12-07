// A pull read back from its history (fetchPullResult) and waited for
// (waitForDraw), against a fake RPC over a list of transactions, as an
// attacker or a lossy RPC could shape it. Only the program's own events
// count, the read is bounded however many transactions mention the address,
// collectibles a truncated log dropped are recovered from the settlements,
// and a pull filled from the account while the history lags is never
// returned, nor an RPC's refusal hidden behind a TIMEOUT.
import { describe, expect, it } from "vitest";
import { address, SolanaError, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, type Signature } from "@solana/kit";
import {
  fetchPullResult, getCollectibleDrawnEventEncoder, getCollectibleSettledEventEncoder, getPullDrawnEventEncoder, getPullRequestedEventEncoder, getPullSeededEventEncoder,
  isPullComplete, VGACHA_PROGRAM_ADDRESS, verifyPull, waitForDraw, type PullResult,
} from "../src/index.js";
import { failure, fixture, inProgram, programData, unhex } from "./helpers.js";
import { OTHER_PROGRAM, pullBytes } from "./pool-fixture.js";

const PROGRAM = VGACHA_PROGRAM_ADDRESS;
const seed = fixture("vrf.json").seeds[0];
const request = address("4jMTWBPMwkhTo4WoV6b5H3SvQ6yuwV4GCEJrGTQnfxMA");
const player = address("7mKcm2haFz5AHYgMCdaLXPyaAChWwYojavTyZhAsjafK");
const collectibleA = address("9GHH1xoJMwhh3KwV9Tk63FqXX6ZzbrtSidUD7eyY7aBp");
const collectibleB = address("EeyK2bVWRE5mxRRnWWXbVbdj91SodZSsGMt4hjDkTABc");

/** The payment of pull 9, for `count` collectibles. */
const paid = (count: number) => inProgram(PROGRAM, [programData(getPullRequestedEventEncoder().encode({ id: 9n, player, count, unitPrice: 5n, maxUnitPrice: 6n, alpha: unhex(seed.alpha), request }))]);
/** Its draw, with the proof, the seed's slot and collectible A. */
const drawnEvents = [
  programData(getPullDrawnEventEncoder().encode({ id: 9n, proof: unhex(seed.proof) })),
  programData(getPullSeededEventEncoder().encode({ id: 9n, slot: BigInt(seed.slot), slotHash: unhex(seed.slotHash) })),
  programData(getCollectibleDrawnEventEncoder().encode({ id: 9n, index: 0, asset: collectibleA, price: 5n })),
];
const drawn = inProgram(PROGRAM, drawnEvents);
const settledB = inProgram(PROGRAM, [programData(getCollectibleSettledEventEncoder().encode({ id: 9n, index: 1, asset: collectibleB, relisted: false, value: 1n, depositorEarned: 0n }))]);
const spam = inProgram(OTHER_PROGRAM, ["Program log: hello"]);

type Tx = { logs: string[]; err?: unknown; slot?: number };

/**
 * A fake RPC over the transactions mentioning the request, oldest first, the
 * i-th signed `sig` and i on six digits. `history` gives them (read again on
 * each listing when a function, so a lagging index can catch up), `account`
 * the request account's bytes (the program's) if open, and `accountError`
 * what reading it throws.
 */
function fakeHistoryRpc(history: Tx[] | (() => Tx[]), { account = null as Uint8Array | null, accountError = null as unknown } = {}) {
  const now = typeof history === "function" ? history : () => history;
  const reads = { tx: 0, lists: 0, accounts: 0 };
  const slotOf = (t: Tx, i: number) => BigInt(t.slot ?? 100 + i);
  const rpc = {
    getSignaturesForAddress: (_a: string, opts?: { limit?: number; before?: string }) => ({
      send: async () => {
        reads.lists++;
        const all = now().map((t, i) => ({ signature: `sig${String(i).padStart(6, "0")}`, err: t.err ?? null, slot: slotOf(t, i) })).reverse();
        const from = opts?.before ? all.findIndex((s) => s.signature === opts.before) + 1 : 0;
        return all.slice(from, from + (opts?.limit ?? 1_000));
      },
    }),
    // A read that does not allow version 1 transactions is refused, as the RPC refuses it for one (-32015).
    getTransaction: (s: string, opts?: { maxSupportedTransactionVersion?: number }) => ({
      send: async () => {
        if (opts?.maxSupportedTransactionVersion !== 1) throw new Error("-32015: Transaction version (1) is not supported by the requesting client");
        reads.tx++;
        const i = Number(s.slice(3));
        const t = now()[i];
        return t ? { slot: slotOf(t, i), meta: { err: t.err ?? null, logMessages: t.logs } } : null;
      },
    }),
    getAccountInfo: () => ({
      send: async () => {
        reads.accounts++;
        if (accountError) throw accountError;
        const value = account ? { data: [Buffer.from(account).toString("base64"), "base64"], owner: PROGRAM, lamports: 1n, executable: false, space: BigInt(account.length), rentEpoch: 0n } : null;
        return { context: { slot: 1n }, value };
      },
    }),
  };
  return { rpc: rpc as never, reads };
}

describe("a pull read back from its history", () => {
  it("reads the payment and the draw, and verifies them", async () => {
    // The second CollectibleDrawn is missing, because the chain truncated the log.
    const { rpc } = fakeHistoryRpc([{ logs: paid(2) }, { logs: drawn }, { logs: settledB }]);
    const r = (await fetchPullResult(rpc, request))!;
    expect(r.id).toBe(9n);
    expect(r.collectibles).toEqual([collectibleA, collectibleB]); // the dropped CollectibleDrawn, from the settlement
    expect(verifyPull(r, unhex(seed.publicKey)).valid).toBe(true);
  });

  it("ignores events another program printed, and failed transactions", async () => {
    const forged = programData(getPullDrawnEventEncoder().encode({ id: 9n, proof: new Uint8Array(80).fill(7) }));
    const { rpc } = fakeHistoryRpc([
      { logs: paid(2) },
      { logs: inProgram(OTHER_PROGRAM, [forged]) }, // another program printing the program's event bytes
      { logs: drawn, err: { InstructionError: [0, "Custom"] } }, // failed, so not real
      { logs: drawn },
      { logs: settledB },
    ]);
    const r = (await fetchPullResult(rpc, request))!;
    expect(Buffer.from(r.proof!).equals(Buffer.from(unhex(seed.proof)))).toBe(true);
  });
});

describe("a pull's history, bounded", () => {
  it("stops once complete, and reads at most maxTransactions however many mention the address", async () => {
    const lots: Tx[] = Array(500).fill({ logs: spam });
    const complete = fakeHistoryRpc([{ logs: paid(2) }, { logs: drawn }, { logs: settledB }, ...lots]);
    await fetchPullResult(complete.rpc, request);
    expect(complete.reads.tx).toBe(3); // complete after the settlement, so the spam after it is never read
    const flooded = fakeHistoryRpc([{ logs: paid(2) }, ...lots, { logs: drawn }]);
    await fetchPullResult(flooded.rpc, request, { maxTransactions: 50 });
    expect(flooded.reads.tx).toBeLessThanOrEqual(50);
  });

  it("finds the payment past 5,000 signatures", async () => {
    const { rpc } = fakeHistoryRpc([{ logs: paid(1) }, ...Array(6_000).fill({ logs: spam }), { logs: drawn }]);
    const r = await fetchPullResult(rpc, request, { maxTransactions: 3 });
    expect(r?.id).toBe(9n);
  });

  it("tells a history too long from no pull at all", async () => {
    const { rpc } = fakeHistoryRpc([{ logs: paid(1) }, ...Array(1_500).fill({ logs: spam })]);
    const e = await failure(fetchPullResult(rpc, request, { maxSignatures: 1_000 }));
    expect(e.code).toBe("HISTORY_TOO_LONG");
    expect(await fetchPullResult(fakeHistoryRpc([{ logs: spam }]).rpc, request)).toBeNull();
  });

  it("reads known payment and draw signatures with no history search", async () => {
    const s = fakeHistoryRpc([{ logs: paid(1) }, ...Array(3_000).fill({ logs: spam }), { logs: drawn }]);
    const r = (await fetchPullResult(s.rpc, request, { signatures: { paidIn: "sig000000" as Signature, drawnIn: "sig003001" as Signature } }))!;
    expect(isPullComplete(r)).toBe(true);
    expect(r.paidIn).toBe("sig000000");
    expect(r.paidSlot).toBe(100n);
    expect(s.reads.lists).toBe(0);
    expect(s.reads.tx).toBe(2);
  });
});

describe("waiting for a draw", () => {
  const drawnAccount = () => pullBytes(player, [collectibleA], { id: 9n });

  it("does not return a pull filled from the account while the history lags: it reads the history again until the proof is in", async () => {
    // The account shows it drawn; the signature index lists only the payment for the first reads.
    let lists = 0;
    const { rpc } = fakeHistoryRpc(() => (++lists < 3 ? [{ logs: paid(1) }] : [{ logs: paid(1) }, { logs: drawn }]), { account: drawnAccount() });
    const pull = await waitForDraw(rpc, request, { timeoutMs: 20_000, intervalMs: 50 });
    expect(isPullComplete(pull)).toBe(true);
    expect(pull.proof).not.toBeNull();
    expect(verifyPull(pull, unhex(seed.publicKey)).valid).toBe(true);
    expect(lists).toBeGreaterThanOrEqual(3);
  });

  it("ends as TIMEOUT saying the history lags, with what it read, when the proof never shows", async () => {
    const { rpc } = fakeHistoryRpc([{ logs: paid(1) }], { account: drawnAccount() });
    const e = await failure(waitForDraw(rpc, request, { timeoutMs: 600, intervalMs: 100 }));
    expect(e.code).toBe("TIMEOUT");
    expect(e.message).toMatch(/drawn, but the RPC's history does not show its proof yet/);
    expect((e.context.pull as PullResult).status).toBe("drawn");
  });

  it("surfaces an RPC that refuses or keeps failing, not a TIMEOUT saying there is no pull", async () => {
    const forbidden = new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { statusCode: 403, message: "Forbidden", headers: new Headers() });
    const refused = fakeHistoryRpc([], { accountError: forbidden });
    expect(await failure(waitForDraw(refused.rpc, request, { timeoutMs: 10_000 }))).toBe(forbidden);
    expect(refused.reads.accounts).toBe(1);
    const limited = new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { statusCode: 429, message: "Too Many Requests", headers: new Headers() });
    const busy = fakeHistoryRpc([], { accountError: limited });
    expect(await failure(waitForDraw(busy.rpc, request, { timeoutMs: 20_000, intervalMs: 10 }))).toBe(limited);
    expect(busy.reads.accounts).toBe(5);
  });
});
