// createSender's confirmation, offline: a transaction a lagging node cannot
// see is looked up again before it is called expired, and only a node past
// the expiry may say so; an expired one is sent again at a higher fee; the
// subscription path ends the same way, within a deadline; an abort stops
// it; a batch too large for version 0 is never sent there; a wallet that
// only signs and sends is used as one; options are checked; and the
// many-builders' batches are packed again for a wallet that signs version 0.
// Once a transaction went out, no failure of the RPC or of the subscriptions
// hides its signature (the scripted chain at the end, and its seeded loop).
import { describe, expect, it, vi } from "vitest";
import {
  AccountRole, generateKeyPairSigner, getBase58Decoder, getBase58Encoder, getBase64Encoder, getSolanaErrorFromTransactionError, getTransactionDecoder, isSolanaError,
  LEGACY_TRANSACTION_SIZE_LIMIT, SolanaError, SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, SOLANA_ERROR__RPC_SUBSCRIPTIONS__CHANNEL_CONNECTION_CLOSED, SOLANA_ERROR__RPC_SUBSCRIPTIONS__CHANNEL_FAILED_TO_CONNECT,
  type Instruction, type TransactionSendingSigner,
} from "@solana/kit";
import {
  createSender, isUserRejection, isVGachaError, sendBatches, transactionVersionFor, type SendOptions, type VGachaError,
} from "../src/index.js";
import { failure, mulberry32 } from "./helpers.js";
import { OTHER_PROGRAM } from "./pool-fixture.js";
import { addresses, decodeWire, fakeSendRpc, instruction, versionZeroOnly } from "./send-fixture.js";

/** Instructions writing `n` distinct accounts: within 4,096 bytes, past 1,232 for n of 40. */
const wide = async (n: number): Promise<Instruction> => ({ programAddress: OTHER_PROGRAM, accounts: (await addresses(n)).map((a) => ({ address: a, role: AccountRole.WRITABLE })), data: new Uint8Array(8) });

/** Subscriptions that never notify (`confirm` false) or confirm the signature at once. */
function subscriptions({ confirm = false } = {}) {
  const never = { [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<never>>(() => {}) }) };
  const once = (value: unknown) => ({
    [Symbol.asyncIterator]: () => {
      let done = false;
      return { next: async (): Promise<IteratorResult<unknown>> => { if (done) return new Promise(() => {}); done = true; return { done: false, value }; } };
    },
  });
  return {
    signatureNotifications: () => ({ subscribe: async () => (confirm ? once({ context: { slot: 1n }, value: { err: null } }) : never) }),
    slotNotifications: () => ({ subscribe: async () => never }),
  } as never;
}

describe("after the blockhash expired (polling)", () => {
  it("returns the signature when the history shows it landed, though a lagging node said nothing", async () => {
    const { rpc, counts } = fakeSendRpc([], [], { pending: true, blockHeight: 101n, history: () => ({ confirmationStatus: "confirmed", err: null, slot: 5n }) });
    const signature = await createSender({ rpc })([instruction()], await generateKeyPairSigner(), { attempts: 1 });
    expect(signature).toBeTypeOf("string");
    expect(counts().sends).toBe(1);
  });

  it("does not call it expired while the node answering is behind the slot that showed the expiry", async () => {
    // Expiry seen at slot 50; the history's node is at slot 10 and keeps saying nothing.
    const { rpc, historyReads } = fakeSendRpc([], [], { pending: true, blockHeight: 101n, expirySlot: 50n, historySlot: 10n });
    const e = await failure(createSender({ rpc })([instruction()], await generateKeyPairSigner(), { attempts: 1 }));
    expect(e.code).toBe("TIMEOUT");
    expect(e.message).toMatch(/look it up before sending again/);
    expect(historyReads()).toBeGreaterThan(1);
  });

  it("sends the same instructions again when it expired, the fee read again and raised each time, within the ceiling", async () => {
    const { rpc, sent, feeQueries } = fakeSendRpc([], [], { pending: true, blockHeight: 101n, fees: [4_000, 4_000, 4_000] });
    const e = await failure(createSender({ rpc })([instruction()], await generateKeyPairSigner(), { version: 0, priorityFee: "auto", attempts: 3 }));
    expect(e.code).toBe("TRANSACTION_EXPIRED");
    expect(sent.map((w) => decodeWire(w).price)).toEqual([4_000n, 6_000n, 9_000n]); // x1.5 per expired attempt
    expect(feeQueries).toHaveLength(3); // read again for each
    // A ceiling bounds it; a factor of 1 keeps it.
    const capped = fakeSendRpc([], [], { pending: true, blockHeight: 101n, fees: [4_000] });
    await failure(createSender({ rpc: capped.rpc })([instruction()], await generateKeyPairSigner(), { version: 0, priorityFee: "auto", maxPriorityFee: 5_000n }));
    expect(capped.sent.map((w) => decodeWire(w).price)).toEqual([4_000n, 5_000n, 5_000n]);
    const flat = fakeSendRpc([], [], { pending: true, blockHeight: 101n, fees: [4_000] });
    await failure(createSender({ rpc: flat.rpc })([instruction()], await generateKeyPairSigner(), { version: 0, priorityFee: "auto", feeEscalation: 1 }));
    expect(flat.sent.map((w) => decodeWire(w).price)).toEqual([4_000n, 4_000n, 4_000n]);
  });

  it("never raises the fee after a transaction that landed and failed", async () => {
    const outOfCompute = { err: { InstructionError: [1, "ProgramFailedToComplete"] }, logs: ["Program X failed: exceeded CUs meter at BPF instruction"] };
    const { rpc, sent } = fakeSendRpc([], [outOfCompute], { fees: [4_000] });
    await createSender({ rpc })([instruction()], await generateKeyPairSigner(), { version: 0, priorityFee: "auto" });
    expect(sent.map((w) => decodeWire(w).price)).toEqual([4_000n, 4_000n]); // measured and sent again, at the same fee
  });

  it("gives up at the deadline, saying it may still land", async () => {
    const { rpc } = fakeSendRpc([], [], { pending: true });
    const e = await failure(createSender({ rpc })([instruction()], await generateKeyPairSigner(), { timeoutMs: 500 }));
    expect(e.code).toBe("TIMEOUT");
    expect(e.message).toMatch(/may still land/);
  });

  it("stops when aborted: nothing goes out before, ABORTED with the signature after", async () => {
    const before = fakeSendRpc([], [], { pending: true });
    const ctl = new AbortController();
    ctl.abort();
    const e = await failure(createSender({ rpc: before.rpc })([instruction()], await generateKeyPairSigner(), { abortSignal: ctl.signal }));
    expect(e.code).toBe("ABORTED");
    expect(before.counts().sends).toBe(0);
    const after = fakeSendRpc([], [], { pending: true });
    const late = new AbortController();
    setTimeout(() => late.abort(), 300);
    const e2 = await failure(createSender({ rpc: after.rpc })([instruction()], await generateKeyPairSigner(), { abortSignal: late.signal }));
    expect(e2.code).toBe("ABORTED");
    expect(e2.context.signature).toBeTypeOf("string");
    expect(after.counts().sends).toBe(1);
  });

  it("sends with skipPreflight and waits for the commitment asked for", async () => {
    const { rpc, sendOptions } = fakeSendRpc([]);
    await createSender({ rpc })([instruction()], await generateKeyPairSigner(), { skipPreflight: true });
    expect(sendOptions[0]).toMatchObject({ skipPreflight: true, encoding: "base64" });
    // "confirmed" is not "finalized", so it waits, then gives up at its deadline.
    const e = await failure(createSender({ rpc: fakeSendRpc([]).rpc })([instruction()], await generateKeyPairSigner(), { commitment: "finalized", timeoutMs: 400 }));
    expect(e.code).toBe("TIMEOUT");
  });
});

describe("sending through subscriptions", () => {
  it("confirms through the signature subscription", async () => {
    const { rpc, sent } = fakeSendRpc([]);
    const signature = await createSender({ rpc, rpcSubscriptions: subscriptions({ confirm: true }) })([instruction()], await generateKeyPairSigner());
    expect(signature).toBeTypeOf("string");
    expect(sent).toHaveLength(1);
  });

  it("maps the blockhash's expiry to TRANSACTION_EXPIRED after looking it up, not Kit's raw error", async () => {
    const { rpc, historyReads } = fakeSendRpc([], [], { pending: true, blockHeight: 101n });
    const e = await failure(createSender({ rpc, rpcSubscriptions: subscriptions() })([instruction()], await generateKeyPairSigner(), { attempts: 1 }));
    expect(isVGachaError(e, "TRANSACTION_EXPIRED")).toBe(true);
    expect(historyReads()).toBe(1);
    // It landed after all, and the history says so.
    const landed = fakeSendRpc([], [], { pending: true, blockHeight: 101n, history: () => ({ confirmationStatus: "confirmed", err: null }) });
    expect(await createSender({ rpc: landed.rpc, rpcSubscriptions: subscriptions() })([instruction()], await generateKeyPairSigner())).toBeTypeOf("string");
  });

  it("gives up within the deadline (Kit's own wait has none)", async () => {
    const { rpc } = fakeSendRpc([], [], { pending: true });
    const started = Date.now();
    const e = await failure(createSender({ rpc, rpcSubscriptions: subscriptions() })([instruction()], await generateKeyPairSigner(), { timeoutMs: 400 }));
    expect(e.code).toBe("TIMEOUT");
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});

describe("what fits after the fallback to version 0", () => {
  it("throws REPACK_AT_V0 with the instructions, before measuring at version 0, for a batch packed for version 1", async () => {
    const ix = await wide(40); // fits 4,096 bytes, not 1,232
    const ledger = await versionZeroOnly();
    const { rpc, counts } = fakeSendRpc([]);
    const e = await failure(createSender({ rpc })([ix], ledger));
    expect(e.code).toBe("REPACK_AT_V0");
    expect(e.context.instructions).toEqual([ix]);
    expect(e.context.size as number).toBeGreaterThan(LEGACY_TRANSACTION_SIZE_LIMIT);
    expect(counts()).toEqual({ simulations: 1, sends: 0 }); // the version 1 measurement only
    expect(ledger.attempts).toEqual([1]);
  });

  it("refuses instructions too large for their version before simulating them", async () => {
    const { rpc, counts } = fakeSendRpc([]);
    const e = await failure(createSender({ rpc })([await wide(40)], await generateKeyPairSigner(), { version: 0 }));
    expect(e.code).toBe("TOO_LARGE");
    expect(counts().simulations).toBe(0);
  });

  it("packs a many-builder's batches again for version 0 when the wallet cannot sign version 1 (sendBatches)", async () => {
    const ledger = await versionZeroOnly();
    const [a, b] = [await wide(20), await wide(20)];
    const { rpc, sent } = fakeSendRpc([]);
    const send = createSender({ rpc });
    const asked: number[] = [];
    // A builder: both in one transaction at version 1, one each at version 0.
    const build = async ({ version }: { version: 0 | 1 }) => { asked.push(version); return { transactions: version === 1 ? [[a, b]] : [[a], [b]], skipped: [] }; };
    const out = await sendBatches({ send, feePayer: ledger, build });
    expect(asked).toEqual([1, 0]);
    expect(out.version).toBe(0);
    expect(out.signatures).toHaveLength(2);
    expect(sent.map((w) => decodeWire(w).version)).toEqual([0, 0]);
    // A refusal by the person is not packed again.
    const declined = await versionZeroOnly({ reject: true });
    const e = await failure(sendBatches({ send: createSender({ rpc: fakeSendRpc([]).rpc }), feePayer: declined, build }));
    expect(isUserRejection(e)).toBe(true);
  });
});

describe("wallets that sign and send themselves", () => {
  it("uses a sending-only signer to sign and send, confirms by polling, and never retries it at version 0", async () => {
    const inner = await generateKeyPairSigner();
    const versions: number[] = [];
    const wallet: TransactionSendingSigner = {
      address: inner.address,
      signAndSendTransactions: async (txs) => txs.map((tx) => { versions.push(tx.messageBytes[0]! & 0x7f); return new Uint8Array(64).fill(7) as never; }),
    };
    const { rpc, counts } = fakeSendRpc([]);
    const signature = await createSender({ rpc })([instruction()], wallet);
    expect(getBase58Encoder().encode(signature)).toEqual(new Uint8Array(64).fill(7));
    expect(versions).toEqual([1]);
    expect(counts().sends).toBe(0); // the wallet sent it
    // It fails for another reason, so it is not retried at version 0 (it may have been sent).
    const failing: TransactionSendingSigner = { address: inner.address, signAndSendTransactions: async () => { throw new Error("the wallet's RPC refused it"); } };
    const e = await failure(createSender({ rpc: fakeSendRpc([]).rpc })([instruction()], failing));
    expect(e.code).toBe("SIGNING_FAILED");
  });

  it("does not retry at version 0 a transaction missing a signer's signature", async () => {
    const payer = await generateKeyPairSigner();
    const other = await generateKeyPairSigner();
    const ix: Instruction = { programAddress: OTHER_PROGRAM, accounts: [{ address: other.address, role: AccountRole.READONLY_SIGNER }], data: new Uint8Array(1) };
    const { rpc, counts } = fakeSendRpc([]);
    const e = await failure(createSender({ rpc })([ix], payer));
    expect(e.code).toBe("SIGNING_FAILED");
    expect(e.message).toMatch(new RegExp(other.address));
    expect(counts().simulations).toBe(1);
  });

  it("reads the versions of the feature the wallet signs with", () => {
    const wallet = { features: { "solana:signTransaction": { supportedTransactionVersions: ["legacy", 0] }, "solana:signAndSendTransaction": { supportedTransactionVersions: ["legacy", 0, 1] } } };
    expect(transactionVersionFor(wallet)).toBe(0); // signTransaction, the default when present
    expect(transactionVersionFor(wallet, "solana:signAndSendTransaction")).toBe(1);
    // A feature without a list says nothing, and the other feature's list is not borrowed.
    expect(transactionVersionFor({ features: { "solana:signTransaction": {}, "solana:signAndSendTransaction": { supportedTransactionVersions: [0, 1] } } })).toBe(0);
    expect(transactionVersionFor({ features: { "solana:signAndSendTransaction": { supportedTransactionVersions: [0, 1] } } })).toBe(1);
  });

  it("knows a person closing or cancelling the prompt without code 4001", () => {
    for (const text of ["Transaction cancelled", "Popup closed", "User closed the modal", "Request was cancelled", "The user closed the window", "Plugin Closed", "UserRefusedOnDevice"]) {
      expect(isUserRejection(new Error(text)), text).toBe(true);
    }
    expect(isUserRejection(new Error("Transaction version 1 is not supported"))).toBe(false);
    expect(isUserRejection(new Error("WebSocket connection closed"))).toBe(false);
  });
});

describe("options", () => {
  it("refuses a priority fee it cannot use, before anything is read", async () => {
    const payer = await generateKeyPairSigner();
    for (const priorityFee of [1.5, -1, Number.NaN, "fast", 2n ** 64n]) {
      const { rpc, counts } = fakeSendRpc([]);
      const e = await failure(createSender({ rpc })([instruction()], payer, { priorityFee: priorityFee as never }));
      expect(e.code, String(priorityFee)).toBe("INVALID_OPTIONS");
      expect(counts().simulations).toBe(0);
    }
    for (const options of [{ minPriorityFee: 10n, maxPriorityFee: 5n }, { feeEscalation: 0.5 }, { attempts: 0 }, { timeoutMs: -1 }, { commitment: "processed" }]) {
      expect((await failure(createSender({ rpc: fakeSendRpc([]).rpc })([instruction()], payer, options as never))).code).toBe("INVALID_OPTIONS");
    }
  });
});

// ------------------------------------------------------------------ after it went out

const SLOT_MS = 400;
type Fault = "429" | "network";
/** What a scripted chain does with one transaction, in slots and milliseconds counted from when it is sent. */
type Script = {
  /** Slots until it is in a block (confirmed from the next slot); null when it never lands. */
  lands?: number | null;
  /** The transaction's error when it lands. */
  err?: unknown;
  /** Slots its blockhash stays valid for (by default it never expires here). */
  validFor?: number;
  /** One read's answer, by its kind and count: a fault, or how many slots behind its node is (default 0, the truth). */
  reply?: (read: "status" | "history" | "epoch", call: number) => Fault | number | undefined;
  /** sendTransaction refuses with `refusal` (a preflight, nothing sent), or sends and never answers (`hangs`). */
  refusal?: unknown;
  hangs?: boolean;
  /**
   * The subscription channel: none (polling), "live", "deaf" (slots tick but
   * the signature's notification never comes), "silent" (connected, nothing
   * arrives), "refused" (it does not connect), or closed after so many ms.
   */
  channel?: "live" | "deaf" | "silent" | "refused" | { closesAfter: number };
  /** The caller aborts this many ms after the transaction is handed to the RPC. */
  abortAfter?: number;
};

const http429 = () => new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { statusCode: 429, message: "Too Many Requests", headers: new Headers() });
const PROGRAM_ERROR = { InstructionError: [0, { Custom: 6001 }] };
const signatureOf = (wire: string) => getBase58Decoder().decode(Object.values(getTransactionDecoder().decode(getBase64Encoder().encode(wire)).signatures)[0]!);

/** A chain that treats one transaction as `script` says, and answers every read from it (or with the fault told). */
function chain(script: Script) {
  const sent: string[] = [];
  const reads = { status: 0, history: 0, epoch: 0 };
  const abort = new AbortController();
  let handed = false;
  let sentAt = 0;
  let closesAt = Infinity;
  const slot = (behind = 0) => Math.floor(Date.now() / SLOT_MS) - behind;
  const landSlot = () => (script.lands == null ? Infinity : sentAt + script.lands);
  const lastValidSlot = () => sentAt + (script.validFor ?? 1_000_000);
  /** What a node at slot `at` knows of it: nothing before it lands, processed in its slot, confirmed after. */
  const statusAt = (at: number) => (at < landSlot() ? null : { slot: BigInt(landSlot()), err: script.err ?? null, confirmationStatus: at > landSlot() ? "confirmed" : "processed" });
  const reply = <T>(value: T) => ({ send: async () => value });
  const read = <T>(kind: keyof typeof reads, truth: (at: number) => T) => ({
    send: async () => {
      const call = ++reads[kind];
      const how = script.reply?.(kind, call);
      if (how === "429") throw http429();
      if (how === "network") throw new TypeError("fetch failed");
      return truth(slot(how ?? 0));
    },
  });
  const rpc = {
    getLatestBlockhash: () => reply({ context: { slot: 1n }, value: { blockhash: "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM", lastValidBlockHeight: 100n } }),
    simulateTransaction: () => reply({ context: { slot: 1n }, value: { err: null, logs: [], unitsConsumed: 40_000n, loadedAccountsDataSize: 99_000 } }),
    sendTransaction: (wire: string) => ({
      send: async (config?: { abortSignal?: AbortSignal }) => {
        handed = true;
        if (script.abortAfter != null) setTimeout(() => abort.abort(new Error("the person left")), script.abortAfter);
        if (script.refusal) throw script.refusal;
        if (!sent.length) sentAt = slot();
        sent.push(wire);
        if (script.hangs) await new Promise((_, reject) => config?.abortSignal?.addEventListener("abort", () => reject(config.abortSignal!.reason)));
        return signatureOf(wire);
      },
    }),
    getSignatureStatuses: (_signatures: unknown, opts?: { searchTransactionHistory?: boolean }) =>
      read(opts?.searchTransactionHistory ? "history" : "status", (at) => ({ context: { slot: BigInt(at) }, value: [statusAt(at)] })),
    // The block height passes 100 (the blockhash's last valid one) in the slot after `lastValidSlot`.
    getEpochInfo: () => read("epoch", (at) => ({ absoluteSlot: BigInt(at), blockHeight: 100n - BigInt(lastValidSlot() - at) })),
    getTransaction: () => reply({ meta: { logMessages: [] } }),
  };
  /** A stream of the channel: it gives what `poll` has, fails when the channel closes, and ends on the abort. */
  const stream = <T>(poll: () => T | undefined) => ({
    subscribe: async ({ abortSignal }: { abortSignal: AbortSignal }) => {
      if (script.channel === "refused") throw new SolanaError(SOLANA_ERROR__RPC_SUBSCRIPTIONS__CHANNEL_FAILED_TO_CONNECT, { errorEvent: new Event("error") });
      if (typeof script.channel === "object" && closesAt === Infinity) closesAt = Date.now() + script.channel.closesAfter;
      const next = () => new Promise<IteratorResult<T>>((resolve, reject) => {
        const look = () => {
          if (abortSignal.aborted) return resolve({ done: true, value: undefined });
          if (Date.now() >= closesAt) return reject(new SolanaError(SOLANA_ERROR__RPC_SUBSCRIPTIONS__CHANNEL_CONNECTION_CLOSED, {}));
          const value = script.channel === "silent" ? undefined : poll();
          if (value !== undefined) return resolve({ done: false, value });
          setTimeout(look, 100);
        };
        look();
      });
      return { [Symbol.asyncIterator]: () => ({ next }) };
    },
  });
  let lastSlot = 0;
  const rpcSubscriptions = script.channel ? {
    signatureNotifications: () => stream(() => {
      const status = script.channel === "deaf" ? null : statusAt(slot());
      return status?.confirmationStatus === "confirmed" ? { context: { slot: BigInt(slot()) }, value: { err: status.err } } : undefined;
    }),
    slotNotifications: () => stream(() => (slot() > lastSlot ? { slot: BigInt(lastSlot = slot()) } : undefined)),
  } : undefined;
  return { rpc: rpc as never, rpcSubscriptions: rpcSubscriptions as never, sent, reads, abortSignal: abort.signal, handed: () => handed };
}

type Played = ReturnType<typeof chain> & { signature?: string; error?: unknown; took: number };

/**
 * Send one transaction to each scripted chain, all on a clock the test moves
 * (no send waits in real time, and the same scripts play the same way), and
 * resolve with how each ended and what its chain saw. The clock only moves
 * once every transaction is with its RPC, so signing takes none of it.
 */
async function play(cases: { script: Script; options?: SendOptions }[]): Promise<Played[]> {
  const payer = await generateKeyPairSigner();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: 1_800_000_000_000 });
  try {
    const started = Date.now();
    let pending = cases.length;
    const runs = cases.map(({ script, options }) => {
      const run: Played = { ...chain(script), took: 0 };
      createSender({ rpc: run.rpc, rpcSubscriptions: run.rpcSubscriptions })([instruction()], payer, { attempts: 1, ...options, abortSignal: run.abortSignal })
        .then((signature) => { run.signature = signature; }, (error: unknown) => { run.error = error ?? new Error("rejected with nothing"); })
        .finally(() => { run.took = Date.now() - started; pending--; });
      return run;
    });
    const began = performance.now();
    for (let steps = 0; pending;) {
      await new Promise((r) => setImmediate(r)); // what is ready runs
      if (runs.every((r) => r.handed() || r.signature || r.error)) {
        // 250 s on the clock, past any deadline here.
        if (++steps > 5_000) throw new Error(`${pending} sends never ended`);
        vi.advanceTimersByTime(50);
      } else if (performance.now() - began > 30_000) throw new Error(`${pending} sends never reached their RPC`);
    }
    return runs;
  } finally {
    vi.useRealTimers();
  }
}
const playOne = async (script: Script, options?: SendOptions) => (await play([{ script, options }]))[0]!;
const codeOf = (e: unknown) => (isVGachaError(e) ? e.code : e);

describe("once it went out, a failing RPC or channel never hides it", () => {
  it("costs a send that works no more reads and no more time than before", async () => {
    // Through the subscriptions: one status read and one of the block height, as Kit's wait makes them.
    const live = await playOne({ lands: 1, channel: "live" });
    expect(live.signature).toBe(signatureOf(live.sent[0]!));
    expect([live.sent.length, live.reads, live.took]).toEqual([1, { status: 1, history: 0, epoch: 1 }, 800]);
    // By polling: every 200 ms until it is confirmed, the block height once.
    const polled = await playOne({ lands: 1 });
    expect(polled.signature).toBe(signatureOf(polled.sent[0]!));
    expect([polled.sent.length, polled.reads, polled.took]).toEqual([1, { status: 5, history: 0, epoch: 1 }, 800]);
  });

  it("reads the status again after a 429 while polling, and resolves with the signature", async () => {
    const run = await playOne({ lands: 3, reply: (read, call) => (read === "status" && call === 2 ? "429" : undefined) });
    expect(run.error).toBeUndefined();
    expect(run.signature).toBe(signatureOf(run.sent[0]!));
    expect(run.sent).toHaveLength(1);
    expect(run.reads.status).toBeGreaterThan(2);
    // A fetch that fails is the same.
    const offline = await playOne({ lands: 3, reply: (read, call) => (read === "status" && call <= 2 ? "network" : undefined) });
    expect(offline.signature).toBe(signatureOf(offline.sent[0]!));
    expect(offline.sent).toHaveLength(1);
  });

  it("answers TIMEOUT with the signature when the RPC fails every read until the deadline, backing off", async () => {
    const run = await playOne({ lands: 2, reply: (_read, call) => (call % 2 ? "429" : "network") }, { timeoutMs: 4_000 });
    expect(codeOf(run.error)).toBe("TIMEOUT");
    expect((run.error as VGachaError).context.signature).toBe(signatureOf(run.sent[0]!));
    expect((run.error as VGachaError).cause).toBeInstanceOf(Error); // the RPC's last failure, to tell why
    expect(run.sent).toHaveLength(1);
    // 250 ms, 500 ms, 1 s, then every 2 s, so a failing RPC is not asked 5 times a second.
    expect(run.reads.status + run.reads.history).toBeLessThanOrEqual(6);
    expect(run.took).toBeLessThan(4_500);
    // sendTransaction itself never answers. It may have gone out, so the deadline looks it up and names it.
    for (const channel of [undefined, "live"] as const) {
      const lost = await playOne({ lands: null, hangs: true, channel }, { timeoutMs: 2_000 });
      expect(codeOf(lost.error), String(channel)).toBe("TIMEOUT");
      expect((lost.error as VGachaError).context.signature).toBe(signatureOf(lost.sent[0]!));
      const there = await playOne({ lands: 2, hangs: true, channel }, { timeoutMs: 2_000 });
      expect(there.signature, String(channel)).toBe(signatureOf(there.sent[0]!));
    }
  });

  it("polls when the subscription channel does not connect, and resolves once it lands", async () => {
    const run = await playOne({ lands: 2, channel: "refused" });
    expect(run.error).toBeUndefined();
    expect(run.signature).toBe(signatureOf(run.sent[0]!));
    expect(run.sent).toHaveLength(1);
  });

  it("polls when the channel closes during the wait, and resolves when it lands later", async () => {
    const run = await playOne({ lands: 6, channel: { closesAfter: 600 } });
    expect(run.error).toBeUndefined();
    expect(run.signature).toBe(signatureOf(run.sent[0]!));
    expect(run.sent).toHaveLength(1);
    expect(run.took).toBeGreaterThan(600);
    // A read Kit's wait makes fails (429), and it is polled all the same, though the channel is fine.
    const limited = await playOne({ lands: 2, channel: "deaf", reply: (_read, call) => (call === 1 ? "429" : undefined) });
    expect(limited.signature).toBe(signatureOf(limited.sent[0]!));
  });

  it("still throws the program's error of a preflight, with nothing sent and nothing read", async () => {
    const refusal = new SolanaError(SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE, {
      accounts: null, logs: ["Program log: AnchorError occurred. Error Code: StaleNonce."], unitsConsumed: 1_000n, cause: getSolanaErrorFromTransactionError(PROGRAM_ERROR),
    } as never);
    for (const channel of [undefined, "live", "refused"] as const) {
      const run = await playOne({ refusal, channel });
      expect(run.error, String(channel)).toBe(refusal);
      expect(run.sent).toHaveLength(0);
      expect(run.reads).toEqual({ status: 0, history: 0, epoch: 0 });
    }
  });

  it("still throws the transaction's own error when it lands and fails", async () => {
    for (const channel of [undefined, "live", "deaf", "refused"] as const) {
      const run = await playOne({ lands: 1, err: PROGRAM_ERROR, channel, reply: (read, call) => (read === "status" && call === 2 ? "429" : undefined) });
      expect(isSolanaError(run.error, SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM), String(channel)).toBe(true);
      expect((run.error as { context: { code: number } }).context.code).toBe(6001);
      expect(run.sent).toHaveLength(1);
    }
  });

  it("still stops on the caller's abort with ABORTED and the signature, a failing RPC or not", async () => {
    const failing = (_read: string, call: number): Fault | undefined => (call > 1 ? "network" : undefined);
    for (const script of [
      { abortAfter: 700 }, { abortAfter: 700, channel: "live" }, { abortAfter: 700, reply: failing }, { abortAfter: 700, channel: "refused", reply: failing },
      { abortAfter: 300, hangs: true }, { abortAfter: 300, hangs: true, channel: "live" }, // stopped while it was going out
    ] as Script[]) {
      const run = await playOne({ lands: null, ...script }, { timeoutMs: 10_000 });
      expect(codeOf(run.error), JSON.stringify(script)).toBe("ABORTED");
      expect((run.error as VGachaError).context.signature).toBe(signatureOf(run.sent[0]!));
      expect((run.error as VGachaError).cause).toEqual(new Error("the person left"));
      expect(run.took).toBeLessThan(1_000); // at once, not after the wait between two reads
    }
  });

  it("sends nothing when the caller aborts while the wallet signs", async () => {
    const inner = await generateKeyPairSigner();
    const ctl = new AbortController();
    const slow = { address: inner.address, signTransactions: (txs: Parameters<typeof inner.signTransactions>[0]) => { ctl.abort(); return inner.signTransactions(txs); } };
    for (const rpcSubscriptions of [undefined, subscriptions({ confirm: true })]) {
      const { rpc, counts } = fakeSendRpc([]);
      const e = await failure(createSender({ rpc, rpcSubscriptions })([instruction()], slow, { abortSignal: ctl.signal }));
      expect(e.code).toBe("ABORTED");
      expect(e.context.signature).toBeUndefined();
      expect(counts().sends).toBe(0);
    }
  });

  it("proves an expiry through a flaky RPC, and never from a failed or a lagging read", async () => {
    // Never landed. The expiry's read and the history's each fail first, and it is expired all the same, the signature with it.
    const flaky = (read: string, call: number): Fault | undefined => (read !== "status" && call === 1 ? (read === "epoch" ? "429" : "network") : undefined);
    for (const channel of [undefined, "live", "refused"] as const) {
      const run = await playOne({ lands: null, validFor: 3, channel, reply: flaky });
      expect(codeOf(run.error), String(channel)).toBe("TRANSACTION_EXPIRED");
      expect((run.error as VGachaError).context.signature).toBe(signatureOf(run.sent[0]!));
      expect(run.sent).toHaveLength(1);
    }
    // It landed in its last valid slot, and the nodes answering are behind it or failing, so it is never called expired.
    for (const channel of [undefined, "deaf", "refused"] as const) {
      const behind = await playOne({ lands: 3, validFor: 3, channel, reply: (read, call) => (read === "status" ? 8 : call % 2 ? "429" : call < 6 ? 6 : 0) });
      expect(behind.error, String(channel)).toBeUndefined();
      expect(behind.signature).toBe(signatureOf(behind.sent[0]!));
    }
    // Kit's wait saw the expiry, and the node asked for its slot is behind it, as is the history's, so its slot proves nothing.
    const lagging = await playOne({ lands: 5, validFor: 5, channel: "deaf", reply: (read, call) => (read === "epoch" && call === 3 ? 4 : read === "history" ? 3 : 0) });
    expect(lagging.error).toBeUndefined();
    expect(lagging.signature).toBe(signatureOf(lagging.sent[0]!));
    expect(lagging.reads.epoch).toBeGreaterThanOrEqual(3);
    // The history fails until the deadline: TIMEOUT with the signature, not expired (nothing proved it).
    const dark = await playOne({ lands: null, validFor: 3, reply: (read) => (read === "history" ? "network" : undefined) }, { timeoutMs: 6_000 });
    expect(codeOf(dark.error)).toBe("TIMEOUT");
    expect((dark.error as VGachaError).context.signature).toBe(signatureOf(dark.sent[0]!));
  });

  it("ends one of six ways whatever the RPC and the channel do (seeded, 3,000 sends)", async () => {
    const refusal = new Error("preflight", { cause: getSolanaErrorFromTransactionError(PROGRAM_ERROR) });
    const scriptOf = (seed: number) => {
      const random = mulberry32(seed); // the same seed plays the same sends
      const upTo = (n: number) => Math.floor(random() * n);
      const validFor = random() < 0.4 ? 2 + upTo(9) : undefined;
      let lands: number | null = random() < 0.15 ? null : upTo(13);
      if (lands != null && validFor != null && lands > validFor) lands = null; // past its expiry it cannot land
      const faults = [0, 0.1, 0.3, 0.6, 1][upTo(5)]!;
      const channels = [undefined, undefined, "live", "deaf", "silent", "refused", { closesAfter: upTo(3_000) }] as const;
      const script: Script = {
        lands, validFor, err: random() < 0.2 ? PROGRAM_ERROR : undefined, channel: channels[upTo(channels.length)],
        abortAfter: random() < 0.15 ? upTo(5_000) : undefined, refusal: random() < 0.05 ? refusal : undefined, hangs: random() < 0.03,
        // Each read: a fault, a node some slots behind, or the truth.
        reply: () => (random() < faults ? (random() < 0.5 ? "429" : "network") : random() < 0.3 ? 1 + upTo(4) : 0),
      };
      return { script, options: { timeoutMs: 1_000 + upTo(5_000) } };
    };
    const ends: Record<string, number> = {};
    for (let batch = 0; batch < 6; batch++) {
      const cases = Array.from({ length: 500 }, (_, k) => scriptOf(batch * 500 + k + 1));
      const runs = await play(cases);
      runs.forEach((run, k) => {
        const { script, options } = cases[k]!;
        const seed = `seed ${batch * 500 + k + 1}: ${JSON.stringify({ ...script, options })}`;
        const e = run.error;
        const end = run.signature ? "confirmed" : isVGachaError(e) ? e.code : isSolanaError(e, SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM) ? "program error" : e === refusal ? "preflight" : `raw: ${String(e)}`;
        ends[end] = (ends[end] ?? 0) + 1;
        // Never more than one transaction, and none after a preflight refused it.
        expect(new Set(run.sent).size, seed).toBe(script.refusal ? 0 : 1);
        expect(end === "preflight", seed).toBe(!!script.refusal);
        if (script.refusal) return;
        const signature = signatureOf(run.sent[0]!);
        const landed = script.lands != null; // also when sendTransaction never answered, since it had gone out
        // The other five, each only when it is true of the chain.
        if (end === "confirmed") expect(run.signature === signature && landed && !script.err, seed).toBe(true);
        else if (end === "program error") expect(landed && !!script.err, seed).toBe(true);
        else if (end === "ABORTED") expect(script.abortAfter != null && run.took >= script.abortAfter, seed).toBe(true);
        else if (end === "TRANSACTION_EXPIRED") expect(!landed && script.validFor != null, seed).toBe(true);
        else expect(end, seed).toBe("TIMEOUT");
        // Whatever the SDK itself says of a transaction that went out names it.
        if (isVGachaError(e)) expect(e.context.signature, seed).toBe(signature);
        // Within its deadline (a last read, and the clock's step), also when sendTransaction never answers.
        expect(run.took, seed).toBeLessThanOrEqual(options.timeoutMs + 200);
        // At most 5 status reads a second and the expiry's, however the RPC fails.
        expect(run.reads.status + run.reads.history + run.reads.epoch, seed).toBeLessThanOrEqual(12 + 8 * (run.took / 1_000));
      });
    }
    // Every way was reached.
    for (const end of ["confirmed", "program error", "ABORTED", "TIMEOUT", "TRANSACTION_EXPIRED", "preflight"]) expect(ends[end] ?? 0, end).toBeGreaterThan(0);
    expect(Object.keys(ends).filter((end) => end.startsWith("raw"))).toEqual([]);
  });
});
