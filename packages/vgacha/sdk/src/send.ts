/**
 * Sending a version 1 transaction by default (SIMD-0385), or version 0,
 * signed by the instructions' signers and confirmed, with an optional
 * priority fee.
 *
 * In version 1, the compute unit limit, the priority fee (a total in
 * lamports), the loaded-accounts data size limit and the heap size are
 * fields of the message's config, there are no address lookup tables, and a
 * transaction is up to 4,096 bytes. Version 0 sets the same limits with
 * Compute Budget instructions, takes optional address lookup tables, and is
 * up to 1,232 bytes. Both lock at most 64 accounts.
 *
 * Compute and loaded-data limits depend on the state a transaction runs
 * against, so they are not guessed. Each send simulates the exact
 * transaction and declares the measured data size and compute, each plus
 * headroom (withDataHeadroom, withHeadroom). If the state moves and the
 * transaction needs more, preflight refuses it (nothing charged) and it is
 * measured and sent again. If it fails on chain for that reason, it costs only
 * the network fee and is retried the same way.
 *
 * A transaction that does not land before its blockhash expires is looked up
 * once more in the RPC's history before anything is said about it. Only a
 * node that is past the expiry and has no record of it may say it never
 * landed (TRANSACTION_EXPIRED). Then the same instructions are sent again,
 * at a higher priority fee, while attempts remain.
 */
import {
  appendTransactionMessageInstructions, compressTransactionMessageUsingAddressLookupTables, createTransactionMessage, estimateResourceLimitsFactory,
  getTransactionMessageSize, setTransactionMessageComputeUnitLimit, setTransactionMessageConfig, setTransactionMessageHeapSize,
  setTransactionMessageLoadedAccountsDataSizeLimit, getSignatureFromTransaction, pipe, sendAndConfirmTransactionFactory,
  setTransactionMessageComputeUnitPrice, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners, signAndSendTransactionMessageWithSigners, assertIsTransactionWithBlockhashLifetime, assertIsSendableTransaction,
  blockhash as toBlockhash, getBase58Decoder, getBase64EncodedWireTransaction, getSignersFromTransactionMessage, getTransactionMessageSizeLimit,
  isTransactionMessageWithinSizeLimit, isTransactionModifyingSigner, isTransactionPartialSigner, isTransactionSendingSigner,
  getSolanaErrorFromTransactionError, isSolanaError, LEGACY_TRANSACTION_SIZE_LIMIT, V1_TRANSACTION_SIZE_LIMIT, SOLANA_ERROR__INSTRUCTION_ERROR__COMPUTATIONAL_BUDGET_EXCEEDED,
  SOLANA_ERROR__TRANSACTION_ERROR__MAX_LOADED_ACCOUNTS_DATA_SIZE_EXCEEDED, SOLANA_ERROR__INSTRUCTION_ERROR__PROGRAM_FAILED_TO_COMPLETE, SOLANA_ERROR__BLOCK_HEIGHT_EXCEEDED,
  SOLANA_ERROR__TRANSACTION__SIGNATURES_MISSING, SOLANA_ERROR__TRANSACTION__EXCEEDS_SIZE_LIMIT,
  type AddressesByLookupTableAddress, type Address, type GetBlockHeightApi, type GetEpochInfoApi, type GetLatestBlockhashApi, type GetRecentPrioritizationFeesApi,
  type GetSignatureStatusesApi, type GetTransactionApi, type Instruction, type Rpc, type RpcSubscriptions, type SendTransactionApi, type Signature,
  type SignatureNotificationsApi, type SimulateTransactionApi, type SlotNotificationsApi, type TransactionSigner,
} from "@solana/kit";
import { asTransactionFailure, VGachaError } from "./errors.js";
import { VGACHA_PROGRAM_ADDRESS } from "./generated/programs/index.js";
import { instructionFactsOf, type CostedInstruction, type InstructionCost } from "./instruction-facts.js";
import {
  contendedAccountsOf, DEFAULT_FEE_ESCALATION, DEFAULT_MAX_PRIORITY_FEE, DEFAULT_MIN_PRIORITY_FEE, recentPriorityFee, type PriorityFeeEstimator,
} from "./priority-fees.js";

type SendRpc = Rpc<GetBlockHeightApi & GetEpochInfoApi & GetLatestBlockhashApi & GetRecentPrioritizationFeesApi & GetSignatureStatusesApi & GetTransactionApi & SendTransactionApi & SimulateTransactionApi>;
type SendSubscriptions = RpcSubscriptions<SignatureNotificationsApi & SlotNotificationsApi>;

// ------------------------------------------------------------------ versions and limits

/** The transaction versions the SDK builds: 1 (SIMD-0385, the default) or 0. */
export type TransactionVersionChoice = 0 | 1;
/** The version the SDK builds when none is given. */
export const DEFAULT_TRANSACTION_VERSION: TransactionVersionChoice = 1;
/** The runtime's ceiling on a transaction's compute units, and the limit used while measuring. */
export const MAX_COMPUTE_UNITS = 1_400_000;
/** The runtime's ceiling on the account data a transaction may load (64 MiB), and the limit used while measuring. */
export const MAX_LOADED_DATA = 64 * 1024 * 1024;
/** The most distinct accounts one transaction may lock (fee payer and programs included), whatever its version. */
export const MAX_TRANSACTION_ACCOUNTS = 64;
/**
 * The compute the many-builders allow one transaction. It is under the
 * ceiling by the headroom a send adds to what it measures (withHeadroom), so
 * a batch packed to it still lands. That room also covers the proofs of a
 * batch of draws whose check takes longer than the estimate counts.
 */
export const PACK_COMPUTE_BUDGET = 1_200_000;

/** The size limit of a transaction of `version`, in bytes: 4,096 for version 1, 1,232 for version 0. */
export const transactionSizeLimitOf = (version: TransactionVersionChoice): number => (version === 1 ? V1_TRANSACTION_SIZE_LIMIT : LEGACY_TRANSACTION_SIZE_LIMIT);

/** How a transaction is built, meaning its version and, for version 0, the lookup tables it may use. */
export type TransactionShape = {
  /** 1 (default) or 0. Wallets that cannot sign version 1 (Ledger) take 0. */
  version?: TransactionVersionChoice;
  /** Address lookup tables to compress the message with, for version 0 only (version 1 has none). */
  addressLookupTables?: AddressesByLookupTableAddress;
  /**
   * What packing leaves free of each limit: for what a wallet adds as it
   * signs (WALLET_RESERVE), or for instructions that run inside another
   * transaction rather than straight from the network, as a Squads vault
   * transaction's do (SQUADS_VAULT_RESERVE).
   */
  reserve?: TransactionReserve;
};

/** Part of a transaction's limits to leave free. */
export type TransactionReserve = {
  /** Bytes of the size limit. */
  bytes?: number;
  /** Accounts of the 64 a transaction may lock. */
  accounts?: number;
  /** Compute units of PACK_COMPUTE_BUDGET. */
  computeUnits?: number;
  /** Entries of the instruction trace. */
  trace?: number;
  /** Bytes of MAX_LOG_BYTES. */
  logBytes?: number;
};

/**
 * What a Squads v4 vault transaction needs beyond the instructions it
 * carries, as measured through Squads' mainnet program. Its create, proposal
 * and approval took up to 264 bytes more than `send` would give the
 * instructions alone, at either version, and this keeps room for what a
 * wallet adds. Its execute locks five more accounts (the multisig, the
 * proposal, the vault transaction, the member and Squads), adds itself to the
 * trace, logs a few lines and spent up to 110,000 compute units of its own on
 * a batch of ten deposits. Pass it as `reserve` when packing batches for a multisig's vault.
 */
export const SQUADS_VAULT_RESERVE: Readonly<Required<TransactionReserve>> = Object.freeze({ bytes: 300, accounts: 5, computeUnits: 150_000, trace: 1, logBytes: 400 });

/**
 * Room for what a wallet may add to a transaction as it signs, such as the
 * guard instructions some wallets append to assert what the transaction may
 * change. A wallet that finds no room may warn the person or fail to
 * simulate it. Pass it as `reserve` when packing batches a person's wallet
 * signs. What it appends logs after the pool's instructions, so it takes no
 * room in the logs. At version 1 the batches stay as they are (nine Core
 * deposits, two pNFTs). At version 0 it costs most without a lookup table, where size
 * bounds a batch: two pNFT deposits take 1,204 bytes there and 897 with the
 * pool's table, so they go one a transaction without it and two with it.
 */
export const WALLET_RESERVE: Readonly<Required<TransactionReserve>> = Object.freeze({ bytes: 200, accounts: 2, computeUnits: 20_000, trace: 1, logBytes: 0 });

/** How much of a limit `shape` leaves free (never less than nothing). */
const reserved = (shape: TransactionShape, limit: keyof TransactionReserve): number => Math.max(0, shape.reserve?.[limit] ?? 0);

/** The limits and fee a message declares. */
export type MessageLimits = {
  /** Compute unit limit (default MAX_COMPUTE_UNITS). */
  computeUnitLimit?: number;
  /** Loaded-accounts data size limit in bytes (default MAX_LOADED_DATA). Version 1 budgets nothing without it. */
  loadedAccountsDataSizeLimit?: number;
  /**
   * Priority fee as a price in micro-lamports per compute unit. A version 0
   * message carries it as such, while a version 1 message pays the total it comes
   * to at its compute unit limit (priorityFeeLamportsFor), rounded up.
   */
  computeUnitPrice?: bigint;
  /**
   * Priority fee as a total in lamports, in place of computeUnitPrice. A
   * version 1 message carries it as such, while a version 0 message carries the price per
   * compute unit it comes to at its limit (computeUnitPriceFor), rounded up.
   */
  priorityFeeLamports?: bigint;
  /** Heap frame in bytes (a multiple of 1,024 from 32 KiB to 256 KiB), only for a program that needs more than the default. */
  heapSize?: number;
};

/** The total priority fee, in lamports, of a price in micro-lamports per compute unit at `computeUnitLimit` units (rounded up). */
export function priorityFeeLamportsFor(computeUnitPrice: bigint, computeUnitLimit: number): bigint {
  if (computeUnitPrice <= 0n || computeUnitLimit <= 0) return 0n;
  return (computeUnitPrice * BigInt(computeUnitLimit) + 999_999n) / 1_000_000n;
}

/** The price in micro-lamports per compute unit that pays `priorityFeeLamports` in all at `computeUnitLimit` units (rounded up). */
export function computeUnitPriceFor(priorityFeeLamports: bigint, computeUnitLimit: number): bigint {
  if (priorityFeeLamports <= 0n || computeUnitLimit <= 0) return 0n;
  const limit = BigInt(computeUnitLimit);
  return (priorityFeeLamports * 1_000_000n + limit - 1n) / limit;
}

type Lifetime = Parameters<typeof setTransactionMessageLifetimeUsingBlockhash>[0];

/**
 * A transaction message of `instructions`, paid by `feePayer`, in the shape
 * the SDK sends it. That is version 1 by default, with its limits and
 * priority fee in the message's config, or version 0 with Compute Budget
 * instructions (appended after the instructions) and, if given, compressed
 * with address lookup tables. Limits default to the ceilings (the shape `send` measures). Throws
 * INVALID_OPTIONS for lookup tables on a version 1 message.
 */
export function createVGachaTransactionMessage(args: {
  instructions: readonly Instruction[]; feePayer: TransactionSigner; lifetime: Lifetime;
} & TransactionShape & MessageLimits) {
  const { instructions, feePayer, lifetime, version = DEFAULT_TRANSACTION_VERSION, addressLookupTables, heapSize } = args;
  const computeUnitLimit = args.computeUnitLimit ?? MAX_COMPUTE_UNITS;
  const loadedAccountsDataSizeLimit = args.loadedAccountsDataSizeLimit ?? MAX_LOADED_DATA;
  if (version === 1) {
    if (addressLookupTables && Object.keys(addressLookupTables).length) {
      throw new VGachaError("INVALID_OPTIONS", "a version 1 transaction takes no address lookup tables, so send version 0 to use them");
    }
    const fee = args.priorityFeeLamports ?? (args.computeUnitPrice ? priorityFeeLamportsFor(args.computeUnitPrice, computeUnitLimit) : 0n);
    return pipe(
      createTransactionMessage({ version: 1 }),
      (m) => setTransactionMessageFeePayerSigner(feePayer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
      (m) => appendTransactionMessageInstructions(instructions, m),
      (m) => setTransactionMessageConfig({
        computeUnitLimit, loadedAccountsDataSizeLimit, ...(fee > 0n ? { priorityFeeLamports: fee } : {}), ...(heapSize ? { heapSize } : {}),
      }, m),
    );
  }
  const price = args.priorityFeeLamports != null ? computeUnitPriceFor(args.priorityFeeLamports, computeUnitLimit) : (args.computeUnitPrice ?? 0n);
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
    (m) => (price > 0n ? setTransactionMessageComputeUnitPrice(price, m) : m),
    (m) => setTransactionMessageComputeUnitLimit(computeUnitLimit, m),
    (m) => setTransactionMessageLoadedAccountsDataSizeLimit(loadedAccountsDataSizeLimit, m),
    (m) => (heapSize ? setTransactionMessageHeapSize(heapSize, m) : m),
  );
  return addressLookupTables && Object.keys(addressLookupTables).length ? compressTransactionMessageUsingAddressLookupTables(message, addressLookupTables) : message;
}

/** The distinct accounts a transaction of these instructions locks, which are the fee payer, every program and every account named. */
export function accountsLockedBy(instructions: readonly Instruction[], feePayer: Address): number {
  const all = new Set<Address>([feePayer]);
  for (const ix of instructions) {
    all.add(ix.programAddress);
    for (const a of ix.accounts ?? []) all.add(a.address);
  }
  return all.size;
}

const PLACEHOLDER_LIFETIME = { blockhash: toBlockhash("11111111111111111111111111111111"), lastValidBlockHeight: 0n };
const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111" as Address;

/**
 * The size in bytes of the transaction `send` would build of these
 * instructions for `feePayer` (signatures included, a priority fee and both
 * limits declared), or null when it cannot be built at all (over 64
 * accounts, 12 signers or 64 instructions). Any blockhash gives the same
 * size, so a placeholder is used.
 */
export function transactionSizeOf(instructions: readonly Instruction[], feePayer: TransactionSigner, shape: TransactionShape = {}): number | null {
  const version = shape.version ?? DEFAULT_TRANSACTION_VERSION;
  try {
    const message = createVGachaTransactionMessage({
      instructions, feePayer, lifetime: PLACEHOLDER_LIFETIME, ...shape, version,
      // Placeholders of the size the real values take.
      computeUnitLimit: MAX_COMPUTE_UNITS, loadedAccountsDataSizeLimit: MAX_LOADED_DATA, ...(version === 1 ? { priorityFeeLamports: 1n } : { computeUnitPrice: 1n }),
    });
    return getTransactionMessageSize(message);
  } catch {
    return null;
  }
}

/**
 * Whether these instructions fit in one transaction as `send` builds it
 * (priority fee and limits included) for the version given (1 by default):
 * within its size limit (4,096 or 1,232 bytes), at most 64 accounts, within
 * PACK_COMPUTE_BUDGET by estimateComputeUnits, and within the instruction
 * trace and the logs the runtime keeps, each less what `reserve` leaves free. The many-builders pack their
 * batches with it.
 */
export function fitsInOneTransaction(instructions: readonly Instruction[], feePayer: TransactionSigner, shape: TransactionShape & { programAddress?: Address } = {}): boolean {
  const version = shape.version ?? DEFAULT_TRANSACTION_VERSION;
  // Compute budget instructions are added by the send (version 0) and lock their program.
  const extra = version === 0 && !instructions.some((ix) => ix.programAddress === COMPUTE_BUDGET_PROGRAM) ? 1 : 0;
  if (accountsLockedBy(instructions, feePayer.address) + extra > MAX_TRANSACTION_ACCOUNTS - reserved(shape, "accounts")) return false;
  if (estimateComputeUnits(instructions, shape.programAddress) > PACK_COMPUTE_BUDGET - reserved(shape, "computeUnits")) return false;
  if (estimateInstructionTrace(instructions, shape.programAddress) > MAX_INSTRUCTION_TRACE - TRACE_RESERVED[version] - reserved(shape, "trace")) return false;
  if (estimateLogBytes(instructions, shape.programAddress) > MAX_LOG_BYTES - LOG_BYTES_RESERVED - reserved(shape, "logBytes")) return false;
  const size = transactionSizeOf(instructions, feePayer, shape);
  return size != null && size <= transactionSizeLimitOf(version) - reserved(shape, "bytes");
}

/** How a batch is sized, from the version and lookup tables it is sent with and the program its compute is estimated for. */
export type PackShape = TransactionShape & { programAddress?: Address };

/**
 * Pack groups of instructions (each kept whole, in order) into as few
 * transactions as fit, as createSender builds them for `feePayer`.
 * fitsInOneTransaction checks the version's size limit, 64 accounts,
 * PACK_COMPUTE_BUDGET, the instruction trace and the logs. `first` goes at
 * the head of the first one, or in one of its own when they pass a limit
 * together. A group that leaves no room for `reserve` still goes, alone, and
 * so does one too large on its own (`send` refuses it with TOO_LARGE). At version 1 (4,096 bytes)
 * compute bounds a batch of draws (seven `fulfill_pull` of one collectible,
 * five of ten), the logs one of deposits (nine Core, two pNFTs), and at
 * version 0 (1,232 bytes) it is mostly size.
 */
export function packInstructionGroups(groups: readonly (readonly Instruction[])[], feePayer: TransactionSigner, first: readonly Instruction[] = [], shape: PackShape = {}): Instruction[][] {
  const out: Instruction[][] = [];
  let part: Instruction[] = [...first];
  let taken = 0;
  for (const group of groups) {
    const next = [...part, ...group];
    // `first` and a group are parted only when the network would not take them together, room or no room.
    if (part.length && !fitsInOneTransaction(next, feePayer, taken ? shape : { ...shape, reserve: undefined })) {
      out.push(part);
      part = [...group];
      taken = 1;
    } else {
      part = next;
      taken++;
    }
  }
  if (taken) out.push(part);
  return out;
}

const TOKEN_METADATA = "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s" as Address;

/** The runtime's limit on a transaction's instruction trace: its instructions and every one they call, at any depth. */
export const MAX_INSTRUCTION_TRACE = 64;
/** What packing leaves of the trace for what a send adds: version 0's Compute Budget instructions (three) and a tip, and at version 1 a tip and two more. */
const TRACE_RESERVED = { 0: 4, 1: 3 } as const;
/**
 * The bytes of a transaction's logs the runtime keeps. It cuts the rest ("Log
 * truncated"). The transaction still lands, but the events past the cut are
 * in no log, so whoever reads the pool's history from them misses them.
 */
export const MAX_LOG_BYTES = 10_000;
/** What packing leaves of the logs for the lines of the Compute Budget instructions and a tip. */
const LOG_BYTES_RESERVED = 500;

/**
 * A pNFT moved through Token Metadata, over the pool's own instruction: the
 * rule set's check, the thaw, move and freeze, the destination's token
 * account and both token records (15 instructions measured at most, and room for two).
 */
const TOKEN_METADATA_COST: InstructionCost = { computeUnits: 240_000, trace: 17, logBytes: 2_650 };
/** Other programs' instructions that go with the pool's. */
const KNOWN_COST: Record<string, InstructionCost> = {
  [COMPUTE_BUDGET_PROGRAM]: { computeUnits: 0, trace: 1, logBytes: 125 },
  "11111111111111111111111111111111": { computeUnits: 1_000, trace: 1, logBytes: 110 }, // System
  TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: { computeUnits: 10_000, trace: 1, logBytes: 300 }, // SPL Token
  ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL: { computeUnits: 30_000, trace: 7, logBytes: 1_300 }, // Associated Token Account (creating one, and what that calls)
};
/** Any other program's. */
const UNKNOWN_COST: InstructionCost = { computeUnits: 200_000, trace: 10, logBytes: 1_000 };
/** An instruction of the pool the table does not know (a later release's). */
const UNKNOWN_POOL_COST: InstructionCost = { computeUnits: 60_000, trace: 10, logBytes: 1_000 };

/** What an instruction takes at most: its own `cost` when its builder gave one, or else the pool's by the table generated from the IDL, and other programs' as above. */
function costOf(ix: Instruction, programAddress: Address): InstructionCost {
  const own = (ix as CostedInstruction).cost;
  if (own) return own;
  if (ix.programAddress !== programAddress) return KNOWN_COST[ix.programAddress] ?? UNKNOWN_COST;
  const facts = instructionFactsOf(ix.data);
  if (!facts) return UNKNOWN_POOL_COST;
  const moved = facts.movesCollectible && (ix.accounts ?? []).some((a) => a.address === TOKEN_METADATA) ? TOKEN_METADATA_COST : null;
  const extra = Math.max(0, (ix.accounts?.length ?? 0) - facts.accounts);
  return {
    computeUnits: facts.computeUnits + facts.perExtraAccount * extra + (moved?.computeUnits ?? 0),
    trace: facts.trace + (moved?.trace ?? 0),
    logBytes: facts.logBytes + facts.logBytesPerExtraAccount * extra + (moved?.logBytes ?? 0),
  };
}
const costOfAll = (instructions: readonly Instruction[], programAddress: Address, of: keyof InstructionCost): number =>
  instructions.reduce((total, ix) => total + costOf(ix, programAddress)[of], 0);

/**
 * An upper estimate of the instruction trace these instructions take (each one
 * and every instruction it calls), for packing within MAX_INSTRUCTION_TRACE:
 * the pool's by the table generated from the IDL (each one's worst path) or
 * the instruction's own `cost`, a pNFT moved through Token Metadata 17 more,
 * and another program's 10 unless known.
 */
export function estimateInstructionTrace(instructions: readonly Instruction[], programAddress: Address = VGACHA_PROGRAM_ADDRESS): number {
  return costOfAll(instructions, programAddress, "trace");
}

/**
 * An upper estimate of the compute units these instructions use, for packing
 * (a send measures the real figure), from the program's own measured runs,
 * by the table generated from the IDL or the instruction's own `cost`. A
 * pNFT moved through Token Metadata counts 240,000 more, and another
 * program's instruction 200,000 unless known.
 */
export function estimateComputeUnits(instructions: readonly Instruction[], programAddress: Address = VGACHA_PROGRAM_ADDRESS): number {
  return costOfAll(instructions, programAddress, "computeUnits");
}

/**
 * An upper estimate of the bytes these instructions log, for packing within
 * MAX_LOG_BYTES, found as estimateComputeUnits finds the compute. Another
 * program's instruction counts 1,000 unless known.
 */
export function estimateLogBytes(instructions: readonly Instruction[], programAddress: Address = VGACHA_PROGRAM_ADDRESS): number {
  return costOfAll(instructions, programAddress, "logBytes");
}

// ------------------------------------------------------------------ wallets

/** The Wallet Standard features a wallet signs with, either `solana:signTransaction` (sign only) or `solana:signAndSendTransaction` (the wallet sends it). */
export type WalletSigningFeature = "solana:signTransaction" | "solana:signAndSendTransaction";

/**
 * The version to build for a wallet. It is 1 when the Wallet Standard feature
 * the transaction will go through lists 1 in its
 * `supportedTransactionVersions`, and 0 otherwise. It takes that list, or a
 * Wallet Standard wallet. `feature` is the one your signer uses (a signer
 * made from `solana:signAndSendTransaction`, as Kit's sending signers are,
 * sends through that one), and defaults to `solana:signTransaction` when the
 * wallet has it, or else `solana:signAndSendTransaction`. Only that
 * feature's list is read. When nothing is known it returns 0, which every
 * current wallet signs.
 */
export function transactionVersionFor(
  wallet: readonly (string | number)[] | { features?: Record<string, unknown> } | null | undefined, feature?: WalletSigningFeature,
): TransactionVersionChoice {
  let versions: readonly unknown[] | undefined;
  if (Array.isArray(wallet)) versions = wallet;
  else if (wallet && typeof wallet === "object" && "features" in wallet) {
    const features = (wallet as { features?: Record<string, { supportedTransactionVersions?: readonly unknown[] } | undefined> }).features ?? {};
    const used = feature ?? (features["solana:signTransaction"] ? "solana:signTransaction" : "solana:signAndSendTransaction");
    versions = features[used]?.supportedTransactionVersions;
  }
  return (versions ?? []).some((v) => v === 1 || v === "1") ? 1 : 0;
}

/** What wallets say when the person closes or cancels their prompt, when they give no code 4001. */
const REFUSAL = new RegExp([
  "user rejected", "rejected the request", "declined", "denied", "cancell?ed by (the )?user", "user cancell?ed", "user closed",
  "(transaction|request|signing|signature|operation|approval) (was )?cancell?ed", "popup (window )?(was )?closed", "closed the (popup|window|modal)",
  "(window|modal|plugin) closed", "UserRefusedOnDevice",
].join("|"), "i");

/**
 * Whether an error means the person declined in the wallet (Wallet Standard
 * code 4001, or a refusal in the message: "User rejected the request",
 * "Transaction cancelled", "Popup closed" and the like), searching its causes.
 */
export function isUserRejection(e: unknown): boolean {
  let cur: unknown = e;
  for (let depth = 0; cur && depth < 8; depth++) {
    const c = cur as { code?: unknown; message?: unknown; name?: unknown; cause?: unknown };
    if (c.code === 4001 || c.code === "4001") return true;
    if (REFUSAL.test(`${String(c.name ?? "")} ${String(c.message ?? "")}`)) return true;
    cur = c.cause;
  }
  return false;
}

/**
 * Sign (or sign and send) at version 1 and, if the wallet cannot, the same
 * instructions again at version 0. `attempt(version)` builds and signs a
 * transaction of that version. A refusal by the person (isUserRejection) is
 * not retried, but any other failure of the version 1 attempt is (a Ledger
 * cannot sign version 1 yet). Keep `attempt` to building and signing,
 * because a failure after the transaction was sent must not be retried at
 * another version.
 *
 *   const version = transactionVersionFor(wallet);
 *   const signed = await withVersionFallback(version, (v) =>
 *     signTransactionMessageWithSigners(createVGachaTransactionMessage({ instructions, feePayer, lifetime, version: v })));
 */
export async function withVersionFallback<T>(
  version: TransactionVersionChoice, attempt: (version: TransactionVersionChoice) => Promise<T>, onFallback?: (failure: unknown) => void,
): Promise<T> {
  if (version === 0) return attempt(0);
  try {
    return await attempt(1);
  } catch (e) {
    if (isUserRejection(e)) throw e;
    onFallback?.(e);
    return attempt(0);
  }
}

// ------------------------------------------------------------------ headroom

/**
 * Compute limit to declare for a transaction measured at `units`: +10% and
 * 5,000 units, capped at the ceiling. The pool
 * can change between measurement and landing, and a limit at exactly the
 * measured figure then falls short.
 */
export function withHeadroom(units: number): number {
  if (!Number.isFinite(units) || units <= 0) return MAX_COMPUTE_UNITS;
  return Math.min(MAX_COMPUTE_UNITS, Math.ceil(units * 1.1) + 5_000);
}
/**
 * Loaded-data limit to declare for a transaction measured at `bytes`: +10%
 * and 16 KiB, capped at the 64 MiB ceiling (the ceiling when nothing was
 * measured). What it loads can change a
 * little between measurement and landing (an account grown or added, a
 * program upgraded), and a limit at exactly the measured figure then falls
 * short.
 */
export function withDataHeadroom(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return MAX_LOADED_DATA;
  return Math.min(MAX_LOADED_DATA, Math.ceil(bytes * 1.1) + 16_384);
}

/**
 * Whether a failure is the transaction exceeding its declared compute or
 * loaded-data limit. Running out of compute inside a program is reported as
 * ProgramFailedToComplete, like other aborts, so that error counts only when
 * the logs (the preflight's, or `logsOf()` for a landed transaction) show the
 * compute meter ran out. `e`: an error Kit threw, or a transaction error as
 * the RPC reports it (a simulation's or a landed transaction's `err`, alone
 * or as `{ err, logs }`).
 */
export async function outgrewItsLimits(e: unknown, logsOf: () => Promise<readonly string[]> = async () => []): Promise<boolean> {
  let failedToComplete = false;
  const { error, logs: given } = asTransactionFailure(e);
  const logs: string[] = [...given];
  let cur: unknown = error;
  for (let depth = 0; cur && depth < 8; depth++) {
    if (isSolanaError(cur, SOLANA_ERROR__INSTRUCTION_ERROR__COMPUTATIONAL_BUDGET_EXCEEDED)
      || isSolanaError(cur, SOLANA_ERROR__TRANSACTION_ERROR__MAX_LOADED_ACCOUNTS_DATA_SIZE_EXCEEDED)) return true;
    if (isSolanaError(cur, SOLANA_ERROR__INSTRUCTION_ERROR__PROGRAM_FAILED_TO_COMPLETE)) failedToComplete = true;
    const context = (cur as { context?: { logs?: readonly string[] | null } }).context;
    if (context?.logs) logs.push(...context.logs);
    cur = (cur as { cause?: unknown }).cause;
  }
  if (!failedToComplete) return false;
  const seen = logs.length ? logs : await logsOf().catch(() => []);
  return seen.some((l) => /exceeded CUs meter/.test(l));
}


// ------------------------------------------------------------------ sending

/** How long `send` takes at most, from its call to a confirmation, unless `timeoutMs` says otherwise. */
export const DEFAULT_SEND_TIMEOUT_MS = 180_000;

/** Log lines of a landed transaction, retried while the RPC indexes it. */
async function landedLogs(rpc: Rpc<GetTransactionApi>, signature: Signature): Promise<readonly string[]> {
  for (let i = 0; i < 5; i++) {
    const tx = await rpc.getTransaction(signature, { commitment: "confirmed", encoding: "json", maxSupportedTransactionVersion: 1 }).send();
    if (tx) return tx.meta?.logMessages ?? [];
    await new Promise((r) => setTimeout(r, 600));
  }
  return [];
}

/** An attempt that outgrew its measured limits, so the send loop measures again and retries. */
class Outgrew extends Error {
  readonly failure: unknown;
  constructor(failure: unknown) {
    super("the transaction needed more than it measured");
    this.failure = failure;
  }
}
/** The signers could not sign this transaction (`sending`: a wallet that sends it itself, so it may have been sent). */
class SigningFailed extends Error {
  readonly failure: unknown;
  readonly sending: boolean;
  constructor(failure: unknown, sending: boolean) {
    super("the signer could not sign this transaction");
    this.failure = failure;
    this.sending = sending;
  }
}
/** An attempt that did not land before its blockhash expired, as a node past the expiry confirmed, so the send loop sends it again. */
class Expired extends Error {
  readonly error: VGachaError;
  constructor(error: VGachaError) {
    super(error.message);
    this.error = error;
  }
}

/** A function that resolves with a price in micro-lamports per compute unit, or a fixed price, or "auto". */
export type PriorityFeeChoice = number | bigint | "auto" | PriorityFeeEstimator;

/** Options of `send`. */
export type SendOptions = TransactionShape & {
  /**
   * Priority fee in micro-lamports per compute unit. It can be a fixed
   * number, "auto" (read from the RPC for the pool's shared accounts the
   * transaction writes, `contendedAccountsOf`, with `recentPriorityFee`), your
   * own estimator (`PriorityFeeEstimator`, a provider's, say), or 0 / omitted
   * for none.
   * "auto" and an estimator are read again for each transaction built, kept
   * within [minPriorityFee, maxPriorityFee], raised by `feeEscalation` for
   * each attempt that expired, and fall back to the floor when the read
   * fails. A version 1 transaction pays the total the price comes to at its
   * declared compute unit limit (the measured compute plus its headroom).
   */
  priorityFee?: PriorityFeeChoice;
  /** The priority fee as a total in lamports, in place of `priorityFee` (never raised). */
  priorityFeeLamports?: bigint;
  /** With "auto" or an estimator, the floor in micro-lamports per compute unit (default DEFAULT_MIN_PRIORITY_FEE, 1,000). */
  minPriorityFee?: bigint;
  /** With "auto" or an estimator, the ceiling in micro-lamports per compute unit (default DEFAULT_MAX_PRIORITY_FEE, 2,000,000). */
  maxPriorityFee?: bigint;
  /** With "auto" or an estimator, what the fee is multiplied by for each attempt that expired without landing (default 1.5; 1 for none). */
  feeEscalation?: number;
  /** Called when the fee read ("auto" or the estimator) failed and the floor was used. */
  onPriorityFeeError?: (error: unknown) => void;
  /** Heap frame in bytes, for a program that needs more than the default (the pool's do not). */
  heapSize?: number;
  /**
   * Transactions built at most (default 3). One more is built when the
   * transaction outgrew its measured limits, or expired without landing. The version 0
   * fallback is not counted.
   */
  attempts?: number;
  /**
   * When a version 1 transaction cannot be signed (a wallet that signs only
   * version 0, such as a Ledger), build and sign it again at version 0
   * (default true). A refusal by the person is never retried. When the
   * instructions do not fit version 0, it throws REPACK_AT_V0 instead.
   */
  versionFallback?: boolean;
  /** Called when a version 1 transaction could not be signed and the same instructions are built at version 0. */
  onVersionFallback?: (failure: unknown) => void;
  /** With "auto", the program the pool's instructions are for (a deployment you run); default the VGacha program. */
  programAddress?: Address;
  /** Stops the send. Before it is sent, nothing goes out, and after, it throws ABORTED with the signature (it may still land). */
  abortSignal?: AbortSignal;
  /** The most the whole send may take, in milliseconds (default DEFAULT_SEND_TIMEOUT_MS, 180,000), with or without subscriptions. */
  timeoutMs?: number;
  /** The commitment to wait for (default "confirmed"). */
  commitment?: "confirmed" | "finalized";
  /** Skip the RPC's preflight simulation (default false). A failure then lands and pays its network fee. */
  skipPreflight?: boolean;
};

const isBigint = (v: unknown): v is bigint => typeof v === "bigint";
const U64_MAX = 2n ** 64n - 1n;

/** Throws INVALID_OPTIONS for options `send` cannot use. */
function checkSendOptions(o: SendOptions): void {
  const bad = (what: string) => { throw new VGachaError("INVALID_OPTIONS", what); };
  const pf = o.priorityFee;
  if (pf != null && pf !== "auto" && typeof pf !== "function") {
    if (typeof pf === "number" && !(Number.isSafeInteger(pf) && pf >= 0)) bad(`priorityFee must be a whole number of micro-lamports per compute unit, 0 or more (got ${pf})`);
    else if (isBigint(pf) && (pf < 0n || pf > U64_MAX)) bad(`priorityFee must be 0 to ${U64_MAX} micro-lamports per compute unit (got ${pf})`);
    else if (typeof pf !== "number" && !isBigint(pf)) bad(`priorityFee must be a number, a bigint, "auto" or an estimator function (got ${String(pf)})`);
  }
  for (const [name, v] of [["priorityFeeLamports", o.priorityFeeLamports], ["minPriorityFee", o.minPriorityFee], ["maxPriorityFee", o.maxPriorityFee]] as const) {
    if (v != null && (!isBigint(v) || v < 0n || v > U64_MAX)) bad(`${name} must be a bigint from 0 to ${U64_MAX} (got ${String(v)})`);
  }
  if ((o.minPriorityFee ?? DEFAULT_MIN_PRIORITY_FEE) > (o.maxPriorityFee ?? DEFAULT_MAX_PRIORITY_FEE)) bad("minPriorityFee is above maxPriorityFee");
  if (o.feeEscalation != null && !(Number.isFinite(o.feeEscalation) && o.feeEscalation >= 1 && o.feeEscalation <= 10)) bad(`feeEscalation must be from 1 to 10 (got ${o.feeEscalation})`);
  if (o.attempts != null && !(Number.isSafeInteger(o.attempts) && o.attempts >= 1)) bad(`attempts must be a whole number, 1 or more (got ${o.attempts})`);
  if (o.timeoutMs != null && !(Number.isFinite(o.timeoutMs) && o.timeoutMs > 0)) bad(`timeoutMs must be a positive number of milliseconds (got ${o.timeoutMs})`);
  if (o.commitment != null && o.commitment !== "confirmed" && o.commitment !== "finalized") bad(`commitment must be "confirmed" or "finalized" (got ${String(o.commitment)})`);
  if (o.version != null && o.version !== 0 && o.version !== 1) bad(`version must be 0 or 1 (got ${String(o.version)})`);
}

/** `price` times `factor` to the power `times`, rounded up. */
function escalated(price: bigint, factor: number, times: number): bigint {
  if (times <= 0 || factor <= 1 || price <= 0n) return price;
  const scaled = BigInt(Math.ceil(factor ** times * 1_000_000));
  return (price * scaled + 999_999n) / 1_000_000n;
}

/** Whether a failure of a wallet that sends itself is a refusal of the version (so nothing was sent), not of the transaction. */
const refusesTheVersion = (e: unknown): boolean => {
  for (let cur = e, depth = 0; cur && depth < 8; depth++, cur = (cur as { cause?: unknown }).cause) {
    if (/version/i.test(String((cur as { message?: unknown }).message ?? ""))) return true;
  }
  return false;
};

/** Whether instructions fit one transaction of `shape`'s version as `send` builds it: its size limit and 64 accounts (no compute estimate). */
function fitsVersion(instructions: readonly Instruction[], feePayer: TransactionSigner, shape: TransactionShape): { fits: boolean; size: number | null; accounts: number } {
  const version = shape.version ?? DEFAULT_TRANSACTION_VERSION;
  const extra = version === 0 && !instructions.some((ix) => ix.programAddress === COMPUTE_BUDGET_PROGRAM) ? 1 : 0;
  const accounts = accountsLockedBy(instructions, feePayer.address) + extra;
  const size = transactionSizeOf(instructions, feePayer, shape);
  return { fits: accounts <= MAX_TRANSACTION_ACCOUNTS && size != null && size <= transactionSizeLimitOf(version), size, accounts };
}

/** The send's limits: its deadline, the caller's abort signal, and how it is confirmed. `unanswered`: the last read of a sent transaction the RPC failed. */
type Run = { deadline: number; abortSignal: AbortSignal | undefined; commitment: "confirmed" | "finalized"; skipPreflight: boolean; timeoutMs: number; unanswered?: unknown };

const missingSignatures = (addresses: readonly string[], cause: unknown) =>
  new VGachaError("SIGNING_FAILED", `the transaction is missing signatures for ${addresses.join(", ")}, so give a signer for each`, { cause });

/** What a wait rejects with when the deadline or the caller's abort ended it. */
const STOPPED = Symbol("stopped");

const aborted = (signature: Signature | null, cause: unknown) => new VGachaError(
  "ABORTED",
  signature
    ? `the send was stopped after ${signature} went out, and it may still land until its blockhash expires. Look it up before sending again, or send the same instructions again (a pull already paid is refused, StaleNonce)`
    : "the send was stopped before anything went out",
  { cause, context: signature ? { signature } : {} },
);

/**
 * Create a `send(instructions, feePayer, options)` function, which sends the
 * instructions in one transaction (version 1 unless `options.version` is 0)
 * paid by `feePayer` and signed by every signer they name, resolving with the
 * signature once confirmed. The wire transaction goes out base64-encoded (a
 * version 1 transaction can pass 1,232 bytes). With `rpcSubscriptions` it
 * confirms through a signature subscription, and without them by polling the status
 * (for environments without WebSockets). Either way it gives up after
 * `timeoutMs`, and a transaction whose blockhash expired is looked up once
 * more before it is called expired.
 *
 * Once the transaction went out, nothing the RPC or the subscriptions fail
 * at hides it. A read that fails (a 429, a 5xx, the network) is read again
 * after a short wait, and a subscription that fails or closes is replaced
 * by polling, until the deadline. The send then ends one of four ways: the
 * signature, the transaction's own error, ABORTED, or TIMEOUT or
 * TRANSACTION_EXPIRED, the last three with `context.signature`.
 *
 * A signer that only sends (a wallet offering `solana:signAndSendTransaction`
 * alone, a Kit `TransactionSendingSigner`) signs and sends it itself, and
 * `send` then confirms it by polling. Such a wallet, or one that modifies the
 * transaction as it signs, may change what was measured (its fee, its
 * limits, its blockhash). A transaction it made too large is refused before
 * it goes out (TOO_LARGE), one it made need more is refused in preflight
 * (nothing charged), and one whose blockhash it replaced is never called
 * expired, only TIMEOUT once `timeoutMs` has passed.
 *
 * Errors, each a VGachaError with a stable code where the SDK can tell:
 * - TRANSACTION_EXPIRED: it did not land before its blockhash expired, a node
 *   past the expiry has no record of it, and no attempt is left. Nothing was
 *   charged, so send the same instructions again (a pull's nonce makes that
 *   safe), and do not build a new pull.
 * - TIMEOUT: no answer within `timeoutMs`, though it may still land. Look it
 *   up, or send the same instructions again.
 * - ABORTED: `abortSignal` stopped it (`context.signature` when it had gone out).
 * - SIGNING_FAILED: the wallet could not sign it (`cause` holds the wallet's
 *   error, and isUserRejection tells a refusal by the person).
 * - REPACK_AT_V0: a version 1 transaction could not be signed and its
 *   instructions do not fit version 0 (`context.instructions`). Pack them
 *   again for version 0 (sendBatches does it for a many-builder).
 * - TOO_LARGE: the instructions do not fit one transaction of the version.
 * - INVALID_OPTIONS: options it cannot use.
 * A transaction the program refused throws the program's error (explainError).
 */
export function createSender({ rpc, rpcSubscriptions }: { rpc: SendRpc; rpcSubscriptions?: SendSubscriptions }) {
  const estimate = estimateResourceLimitsFactory({ rpc });
  type Signed = Parameters<ReturnType<typeof sendAndConfirmTransactionFactory>>[0];
  // Kit exports its wait only joined to its send (sendTransaction, then the
  // subscriptions), and a failure of one cannot be told from a failure of the
  // other. The transaction is sent here first, so Kit's send is answered with
  // its signature and whatever Kit throws is about the wait alone.
  const waitThroughSubscriptions = rpcSubscriptions
    ? (signed: Signed, signature: Signature, abortSignal: AbortSignal, run: Run) => sendAndConfirmTransactionFactory({
      rpc: new Proxy(rpc, { get: (target, method) => (method === "sendTransaction" ? () => ({ send: async () => signature }) : Reflect.get(target, method)) }),
      rpcSubscriptions,
    } as Parameters<typeof sendAndConfirmTransactionFactory>[0])(signed, { commitment: run.commitment, abortSignal })
    : null;
  /** Wait `ms`, less at the deadline or the caller's abort. */
  const sleep = (ms: number, run: Run) => new Promise<void>((resolve) => {
    const signal = run.abortSignal;
    if (signal?.aborted) return resolve();
    const done = () => { clearTimeout(t); signal?.removeEventListener("abort", done); resolve(); };
    const t = setTimeout(done, Math.max(0, Math.min(ms, run.deadline - Date.now())));
    signal?.addEventListener("abort", done, { once: true });
  });
  /**
   * `work` within the deadline and the caller's abort. At either, its signal
   * aborts and this rejects with STOPPED at once (Kit's wait ends on an abort
   * only once its subscriptions do, and a request may never answer).
   */
  async function unlessStopped<T>(work: (abortSignal: AbortSignal) => Promise<T>, run: Run): Promise<T> {
    const ctl = new AbortController();
    let stop!: () => void;
    const stopped = new Promise<never>((_, reject) => { stop = () => { ctl.abort(); reject(STOPPED); }; });
    stopped.catch(() => {});
    const timer = setTimeout(stop, Math.max(0, run.deadline - Date.now()));
    run.abortSignal?.addEventListener("abort", stop, { once: true });
    if (run.abortSignal?.aborted) stop();
    try {
      const working = work(ctl.signal);
      working.catch(() => {}); // settled after the race, it is answered here
      return await Promise.race([working, stopped]);
    } finally {
      clearTimeout(timer);
      run.abortSignal?.removeEventListener("abort", stop);
    }
  }
  /**
   * A read about a transaction already sent. A read that fails (a 429, a
   * 5xx, the network) says nothing about the transaction, so it is read
   * again after a wait (250 ms, doubling up to 2 s) until the deadline or
   * the caller's abort, and then null.
   */
  async function read<T>(call: () => Promise<T>, run: Run): Promise<T | null> {
    for (let wait = 250; ; wait = Math.min(wait * 2, 2_000)) {
      try {
        return await call();
      } catch (e) {
        run.unanswered = e;
      }
      await sleep(wait, run);
      if (Date.now() >= run.deadline || run.abortSignal?.aborted) return null;
    }
  }
  const reached = (status: { confirmationStatus?: string | null } | null | undefined, run: Run) =>
    status?.confirmationStatus === "finalized" || (run.commitment === "confirmed" && status?.confirmationStatus === "confirmed");

  /**
   * After the blockhash expired (block height past `lastValidBlockHeight` at
   * `expirySlot`): the signature looked up in the RPC's history. The
   * signature if it landed; the program's error if it failed; null while it
   * sits in a block not yet confirmed (keep waiting). Expired only when the
   * node answering is at or past the slot that showed the expiry and has no
   * record of it, since a lagging node's silence proves nothing, and neither
   * does a read that failed (null at the deadline or the abort).
   */
  async function afterExpiry(signature: Signature, expirySlot: bigint, run: Run): Promise<Signature | null> {
    for (let i = 0; i < 6; i++) {
      const seen = await read(() => rpc.getSignatureStatuses([signature], { searchTransactionHistory: true }).send(), run);
      if (!seen) return null;
      const { context, value: [status] } = seen;
      if (status?.err) throw getSolanaErrorFromTransactionError(status.err);
      if (reached(status, run)) return signature;
      if (status) return null; // in a block, not yet at the commitment asked for
      if (context.slot >= expirySlot) {
        throw new Expired(new VGachaError(
          "TRANSACTION_EXPIRED",
          `the transaction ${signature} did not land before its blockhash expired, and can no longer land, so nothing was charged. Send the same instructions again (a pull's nonce makes that safe), and do not build a new pull`,
          { context: { signature } },
        ));
      }
      await sleep(400, run);
    }
    throw new VGachaError("TIMEOUT", `the RPC's history of ${signature} stays behind the slot its blockhash expired at, so look it up before sending again`, { cause: run.unanswered, context: { signature } });
  }

  /** At the deadline: the signature if it landed after all, else TIMEOUT. */
  async function atDeadline(signature: Signature, run: Run): Promise<Signature> {
    const status = (await read(() => rpc.getSignatureStatuses([signature], { searchTransactionHistory: true }).send(), run))?.value[0];
    if (status?.err) throw getSolanaErrorFromTransactionError(status.err);
    if (reached(status, run)) return signature;
    throw new VGachaError(
      "TIMEOUT",
      `no confirmation of ${signature} within ${run.timeoutMs / 1000}s, though it may still land until its blockhash expires. Look it up, or send the same instructions again (a pull already paid is refused, StaleNonce)`,
      { cause: run.unanswered, context: { signature } },
    );
  }

  /** Confirm by polling the status, the blockhash's expiry checked on the way when it is known. */
  async function pollConfirmation(signature: Signature, lastValidBlockHeight: bigint, expiryKnown: boolean, run: Run): Promise<Signature> {
    for (let look = 0; ; look++) {
      if (run.abortSignal?.aborted) throw aborted(signature, run.abortSignal.reason);
      const status = (await read(() => rpc.getSignatureStatuses([signature]).send(), run))?.value[0];
      if (status?.err) throw getSolanaErrorFromTransactionError(status.err);
      if (reached(status, run)) return signature;
      // Check the blockhash's expiry every fourth poll (a blockhash lasts about 150 blocks, half a minute at 200 ms slots).
      if (expiryKnown && look % 4 === 3) {
        const epoch = await read(() => rpc.getEpochInfo({ commitment: "confirmed" }).send(), run);
        if (epoch && epoch.blockHeight > lastValidBlockHeight) {
          const landed = await afterExpiry(signature, epoch.absoluteSlot, run);
          if (landed) return landed;
        }
      }
      if (Date.now() >= run.deadline) return atDeadline(signature, run);
      // Poll every 200 ms at first (it usually lands within a slot or two), then every 800 ms.
      await sleep(look < 10 ? 200 : 800, run);
    }
  }

  /**
   * Wait for a sent transaction through the subscriptions, within the
   * deadline; expiry looked up as when polling. When the wait itself fails
   * (the channel did not connect or closed, a read failed), the status is
   * polled for the time that remains.
   */
  async function viaSubscriptions(signed: Signed, signature: Signature, run: Run): Promise<Signature> {
    const { lastValidBlockHeight } = signed.lifetimeConstraint;
    let failure: unknown;
    try {
      await unlessStopped((abortSignal) => waitThroughSubscriptions!(signed, signature, abortSignal, run), run);
      return signature;
    } catch (e) {
      failure = e;
    }
    if (run.abortSignal?.aborted) throw aborted(signature, run.abortSignal.reason);
    if (failure === STOPPED) return atDeadline(signature, run);
    if (isSolanaError(failure, SOLANA_ERROR__BLOCK_HEIGHT_EXCEEDED)) {
      const epoch = await read(() => rpc.getEpochInfo({ commitment: "confirmed" }).send(), run);
      // The slot proves the expiry only from a node that is past it itself. With a lagging one, the status is polled instead.
      if (epoch && epoch.blockHeight > lastValidBlockHeight) {
        return await afterExpiry(signature, epoch.absoluteSlot, run) ?? pollConfirmation(signature, lastValidBlockHeight, false, run);
      }
    } else run.unanswered = failure;
    // The channel or a read failed, or the transaction did on chain, and its status says which.
    return pollConfirmation(signature, lastValidBlockHeight, true, run);
  }

  type Fee = { computeUnitPrice?: bigint; priorityFeeLamports?: bigint };
  async function once(instructions: Instruction[], feePayer: TransactionSigner, shape: TransactionShape & { heapSize?: number }, fee: Fee, run: Run): Promise<Signature> {
    if (run.abortSignal?.aborted) throw aborted(null, run.abortSignal.reason);
    const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send({ abortSignal: run.abortSignal });
    const build = (limits: MessageLimits) => createVGachaTransactionMessage({ instructions, feePayer, lifetime: blockhash, ...shape, ...limits });
    // Measure on the current state, both limits at their ceilings (a fee
    // field present, so the measured message is the one sent), then declare
    // each with headroom. The probe is checked against the version's limits
    // first, since one too large would only fail the simulation, opaquely.
    const probe = build(shape.version === 0 ? { computeUnitPrice: fee.computeUnitPrice } : { priorityFeeLamports: fee.priorityFeeLamports ?? (fee.computeUnitPrice ? 1n : undefined) });
    const locked = accountsLockedBy(instructions, feePayer.address) + (shape.version === 0 ? 1 : 0);
    if (!isTransactionMessageWithinSizeLimit(probe) || locked > MAX_TRANSACTION_ACCOUNTS) {
      throw new VGachaError(
        "TOO_LARGE",
        `these instructions take ${getTransactionMessageSize(probe)} bytes and lock ${locked} accounts at version ${shape.version}, past its ${getTransactionMessageSizeLimit(probe)} bytes or ${MAX_TRANSACTION_ACCOUNTS} accounts. Split them (packInstructionGroups)`,
        { context: { instructions, size: getTransactionMessageSize(probe), limit: getTransactionMessageSizeLimit(probe), accounts: locked } },
      );
    }
    const used = await estimate(probe, { commitment: "confirmed", abortSignal: run.abortSignal });
    const measured = build({ ...fee, computeUnitLimit: withHeadroom(used.computeUnitLimit), loadedAccountsDataSizeLimit: withDataHeadroom(used.loadedAccountsDataSizeLimit ?? 0) });
    if (run.abortSignal?.aborted) throw aborted(null, run.abortSignal.reason);
    // A wallet that only sends (signAndSendTransaction alone) signs and sends, and the send is confirmed by polling.
    const sendingOnly = getSignersFromTransactionMessage(measured).some((s) => isTransactionSendingSigner(s) && !isTransactionPartialSigner(s) && !isTransactionModifyingSigner(s));
    if (sendingOnly) {
      let signature: Signature;
      try {
        signature = getBase58Decoder().decode(await signAndSendTransactionMessageWithSigners(measured, { abortSignal: run.abortSignal })) as Signature;
      } catch (e) {
        throw new SigningFailed(e, true);
      }
      try {
        // The wallet may have replaced the blockhash, so its expiry is not known, only the deadline.
        return await pollConfirmation(signature, blockhash.lastValidBlockHeight, false, run);
      } catch (e) {
        if (await outgrewItsLimits(e, () => landedLogs(rpc, signature))) throw new Outgrew(e);
        throw e;
      }
    }
    let signed: Awaited<ReturnType<typeof signTransactionMessageWithSigners>>;
    try {
      signed = await signTransactionMessageWithSigners(measured, { abortSignal: run.abortSignal });
    } catch (e) {
      // A missing signer is no matter of version, so it is not retried at version 0.
      if (isSolanaError(e, SOLANA_ERROR__TRANSACTION__SIGNATURES_MISSING)) throw missingSignatures(e.context.addresses, e);
      throw new SigningFailed(e, false);
    }
    try {
      assertIsSendableTransaction(signed);
    } catch (e) {
      // A signer missing, or a wallet that made it too large as it signed.
      if (isSolanaError(e, SOLANA_ERROR__TRANSACTION__EXCEEDS_SIZE_LIMIT)) {
        throw new VGachaError("TOO_LARGE", `the wallet returned the transaction past its size limit (${e.context.transactionSize} of ${e.context.transactionSizeLimit} bytes)`, { cause: e });
      }
      if (isSolanaError(e, SOLANA_ERROR__TRANSACTION__SIGNATURES_MISSING)) throw missingSignatures(e.context.addresses, e);
      throw e;
    }
    assertIsTransactionWithBlockhashLifetime(signed);
    const signature = getSignatureFromTransaction(signed);
    // A wallet that modified the transaction may have replaced the blockhash, and then its expiry is not known.
    const expiryKnown = signed.lifetimeConstraint.blockhash === blockhash.blockhash;
    // Stopped while the wallet signed, so nothing goes out.
    if (run.abortSignal?.aborted) throw aborted(null, run.abortSignal.reason);
    try {
      // The only place it goes out. A failure of the RPC here is its refusal (preflight), thrown as it is.
      // Once it answered, the transaction is out, and whatever fails after that is answered with its signature.
      const went = await unlessStopped((abortSignal) => rpc.sendTransaction(getBase64EncodedWireTransaction(signed), {
        encoding: "base64", preflightCommitment: "confirmed", ...(run.skipPreflight ? { skipPreflight: true } : {}),
      }).send({ abortSignal }), run).then(() => true, (e: unknown) => {
        // Stopped while it was going out, so it may have gone.
        if (run.abortSignal?.aborted) throw aborted(signature, run.abortSignal.reason);
        if (e !== STOPPED) throw e;
        return false;
      });
      if (!went) return await atDeadline(signature, run);
      if (waitThroughSubscriptions && expiryKnown) {
        return await viaSubscriptions({ ...signed, lifetimeConstraint: { ...signed.lifetimeConstraint, lastValidBlockHeight: blockhash.lastValidBlockHeight } }, signature, run);
      }
      return await pollConfirmation(signature, blockhash.lastValidBlockHeight, expiryKnown, run);
    } catch (e) {
      if (await outgrewItsLimits(e, () => landedLogs(rpc, signature))) throw new Outgrew(e);
      throw e;
    }
  }

  /** The price for one transaction built: fixed, or read ("auto", an estimator) and raised for the attempts that expired, within the floor and ceiling. */
  async function feeFor(instructions: Instruction[], options: SendOptions, version: TransactionVersionChoice, attempt: number, expired: number): Promise<Fee> {
    if (options.priorityFeeLamports != null) return { priorityFeeLamports: options.priorityFeeLamports };
    const choice = options.priorityFee;
    if (choice == null || choice === 0 || choice === 0n) return {};
    if (typeof choice === "number" || typeof choice === "bigint") return { computeUnitPrice: BigInt(choice) };
    const min = options.minPriorityFee ?? DEFAULT_MIN_PRIORITY_FEE;
    const max = options.maxPriorityFee ?? DEFAULT_MAX_PRIORITY_FEE;
    const accounts = contendedAccountsOf(instructions, options.programAddress);
    let price: bigint;
    try {
      if (choice === "auto") price = await recentPriorityFee(rpc, accounts, { min, max });
      else {
        const told: unknown = await choice({ accounts, instructions, attempt, version });
        if (typeof told === "number" && Number.isSafeInteger(told) && told >= 0) price = BigInt(told);
        else if (isBigint(told) && told >= 0n) price = told;
        else throw new VGachaError("INVALID_OPTIONS", `the priority fee estimator gave ${String(told)}, not a price in micro-lamports per compute unit`);
      }
    } catch (e) {
      options.onPriorityFeeError?.(e);
      price = min;
    }
    price = escalated(price, options.feeEscalation ?? DEFAULT_FEE_ESCALATION, expired);
    if (price < min) price = min;
    if (price > max) price = max;
    return price > 0n ? { computeUnitPrice: price } : {};
  }

  return async function send(instructions: Instruction[], feePayer: TransactionSigner, options: SendOptions = {}): Promise<Signature> {
    checkSendOptions(options);
    const timeoutMs = options.timeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
    const run: Run = { deadline: Date.now() + timeoutMs, abortSignal: options.abortSignal, commitment: options.commitment ?? "confirmed", skipPreflight: !!options.skipPreflight, timeoutMs };
    let shape: TransactionShape & { heapSize?: number } = {
      version: options.version ?? DEFAULT_TRANSACTION_VERSION, addressLookupTables: options.addressLookupTables, heapSize: options.heapSize,
    };
    const attempts = options.attempts ?? 3;
    let built = 0;
    let expired = 0;
    for (let i = 1; ; i++) {
      const fee = await feeFor(instructions, options, shape.version ?? DEFAULT_TRANSACTION_VERSION, ++built, expired);
      try {
        return await once(instructions, feePayer, shape, fee, run);
      } catch (e) {
        if (e instanceof SigningFailed) {
          // A wallet that cannot sign version 1 gets the same instructions at version 0 (not counted as an attempt),
          // unless the person refused, or a wallet that sends itself failed for another reason (it may have sent it).
          if (shape.version === 1 && options.versionFallback !== false && !isUserRejection(e.failure) && (!e.sending || refusesTheVersion(e.failure))) {
            const zero = { ...shape, version: 0 as const };
            const fit = fitsVersion(instructions, feePayer, zero);
            if (!fit.fits) {
              throw new VGachaError(
                "REPACK_AT_V0",
                `the wallet could not sign version 1, and these instructions do not fit one version 0 transaction (${fit.size ?? "over"} of ${LEGACY_TRANSACTION_SIZE_LIMIT} bytes, ${fit.accounts} of ${MAX_TRANSACTION_ACCOUNTS} accounts), so pack them again for version 0 (a many-builder's version: 0, or sendBatches)`,
                { cause: e.failure, context: { instructions, size: fit.size, accounts: fit.accounts } },
              );
            }
            options.onVersionFallback?.(e.failure);
            shape = zero;
            i--;
            continue;
          }
          if (e.failure instanceof VGachaError) throw e.failure;
          const reason = e.failure instanceof Error ? e.failure.message : String(e.failure);
          throw new VGachaError("SIGNING_FAILED", `the wallet did not sign the transaction: ${reason}`, { cause: e.failure });
        }
        // Outgrew its limits: measure on the new state and send again (at the same fee, since it landed, or preflight refused it).
        if (e instanceof Outgrew) { if (i < attempts) continue; throw e.failure; }
        // Never landed: send the same instructions again, the fee raised, while attempts and time remain.
        if (e instanceof Expired) {
          if (i < attempts && Date.now() < run.deadline && !run.abortSignal?.aborted) { expired++; continue; }
          throw e.error;
        }
        throw e;
      }
    }
  };
}

/** A `send` function, as createSender makes it. */
export type Send = ReturnType<typeof createSender>;

/**
 * Send the batches a many-builder packs (one instruction list per
 * transaction), in turn, at `version` (default 1). `build(shape)` calls the
 * builder with that `version` and returns its `transactions` (or the lists
 * themselves). When the first batch cannot be signed at version 1 (a wallet
 * that signs only version 0), the batches are built again at version 0 and
 * all sent at 0, so none is too large for it (nothing was sent before). A
 * refusal by the person is not retried. Resolves with each transaction's
 * signature and the version they went out at.
 *
 *   const { signatures } = await sendBatches({ send, feePayer: owner, version: transactionVersionFor(wallet),
 *     build: (shape) => getClaimManyInstructions({ rpc, owner, assets, ...shape }) });
 */
export async function sendBatches(args: {
  send: Send; feePayer: TransactionSigner; version?: TransactionVersionChoice;
  build: (shape: { version: TransactionVersionChoice }) => Promise<Instruction[][] | { transactions: Instruction[][] }>;
  options?: Omit<SendOptions, "version">;
}): Promise<{ signatures: Signature[]; version: TransactionVersionChoice }> {
  const { send, feePayer, options = {} } = args;
  let version = args.version ?? DEFAULT_TRANSACTION_VERSION;
  const batchesAt = async (v: TransactionVersionChoice) => { const got = await args.build({ version: v }); return Array.isArray(got) ? got : got.transactions; };
  let batches = await batchesAt(version);
  const signatures: Signature[] = [];
  for (let k = 0; k < batches.length; k++) {
    try {
      // The first goes at version 1 without the fallback, so a wallet that cannot sign it gets every batch packed again for 0.
      signatures.push(await send(batches[k]!, feePayer, { ...options, version, ...(k === 0 && version === 1 ? { versionFallback: false } : {}) }));
    } catch (e) {
      const repack = k === 0 && version === 1 && options.versionFallback !== false && !isUserRejection(e)
        && (e instanceof VGachaError && (e.code === "SIGNING_FAILED" || e.code === "REPACK_AT_V0"));
      if (!repack) throw e;
      version = 0;
      batches = await batchesAt(0);
      k = -1;
    }
  }
  return { signatures, version };
}
