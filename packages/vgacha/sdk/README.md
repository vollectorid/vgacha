# @vollectorid/vgacha-sdk

The TypeScript SDK for VGacha, a pool of tokenized collectibles on Solana.
Anyone can list a collectible in the pool, anyone can pull, and every draw is
proven with a VRF the program verifies on chain.

- **A typed client generated from the program's IDL** with
  [Codama](https://github.com/codama-idl/codama), for
  [`@solana/kit`](https://github.com/anza-xyz/kit) 8. It covers every
  instruction, account, PDA, event and error. It is regenerated from the IDL
  the program's build writes, and CI fails if the two drift apart.
- **Helpers** for what players, depositors and keepers do:
  - read the pool and its price;
  - pull, wait for the draw and **verify it yourself**;
  - deposit (Metaplex Core and programmable NFTs), withdraw, claim, relist;
  - find a wallet's positions and open pulls, and follow the program's events live;
  - draw a pull from drand's public beacon when the pool's bot is down;
  - run the keeper's chores, which anyone may run.
- **Nothing is assumed.** Prices, fees, bounds, the timeout and the VRF key
  are read from the chain each time, and the arithmetic is the program's, to
  the unit.
- **It is small.** Besides Kit it has three runtime dependencies, all pinned,
  [`@noble/curves`](https://github.com/paulmillr/noble-curves) and
  `@noble/hashes` (audited, for the VRF and beacon checks) and `@solana-program/token`
  (Anza's token program client). It runs in Node 22.12+, browsers, Deno, Bun
  and edge runtimes, and is developed and tested on Node 26 LTS.

```sh
npm install @vollectorid/vgacha-sdk @solana/kit
```

## Contents

- [Quick start](#quick-start) / [Transaction versions](#transaction-versions) / [Priority fees](#priority-fees) / [Confirmation](#confirmation)
- [How the pool works, in short](#how-the-pool-works-in-short)
- [Pulls](#pulls) / [Checking a draw](#checking-a-draw) / [Collectibles](#collectibles) / [Keepers](#keepers) / [Live events](#live-events)
- [RPC endpoints and scans](#rpc-endpoints-and-scans) / [Prover and governance](#prover-and-governance)
- [Errors](#errors) / [Security](#security) / [API reference](#api-reference)
- [Compatibility and versions](#compatibility-and-versions) / [Examples](#examples) / [Develop](#develop) / [Terms](#terms)

## Quick start

```ts
import { createSolanaRpc, createSolanaRpcSubscriptions } from "@solana/kit";
import { createSender, fetchPool, fetchVrfKeyForPull, getPullInstructions, transactionVersionFor, verifyPull, waitForDraw } from "@vollectorid/vgacha-sdk";

const rpc = createSolanaRpc("https://your-rpc");
const rpcSubscriptions = createSolanaRpcSubscriptions("wss://your-rpc");
const send = createSender({ rpc, rpcSubscriptions });

const pool = await fetchPool(rpc);                      // the price now, the pool's state
const plan = await getPullInstructions({ rpc, player, count: 1 });
await send(plan.instructions, player, { priorityFee: "auto", version: transactionVersionFor(wallet) });
const pull = await waitForDraw(rpc, plan.request);      // the collectibles drawn, with the draw's proof
const { key } = await fetchVrfKeyForPull(rpc, pull);    // the VRF key in force when it was paid
verifyPull(pull, key).valid;                            // true: the proof checked by you
```

`player` is any Kit `TransactionSigner`, such as a keypair signer for a bot or
a wallet's signer in a browser. Every amount is a `bigint` in USDC base units
(1 USDC = `1_000_000n`).

`send` builds a version 1 transaction unless you ask for version 0 (see
[Transaction versions](#transaction-versions)). It does not guess how much
compute or account data a transaction needs. It simulates that exact
transaction against the chain as it is now, then declares the compute it used
plus 10% and 5,000 units (`withHeadroom`, never above the 1.4M ceiling) and
the account data it loaded plus 10% and 16 KiB (`withDataHeadroom`, never
above 64 MiB). The headroom covers what can change between the measurement
and yours (other pulls landing can move a draw by a few units, and an
account can grow), which a limit set at exactly the measured figure would
not. The base fee does not depend on the limit, but a priority fee, if you
set one, is paid on the whole limit. If the transaction still runs out of
budget, `send` measures it again and sends it again (up to `attempts` times,
3 by default). A transaction refused in preflight (the simulation the RPC
runs before forwarding it) costs nothing. One that lands and fails on chain
pays its network fee, and nothing else.

## Transaction versions

`send` builds **version 1** transactions (SIMD-0385) by default. The compute
unit limit, the priority fee, the loaded-accounts data limit and the heap
size are fields of the message's config instead of Compute Budget
instructions, and a transaction may be up to 4,096 bytes. **Version 0** is
there on request (`version: 0`), for a signer that cannot sign version 1 (a
Ledger today, or a Squads multisig). It allows up to 1,232 bytes, sets the
same limits with Compute Budget instructions, and takes address lookup tables
if you have them.

```ts
await send(plan.instructions, player);                                   // version 1
await send(plan.instructions, player, { version: 0 });                   // version 0
await send(instructions, keeper, { version: 0, addressLookupTables });  // lookup tables: version 0 only
```

### Wallets

Not every wallet signs version 1, so in a browser pick the version from the
wallet. `transactionVersionFor(wallet)` is 1 when a Wallet Standard wallet's
`supportedTransactionVersions` include 1 (it takes the wallet, or that list),
and 0 otherwise. `transactionVersionFor(wallet, feature)` reads the versions
of the feature your signer goes through, which is `solana:signTransaction` by
default when the wallet has it, or `solana:signAndSendTransaction` for a
sending signer. Pass the result to `send` and to every many-builder.

`send` also falls back on its own. When a version 1 transaction cannot be
signed, it builds and signs the same instructions at version 0 and sends that
(`versionFallback: false` turns this off). A refusal by the person in the
wallet is never retried (`isUserRejection` recognizes code 4001, or texts
such as "User rejected the request", "Transaction cancelled" and "Popup
closed"). A batch packed for version 1 can be too large for version 0, so
when the instructions do not fit one version 0 transaction, the fallback does
not send them. `send` throws `REPACK_AT_V0` instead, with the instructions to
pack again in its `context.instructions`. Send a many-builder's batches with
`sendBatches`, which packs them again at version 0 when it has to.

```ts
await send(plan.instructions, walletSigner, { version: transactionVersionFor(wallet) });
// A many-builder's batches, packed again for version 0 when the wallet cannot sign version 1.
const { signatures } = await sendBatches({ send, feePayer: owner, version: transactionVersionFor(wallet),
  build: (shape) => getClaimManyInstructions({ rpc, owner, assets, ...shape }) });
```

**Wallet warnings.** Wallets simulate a transaction before they show it,
and warn that a page may be malicious when they cannot predict what it does.
Ask the wallet to sign (`solana:signTransaction`, the default signer) and
let `send` broadcast it through your RPC, as Phantom's guidance asks. `send`
simulates the exact transaction first, declares its limits and broadcasts
with preflight. Keep the wallet the only signer, or let it sign first: `send`
adds other keypairs' signatures after the wallet's. Sign and send through the
wallet only when it offers nothing else.

**Wallets that only sign and send.** A signer that only sends (a wallet
offering `solana:signAndSendTransaction` alone, Kit's
`TransactionSendingSigner`) signs and sends the transaction itself, and
`send` confirms it by polling. Such a wallet, or one that modifies the
transaction as it signs, may change what `send` measured (the fee, the
limits, the blockhash). A transaction it made too large is refused before it
goes out (`TOO_LARGE`), one that needs more than declared is refused in
preflight (nothing charged), and one whose blockhash it replaced is never
called expired, only `TIMEOUT` after `timeoutMs`. A failure of a sending
wallet is not retried at version 0 unless it says the version was refused
(the wallet may have sent it).

### Batches

The builders that return `{ transactions, skipped }` (`getSettleInstructions`,
`getClaimManyInstructions`, `getDepositManyInstructions`,
`getWithdrawManyInstructions`, `getReclaimRentInstructions`) pack their
batches for a version too, 1 by default. `transactions` holds one instruction
list per transaction, and `skipped` the collectibles refused
(`SkippedCollectible[]`, each `{ asset, error }`). Pass them the `version`
(and lookup tables) you will send at.

```ts
const { transactions } = await getClaimManyInstructions({ rpc, owner, assets, version: 0 });
for (const ixs of transactions) await send(ixs, owner, { version: 0 });
```

When a person's wallet signs the batches, pass `reserve: WALLET_RESERVE`. It
leaves room for what the wallet may add as it signs, such as guard
instructions, so the wallet can simulate the transaction without warning. At
version 1 the batches stay as they are. At version 0 pass the pool's lookup
table as well, or size splits the batches further (two pNFT deposits take
1,204 bytes without it and 897 with it).

```ts
const { transactions } = await getDepositManyInstructions({ rpc, depositor, assets, version: 0, addressLookupTables, reserve: WALLET_RESERVE });
```

### Your own sending code

`createVGachaTransactionMessage` builds a message exactly as `send` does, and
`withVersionFallback(version, attempt)` is the same fallback. Keep `attempt`
to building and signing, because a failure after a transaction was sent must
not be retried at another version.

```ts
const { value: lifetime } = await rpc.getLatestBlockhash().send();
const signed = await withVersionFallback(transactionVersionFor(wallet), (version) =>
  signTransactionMessageWithSigners(createVGachaTransactionMessage({ instructions, feePayer: walletSigner, lifetime, version })));
```

### Sizes

`fitsInOneTransaction(instructions, feePayer, { version })` checks a set of
instructions against what `send` will build. That is the version's size limit
(`transactionSizeLimitOf`, 4,096 or 1,232 bytes, as `transactionSizeOf`
measures it), at most 64 accounts (`MAX_TRANSACTION_ACCOUNTS`), at most
`PACK_COMPUTE_BUDGET` (1.2M) by `estimateComputeUnits`, the runtime's
instruction trace, 64 instructions counting every one they call
(`MAX_INSTRUCTION_TRACE`, by `estimateInstructionTrace`), and the 10,000
bytes of logs the runtime keeps (`MAX_LOG_BYTES`, by `estimateLogBytes`),
since an event past the cut is in no log. The estimates are the most each
instruction took in the program's own runs, and an instruction whose builder
knows better carries its `cost` (a `CostedInstruction`).
`packInstructionGroups` packs groups of instructions with it. `reserve`
leaves part of each limit free, for instructions another transaction will
carry.

What a transaction carries at most, and what bounds it, with every
collectible of a collection of its own, a separate fee payer, and room kept
for a wallet (`WALLET_RESERVE`) and a tip:

| Batch | Version 1 | Version 0 | Version 0, the pool's lookup table |
|---|---|---|---|
| Deposits, Core | 9 (logs) | 2 (size) | 3 |
| Deposits, pNFT | 2 (logs) | 1 (size) | 1 (2 of one collection, its owner paying) |
| Withdrawals, Core | 11 (logs) | 3 (size) | 4 |
| Withdrawals, pNFT | 2 (trace, logs) | 1 (size) | 1 (2 of one rule set, their owner paying) |
| Claims, each on a page of its own | 26 (accounts) | 6 (size) | 8 |
| Claims, on one page | 32 (`MAX_CLAIM_BATCH`) | 12 (size) | 14 |
| Settlements | 10, a whole pull | 3 (size) | 5 |
| Draws (`getFulfillPullInstructions`, room for a tip alone) | 7 pulls of one, 5 of ten (compute) | 5 of one, 1 of ten (size) | the same |
| Pages of `getReclaimRentInstructions` | 55 (accounts) | 18 (size) | 20 |

An instruction list that cannot be split is refused instead.
`getVaultProposalInstructions` throws `TOO_LARGE`, as `send` does.

### Multisig vaults

A Squads v4 vault deposits, pulls, claims and withdraws like any wallet. Build
the instructions with the vault as the signer (`createNoopSigner(vault)`) and
put them in a vault transaction for the members to approve and execute.

```ts
const owner = createNoopSigner(vault);
const { transactions } = await getClaimManyInstructions({ rpc, owner, assets, reserve: SQUADS_VAULT_RESERVE });
const plan = await getPullInstructions({ rpc, player: owner, count: 1, unsentPulls, feePayer: member, ahead });
```

A vault signs long after its instructions are built, inside another
transaction, which changes a few things.

- Batches must leave what the proposal and its execute take, which is what
  `reserve: SQUADS_VAULT_RESERVE` does.
- Pack at the version the members will sign. Version 1 carries the most, ten
  Core deposits a vault transaction against five at version 0. Its execute
  needs a heap frame above the default 32 KiB (40 KiB for ten deposits), so
  send it with `heapSize: 256 * 1024` or Squads' `requestHeapFrame`. Version 0
  batches run in the default heap, so any wallet or app executes them as they
  are. When a member's wallet cannot sign version 1, build the batches again at
  version 0.
- Pulls get their nonce when built. Pass `unsentPulls`, the vault's pulls
  proposed and not yet run, so each takes its own. Two pulls built with the
  same nonce are never both paid. The later one is refused when it runs.
- The price can move while the members approve. Pass `ahead`, the draws that
  may land meanwhile (the pool's pace times the approval time), or a higher
  `maxUnitPrice`, up to twice the live price. A pull over its maximum is
  refused with nothing charged.
- `feePayer`, the member who executes, keeps the network fee out of the
  vault's SOL.
- When the vault's USDC account cannot receive a refund, the refund opens a
  new one. Pass the vault transaction's ephemeral signer as
  `newPlayerUsdc`, since a vault cannot sign for a fresh keypair.

Every proposal costs the member who creates it about 0.005 to 0.015 SOL in
rent, which Squads returns only to a multisig with a rent collector. Programs
that call VGacha by CPI are covered in the program's README.

## Priority fees

`priorityFee` sets a price in micro-lamports per compute unit, and
`priorityFeeLamports` a total in lamports instead.

| `priorityFee` | Price |
|---|---|
| a number | that price, as given, on every attempt |
| `"auto"` | read from the RPC for the pool's shared accounts the transaction writes |
| your own estimator, `(ctx) => Promise<bigint>` | what it returns, given `ctx` (`{ accounts, instructions, attempt, version }`); this is where a provider's estimate plugs in (the SDK names none) |
| 0, or not set | no priority fee |

**The accounts.** Pool transactions compete to write the pool's shared
accounts, which are its Config, root, pages, vault and rent fund
(`contendedAccountsOf`, read from a table generated from the IDL). A
claim or a refund writes only the vault, a request only the Config and the
vault. A request, a position or a token account is a wallet's own and is
left out.

**What the RPC reports.** For each of the last 150 slots or so,
getRecentPrioritizationFees gives the larger of the block's lowest
non-vote fee and, over the accounts given, the highest of each account's
lowest fee paid by a transaction writing it (Agave's prioritization fee
cache). Each figure is a minimum, the amount the cheapest transaction that
still landed paid. A slot nobody paid to write them reads as the block's
minimum, nearly always 0, even on a congested network.

**The `"auto"` statistic** (`recentPriorityFee`, `priorityFeeFromSamples`):

- Slots are weighted by recency, the weight halving every 30 slots (about 12
  seconds), so a spike counts within seconds and an old one fades.
- If the slots at 0 hold over 90% of that weight, the market is quiet and
  the fee is the floor, so a lone bidder in a few slots cannot raise it.
- Otherwise the fee is the 90th percentile of the busy slots' figures,
  weighted the same way. That is a bid that would have beaten the cheapest
  landed transaction in nine busy slots of ten, without following the few
  highest bidders.
- The result is kept within `minPriorityFee` (default 1,000 micro-lamports
  per unit, never 0) and `maxPriorityFee` (default 2,000,000, 2 lamports a
  unit), which also bound an estimator's answer.

A fee read that fails (the RPC, or your estimator) gives the floor and is
reported to `onPriorityFeeError`, and the send goes on.

**Escalation.** The fee is read again for every transaction `send` builds.
When an attempt expires without landing (see [Confirmation](#confirmation)),
the same instructions are sent again with the fee multiplied by
`feeEscalation` (default 1.5) for each expired attempt, within the ceiling.
The version 0 fallback reads the fee again too. A transaction that landed
and failed (it outgrew its limits) is measured and sent again at the same
fee, never a higher one. A fixed `priorityFee` stays as given.

**What it costs.** Either way the priority fee is the price times the
declared compute limit. A version 0 transaction states the price per compute
unit, a version 1 transaction the total (`priorityFeeLamportsFor`, rounded
up). The limit is the measured compute plus its headroom (`withHeadroom`), so
the headroom is paid for too.

## Confirmation

`send` waits for `commitment` (`"confirmed"` by default, or `"finalized"`)
through the signature subscription when given `rpcSubscriptions`, or else by
polling, and gives up after `timeoutMs` (default 180,000) either way, since
Kit's own wait has no time limit.

When the blockhash expires before a confirmation, `send` does not judge from a
node's silence alone. It looks the signature up once more in the RPC's
history (`searchTransactionHistory`), and only a node at or past the slot
that showed the expiry, with no record of it, makes it
`TRANSACTION_EXPIRED`. Then the same instructions go out again, at a raised
fee, while `attempts` (default 3) and time remain. If none lands, the error
says to **send the same instructions again**, never to build a new pull
([Retrying is safe](#pulls) explains why). `TIMEOUT` means no answer within
`timeoutMs` (it may still land, so look it up or resend the same
instructions).

Once a transaction went out, `send` never ends on a bare network error. A
status read that fails (a rate limit, a 5xx, the network) is asked again with
backoff until the deadline, and a subscription that fails to connect or
closes falls back to polling. `TIMEOUT` and `TRANSACTION_EXPIRED` carry
`context.signature`. `abortSignal` stops a send (`ABORTED`, with
`context.signature` once it went out). `skipPreflight: true` skips the RPC's
simulation (a failure then lands and pays its network fee).

## How the pool works, in short

1. **A depositor puts a collectible in** (`getDepositInstructions`). It waits
   for its value from the pool's price authority (`Pricing`), then enters the
   draw (`Live`). From then on it earns a share of every pull, the expected
   price in equal shares with every collectible in the draw and the premium
   by the square root of its price up to $100,000 (`premiumWeightOf`).
   `listingOdds` gives what a collectible at a given price is paid on average
   by the time it is drawn, and its chance of a loss (of being paid less than
   its price). `positionEarnings` and `underPriceOdds` give the same for a
   position in the draw, from what it has earned so far.
2. **A player pulls** (`getPullInstructions`). Each collectible is charged the
   pool's price at its own draw, which is the harmonic mean of the values of
   the collectibles it is drawn from plus the depositors' premium and the
   protocol fee. Whatever the player paid in above that comes back. The pull
   waits (`Awaiting`) for the pool's bot to prove its VRF. Past the pool's
   timeout, anyone draws it instead, from the round of
   [drand](https://docs.drand.love/)'s public beacon fixed when it was paid.
3. **The draw picks the collectibles** with odds of 1/value. Each collectible
   drawn is settled (`getSettleInstructions`, by anyone). It then becomes the
   player's, held in custody (`Held`), and its depositor is paid what it
   earned.
4. **The player takes it home** (`getWithdrawInstructions`) or relists it
   (`getRelistInstructions`). A depositor takes a collectible out the same
   way, with its earnings.

A position's status is one of `PositionStatus`:

| Status | Meaning |
|---|---|
| `Pricing` | deposited, waiting for its first price |
| `Live` | in the draw, earning |
| `Leaving` | its withdrawal is waiting, and it leaves as soon as no draw is pending |
| `Parked` | waiting for `reload_parked` to put it in the draw (relisted, first priced while a pull was pending, or back from resting) |
| `Held` | held in custody for its owner (drawn and settled for a player, or relisted and returned because it could not go back in) |
| `Stuck` | its issuer froze it, and it leaves once thawed |
| `Resting` | priced under half the entry minimum, so it is out of the draw and earns nothing, with its earnings paid when it rested; it can be withdrawn at any time, or goes back in once priced at or above half the entry minimum again |

For prices, `valueBounds(position, config, now)` gives the range the price
authority may set now (the day's ×2 / ÷2 band within the pool's bounds, and
when that band ends). `restLine(config)` gives the value under which a
collectible rests, `isUnderRestLine(value, config)` checks a value against it,
and `nextPriceCheck(lastCheckedAt)` says when the bot's weekly check is due at
the latest. A keeper rests a collectible under the line with
`getRestInstructions` (permissionless, with no pull pending).

## Pulls

```ts
const plan = await getPullInstructions({ rpc, player, count: 3 });
plan.unitPrice; // the pool's price of one collectible now
plan.total;     // unitPrice x count, not what the pull will cost (see expectedPullTotal below)
plan.maxTotal;  // what is paid in, and the most it can cost: maxUnitPrice x count
plan.request;   // the pull's address, to read it, wait on it and verify it
```

Before showing a pull button, check with `fetchPool` whether the program would
take a pull, by its own rules.

| Field | Meaning |
|---|---|
| `pool.open` | true when the pool is not paused or frozen and has enough free collectibles and a price |
| `pool.frozenUntil` | set while the guardian's freeze holds, to when it ends. Until then nothing moves, withdrawals and claims included, for at most 10 days. |
| `pool.freeCollectibles` | the most collectibles one pull may ask for now |
| `pool.exitsFirstFrom` | set when a withdrawal waits, to a minute after the first of them. From that time new pulls wait until they go through, so a stream of pulls never holds a withdrawal back. With no pull pending they also wait for the first 10 seconds, while the pool's bot completes it, so nobody draws a collectible its owner is taking out. |
| `pool.parkedFirstFrom` | set when relisted collectibles wait to go back into the draw, to a minute after the first of them. From that time new pulls wait until they are back in, so a stream of pulls never keeps what players relist out of the draw. |
| `pool.repricesFirst` | set, as `{ from, until }`, while the price authority's reprice window holds new pulls back so prices of collectibles in the draw can land. A window lasts at most 5 minutes and opens at most once an hour, and `repriceHold(config, now)` computes it from a config. |

`getPullInstructions` checks the same before anything is signed.

A pull pays in its maximum per collectible (`plan.maxTotal`). At the draw the
program charges each collectible the pool's price as it stands then (the
collectibles drawn before it already gone), never more than the maximum, and
the rest comes back (`getRefundPullInstructions`). The pool's bot adds that
refund to the transaction that draws the pull when it fits there, and
otherwise sends it shortly after. Anyone may send it, and it pays only into a
USDC account of the player's (while the player has none that can take it, the
refund stays in the pull's account until one does). A collectible whose price
would pass the maximum is not drawn, and is paid back. If the price is past
the maximum when you pay, the pull is refused and no USDC moves (a refusal in
preflight costs nothing, and one that lands and fails costs only its network
fee).

**The default maximum** is the price shown plus a margin (`pullMarginBps`),
which covers how far the price can rise before this pull's last collectible
is drawn. The cheaper collectibles are the likelier to be drawn, so each draw
usually leaves the pool a little dearer. The margin counts every draw that
can land before this pull's last one (those of pulls already queued, this
pull's own earlier draws, and those of pulls that may land while the player
signs, `ahead`). It is at least `MIN_MARGIN_BPS` (0.5%, for a deposit,
withdrawal or price change landing meanwhile) and at most `MAX_MARGIN_BPS`
(50%, reached only on a nearly empty pool). Two options tighten it, and the
site passes both.

- **`moments`** are the pool's weight moments `{ m1, m2, m3 }`, the sums over
  the collectibles in the draw of w, w² and w³ with w = 1 / price in USD (the
  site's pool summary gives them, and `fetchPositions` gives what to compute
  them from). With them the margin covers the weight those draws take on
  the mean plus three standard deviations, following the pool's make-up as
  it empties (the removal path), so all but about one run of draws in a
  thousand. Without them it covers the worst case, where every draw is the
  cheapest collectible (`cheapest` if given, else the resting line, half the
  entry minimum, or the pool's minimum value if that is higher).
- **`ahead`** is how many draws other pulls may land while the player signs,
  `aheadDraws(drawsPerMinute)` of the pool's recent pace (30 seconds of it,
  as a Poisson count's mean plus three standard deviations, at least
  `AHEAD_DRAWS`, 5). A multisig's vault signs much later, so it passes more
  ([Multisig vaults](#multisig-vaults)).

```ts
const { config } = await fetchPool(rpc);
const plan = await getPullInstructions({ rpc, player, count: 3, moments, ahead: aheadDraws(drawsPerMinute) });
const expected = expectedPullTotal(config, 3, quoteOf(plan.unitPrice), moments); // what it should cost, on average
```

Show your users `expectedPullTotal(...)` and `plan.maxTotal`. The first is
what the pull should cost on average, with each collectible at the price
expected after those drawn before it (the figure the site shows), and the
second is what the wallet shows and the most it can cost. `plan.total` is
only `unitPrice` times `count`, the price of the first draw for every one,
and is below what a pull of several usually costs. `fetchPullResult` gives
each collectible's `prices`, `charged` and `refund`.

**Retrying is safe.** If `send` throws `TRANSACTION_EXPIRED` or `TIMEOUT`, or
fails without a clear answer (a lost connection), send **the same
`plan.instructions` again** (see [Confirmation](#confirmation)). Every pull of
a wallet carries the wallet's next number, kept on chain in its pull counter,
and the program takes each number once, ever. If the first one landed, the
second is refused (`StaleNonce`) and the pull is never paid twice, however
late it comes, even after the first pull was settled and closed. Building a
new plan takes the next number and makes a new pull. Two pulls of one wallet
built at the same moment take the same number, so the second is refused, and
building it again takes the next. A refused transaction moves no USDC.
Refused in preflight, it costs nothing, and if it lands and fails it pays
only its network fee. To recover after a restart, find the player's pulls
with `fetchOpenPulls(rpc, { player })`.

**Finishing a pull without the pool's bot.** The bot draws, settles and pays
back within seconds. When it does not, any wallet can. The wallet that signs
pays the fees and gets nothing but the small tip a pull sets aside for a draw
without a proof. Offer your users this, or run it for them:

```ts
for (const pull of await fetchOpenPulls(rpc, { player })) {
  if (pull.data.status === RequestStatus.Awaiting) {
    // Past the pool's timeout, it is drawn from the beacon's round fixed when it was paid (null until that is out).
    const late = await getLateDrawInstructions({ rpc, submitter: anyone });
    if (late) await send(late.instructions, anyone);
    continue; // drawn, and settled on the next pass
  }
  for (const ixs of (await getSettleInstructions({ rpc, request: pull.address, settler: anyone })).transactions) {
    await send(ixs, anyone);                                     // its collectibles become the player's
  }
  const refund = await getRefundPullInstructions({ rpc, request: pull.address, caller: anyone });
  if (refund) await send(refund.instructions, anyone);           // what it was not charged, back to the player
}
```

`getSettleInstructions` returns `{ transactions, skipped }`, one instruction
list per transaction, packed into as few as fit at the version you send them
at (`fitsInOneTransaction`; at version 0 a pull of ten collectibles from as
many depositors takes more than one). The refund is paid only into a USDC
account of the player's that can take it, so anyone else gets `null` while
the player has none (a missing account is made only when the player sends
its own refund, and a new one when its usual one is frozen). Pulls are drawn
in the order they were paid, so a pull waits for the ones before it. Run it
again until the player's own is drawn. The repository's `node
scripts/vgacha/rescue.mjs finish <wallet> --keypair <file>` does the same from
a command line (any wallet with SOL for the fees can run it for any other).

`autoRelistMax` sets a standing order, so every collectible drawn that is
valued at most that much goes straight back into the pool as the player's
own.

## Checking a draw

```ts
const pull = await fetchPullResult(rpc, request); // from the chain alone, even long after
// or, with the payment and draw signatures (an indexer keeps them), from just those two transactions
// const pull = await fetchPullResult(rpc, request, { signatures: { paidIn, drawnIn } });
if (!pull) throw new Error("no pull at that address");
const { key } = await fetchVrfKeyForPull(rpc, pull); // the key in force when it was paid
const check = verifyPull(pull, key, { request: openAccount, slotHashes }); // both optional
check.valid;  // true only for what was proven (below)
check.how;    // "proof": the pool's VRF; past its timeout, "beacon": a round of drand's, or "fallback": a slot hash
check.checks; // { proof, alpha, seedSlot, beacon, beaconRound, fallbackSlot, fallbackHash, collectibles }: "passed", "failed" or "unchecked"
check.seed;   // the 64-byte seed the program drew the collectibles with
```

**Where it is read from.** `fetchPullResult` reads the program's own events in
the pull's payment and draw transactions, and only those the program itself
emitted. They are `PullRequested` (the input), `PullDrawn` and `PullSeeded`
(the proof and the slot hash), `PullDrawnBeacon` (the round, its signature
and what fixed it) or `PullDrawnFallback`, and `CollectibleDrawn` for each
collectible. The program checked what drew the pull on chain before emitting
it. Events stay in Solana's transaction history for
good, so any pull can be checked at any time against an RPC that serves
history (archive providers do, back to the network's start). The slot hashes
themselves are kept by the chain for only about three and a half minutes,
which is why `slotHashes` is optional.

**What `valid` means.** `valid` is true only when the randomness is proven
here and no check that ran failed.

- For a proven draw, the VRF proof verifies for `pull.alpha` under the key.
- For a draw by the beacon, the signature is drand's for its round
  (`verifyBeacon`, under the network's public key), and the round is the one
  the payment fixed (`beaconRoundOf`, from when it was paid and the pool's
  timeout then, both in `PullDrawnBeacon`). Both hold for good, so it can be
  proven years later.
- For a fallback draw, its slot is at or past the request's fallback slot and
  its hash is the SlotHashes sysvar's. That needs the open request account
  (`request`) and the sysvar's bytes (`slotHashes`) read while they still
  hold the slot (about three and a half minutes). Without them a fallback
  draw is `valid: false` with both checks `"unchecked"`, meaning it was not
  proven here, though the program checked it on chain.

Given the data, three more checks run.

- `alpha` checks that the pull's input belongs to this pull. It must equal
  the request account's, or be recomputed as the program fixes it at payment
  (`pullAlpha` uses its id, the player, the count, the paying slot and that
  slot's parent hash from `slotHashes`). Without either, a genuine proof of
  another pull passed off as this one would verify, so `checks.alpha` is then
  `"unchecked"`.
- `seedSlot` checks that the seed mixes in the paying slot's hash (the
  request's slot, the sysvar's hash).
- `collectibles` uses `verifyPullDraw(pull, key, { replay })` to replay the
  draw from the seed on the pool's state just before it (its root tree, total
  weight and pages, as kept by a keeper or an indexer) and compare the
  collectibles.

`verifyPull` runs the program's own ECVRF verifier (RFC 9381,
ECVRF-EDWARDS25519-SHA512-TAI, checked against the RFC's vectors), with
the same strict decoding (only canonical point encodings, and no
small-order hash-to-curve candidate). It derives the seed exactly as the
program does, mixing the VRF output with the hash of the slot the pull was
paid in, which nobody knew when it was signed.

**Reading a pull.** `waitForDraw` resolves only with a complete pull, one
that is drawn, names every collectible and has its proof, or what drew it
without one, read (`isPullComplete`). While the RPC's history lags behind the account, it
reads the history again until the deadline, then throws `TIMEOUT` with what
it read in `context.pull`. An RPC that refuses (403) or keeps failing
(429, 5xx) fails it with its own error. Anyone can add transactions
mentioning a request, so the history read is bounded. Pass the payment and
draw signatures when you know them (`signatures: { paidIn, drawnIn }`, which
skips the history search), or raise `maxSignatures` (20,000) and
`maxTransactions` (100). A history longer than the bound throws
`HISTORY_TOO_LONG` rather than reading as no pull.

## Collectibles

```ts
// A Metaplex Core asset or a programmable NFT, told apart by its account.
// acceptMin: the least it may be valued at (0: any value the pool takes; a first price is at least the entry minimum, $100 at launch).
await send(await getDepositInstructions({ rpc, depositor, asset, acceptMin: 100_000_000n }), depositor);

// What a wallet has in the pool.
const mine = await fetchPositionsByOwner(rpc, depositor.address, { status: PositionStatus.Live });

// Earnings of many collectibles, one payment per transaction.
const { transactions } = await getClaimManyInstructions({ rpc, owner: depositor, assets });
for (const ixs of transactions) await send(ixs, depositor);

// Take a collectible out (yours, or one you won), with what it earned.
await send(await getWithdrawInstructions({ rpc, owner, asset }), owner);

// Many at once: one instruction list per transaction, and what was refused, with why.
const deposits = await getDepositManyInstructions({ rpc, depositor, assets }); // acceptMin for all, or acceptMins: Map of asset to its own
for (const ixs of deposits.transactions) await send(ixs, depositor);
const withdrawals = await getWithdrawManyInstructions({ rpc, owner, assets });
for (const ixs of withdrawals.transactions) await send(ixs, owner);
withdrawals.skipped; // [{ asset, error }]: error.code NOT_IN_POOL, NOT_YOURS or POSITION_DRAWN
```

The many-builders (`getClaimManyInstructions`, `getDepositManyInstructions`,
`getWithdrawManyInstructions`) fill each transaction while it fits as
`createSender` builds it (`fitsInOneTransaction` checks size, accounts,
compute, the instruction trace and the logs). Pass the `version` you will send at, and `feePayer` when another
wallet pays the fees, so the transactions are sized for them. The owner's
USDC account is made only when it is missing, once, in the first
transaction.

A collectible drawn in a pull keeps its `Live` or `Leaving` status until the
pull is settled (within seconds), but it has left the draw and belongs to
the player. Claiming or withdrawing it throws `POSITION_DRAWN`, the
many-builders skip it, and the keepers' builders leave it to the settlement.

A collectible in the draw always leaves through a withdrawal. The withdrawal
marks it leaving, and the pool's bot sends it and its earnings to the owner
within seconds, as soon as no draw is pending (anyone can do it too, with
`getFinishWithdrawInstructions`). A relisted collectible likewise waits,
parked, until the bot puts it back in the draw. Because these always take the
same path, what the owner signs costs the same whatever others do meanwhile,
so it is measured exactly and signed once.

A deposit is refused before anything is signed when the collectible is not in
the wallet, not in a collection the pool admits, or frozen by its issuer
(`VGachaError` with codes `NOT_IN_WALLET`, `COLLECTION_NOT_ADMITTED` and
`COLLECTIBLE_FROZEN`).

Issuers keep powers over their collectibles even inside the pool. Collector
Crypt can freeze, move and burn its collectibles, Rip Cars can freeze and burn
them, and Beezie can freeze them. `fetchCollectibleState` tells, from the
collectible's own account, whether a collectible is `held`, `frozen` or `gone`
(or `unknown`, when its layout cannot be read).

## Keepers

Anyone may run the chores the pool's own bot runs. Every payment goes where
the program says. The caller gets none of it, apart from the tip a pull sets
aside for whoever draws it without a proof, and pays only the network fees, with one
exception. An eviction, a rest or a set-aside withdrawal that pays earnings
to a depositor with no USDC account also creates that account at the caller's
cost (a token account's rent, about 0.0015 SOL at today's rate, which stays
with the depositor). With no earnings to pay, none is made. When the account
exists but cannot take a payment, the earnings go to the depositor's Owed
account instead.

Each builder returns nothing (an empty list, `null`, or empty
`transactions`) while the program would refuse it, and never throws for that,
so a keeper can call them in a loop. The guardian's freeze, which the program
applies to every one of these instructions, is judged by the chain's clock
(the Clock sysvar, read with the config), not the local one.

| Chore | What it does |
|---|---|
| `getLateDrawInstructions` | Draws the oldest pull once it can no longer be proven, and its sender gets the tip the pull set aside for it. No player depends on the pool's bot. The pull is drawn from the round of drand's beacon fixed when it was paid (the first due once its timeout is over, `beaconRoundOf`), whose signature the builder reads from the network's public endpoints, checks, and hands to the program, which verifies it (`fulfill_beacon`). A round has one signature, published for good, so the draw is the same whoever sends it and whenever. It returns `null` until the round is out, and throws `BEACON_UNAVAILABLE` when no endpoint gives it. `beaconSignature` puts your own reader in place of `fetchBeaconSignature`. From an hour after the timeout (or after a freeze that outlasted it), or from its fallback slot for a pull paid within a day of a cluster restart (`beaconDraws`), it draws by a slot hash instead (`fulfill_fallback`). |
| `getSettleInstructions` | Settles a drawn pull, so its collectibles become the player's and its depositors are paid. One instruction list per transaction, packed for the version sent at. A depositor whose USDC account is missing gets one (made by the program). One whose account cannot take a payment (frozen, or another owner's) has its earnings kept in its Owed account, so a settlement is never blocked and the settler pays only its fee. |
| `getRefundPullInstructions` | Pays a drawn pull's player back what it paid in and was not charged, into a USDC account of the player's that can take it (`null` for anyone but the player while it has none). When the player sends it and its account cannot receive, it opens a new one, at a fresh keypair or at `newPlayerUsdc` when given (a vault's ephemeral signer). The pull closes once it is settled and paid back. |
| `getFinishWithdrawInstructions` | Completes a withdrawal (a collectible in the draw always leaves this way), once no draw is pending. |
| `getStrandLeavingInstructions` | Sets aside a withdrawal that cannot complete (its issuer blocks the transfer, or its depositor made the delivery fail), which would hold back every pull (`ExitsFirst`). The collectible stays in custody as `Stuck` for its depositor, with its earnings paid. It is due once it has waited `STRAND_AFTER_SECS` (10 minutes) of the pool's running time (`strandDue`, which does not count time paused or frozen), with no draw pending, and the pool's keeper may do it at once. Send it after a failed finish. |
| `getReloadParkedInstructions` | Puts a relisted collectible back into the draw once no draw is pending (pulls wait for it once it has waited a minute, `ParkedFirst`). One that cannot go back (its collection disallowed, frozen or taken by its issuer, its value out of bounds) is returned to its owner, and one valued under the resting line rests. It takes a freed slot first, or else the last page's never-used one. When every page is full and it will take a slot, the same transaction opens the next page (`add_page`), its rent fronted by the caller and repaid by the program from the pool's rent fund. One that will not take a slot opens none. |
| `getStrandParkedInstructions` | Returns a relisted collectible that could not go back into the draw to its owner, held, once it has waited `STRAND_AFTER_SECS` of the pool's running time (`strandDue`), so it never holds pulls back. Send it after a failed reload. |
| `findBlockedCollectibles` + `getEvictBlockedInstructions` | Find (with batched reads) and take out of the draw every collectible its issuer froze, moved or burned, once no draw is pending. |
| `getRestInstructions` | Takes a collectible valued under the resting line out of the draw, its earnings paid, once no draw is pending. |
| `getSweepFeesInstructions` | Moves the protocol's fees from the vault to its treasury (the keeper's allowance stays owed), and `minAmount` waits until that much has built up. |
| `getTakeRentSurplusInstructions` | Refills the pool's keeper in SOL from what the rent fund holds above its reserve (no signer). The program pays it before any fees, so `getRefillKeeperInstructions` is `null` (`RentSurplusFirst`) while there is a surplus. |
| `getRefillKeeperInstructions` | Pays the pool's keeper from the fees owed, within its allowance, while its balance is under its floor (`keeperFloor`, a page's rent plus the config's `keeperMargin`, never under `KEEPER_CUSHION`, 1 SOL). `surplusTaken` is the lamports a `take_rent_surplus` earlier in the same transaction moves, so the two go together when the take spends the whole surplus. |
| `getReclaimRentInstructions` | Returns to the pool's rent fund what the root and the pages hold above their rent-exempt minimum at the chain's current rent (rent falls in steps, SIMD-0437, and a page is about 172 KB), each left at its minimum. It returns `{ transactions, skipped }`, with the pages packed for `feePayer` and the version sent at, and no transaction when nothing is above the minimum or the pool is frozen. It runs while paused. About once a day is enough, and the fund's surplus refills the pool's keeper first. |

`examples/keeper.ts` runs them all in a loop.

## Live events

```ts
for await (const { signature, events } of watchPoolEvents({ rpcSubscriptions, abortSignal })) {
  for (const e of events) if (e.name === "CollectibleDrawn") console.log(e.data.asset);
}
```

A logs subscription is best effort, since an RPC can drop notifications. For a
complete record, read the chain (`fetchPullResult`, `fetchOpenPulls`,
`fetchPositions`).

## RPC endpoints and scans

**Monotonic reads and a backup endpoint.** An RPC endpoint spreads its calls
across nodes that can lag one another by a few slots, so a read can come back
from before a transaction that already confirmed, and a transaction built on
it fails. `createMonotonicTransport` wraps a Kit transport. It keeps the
highest slot each answer reports (a read's or a simulation's context, a
confirmed signature status) and asks later reads, simulations and preflights
for at least that slot (`minContextSlot`), asking again while a node is
behind. With `backup`, a call the main endpoint cannot answer at all (down,
rate-limited, a key it refuses, a node without the history, or a method it
does not serve, as `isUnreachable` decides) goes to the backup, and so does,
once, a call the main endpoint still answers from behind after every try. A
refusal is an answer and never goes there. `classifyRpcError` gives the kind of a failed
call (`"unreachable"`, `"behind"` or `"refused"`, an `RpcFailure`), read from
its HTTP status and JSON-RPC code rather than its text.

```ts
const transport = createMonotonicTransport(createDefaultRpcTransport({ url: rpcUrl }), {
  backup: createDefaultRpcTransport({ url: backupUrl }),
});
const rpc = createSolanaRpcFromTransport(transport);
raiseSlotFloor(transport.floor, slot); // a slot learned elsewhere (a subscription's notification)
```

Give a second transport (an endpoint for getProgramAccounts, say)
`{ floor: transport.floor }` to share the floor.

**Program-account scans.** Every scan of the SDK (`fetchProgramAccounts`,
`fetchPoolAccounts`, `fetchPositions`, `fetchOpenPulls`, the late draw's
queue) reads with getProgramAccounts, unless you set a reader for an RPC with
a paged or cheaper extension. Set it once at start-up, and it applies to
every scan. Return null to let a scan read the usual way.

```ts
useProgramAccountsReader(async ({ programAddress, filters, commitment, pageSize }) => {
  const found = await pagedScan(programAddress, filters, commitment, pageSize); // your provider's call
  return found ? { accounts: found.accounts, slot: found.slot } : null;      // [{ address, data }], the first page's slot
});
```

`filters` include the account kind's discriminator at offset 0, as
`{ offset, bytes }` with raw bytes. `fetchPoolAccounts(rpc, "Position",
filters)` decodes what a scan finds (with `decodePoolAccount`, which reads an
older, shorter layout with its new fields as zero), `ACCOUNT_OFFSETS` gives
the offsets scans filter on, and `fetchRawAccounts` reads any number of
accounts, 100 a call.

## Prover and governance

Two parts most applications never need are published apart, so they are in
your bundle only if you import them:

- **`@vollectorid/vgacha-sdk/prover`** holds the ECVRF prover, `prove(secret,
  alpha)` and `vrfPublicKey(secret)`, for whoever holds the pool's VRF key
  (its bot) and for test pools. Players and depositors only verify, with
  `verifyProof` and `verifyPull` from the main entry.
- **`@vollectorid/vgacha-sdk/governance`** reads, from the chain, the Squads
  v4 multisigs that hold the program's upgrade authority and the pool's admin
  role. `fetchPendingChanges` lists every proposal not executed yet, with each
  action described (`describeChange`) and the time its time lock lets it run.
  `fetchReleases` gives the releases the program records,
  `fetchUpgradeAuthority` the authority, and `fetchVerification` the source
  verification that authority recorded with OtterSec.
  `getUpgradeProposalInstructions`, `extensionNeeded` and
  `getExtendProgramInstruction` build an upgrade.
  `getVaultProposalInstructions` proposes any instructions through a
  multisig's vault, and executes them too when the multisig allows it at once.
  `getGuardianActionInstructions` builds, for a member of the guardian
  multisig, a pause or a freeze that lands in one transaction. Multisig
  transactions are version 0.

```ts
import { describeChange, fetchPendingChanges, fetchUpgradeAuthority, fetchVerification } from "@vollectorid/vgacha-sdk/governance";

const authority = await fetchUpgradeAuthority(rpc);       // null once the program is immutable
const verification = await fetchVerification(authority);  // null without a record by that authority
const { pending } = await fetchPendingChanges({ rpc, multisig });
for (const change of pending) console.log(change.index, change.executableAt, change.actions.map((a) => describeChange(a)));
```

The program's Anchor IDL is published with the package as JSON, byte for
byte the file the program's build writes. Import it with
`import idl from "@vollectorid/vgacha-sdk/idl.json"` (adding
`with { type: "json" }` in Node). No code of the SDK imports it, so it is in
a bundle only where an application imports it itself.

## Errors

The SDK refuses some requests before anything is signed, with a
`VGachaError` whose `code` is stable. `VGACHA_ERROR_CODES` lists every code,
so an application can word each one and have the compiler check that none is
left out (a `switch` on `VGachaErrorCode` with a `never` default).

| Code | Raised when |
|---|---|
| `POOL_NOT_FOUND` | There is no pool at the program address on this RPC's cluster. |
| `POOL_PAUSED` | Pulling while the pool is paused (withdrawals still work). |
| `POOL_FROZEN` | Pulling while the guardian's freeze holds (nothing moves until it ends, at most 10 days, withdrawals and claims included). Keeper builders return nothing instead. |
| `NO_LIVE_COLLECTIBLES` | Pulling with no collectible live. |
| `NOT_ENOUGH_COLLECTIBLES` | Asking for more collectibles than are free (the pool's collectibles not already promised to pulls waiting for their draw). |
| `NOT_ENOUGH_USDC` | The wallet holds less USDC than the pull's maximum (`plan.maxTotal`), even though what is not charged comes back. Its `context` is `{ maxTotal, held }`, and the pull's other refusals carry their figures too (see `getPullInstructions`). |
| `EXITS_FIRST` | A withdrawal is going through first, and pulls open again in a few seconds. |
| `PARKED_FIRST` | Relisted collectibles are going back into the draw first, and pulls open again in a few seconds. |
| `REPRICES_FIRST` | The pool's prices are being updated first (a reprice window), and pulls open again within a few minutes. |
| `NOT_ENOUGH_SOL` | The wallet cannot cover the SOL a pull sets aside (its request's rent and each collectible's position rent, at today's rent, and its tip), its network fee (`signatureFeeOf`, computed locally) and its own rent-exempt minimum. A priority fee comes on top. |
| `RPC_UNTRUSTED` | The RPC reported a rent no chain has charged, or no Rent sysvar, so nothing is built on it. |
| `POOL_TOO_SMALL` | Fewer free collectibles than the pool's minimum for pulls. |
| `INVALID_COUNT` | A pull count outside 1 to 10. |
| `INVALID_TIP` | A tip over `MAX_TIP` (0.01 SOL), taken to be a mistake (SOL given for lamports). |
| `INVALID_OPTIONS` | Options that cannot be used, such as address lookup tables for a version 1 transaction, a VRF proof that is not 80 bytes, a priority fee that is not a whole number of micro-lamports (or a floor above the ceiling), a `maxUnitPrice` over twice the live price (`MAX_UNIT_PRICE_FACTOR`), or an `autoRelistMax` over the pool's greatest value. |
| `NOT_A_POOL_ACCOUNT` | Bytes given to `decodePoolAccount` that are not an account of the kind named. |
| `NOT_A_COLLECTIBLE` | The address is neither a Core asset nor a mint. |
| `NOT_IN_WALLET` | The collectible is not in the signer's wallet. |
| `NO_COLLECTION` | The collectible has no verified collection. |
| `COLLECTION_NOT_ADMITTED` | The pool does not take this collection. |
| `COLLECTIBLE_FROZEN` | Its issuer has frozen the collectible. |
| `COLLECTIBLE_LOCKED` | A pNFT locked by a delegate (listed or staked elsewhere). |
| `NOT_IN_POOL` | The collectible has no position in the pool. |
| `NOT_YOURS` | The position is not the signer's. |
| `NOT_EARNING` | Claiming from a collectible that is not in the draw. |
| `NOT_HELD` | Relisting a collectible that is not held for the signer. |
| `POSITION_DRAWN` | Claiming or withdrawing a collectible just drawn in a pull. It is the player's once the pull is settled (within seconds), and its earnings go to its depositor then. |
| `MISSING_ACCOUNT` | An account the program needs is not on chain. |
| `USDC_ACCOUNT_UNUSABLE` | Your USDC account cannot take or make a payment (frozen, or another owner's). Pass `usdcAccount` to `getClaimOwedInstructions`, or `playerUsdc` to `getPullInstructions`. Claims and withdrawals of many collectibles refuse to build until it can. |
| `POOL_MOVED` | The pool changed between the reads a draw was planned from (a collectible came or went), so build it again. |
| `BEACON_UNAVAILABLE` | The beacon's round that draws a pull is out, and no endpoint gave its signature (the message says how each failed). Try again in a moment. |
| `TIMEOUT` | A wait ran out (`send`'s `timeoutMs`, on either confirmation path, or `waitForDraw`'s). The transaction may still land, so look it up or send the same instructions again. |
| `TRANSACTION_EXPIRED` | The blockhash expired, a node past the expiry has no record of the transaction, and no attempt was left, so nothing was charged. Send the same instructions again, and never build a new pull for it. |
| `ABORTED` | `abortSignal` stopped a send (`context.signature` is set when it had gone out, and it may still land). |
| `SIGNING_FAILED` | The wallet did not sign (its error is the `cause`; `isUserRejection` tells a refusal by the person), or a signer was missing. |
| `REPACK_AT_V0` | The wallet could not sign version 1 and the instructions do not fit version 0 (`context.instructions`). Pack them again at `version: 0` (`sendBatches` does it for a many-builder). |
| `TOO_LARGE` | The instructions do not fit one transaction of the version (size or 64 accounts). Split them with `packInstructionGroups`. |
| `HISTORY_TOO_LONG` | More transactions mention a pull than the history read reaches, and its payment is past them. Pass its signatures, or raise `maxSignatures`. |

Errors from the program itself (a failed transaction or simulation) carry
its error code. `programErrorCode(e)` reads it, and `explainError(e)` puts
any error in words. `programErrorFrom(e, { logs })` gives `{ code, name,
message }`, from the code or, when there is none, from the "Error Code:" line
of the logs. `programErrorInfo` gives the same for a code or a name
(`"StaleNonce"`), and the generated `VGACHA_ERROR__*` constants name each
one. `explainError` and `programErrorFrom` also take a failure as the RPC
reports it, a simulation's `{ err, logs }` or a landed transaction's `err`.

A custom code another program raised (the token program, Metaplex) is not
the program's. To tell them apart, these functions look at the failing
instruction when you pass the transaction's message
(`{ transactionMessage }`), or else at the logs. With neither, any custom
code is taken as the program's.

Some program errors mean another transaction got there first while the
wallet was open, for example the bot drew the pull, the collectible was
withdrawn or a page filled. `explainError` words those as what happened (the
pool changed, it already went through), not as the rule that refused them.

`isNetworkError(e)` tells a failure of the network from one of the
transaction. It is true when the RPC rate limited or failed the request, the
node reported itself unhealthy, or the request never reached it (offline, a
dropped connection, a timeout). An error carrying a program's code or logs is never
the network's. `send` resends through these on its own, but reads, and
wallets that send what they sign, pass them on. Sending the same
instructions again is safe after either kind, because the program refuses an
instruction that already ran.

```ts
try { await send(plan.instructions, player); }
catch (e) {
  if (programErrorCode(e) === VGACHA_ERROR__PRICE_MOVED) { /* read the price again */ }
  else if (isNetworkError(e)) { /* try again in a moment */ }
  console.log(explainError(e));
}
```

## Security

The program checks every account, signer and amount on its own, so nothing
the SDK builds can take someone's funds or collectibles by mistake. The worst
a bad transaction can do is get refused.

**Keep the program address as it is.** The SDK uses the one in the program's
IDL, which is the verified deployment. Pass `programAddress` only for a
deployment you run yourself, such as a local validator or devnet, and never
read it from user input or from a remote config. A transaction signed against
some other program hands that program whatever the instruction allows, which
for a pull includes moving the player's USDC. To check the deployed code
yourself, the verified build is listed in OtterSec's registry and on the
explorers, and every release is recorded on chain.

**Pick an RPC you trust.** Every read goes through it. A dishonest RPC cannot
make the program do anything wrong, because every transaction is checked on
chain, but it can lie to your interface. It could show a wrong price (a pull
still cannot charge more than the maximum the player signs), or hand
`verifyPull` a fake VRF key and proof. To check draws independently, get the
VRF key from somewhere other than that RPC, for example with
`fetchVrfKeyForPull` (the program's `VrfKeyChanged` events) read through a
second one, and pass `verifyPull` the request account and the SlotHashes
sysvar read there too.

**Keys.** The SDK never touches private keys, since it takes Kit signers.
Keep a bot's key out of your code and out of the repository, leave only the
SOL and USDC it needs in its wallet, and in a browser use the wallet's own
signer.

**Supply chain.** Every dependency is pinned to an exact version, installed
without running install scripts, and only once its release is a week old (see
`.npmrc`). CI runs `npm audit` and checks npm's registry signatures. Releases
are published from CI with npm provenance, so each version on npm links back
to the commit and the workflow that built it.

**Reporting a vulnerability.** Report it privately through the repository's
Security tab on GitHub ("Report a vulnerability"), as its SECURITY.md
describes, instead of opening a public issue.

## API reference

| Area | Functions |
|---|---|
| Pool | `fetchPool` (a `Pool`), `fetchPoolConfig` / `decodePoolConfig` (a Config an upgrade left short reads its new fields as zero until it is grown), `fetchPageAddresses`, `fetchPageHeads` (a `PageHead`), `lastPageFull`, `decodeRootData` (a `RootView`), `rootSliceComplete`, `ROOT_PAGES_AT`, `PAGE_CAP`, `PAGE_TREE_AT`, `PAGE_OCCUPANTS_AT`, `fetchRawAccount(s)` (a `RawAccount`), `pullBlockedBy` (a `PullBlock`), `frozenUntilAt`, `isInDraw`, `repricesFirst`, `mayOpenRepriceWindow`; `ProgramOptions` (`{ programAddress }`, every builder and read takes it) |
| Accounts and scans | `decodePoolAccount` (a `PoolAccountKind`), `decodePositionData`, `decodePlayerStateData`, `decodeAllowedCollectionData`, `discriminatorOf`, `GROWABLE_ACCOUNTS`, `growableSizeOf`, `ACCOUNT_OFFSETS`, `fetchProgramAccounts`, `fetchPoolAccounts`, `fetchPullRequestById`, `useProgramAccountsReader` (a `ProgramAccountsReader`; `AccountFilter`, `ScannedAccount`), `findShortAccounts`, `findProgramDataAddress`, `fetchDeploySlot`, `BPF_LOADER_UPGRADEABLE_ADDRESS` |
| Pricing (pure) | `pullPrice` (null past a u64, where the program refuses the pull), `expectedValue`, `quoteOf`, `pullMarginBps`, `drawRiseBps`, `aheadDraws`, `expectedPullTotal`, `maxUnitPriceFor`, `feeOf`, `oddsOf`, `weightOf`, `listingOdds` (a `ListingOdds`, with a collectible's chance on a draw, its average wait and what it is paid on average, were it listed now), `positionEarnings` (what a position in the draw has earned, as the program pays it), `drawnEarnings` (a drawn collectible's, up to its own draw), `premiumWeightOf`, `expectedPremiumBps` (the premium a collectible at that price is paid on average over its whole stay, in basis points, not a yearly rate), `underPriceOdds` (its chance of a loss, how often it is paid less than its price by the time it is drawn), `isqrt`, `valueBounds` (a `ValueBounds`), `nextPriceCheck`, `restLine`, `isUnderRestLine`, `repriceHold`; constants `MIN_MARGIN_BPS`, `MAX_MARGIN_BPS` (equal to `MAX_DRAW_RISE_BPS`), `AHEAD_DRAWS`, `SIGNING_SECS`, `PRICE_CHECK_CYCLE_SECS`, `REST_BELOW_BPS`; types `PriceInputs`, `MarginInputs`, `WeightMoments`, `ValueFloors` |
| Earnings kept | `getClaimOwedInstructions`, `findOwedPda`, `fetchMaybeOwed`, `tokenAccountUsable` |
| Pulls | `getPullInstructions` (a `PullPlan`; `MAX_TIP`, `SIGNATURE_FEE_REFERENCE`, `MAX_UNIT_PRICE_FACTOR`), `signatureFeeOf`, `waitForDraw`, `fetchPullResult` (a `PullResult`; `PullHistoryOptions`), `isPullComplete`, `fetchOpenPulls`, `fetchUnsettledAssets` (collectibles drawn and not settled yet), `getSettleInstructions` (`{ transactions, skipped }`), `getRefundPullInstructions` (its `playerUsdc`), `getLateDrawInstructions` (a `LateDraw`, its `randomness` a `LateRandomness`), `decodePullRequestData` / `fetchMaybePullRequestAnyLayout` (a PullRequest at any layout the program reads) |
| Verifying and drawing | `verifyPull` (a `PullCheck`, its `checks` each a `CheckResult`; `VerifyPullOptions`), `verifyPullDraw` (a `PullReplay`), `pullAlpha`, `slotHashBefore`, `fetchVrfKeyForPull`, `fetchVrfKeyChanges` (a `VrfKeyChange`), `vrfKeyAt`, `verifyProof`, `stringToPoint`, `hashCandidateToPoint`, `tryAndIncrement`, `seededBeta`, `beaconBeta`, `fallbackBeta`, `planDraws` (`PlannedDraw`, `DrawPricing`, `MAX_PAGES`), `drawPricing`, `drawState` (a `DrawState`), `drawStateAgrees`, `cloneDrawState`, `fallbackSeedFrom`, `oldestSlotHash`, `slotHashIn`, `getFulfillPullInstructions` (the bot's draw, the proof and the pages), `getFulfillLateInstructions` and `lateBeta` (a draw past the timeout) |
| The beacon | `BEACON` (the network: its chain hash, public key, genesis, period and endpoints), `beaconRoundOf`, `beaconRoundTime`, `verifyBeacon`, `fetchBeaconSignature` (`BeaconOptions`), `beaconDraws`, `canBeProven`, `fallbackOpensAt`, `BEACON_GRACE_SECS`, `RESTART_SETTLE_SLOTS` |
| Collectibles | `getDepositInstructions`, `getDepositManyInstructions`, `getWithdrawInstructions`, `getWithdrawManyInstructions`, `getClaimInstructions`, `getClaimManyInstructions` (the many-builders take `feePayer`; `SkippedCollectible`), `getRelistInstructions`, `getRestInstructions`, `fetchPositions`, `fetchPositionsByOwner`, `fetchCollectibleState` (a `CollectibleState`) |
| Keepers | `getTakeRentSurplusInstructions`, `getFinishWithdrawInstructions`, `getStrandLeavingInstructions`, `getReloadParkedInstructions`, `getStrandParkedInstructions`, `strandDue`, `getRefundPullInstructions`, `getSweepFeesInstructions`, `getReclaimRentInstructions`, `findBlockedCollectibles`, `getEvictBlockedInstructions`, `getRestInstructions` |
| Price authority and the pool's keeper | `planPages` (a `PageSpot`, where a first value puts a collectible, with a new page opened when all are full), `getSetValueInstructions`, `keeperFloor`, `refillFloor`, `KEEPER_CUSHION`, `getRefillKeeperInstructions`, `fetchRentFund` (a `RentFundState`), `rentSurplusCap`, `RENT_FUND_RESERVE_PAGES` |
| Tiers | `TIER_KEYS` (a `TierKey`), `TIER_FROM`, `tierBase`, `breakEven`, `tierBounds`, `tierKey` |
| Admin | `paramsOf`, `setParamsArgs`, `NEVER_ADMIT`, `isNeverAdmitted`, `vrfKeyAlpha`, `VRF_KEY_DOMAIN` |
| Instructions read back | `poolInstructionName`, `decodePoolInstruction` (a `DecodedPoolInstruction`) |
| Collectible bytes (pure) | `coreCollectibleState`, `pnftCollectibleState`, `coreFrozen` (bytes the program cannot read count as blocked), `coreOwner`, `coreCollection`, `verifiedCollectionOf`, `ruleSetOf`, `pnftTransferAccounts`, `collectibleKindOf` |
| Addresses | `tokenAccountOf` (a wallet's associated token account), `metadataAddress`, `editionAddress`, `tokenRecordAddress`, the generated `findXPda` |
| Chain | `rentFrom` (rent-exempt minimums from the Rent sysvar's bytes), `clockFrom` (the slot and time from the Clock sysvar's), `rentExemptMinimum`, `RENT_REFERENCE`, `RENT_SANITY`, `fetchMsPerSlot`, `READ_TRANSACTION`, `createAccountInstruction`, `freshTokenAccountInstructions`, `withoutRepeatedAtaCreates` |
| Events | `eventsFromLogs`, `decodeEvent` (a `PoolEvent`), `watchPoolEvents`, `transactionOf` |
| Sending | `createSender` (a `Send`; version 1 by default, `version: 0` on request; limits measured as compute plus 10% and 5,000 units, `withHeadroom`, and account data plus 10% and 16 KiB, `withDataHeadroom`; subscription or polling confirmation within `timeoutMs`; `SendOptions`, `DEFAULT_SEND_TIMEOUT_MS`), `sendBatches`, `withHeadroom`, `withDataHeadroom`, `outgrewItsLimits`, `priorityFeeLamportsFor`, `computeUnitPriceFor` |
| Priority fees | `recentPriorityFee` and `priorityFeeFromSamples` (`PriorityFeeOptions`, `PriorityFeeSample`, `MAX_FEE_ACCOUNTS`), `PriorityFeeEstimator` (`PriorityFeeContext`), `PriorityFeeChoice`, `contendedAccountsOf` (the pool's shared accounts a transaction writes, which `"auto"` reads the fee for), `writableAccountsOf`, `DEFAULT_MIN_PRIORITY_FEE`, `DEFAULT_MAX_PRIORITY_FEE`, `DEFAULT_FEE_ESCALATION` |
| Transaction versions and sizes | `createVGachaTransactionMessage` (`MessageLimits`), `transactionVersionFor` (`WalletSigningFeature`), `withVersionFallback`, `isUserRejection`, `fitsInOneTransaction`, `transactionSizeOf`, `transactionSizeLimitOf`, `packInstructionGroups` (`PackShape`), `estimateComputeUnits`, `estimateInstructionTrace`, `estimateLogBytes`, `CostedInstruction` (its `cost`, an `InstructionCost`; `SETTLE_COST`), `accountsLockedBy`; `TransactionVersionChoice`, `TransactionShape` (`{ version, addressLookupTables, reserve }`, the many-builders take it), `TransactionReserve`, `WALLET_RESERVE`, `SQUADS_VAULT_RESERVE`; `DEFAULT_TRANSACTION_VERSION`, `MAX_COMPUTE_UNITS`, `MAX_LOADED_DATA`, `MAX_TRANSACTION_ACCOUNTS`, `MAX_INSTRUCTION_TRACE`, `MAX_LOG_BYTES`, `PACK_COMPUTE_BUDGET` |
| RPC transport | `createMonotonicTransport` (a `MonotonicTransport`; `SlotFloor`), `raiseSlotFloor`, `isUnreachable`, `classifyRpcError` (an `RpcFailure`) |
| Errors | `VGachaError` (its `code` is a `VGachaErrorCode`, one of `VGACHA_ERROR_CODES`), `isVGachaError`, `programErrorCode`, `explainError` (both take `ProgramErrorOptions`, which is `{ transactionMessage, programAddress }`), `explainErrorCode`, `isNetworkError`, `programErrorFrom`, `programErrorFromLogs`, `programErrorInfo` (a `ProgramErrorInfo`), `asTransactionFailure` |
| Constants | `VGACHA_PROGRAM_ADDRESS` (the deployed program), `PositionStatus`, `RequestStatus`, `CollectibleKind`, `MAX_PULLS`, `MAX_CLAIM_BATCH`, `MAX_FULFILL_TIMEOUT_SECS`, `QUEUE_GRACE_SECS`, `EXIT_PRIORITY_SECS`, `STRAND_AFTER_SECS`, `FREEZE_SECS`, `FREEZE_OPEN_SECS`, `REPRICE_GRACE_SECS`, `REPRICE_HOLD_SECS`, `REPRICE_COOLDOWN_SECS`, `VALUE_BAND_SECS`, `VALUE_BAND_FACTOR`, `WEIGHT_SCALE`, `ACC_SCALE`, `PREMIUM_WEIGHT_CAP_VALUE`, `BPS`, `USDC_DECIMALS`, `MPL_CORE_PROGRAM_ADDRESS`, `TOKEN_METADATA_PROGRAM_ADDRESS`, `TOKEN_AUTH_RULES_PROGRAM_ADDRESS`, `SYSVAR_INSTRUCTIONS_ADDRESS`, `SYSVAR_CLOCK_ADDRESS`, `SYSVAR_RENT_ADDRESS`, `SYSVAR_SLOT_HASHES_ADDRESS`, `SYSVAR_LAST_RESTART_SLOT_ADDRESS` |
| Generated | `getXInstruction(Async)`, `fetchX`, `findXPda`, `getXSize` (an account's size, `getPageSize` and `getRootSize` included), `getXEncoder` / `getXDecoder`, `X_DISCRIMINATOR`, `getXEventDecoder`, `VGACHA_ERROR__*`, `vgachaProgram()` (a Kit client plugin) |
| `/prover` | `prove`, `vrfPublicKey` |
| `/governance` | `fetchPendingChanges` (a `PendingChange`), `describeChange` (a `ChangeAction`), `fetchReleases` (a `ReleaseView`), `releaseView`, `findReleasePda`, `fetchUpgradeAuthority`, `fetchVerification` (a `Verification`; `VERIFY_API_URL`), `decodeMultisig`, `decodeProposal`, `decodeVaultTransaction` (its `addressTableLookups`; an instruction naming accounts from them is described as `opaque`, a loader Close as `close`, both `undocumented`), `decodeConfigTransaction`, `findMultisigVaultPda`, `binaryHash`, `extensionNeeded`, `getExtendProgramInstruction`, `MIN_EXTEND_BYTES`, `getUpgradeProposalInstructions`, `getVaultProposalInstructions`, `SQUADS_INSTRUCTION_DISCRIMINATORS`, `getGuardianActionInstructions` (a `GuardianAction`), `SQUADS_V4_PROGRAM_ADDRESS`, `BPF_LOADER_UPGRADEABLE_ADDRESS` |

Every function has its documentation in its type declarations.

## Compatibility and versions

- **Runtimes.** The SDK runs on Node 22.12 and later (developed and tested on
  26 LTS), browsers, Deno, Bun and edge runtimes. It is published as an ES
  module (`import`), and `require()` loads it too on Node 22.12 and later,
  which can `require()` ES modules. It reads no `process` global, so it loads in
  browsers and workers as it is, and keeps the program's error messages in
  production builds. Where WebSockets are not available (some proxies and
  serverless runtimes), call `createSender({ rpc })` without subscriptions,
  and it confirms by polling.
- **Kit.** `@solana/kit` ^8.6 is a peer dependency, so your application and
  the SDK share one copy.
- **The program.** Each release of the program comes with an SDK generated
  from its IDL. The SDK keeps its own version numbers, and CHANGELOG.md names
  the program release each version is generated from.

## Examples

```sh
npm ci && npm run build
RPC_URL=... node examples/read-pool.ts
RPC_URL=... WS_URL=... KEYPAIR=./player.json COUNT=1 node examples/pull.ts
RPC_URL=... node examples/verify-pull.ts <request address>
RPC_URL=... WS_URL=... KEYPAIR=./keeper.json node examples/keeper.ts
```

From Node 22.18, `node` runs the TypeScript examples as they are. On an
earlier 22.x, add `--experimental-strip-types`.

## Develop

```sh
npm ci
npm run generate    # src/generated and idl/vgacha.json from ../../../programs/vgacha/idl/vgacha.json
npm run check       # generated client and IDL copy in sync, lint, types, tests, build, package checks
```

The tests check the SDK offline (`npm run check`, which CI runs):

- the VRF verifier against RFC 9381's vectors and an independent
  implementation's proofs, and the prover (`/prover`) byte for byte against
  the program's own Rust prover (`test/rust-prover.test.ts`, when
  `examples/vrf_prove` is built; `VRF_PROVE` names it), with tampered
  proofs, non-canonical encodings and small-order points refused;
- the beacon's check against 64 of drand's own rounds, for no other round and
  in no other bytes, its endpoints down, late or wrong, and a pull's round and
  deadlines against the program's;
- seeds, prices and draw plans against the program's own replay;
- collectible states against 130 real mainnet collectibles;
- the send path at versions 1 and 0 (each instruction family through the
  wire format, batches packed per version, the fallback to version 0 and
  the repack, sending-only wallets), its confirmation by polling and by
  subscription (expiry looked up in the history, the deadline, aborts) and
  its priority fees (the accounts of each family, the statistic, the floor,
  the ceiling, a failing read, an estimator, escalation); the keepers'
  chores (during a freeze too), settlement, waiting for a draw, verifying
  it, and the history readers;
- the instructions, addresses, reads and governance against what the
  JavaScript client the SDK replaced returned for the same chain state,
  recorded in `test/fixtures/parity`;
- the monotonic transport, the scans through an injected reader, and that an
  application importing the main entry ships no prover or governance code
  (`npm run test:bundle`);
- the constants it repeats against the program's.

`npm run test:validator` sends version 1 and version 0 transactions to the
real program on a local validator. It runs when `SDK_VALIDATOR` names a
`solana-test-validator` with the program deployed (the test's header has the
command).

Before each release the maintainers also run every flow through the SDK
against the program on a local validator mirroring mainnet and on devnet
(Core collectibles and a pNFT, refused and retried pulls, the bot's proof,
settling, claims and relists, an issuer freezing, moving and burning
collectibles in the draw, and a pull the bot left, drawn by the beacon).

## Terms

The SDK talks to the VGacha program directly, without Vollector's website.
Vollector's [Terms of Service](https://vollector.id/terms) cover VGacha's
pool, its prices and its bot whatever app a pull comes from. An app built on
this SDK is responsible for its own users and for complying with the law
where it operates, and should show them the pool's rules (prices, odds,
fees, that a paid pull cannot be cancelled) before they pull.

## License

MIT
