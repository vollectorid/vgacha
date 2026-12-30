# AGENTS.md for @vollectorid/vgacha-sdk

Guidance for coding agents building on VGacha with this SDK. Each point is
explained in full in [README.md](README.md).

## Essentials

- The SDK is built on `@solana/kit`. Pass it Kit RPC clients and
  `TransactionSigner`s, since it never handles private keys.
- Every amount is a `bigint` in USDC base units (1 USDC = `1_000_000n`).
- Do not pass `programAddress` unless you target a deployment you run
  (localnet, devnet). Never take it from user input or remote config.
- Send with `createSender`, which simulates each transaction and sets its
  compute and loaded-data limits from the measurement.
- There are three entry points. `@vollectorid/vgacha-sdk` has everything a
  player, depositor or keeper needs, `@vollectorid/vgacha-sdk/prover` the VRF
  prover (only for the holder of the pool's VRF key), and
  `@vollectorid/vgacha-sdk/governance` the multisigs, pending changes,
  releases and source verification. Never import the prover in a page. The
  program's IDL is the JSON export `@vollectorid/vgacha-sdk/idl.json`.

## Transaction versions

- `send` builds version 1 (SIMD-0385, up to 4,096 bytes, limits and priority
  fee in the message's config) unless given `{ version: 0 }` (1,232 bytes,
  Compute Budget instructions, address lookup tables allowed).
- Lookup tables work only at version 0, and `addressLookupTables` with
  version 1 throws `INVALID_OPTIONS`.
- Many-builders pack for a version too (default 1), so pass the same `version`
  (and `addressLookupTables`) to the builder and to `send`.
- In a browser, always pass `version: transactionVersionFor(wallet)` (1
  only if the feature the signer uses lists 1) to `send` and to the
  many-builders. `send` retries at version 0 when version 1 cannot be
  signed, but never after the person declined (`isUserRejection`). When the
  instructions do not fit version 0 it throws `REPACK_AT_V0`, so build the
  batches again with `version: 0`, or send many-builders' batches with
  `sendBatches`, which does that for you.
- In your own sending code, use `createVGachaTransactionMessage` and
  `withVersionFallback`, and retry only the signing, never a sent
  transaction.
- A signer that only signs and sends (Wallet Standard
  `solana:signAndSendTransaction`) works with `send`, confirmed by polling.
- For batches a person's wallet signs, pack with `reserve: WALLET_RESERVE`,
  and at version 0 with the pool's lookup table, so the wallet keeps room for
  what it adds as it signs.
- For a Squads vault, pack batches with `reserve: SQUADS_VAULT_RESERVE` at
  the version the members sign (version 1 executes need a heap frame), and
  pass `unsentPulls` when pulls wait for approval (README, Multisig vaults).

## Pull flow

```ts
const pool = await fetchPool(rpc);                    // check pool.open first
const plan = await getPullInstructions({ rpc, player, count });
await send(plan.instructions, player, { priorityFee: "auto" });
const pull = await waitForDraw(rpc, plan.request);   // complete, with its proof
const { key } = await fetchVrfKeyForPull(rpc, pull);
verifyPull(pull, key).valid;                          // what was proven; see check.checks
```

- To retry a pull, resend the same instructions, after `TRANSACTION_EXPIRED`
  or `TIMEOUT` too. A pull that already landed is refused (`StaleNonce`), so
  it is never paid twice. Never build a new pull to retry, because it takes
  the next nonce and is a second paid pull.
- `verifyPull(...).valid` is true only for what was proven, and
  `check.checks` says what ran. The open request account and the SlotHashes
  sysvar (`request`, `slotHashes`) tie the input to the pull too.
- The player signs a maximum per collectible (`plan.maxTotal` in all), and
  the unused part is refunded after the draw.

## Batches

- `getSettleInstructions`, `getReclaimRentInstructions`,
  `getClaimManyInstructions`, `getDepositManyInstructions` and
  `getWithdrawManyInstructions` return `{ transactions, skipped }`. Send the
  instruction lists in `transactions` in turn, one per transaction (packed for
  `version`, 1 by default). `skipped` holds the collectibles refused
  (`[{ asset, error }]`). The many-builders take `feePayer` when another
  wallet pays the fees. Pack your own groups with `packInstructionGroups`,
  never by count: it keeps to the size, the accounts, the compute, the
  instruction trace and the logs.
- A collectible just drawn in a pull keeps its `Live`/`Leaving` status until
  settled. Claiming or withdrawing it throws `POSITION_DRAWN`, and the
  many-builders return it in `skipped`.
- Keeper builders (finish, strand, reload, rest, evict, refund, settle,
  reclaim, sweep, the late draw, refill, take_rent_surplus) return an
  empty list, empty `transactions` or `null` while the program would refuse
  them, the guardian's freeze included (judged by the chain's clock), and
  never throw for it, so they are safe to call in a loop. The late draw also
  reads drand's public endpoints, and throws `BEACON_UNAVAILABLE` when a round
  is out and none gives it.

## Priority fees

- `priorityFee: "auto"` reads the RPC for the pool's shared accounts the
  transaction writes (Config, root, pages, vault, rent fund), within a floor
  (1,000 micro-lamports per unit) and a ceiling (2,000,000). It uses the
  floor when the read fails, and is raised 1.5x for each attempt that
  expired.
- A provider's estimate goes in as a function,
  `priorityFee: async ({ accounts, instructions, attempt, version }) => price`.
  Keep provider names and keys out of the SDK.

## Reads

- Wrap the RPC transport with `createMonotonicTransport(transport, { backup })`
  so reads never go back in time, and an unreachable endpoint, or one still
  behind after every try, falls back to the backup (refusals are not retried
  there).
- For an RPC with a paged program-accounts extension, register a reader once
  at start-up with `useProgramAccountsReader`. Every scan tries it first and
  falls back to getProgramAccounts when it returns null.
- Decode the program's accounts with `decodePoolAccount(kind, data)`, which
  checks the discriminator and pads an older, shorter layout, not with the
  generated decoder on raw bytes.

## Pool states to handle

- When `pool.open` is false, the pool is paused, frozen, empty or too small.
  Do not offer a pull.
- When `pool.frozenUntil` is set, the guardian has frozen the pool, and
  nothing moves until then (withdrawals and claims included).
- When `pool.exitsFirstFrom` or `pool.parkedFirstFrom` is set, pulls wait a
  few seconds for withdrawals or relisted collectibles.

## Errors

- SDK refusals throw `VGachaError` with a stable `code` (for example
  `POOL_PAUSED`, `POOL_FROZEN`, `NOT_ENOUGH_USDC`, `EXITS_FIRST`,
  `POSITION_DRAWN`, and from `send`, `TRANSACTION_EXPIRED`, `TIMEOUT`,
  `REPACK_AT_V0`, `SIGNING_FAILED` and `ABORTED`). Some carry a `context`
  (the signature, the instructions to repack).
- `VGACHA_ERROR_CODES` lists every code, so a `switch` over `VGachaErrorCode`
  with a `never` default makes the compiler flag a code left unworded.
- For program errors from a failed transaction (or a simulation's
  `{ err, logs }`), `explainError(e)` returns a readable reason and
  `programErrorFrom(e, { logs })` the program's `{ code, name, message }`. A
  race lost to another transaction (the bot drew the pull first, a page
  filled) is worded as one.
- `isNetworkError(e)` is true for a rate limit, an RPC or node failure, or a
  request that never arrived, and false whenever the error carries a program
  code or logs. Retrying the same instructions after it is safe.

## Do not

- Edit `src/generated/` (Codama output; run `npm run generate`).
- Hardcode prices, fees, bounds or the VRF key. Read them from the chain.
- Use floats for amounts.
- Send a many-builder's batches at another version than they were packed for
  (a version 1 batch can be too large for version 0).
