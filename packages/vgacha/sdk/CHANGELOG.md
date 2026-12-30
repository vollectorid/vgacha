# Changelog

Each version names the release of the VGacha program it is generated from
and works with.

## 2.0.0

For the program's v1.1.1. It draws a pull the bot did not prove from drand's
public beacon, and from nothing else, and the SDK's names follow. This is a
major version.

- `getLateDrawInstructions` takes the place of
  `getFulfillFallbackInstructions`. It draws the oldest pull past its timeout
  from its beacon round (`fulfill_beacon`), and gives the `round` and its
  `signature` where it gave `seed` and `seedSlot`.
- `getFulfillBeaconInstructions` and `beaconBeta` build one pull's late draw
  from its round's signature, as `getFulfillPullInstructions` and
  `seededBeta` do from a proof.
- The beacon is in `BEACON`, `beaconRoundOf`, `beaconRoundTime`,
  `verifyBeacon`, `fetchBeaconSignature` and `canBeProven`, with the longest
  timeout in `MAX_FULFILL_TIMEOUT_SECS`. A round no endpoint gives throws the
  new `BEACON_UNAVAILABLE`.
- `fetchPullResult` reads `PullDrawnBeacon` into `beacon`. `verifyPull`
  proves such a draw from its events alone, at any time: `how` is
  `"beacon"`, and `checks` has `beacon` and `beaconRound`. Its `request` also
  takes `requestedAt`.
- What drew a pull from a slot hash is gone with the program's
  `fulfill_fallback`: `fallbackSeedFrom`, `fallbackBeta`, `fallbackFirstSlot`,
  a result's `fallback` and its checks. A request's `fallbackSlot` is now
  `proofUntilSlot`, the last slot for its proof.
- The program refuses a pull paid soon after a cluster restart, with
  `RestartedRecently`.
- `clockFrom` reads the Clock sysvar's bytes, as `rentFrom` does the Rent
  sysvar's, and the sysvars the pool reads have their addresses exported
  (`SYSVAR_CLOCK_ADDRESS`, `SYSVAR_RENT_ADDRESS`,
  `SYSVAR_SLOT_HASHES_ADDRESS`).
- `fetchPendingChanges` says a read is partial only when proposals were left
  unread. When the RPC refuses the scan, the proposals are read by index
  instead: the latest `recent` of them, now 1,000 by default (it was 25),
  100 to a call. A multisig with no more transactions than that is read
  whole.
- What packing counts for each instruction is what it took at most in the
  program's own runs, each measured. A settlement whose depositor has a USDC
  account counts what paying it takes, so a pull of ten settles in one
  version 1 transaction (it took three). Core withdrawals go eleven a
  transaction (seven before). A settlement that makes an account, a pNFT's
  transfer and a pull of ten had been counted under what they can take.
- Packing also keeps within the 10,000 bytes of logs the runtime keeps
  (`MAX_LOG_BYTES`, `estimateLogBytes`, `logBytes` in a reserve), since the
  events past the cut are lost to whoever reads them from the logs. Core
  deposits go nine a transaction (it was ten, whose last event could be cut).
- `getFulfillPullInstructions` takes `draws`, the pull's count, so a batch
  counts the compute of the draws it makes: seven pulls of one a transaction,
  five of ten. It refuses more pages than a pull can land on.
  `getFulfillBeaconInstructions` takes it too: five late pulls of one a
  transaction, four of ten.
- `ERRORS.md` lists every error of the program, with its code and what it
  means, generated from the IDL.
- A proposal that closes a loader buffer is told from one that closes a
  program: its kind is `close_buffer`, and it is not `undocumented`.
- An instruction may carry its own `cost` (`CostedInstruction`,
  `InstructionCost`), which packing counts in place of the table's.
- `packInstructionGroups` puts `first` in a transaction of its own when the
  first group does not fit with it.
- `getVaultProposalInstructions` throws `TOO_LARGE` for instructions that do
  not fit the proposal (at `version`, 0 by default) or the transaction that
  executes it.

## 1.2.0

For the program's v1.0.0, its IDL unchanged.

- `WALLET_RESERVE` is the room a person's wallet may need as it signs a
  batch, for guard instructions it adds: 200 bytes, two accounts, 20,000
  compute units and one entry of the trace. Pass it as `reserve` to the
  many-builders. Batches at version 1 stay as they are, and at version 0 the
  pool's lookup table keeps two pNFT deposits a transaction with that room
  left.

## 1.1.0

For the program's v1.0.0, its IDL unchanged.

For a Squads multisig's vault as a depositor or player, tested end to end on
a local validator with Squads v4's mainnet program.

- `reserve` in `TransactionShape` leaves part of each limit free (bytes,
  accounts, compute units and the instruction trace), so the many-builders
  pack batches that still fit once another transaction carries them.
  `SQUADS_VAULT_RESERVE` is what a Squads v4 proposal and its execute take, at
  either version.
- `estimateComputeUnits` counts `claim_many` by its positions (30,000 and
  10,000 a position), as measured, in place of a flat 60,000.
- `getPullInstructions` takes `unsentPulls`, the wallet's pulls built but not
  yet on chain, and builds this one for the nonce after theirs. It also takes
  `feePayer`, and leaves the network fee out of the player's SOL when someone
  else pays it.
- `getRefundPullInstructions` takes `newPlayerUsdc`, the signer for the new
  USDC account a refund needs when the player's cannot receive, in place of a
  fresh keypair a vault cannot sign for. `freshTokenAccountInstructions` takes
  `account` for the same.
- `fetchVerification` gives the repository without the commit OtterSec appends
  to its URL (`/tree/<commit>`), so it compares with the repository a pool
  publishes. The commit stays in `commit`.

## 1.0.1

For the program's v1.0.0, its IDL unchanged.

- `createMonotonicTransport` also sends to the backup, once, a call the main
  endpoint still answers from behind after every try. The backup's answer
  stands if it has one; otherwise the call fails as before.

## 1.0.0

The first release, for the program's v1.0.0. It is generated from that
release's IDL, for `@solana/kit` 8.6 (a peer dependency), and runs in Node
22.12 and later, browsers, Deno, Bun and edge runtimes.

- **The program, typed.** Every instruction, account, PDA, event and error,
  generated with Codama, and a Kit client plugin. The program's IDL itself is
  the `./idl.json` export.
- **The pool.** `fetchPool` gives the price of a pull now, the pool's state
  and whether the program would take a pull (`open`, `frozenUntil`,
  `exitsFirstFrom`, `parkedFirstFrom`, `repricesFirst`). The pricing
  arithmetic is the program's, to the unit (`pullPrice`,
  `expectedPullTotal`, `pullMarginBps`, tiers, odds, and `listingOdds`, which
  gives a collectible's chance on a draw, its average wait and what it is
  paid on average were it listed). What a position has earned matches the
  program to the unit too. It is an equal share of each pull's expected price
  and a share of the premium by premium weight (the square root of its price,
  capped at a $100,000 collectible's), plus the premium it earned at an
  earlier price, kept until its next payment (`positionEarnings`,
  `drawnEarnings`, `premiumWeightOf`, `expectedPremiumBps`). Beside the
  average is the chance of a loss, how often a collectible is paid less than
  its price, or half of it, by the time it is drawn (`underPriceOdds`, and in
  `listingOdds`). An account an upgrade left at an older, shorter layout
  reads as the program reads it.
- **Pulls.** `getPullInstructions` is safe to send again (each pull takes the
  wallet's next number, once) and refuses before signing what the program
  would refuse, with typed errors carrying the figures to show the player.
  `waitForDraw`, `fetchPullResult` and `fetchOpenPulls` follow it. Anyone can
  finish a pull without the pool's bot (`getSettleInstructions`,
  `getRefundPullInstructions`, `getFulfillFallbackInstructions`).
- **Checking a draw.** `verifyPull` runs the program's own ECVRF verifier
  (RFC 9381, decoding points as strictly as the program) and seed
  derivation, and reports each check (`checks`), with `valid` true only for
  what was proven. `fetchVrfKeyForPull` gives the key in force when a pull
  was paid.
- **Collectibles.** Deposits (Metaplex Core assets and programmable NFTs,
  with the least value each may be priced at), withdrawals and claims, one
  or many packed into as few transactions as fit; relists; the earnings
  kept for a depositor whose USDC account cannot take them
  (`getClaimOwedInstructions`); a wallet's positions and pulls.
- **Keepers.** The SDK covers every chore anyone may run (completing and
  stranding withdrawals, evicting and resting collectibles, reloading
  relisted ones, the fallback draw, sweeping fees and returning rent to the
  rent fund with `getReclaimRentInstructions`), and the pool keeper's own
  refill. Each builder returns nothing while the program would refuse it.
- **Sending.** `createSender` sends version 1 transactions (SIMD-0385) by
  default, and version 0 on request or when a wallet cannot sign version 1
  (`transactionVersionFor`). It sets the compute and loaded-data limits from
  a simulation, with headroom, bids an `"auto"` priority fee read from the
  pool accounts the transaction writes, within a floor and a ceiling and
  raised on each expired attempt, and confirms by subscription or by
  polling, looking an expired transaction up in the history before calling
  it expired. Once a transaction went out, a failing read (a rate limit, a
  5xx, the network) is asked again with backoff, and a subscription that
  failed or closed falls back to polling, so a send ends with the signature,
  the transaction's own error, `ABORTED`, `TIMEOUT` or `TRANSACTION_EXPIRED`
  (the last three with `context.signature`), never a bare network error.
  Builders of many collectibles pack their batches for the version they are
  sent at, within its size, 64 accounts, the compute budget and the
  runtime's instruction trace (64 instructions counting every one they call,
  `estimateInstructionTrace`).
- **Reads and errors.** `createMonotonicTransport` keeps reads from going
  back in time and sends what the main endpoint cannot answer to a backup.
  Events are read from logs or followed live (`watchPoolEvents`). Errors are
  `VGachaError`s with stable codes, all listed in `VGACHA_ERROR_CODES`, and
  the program's errors are known by code and name, with words for users
  (`explainError`, which also reads a failure as the RPC reports it, such as
  a simulation's `{ err, logs }`). A race lost to another transaction reads
  as what happened, not as the rule that refused it, and `isNetworkError`
  tells a failure of the network from one of the transaction.
- **Two entry points sit apart from the main one**, so they are in a bundle
  only when imported. `@vollectorid/vgacha-sdk/prover` has the ECVRF prover,
  for the holder of the pool's VRF key, and
  `@vollectorid/vgacha-sdk/governance` the multisigs, their pending changes
  in words, the releases the program records, upgrade proposals and source
  verification.
