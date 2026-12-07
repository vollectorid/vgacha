/**
 * Priority fees, covering the accounts a pool transaction competes for, a
 * fee read from the RPC's recent prioritization fees, and the hook an
 * application plugs its own estimator into. Prices are in micro-lamports per
 * compute unit throughout, and a version 1 transaction pays the total a price comes to
 * at its declared compute limit (priorityFeeLamportsFor).
 */
import { isSignerRole, isWritableRole, type Address, type GetRecentPrioritizationFeesApi, type Instruction, type Rpc } from "@solana/kit";
import { VGACHA_PROGRAM_ADDRESS } from "./generated/programs/index.js";
import { instructionFactsOf } from "./instruction-facts.js";

/** The most accounts getRecentPrioritizationFees takes. */
export const MAX_FEE_ACCOUNTS = 128;
/** The floor of an automatic priority fee, in micro-lamports per compute unit. It is never 0, so a congested network is never met with nothing. */
export const DEFAULT_MIN_PRIORITY_FEE = 1_000n;
/** The ceiling of an automatic priority fee, in micro-lamports per compute unit (2 lamports a unit). */
export const DEFAULT_MAX_PRIORITY_FEE = 2_000_000n;
/** What a fee is multiplied by for each attempt that expired without landing. */
export const DEFAULT_FEE_ESCALATION = 1.5;

/** What an estimator is told of the transaction it prices. */
export type PriorityFeeContext = {
  /** The pool's shared accounts the transaction writes (contendedAccountsOf), which make up the fee market it bids in. */
  accounts: Address[];
  instructions: readonly Instruction[];
  /** Which transaction of this send it prices: 1 for the first, then one more for each built again (measured again, expired, or rebuilt at version 0). */
  attempt: number;
  version: 0 | 1;
};

/**
 * An application's own priority fee estimator (a provider's API, say). It
 * resolves with a price in micro-lamports per compute unit. The SDK clamps it
 * to the floor and the ceiling, multiplies it for attempts that expired, and
 * falls back to the floor when it throws.
 */
export type PriorityFeeEstimator = (context: PriorityFeeContext) => Promise<bigint>;

/**
 * The pool's shared accounts (by their names in the program's
 * instructions) that its transactions compete to write, which are the
 * Config, the root, the pages, the vault and the rent fund. A request, a position or a
 * token account is a wallet's own, written by nothing else.
 *
 * The accounts to read a priority fee for, of a transaction made of
 * `instructions`, are the shared accounts its pool instructions write, each
 * once (none when no instruction is the pool's). They are read from the table
 * generated from the IDL (the instruction's discriminator), so the generated
 * parsers stay out of a sending application's bundle. The vault and the rent
 * fund count too, since a claim or a refund writes the vault and no other
 * pool account.
 */
export function contendedAccountsOf(instructions: readonly Instruction[], programAddress: Address = VGACHA_PROGRAM_ADDRESS): Address[] {
  const out = new Set<Address>();
  for (const ix of instructions) {
    if (ix.programAddress !== programAddress || !ix.accounts) continue;
    const facts = instructionFactsOf(ix.data);
    if (!facts || ix.accounts.length < facts.accounts) continue; // not one of the program's instructions
    for (const i of facts.contended) {
      const meta = ix.accounts[i]!;
      if (isWritableRole(meta.role)) out.add(meta.address);
    }
    if (facts.pagesInRemaining) for (const meta of ix.accounts.slice(facts.accounts)) if (isWritableRole(meta.role)) out.add(meta.address);
  }
  return [...out];
}

/** The accounts instructions write, signers aside (the fee payer's own fee market is its own), each once. */
export function writableAccountsOf(instructions: readonly Instruction[]): Address[] {
  const out = new Set<Address>();
  for (const ix of instructions) for (const a of ix.accounts ?? []) if (isWritableRole(a.role) && !isSignerRole(a.role)) out.add(a.address);
  return [...out];
}

/** Options of recentPriorityFee and priorityFeeFromSamples. */
export type PriorityFeeOptions = {
  /** Percentile of the busy slots' fees, weighted toward recent slots (default 0.9). */
  percentile?: number;
  /** Floor and ceiling in micro-lamports per compute unit (defaults DEFAULT_MIN_PRIORITY_FEE and DEFAULT_MAX_PRIORITY_FEE). */
  min?: bigint;
  max?: bigint;
  /** Slots over which a slot's weight halves (default 30, about 12 seconds). */
  halfLifeSlots?: number;
  /** The least share of the recent weight that must be busy (a non-zero fee) for the fee to rise over the floor (default 0.1). */
  minBusyShare?: number;
};

/** One slot of getRecentPrioritizationFees. */
export type PriorityFeeSample = { slot: bigint | number; prioritizationFee: bigint | number };

/**
 * The priority fee a set of recent slots calls for (micro-lamports per
 * compute unit), within [min, max].
 *
 * What the samples are. For each recent slot (up to 150), Agave's
 * getRecentPrioritizationFees reports the larger of the block's lowest
 * non-vote fee and, over the accounts given, the highest of each account's
 * lowest fee paid by a transaction writing it in that block. Each figure is
 * thus a minimum, the price of the cheapest transaction that still got in,
 * for the account most in demand. A slot where nobody paid to write them
 * reports the block's own minimum, nearly always 0.
 *
 * The statistic, and why:
 * - Slots at 0 had no competition. If they hold all but `minBusyShare` of
 *   the recent weight, the market is quiet and the floor is enough, since a
 *   lone bidder in a few slots cannot raise the fee.
 * - Otherwise the fee is the `percentile` (0.9) of the busy slots' figures,
 *   each slot weighted by recency (its weight halves every `halfLifeSlots`).
 *   A per-slot figure is what the cheapest landed transaction paid, so the
 *   median of them is a bid that would have tied with the cheapest one in
 *   half the busy slots, and the 90th percentile would have beaten it in nine
 *   of ten. Recency weighting follows a spike within seconds and lets an old
 *   one fade, and a percentile below the top ignores the few highest
 *   bidders, so an outlier (or a handful of them) does not set the fee.
 * - The ceiling bounds what a dishonest RPC or a bidding war can cost, and the
 *   floor keeps the fee above 0 when every slot reads 0, which happens on a
 *   congested network where the RPC's per-slot minimums stay at 0.
 */
export function priorityFeeFromSamples(samples: readonly PriorityFeeSample[], options: PriorityFeeOptions = {}): bigint {
  const { percentile = 0.9, min = DEFAULT_MIN_PRIORITY_FEE, max = DEFAULT_MAX_PRIORITY_FEE, halfLifeSlots = 30, minBusyShare = 0.1 } = options;
  const clamp = (fee: bigint) => (fee < min ? min : fee > max ? max : fee);
  if (!samples.length) return clamp(0n);
  const newest = samples.reduce((m, s) => (BigInt(s.slot) > m ? BigInt(s.slot) : m), BigInt(samples[0]!.slot));
  const weighted = samples.map((s) => ({ fee: BigInt(s.prioritizationFee), weight: 2 ** -(Number(newest - BigInt(s.slot)) / halfLifeSlots) }));
  const total = weighted.reduce((t, s) => t + s.weight, 0);
  const busy = weighted.filter((s) => s.fee > 0n).sort((a, b) => (a.fee < b.fee ? -1 : a.fee > b.fee ? 1 : 0));
  const busyWeight = busy.reduce((t, s) => t + s.weight, 0);
  if (!busy.length || busyWeight < total * minBusyShare) return clamp(0n);
  // The weighted percentile: the first fee at which the weight below and at it reaches the share.
  let seen = 0;
  for (const s of busy) {
    seen += s.weight;
    if (seen >= busyWeight * percentile) return clamp(s.fee);
  }
  return clamp(busy.at(-1)!.fee);
}

/**
 * A priority fee (micro-lamports per compute unit) for transactions writing
 * `accounts`, from the RPC's recent prioritization fees
 * (priorityFeeFromSamples, which takes a high percentile of the busy slots,
 * weighted toward recent ones, within [min, max]). Pass the pool's shared
 * accounts a transaction writes (`contendedAccountsOf`), at most
 * MAX_FEE_ACCOUNTS. The RPC reports, per slot, the highest of each account's
 * lowest fee, so accounts nobody else writes (a wallet's own) add nothing.
 * Without accounts, it reads the network's per-block minimums. It throws when
 * the RPC does, and `send` then falls back to the floor.
 */
export async function recentPriorityFee(rpc: Rpc<GetRecentPrioritizationFeesApi>, accounts: readonly Address[] = [], options: PriorityFeeOptions = {}): Promise<bigint> {
  const recent = await rpc.getRecentPrioritizationFees(accounts.length ? accounts.slice(0, MAX_FEE_ACCOUNTS) : undefined).send();
  return priorityFeeFromSamples(recent, options);
}
