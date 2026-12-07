# Contributing

Issues and pull requests are welcome. For anything that could put funds or
collectibles at risk, follow [SECURITY.md](SECURITY.md) instead of opening an
issue.

The repository's layout is in the [README](README.md#repository).
[AGENTS.md](AGENTS.md) maps the program's source files and lists the rules
every change must keep, so read it before changing the program, whether you
are a person or a coding agent.

## Toolchain

| Tool | Version | Pinned in | Used for |
|---|---|---|---|
| Rust | 1.97.1 | `programs/vgacha/rust-toolchain.toml` | tests, fuzzers, clippy |
| Solana CLI | 4.3.0 (any 4.x from 4.3 builds and tests) | `[workspace.metadata.cli]` in `programs/vgacha/Cargo.toml` (the verifiable build's), and `SOLANA_VERSION` in `.github/workflows/ci.yml` | `cargo build-sbf`, the local validator |
| Node.js | 22 or later (22.12 or later for the SDK); CI runs 26 | `engines` in `package.json` and `packages/vgacha/sdk/package.json`, `node-version` in the workflows | the SDK, the scripts and their tests |
| solana-verify | 0.5.2, with Docker | `.github/workflows/ci.yml` | the verifiable build |
| cargo-audit, cargo-deny | 0.23.0, 0.20.2 | `.github/workflows/ci.yml` | dependency checks |
| [Kani](https://github.com/model-checking/kani) | latest | not pinned | formal proofs (optional) |

rustup installs Rust on first use. Its profile is minimal, so add clippy
yourself. To install the rest:

```sh
rustup component add clippy
sh -c "$(curl -sSfL https://release.anza.xyz/v4.3.0/install)"
cargo install solana-verify --version 0.5.2 --locked
cargo install --locked kani-verifier && cargo kani setup
```

## Commands

The root `package.json` has the common ones. The scripts import the SDK's
build, so run `npm ci --ignore-scripts` and `npm run sdk` once first.

| Command | What it does |
|---|---|
| `npm run build` | builds the program (`cargo build-sbf --arch v3` in `programs/vgacha`) |
| `npm run test:program` | runs the program's unit, property and parser tests (`cargo test --release`); the sequence fuzzer's tests show as ignored there and run with `npm run fuzz` |
| `npm run idl` | writes the IDL and the SDK's copy of it from the code (`scripts/vgacha/idl.sh`) |
| `npm run sdk` | installs and builds the SDK (`packages/vgacha/sdk`) |
| `npm run generate` | regenerates the SDK's client from the IDL |
| `npm run check` | checks the SDK (generated client in sync, lint, types, tests, build, package) |
| `npm run fuzz` | runs the sequence fuzzer, after `CLONE_RPC=<rpc> scripts/vgacha/fuzz-prepare.sh` (without those fixtures it fails, so it never passes unrun) |
| `npm run verify` | runs the verifiable build and prints its hash (`scripts/vgacha/verify-build.sh`); `npm run verify -- verify <program id>` compares it with the deployed program |

After a change to the program's interface, regenerate the IDL (`npm run idl`)
and the SDK (`npm run generate`). CI fails when either is out of date.

## Tests

Paths are from the repository's root. "In CI" means
[`.github/workflows/ci.yml`](.github/workflows/ci.yml), which runs on every
pull request and every push to `main`, with no secrets.

| Suite | Location | Command | Needs | In CI? |
|---|---|---|---|---|
| Program unit and property tests (ECVRF vectors, interop and attacks, the Core reader on 130 mainnet collectibles, the draw tree, freeze coverage, arithmetic properties) | `programs/vgacha/src/`, `programs/vgacha/tests/{ecvrf,core_state}.rs` | `npm run test:program` | Rust | yes (`program`) |
| Parser fuzzers (random and mutated mainnet bytes) | `programs/vgacha/tests/fuzz_parsers.rs` | part of `npm run test:program` | Rust | yes (`program`) |
| Lints and dependency checks | `programs/vgacha/`, `deny.toml` | `cargo clippy --all-targets -- -D warnings`, `cargo audit`, `cargo deny check advisories sources bans` | cargo-audit, cargo-deny | yes (`program`) |
| SBF build and IDL in sync | `programs/vgacha/`, `idl/` | `npm run build`, `npm run idl` then `git diff --exit-code` | Solana CLI | yes (`program`) |
| Sequence fuzzer (the compiled program, with mainnet's Core and Token Metadata and real collectibles, under random sequences of actions and attacks, every invariant after every step) | `programs/vgacha/tests/fuzz_sequences/` | `CLONE_RPC=<rpc> scripts/vgacha/fuzz-prepare.sh` once, then `npm run fuzz` (`FUZZ_SEEDS`, `FUZZ_STEPS` size it) | `CLONE_RPC` (mainnet RPC with DAS), Solana CLI, Node (`npm ci --ignore-scripts` and `npm run sdk` first, for the fixtures' script) | no |
| Formal proofs (Kani) | `programs/vgacha/src/proofs.rs` | `(cd programs/vgacha && cargo kani --lib)` | Kani | no |
| Verifiable build | `scripts/vgacha/verify-build.sh` | `npm run verify` | Docker, solana-verify | yes (`verifiable-build`) |
| SDK offline (pricing, draws, pulls, reads, events, errors, collectibles, history, settle, keepers, send, program constants, VRF interop, parity with the earlier client's recorded outputs, bundle, package) | `packages/vgacha/sdk/test/` | `(cd packages/vgacha/sdk && npm ci --ignore-scripts)`, then `npm run check` | Node | yes (`sdk`) |
| SDK dependency checks (known advisories in what it ships, registry signatures and provenance) | `packages/vgacha/sdk/` | `npm audit --omit=dev --audit-level=low`, `npm audit signatures` | Node | yes (`sdk`) |
| The SDK's JS ECVRF prover (RFC 9381's vectors, then byte for byte against an independent Rust implementation, tampered proofs, non-canonical and small-order points) | `packages/vgacha/sdk/test/rust-prover.test.ts` | `(cd programs/vgacha && cargo build --release --example vrf_prove)`, then `(cd packages/vgacha/sdk && npx vitest run test/rust-prover.test.ts)` (`npm run check` runs it too, skipping the Rust part without the binary) | Rust, Node | yes (`program`) |
| Pull margin under load | `scripts/vgacha/test-margin.mjs` | `npm run sdk` once, then `node scripts/vgacha/test-margin.mjs` | Node | yes (`program`) |
| Governance (exported transactions into proposals) | `scripts/vgacha/governance/test-exported.mjs` | `npm run sdk` once, then `(cd scripts/vgacha/governance && npm ci && node test-exported.mjs)` | Node | yes (`program`) |

The suites CI does not run need either Kani or a mainnet RPC with DAS
(`CLONE_RPC`), which fetches the real programs, collections and collectibles
the sequence fuzzer runs with. Run them for any change to what an instruction
does, and say so in the pull request. Before each release the maintainers
also run every instruction, attack and flow on a local validator mirroring
mainnet and on devnet.

## Pull requests

- Keep each one to one change, with its tests.
- Fill in the checklist of the pull request template.
- Keep the [rules and invariants](AGENTS.md#rules-and-invariants) in
  AGENTS.md (account layouts, errors and events, the freeze check, constants
  shared with the SDK, amounts, secrets).

## Releases

A program release starts with a tag `v<version>`.
`.github/workflows/release-program.yml` builds it verifiably and attaches the
build to the tag's GitHub Release. The upgrade is then proposed through the
code multisig, runs after its 7-day time lock, and is recorded on chain with
the hash of its verified build. Pushing a tag `sdk-v<version>` publishes the
SDK to npm from CI with provenance (`.github/workflows/release-sdk.yml`).
What each release carries, and where its changes are listed, is in the
README's [Releases](README.md#releases).

## License of contributions

Contributions are licensed under the license of the directory they change
(the Business Source License 1.1 for `programs/vgacha/`, MIT for
`packages/vgacha/` and `scripts/vgacha/`, Apache-2.0 for
`vendor/bigint-buffer/`). By opening a pull request you agree to license your
change that way.
