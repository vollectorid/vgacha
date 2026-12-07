# AGENTS.md

Guidance for coding agents working on the code in this repository (the
VGacha program, its SDK and its scripts). If you are **building on** VGacha
(an app, a bot or a script that uses the deployed pool), read the SDK's guide
instead, [packages/vgacha/sdk/AGENTS.md](packages/vgacha/sdk/AGENTS.md).

The repository's layout is in the [README](README.md#repository), and the
toolchain, with where each version is pinned, is in
[CONTRIBUTING.md](CONTRIBUTING.md#toolchain). The
[program's README](programs/vgacha/README.md) explains the rules each part of
the program implements.

## Program architecture

All in `programs/vgacha/src/`:

| File | What it holds |
|---|---|
| `lib.rs` | the instructions (`mod vgacha`), with the handlers in this order (setup, governance and upkeep, deposit, pricing, claim and withdraw, keeper chores, then pull, draw, settle, refund and relist), and the draw itself (`draw_request`) |
| `contexts.rs` | each instruction's accounts (`#[derive(Accounts)]`) and their constraints |
| `state.rs` | the accounts' layouts (`Config` and its `Params`, `Position`, `PullRequest`, `Root` and `Page` of the draw tree, `Release`, `Owed`, `PlayerState`, `AllowedCollection`) |
| `constants.rs` | PDA seeds, kinds, capacities, ceilings and statuses |
| `tree.rs` | the draw tree, built from Fenwick trees over page weights (root) and slot weights (each page) |
| `ecvrf.rs` | the on-chain RFC 9381 ECVRF verifier (curve25519 syscalls) |
| `core_state.rs`, `core_cpi.rs` | Metaplex Core support, which reads an asset's owner and freeze state from raw bytes and makes the transfer CPI |
| `tm.rs` | Token Metadata pNFT support, with metadata reads and transfers in and out of custody |
| `helpers.rs` | shared pool helpers for weights, slots, movement, earnings and payouts |
| `freeze_coverage.rs` | a test that every instruction checks the freeze or is listed as governance |
| `events.rs`, `errors.rs` | events and error codes (append-only, since they are part of the interface) |
| `proofs.rs`, `props.rs` | Kani proofs and property tests of the arithmetic |
| `tests.rs` | unit tests of the helpers and accounts the handlers use, each rule at its edges |
| `test_support.rs` | what the unit tests, the property tests and the Kani proofs share |
| `vrf_key_possession.rs` | tests that a VRF key is set only with a proof by its own secret |
| `seed_vectors.rs` | the SDK's draw-seed vectors, checked against the program's own derivations |

The integration-level tests are in `programs/vgacha/tests/`. They are the
sequence fuzzer (`fuzz_sequences/`, LiteSVM), the parser fuzzers
(`fuzz_parsers.rs`), the ECVRF vectors and interop (`ecvrf.rs`) and the Core
reader on mainnet accounts (`core_state.rs`).

## Commands

From the repository's root (the `npm run` scripts are in the root
`package.json`):

```sh
npm ci --ignore-scripts                               # the root's dependencies (the scripts')
npm run build                                         # the program (cargo build-sbf --arch v3)
npm run test:program                                  # unit, property, parser and coverage tests
npm run idl                                           # the IDL and the SDK's copy of it (scripts/vgacha/idl.sh)
npm run sdk                                           # the SDK's dependencies and its build (the scripts import it)
npm run generate                                      # SDK from the IDL
npm run check                                         # SDK: generated code in sync, lint, types, tests, build
npm run verify                                        # verifiable build and its hash (Docker)
(cd programs/vgacha && cargo build --release --example vrf_prove) # the Rust prover the JS one is checked against
(cd packages/vgacha/sdk && npx vitest run test/rust-prover.test.ts) # the SDK's ECVRF prover against RFC 9381's vectors, then the Rust one
node scripts/vgacha/test-margin.mjs                    # the pull margin under load
(cd scripts/vgacha/governance && npm ci && node test-exported.mjs) # the governance scripts
CLONE_RPC=<mainnet RPC> scripts/vgacha/fuzz-prepare.sh # the sequence fuzzer's mainnet fixtures, once
npm run fuzz                                          # the sequence fuzzer
```

Every suite, with what it needs and whether CI runs it, is in
[CONTRIBUTING.md](CONTRIBUTING.md#tests).

## Making a change

### An interface change

An interface change is a change to an instruction, its accounts or
arguments, an account's layout, an event or an error.

1. Change the program (`lib.rs`, `contexts.rs`, `state.rs`, ...).
2. Run `npm run idl`, which regenerates `programs/vgacha/idl/vgacha.json` and
   the SDK's copy, `packages/vgacha/sdk/idl/vgacha.json`.
3. Run `npm run generate`, which regenerates the SDK's `src/generated/`.
4. Update the SDK's helpers where they use it, and the sequence fuzzer's
   model.

CI fails when the IDL or the SDK is out of date with the code.

### Where each kind of test goes

| Change | Test in |
|---|---|
| arithmetic (prices, weights, earnings) | a property in `src/props.rs`, and a Kani harness in `src/proofs.rs` where it is bounded |
| what an instruction does, or a new attack | the sequence fuzzer, its model in `tests/fuzz_sequences/model.rs` and its actions and attacks in `actions.rs` |
| reading another program's accounts (Core, Token Metadata) | `tests/fuzz_parsers.rs`, and `tests/core_state.rs` with vectors from `scripts/vgacha/core-vectors.mjs` |
| the VRF verifier | `tests/ecvrf.rs` |
| a helper or an account's rules | `src/tests.rs` |
| the SDK | `packages/vgacha/sdk/test/*.test.ts` |
| the SDK's ECVRF prover | `packages/vgacha/sdk/test/rust-prover.test.ts` (against the Rust prover) |
| governance scripts | `scripts/vgacha/governance/test-exported.mjs` |

### Before a pull request

Run the same checks as CI (`.github/workflows/ci.yml`), job by job:

- [ ] **`program`.** `npm run test:program`; `cargo clippy --all-targets -- -D warnings`,
      `cargo audit`, `cargo deny check advisories sources bans`,
      `cargo build-sbf --arch v3` in `programs/vgacha`; `npm run idl` leaves
      no diff; the ECVRF prover, margin and governance tests above.
- [ ] **`verifiable-build`.** `npm run verify` if the build or its toolchain changed.
- [ ] **`sdk`.** `npm run check`, then `npm audit --omit=dev --audit-level=low`
      and `npm audit signatures` in the SDK.
- [ ] **The sequence fuzzer**, for any change to what an instruction does
      (`npm run fuzz`, after `scripts/vgacha/fuzz-prepare.sh`). CI cannot run
      it because it needs a mainnet RPC.

## Rules and invariants

- **Account layouts only grow at the end.** New fields take the zeroed
  reserve or go after the last field, and older accounts read them as zero.
  Never reorder or resize existing fields.
- **A new instruction starts with the freeze check**
  (`ctx.accounts.config.not_frozen(...)`) unless it only governs, in which
  case add it to `GOVERNANCE` in `src/freeze_coverage.rs`. The test fails
  otherwise.
- **Errors and events are append-only**, because their codes and
  discriminators are part of the interface.
- **The sequence fuzzer models the program.** `tests/fuzz_sequences/`
  predicts each instruction's outcome (success, or the exact error) and
  checks every invariant after every step. A change to what an instruction
  does must change its model there too, or the fuzzer fails.
- **Constants repeated off chain** (in the SDK) are checked against
  `constants.rs` by tests, so update both sides together.
- **Amounts** are integers in base units (USDC has 6 decimals). No floats in
  the program or in amount arithmetic off chain.
- **Never commit** keys, RPC URLs with API keys, or `.env` files.

## Generated and vendored files

Never edit these by hand. Regenerate them instead.

| File | Made by |
|---|---|
| `packages/vgacha/sdk/src/generated/` | `npm run generate` (Codama, from the IDL) |
| `programs/vgacha/idl/vgacha.json` | `npm run idl` (`scripts/vgacha/idl.sh`) |
| `packages/vgacha/sdk/idl/vgacha.json` | `npm run idl` or `npm run generate` (a copy of the program's IDL) |
| `vendor/` | copied from upstream releases, with their licenses |
| `package-lock.json` files | npm |

## Security

Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md),
never in an issue or a pull request.
