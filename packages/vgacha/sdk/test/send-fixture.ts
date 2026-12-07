// Fakes the send tests share. An RPC that simulates, sends and reports
// statuses as told, a wire decoder, a few instructions, and a signer that
// signs only version 0.
import {
  AccountRole, decompileTransactionMessage, generateKeyPairSigner, getBase64Encoder, getCompiledTransactionMessageDecoder,
  getTransactionDecoder, getTransactionMessageComputeUnitLimit, getTransactionMessageComputeUnitPrice,
  getTransactionMessageHeapSize, getTransactionMessageLoadedAccountsDataSizeLimit, getTransactionMessagePriorityFeeLamports,
  type Address, type Instruction, type TransactionPartialSigner,
} from "@solana/kit";
import { OTHER_PROGRAM } from "./pool-fixture.js";

const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";

/** A wire transaction (base64) decoded: its version, the message's limits and fee, and its compute budget instructions. */
export function decodeWire(wire: string) {
  const bytes = getBase64Encoder().encode(wire);
  const tx = getTransactionDecoder().decode(bytes);
  const compiled = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  const message = decompileTransactionMessage(compiled);
  const budgetIxs = message.instructions.filter((ix) => ix.programAddress === COMPUTE_BUDGET).length;
  return {
    bytes: bytes.length,
    version: message.version,
    units: getTransactionMessageComputeUnitLimit(message),
    data: getTransactionMessageLoadedAccountsDataSizeLimit(message),
    heap: getTransactionMessageHeapSize(message),
    price: message.version === 1 ? undefined : getTransactionMessageComputeUnitPrice(message as never),
    feeLamports: message.version === 1 ? getTransactionMessagePriorityFeeLamports(message as never) : undefined,
    budgetIxs,
  };
}

/** What the fake RPC's `n`-th simulation reports (from 1): a little more each time, as a pool that keeps moving. */
export const simulated = (n: number) => ({ units: 40_000 + 1_000 * n, loadedData: 99_000 + n });

/**
 * A fake RPC for sending, its simulations as `simulated` says. `refusals`:
 * what sendTransaction throws, send by send. `history`: what a status read
 * with searchTransactionHistory finds (null by default), from a node at
 * `historySlot` (10 by default); getEpochInfo reports `blockHeight` at
 * `expirySlot` (10 by default).
 */
export function fakeSendRpc(refusals: unknown[], landed: { err: unknown; logs: string[] }[] = [], options: {
  pending?: boolean; blockHeight?: bigint; fees?: number[]; feeError?: unknown; history?: (call: number) => unknown; historySlot?: bigint; expirySlot?: bigint;
} = {}) {
  const sent: string[] = [];
  const sendOptions: unknown[] = [];
  const feeQueries: unknown[] = [];
  let simulations = 0, sends = 0, statuses = 0, historyReads = 0;
  const reply = <T>(value: T) => ({ send: async () => value });
  const rpc = {
    getLatestBlockhash: () => reply({ context: { slot: 1n }, value: { blockhash: "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM", lastValidBlockHeight: 100n } }),
    simulateTransaction: () => {
      const { units, loadedData } = simulated(++simulations);
      return reply({ context: { slot: 1n }, value: { err: null, logs: [], unitsConsumed: BigInt(units), loadedAccountsDataSize: loadedData } });
    },
    sendTransaction: (wire: string, opts?: unknown) => ({
      send: async () => {
        sendOptions.push(opts);
        const refusal = refusals[sends++];
        if (refusal) throw refusal;
        sent.push(wire);
        return "sig";
      },
    }),
    // The first sends may land and fail (`landed`), with these logs.
    // `pending`: never confirmed (the transaction is lost).
    getSignatureStatuses: (_sigs: unknown, opts?: { searchTransactionHistory?: boolean }) => {
      if (opts?.searchTransactionHistory) {
        historyReads++;
        return reply({ context: { slot: options.historySlot ?? 10n }, value: [options.history?.(historyReads) ?? null] });
      }
      return reply({ context: { slot: 1n }, value: [options.pending ? null : { confirmationStatus: "confirmed", err: landed[statuses++]?.err ?? null }] });
    },
    getEpochInfo: () => reply({ blockHeight: options.blockHeight ?? 1n, absoluteSlot: options.expirySlot ?? 10n }),
    // Read at version 1, since a version 0 read of a version 1 transaction is refused (-32015).
    getTransaction: (_s: string, opts?: { maxSupportedTransactionVersion?: number }) =>
      opts?.maxSupportedTransactionVersion === 1 ? reply({ meta: { logMessages: landed[statuses - 1]?.logs ?? [] } }) : { send: async () => { throw new Error("-32015"); } },
    getBlockHeight: () => reply(options.blockHeight ?? 1n),
    getRecentPrioritizationFees: (accounts?: unknown) => {
      feeQueries.push(accounts);
      if (options.feeError) return { send: async () => { throw options.feeError; } };
      return reply((options.fees ?? []).map((f, i) => ({ slot: BigInt(i), prioritizationFee: BigInt(f) })));
    },
  };
  return { rpc: rpc as never, sent, sendOptions, feeQueries, counts: () => ({ simulations, sends }), historyReads: () => historyReads };
}

/** An instruction of another program, naming no account. */
export const instruction = (): Instruction => ({ programAddress: OTHER_PROGRAM, accounts: [], data: new Uint8Array([1, 2, 3]) });
export const addresses = (n: number) => Promise.all(Array.from({ length: n }, async () => (await generateKeyPairSigner()).address));
/** One instruction naming `accounts` read-only, with `data`. */
export const naming = (accounts: Address[], data = new Uint8Array(1)): Instruction => ({ programAddress: OTHER_PROGRAM, accounts: accounts.map((a) => ({ address: a, role: AccountRole.READONLY })), data });

/** A signer that signs only version 0 (as a Ledger today), and can be told to refuse as the person would. */
export async function versionZeroOnly({ reject = false } = {}): Promise<TransactionPartialSigner & { attempts: number[] }> {
  const inner = await generateKeyPairSigner();
  const self = {
    address: inner.address,
    attempts: [] as number[],
    async signTransactions(txs: Parameters<typeof inner.signTransactions>[0]) {
      const first = txs[0]!.messageBytes[0]!;
      const version = first & 0x80 ? first & 0x7f : -1;
      self.attempts.push(version);
      if (reject) throw Object.assign(new Error("User rejected the request."), { code: 4001 });
      if (version === 1) throw new Error("unsupported transaction version");
      return inner.signTransactions(txs);
    },
  };
  return self;
}
