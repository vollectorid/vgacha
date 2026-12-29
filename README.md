# VGacha

[![CI](https://github.com/vollectorid/vgacha/actions/workflows/ci.yml/badge.svg)](https://github.com/vollectorid/vgacha/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@vollectorid/vgacha-sdk?label=%40vollectorid%2Fvgacha-sdk)](https://www.npmjs.com/package/@vollectorid/vgacha-sdk)
[![License](https://img.shields.io/badge/license-BUSL--1.1%20%7C%20MIT-blue)](#license)
[![OtterSec verified build](https://img.shields.io/badge/OtterSec-verified%20build-6f42c1)](https://verify.osec.io/status/VGacha7NWJ7bmy5RN4F2UhW1sbUugBKjyftr6RbmaRc)

VGacha is a pool of tokenized collectibles on Solana, run by
[Vollector](https://vollector.id/vgacha). Anyone can list a collectible, which
is paid from every pull, and anyone can pull. Every draw comes from a VRF
proof the program verifies on chain (or, past its timeout, from the round of
drand's public beacon fixed when the pull was paid), and every change to the
code waits 7 days in public.

The app is at [vollector.id/vgacha](https://vollector.id/vgacha), and the SDK
is [`@vollectorid/vgacha-sdk`](packages/vgacha/sdk/README.md) on npm.

## Deployments

<!-- deployments:start -->
| Cluster | Program ID | Explorer | Verified |
|---|---|---|---|
| mainnet-beta | `VGacha7NWJ7bmy5RN4F2UhW1sbUugBKjyftr6RbmaRc` | [Solana Explorer](https://explorer.solana.com/address/VGacha7NWJ7bmy5RN4F2UhW1sbUugBKjyftr6RbmaRc), [Solscan](https://solscan.io/account/VGacha7NWJ7bmy5RN4F2UhW1sbUugBKjyftr6RbmaRc) | [OtterSec](https://verify.osec.io/status/VGacha7NWJ7bmy5RN4F2UhW1sbUugBKjyftr6RbmaRc) |

| Account | Address |
|---|---|
| Upgrade authority | [`FVfh9Yfx6CdV4ziqJjiHo6yM1seDz7M6xoGgFGQxHopF`](https://explorer.solana.com/address/FVfh9Yfx6CdV4ziqJjiHo6yM1seDz7M6xoGgFGQxHopF), the vault of the code multisig [`997cZhhaTzJoR4FPRVpk6j11xmjmD71pzFs5sHUJXdDK`](https://explorer.solana.com/address/997cZhhaTzJoR4FPRVpk6j11xmjmD71pzFs5sHUJXdDK) ([Squads](https://app.squads.so/squads/997cZhhaTzJoR4FPRVpk6j11xmjmD71pzFs5sHUJXdDK/home)): 2 of 2, 7-day time lock |
| Settings (admin) multisig | [`843VbXZcfYk6GVkUrD5NbpJm1gPpnExjF7m9uav5mYEF`](https://explorer.solana.com/address/843VbXZcfYk6GVkUrD5NbpJm1gPpnExjF7m9uav5mYEF) ([Squads](https://app.squads.so/squads/843VbXZcfYk6GVkUrD5NbpJm1gPpnExjF7m9uav5mYEF/home)), vault [`BvnBHp7FZryMzL5gULGGAAX1umQXWXLY2iHi74eahAtz`](https://explorer.solana.com/address/BvnBHp7FZryMzL5gULGGAAX1umQXWXLY2iHi74eahAtz): the pool's admin, 2 of 2, 48-hour time lock |
| Guardian multisig | [`DT77kfzCyLpEjJa9vcoJcVAB63kMozQWnXwsERYPAXvc`](https://explorer.solana.com/address/DT77kfzCyLpEjJa9vcoJcVAB63kMozQWnXwsERYPAXvc) ([Squads](https://app.squads.so/squads/DT77kfzCyLpEjJa9vcoJcVAB63kMozQWnXwsERYPAXvc/home)), vault [`CBzReYTcAy2uSAFHvtgpuKE5vXdKuF542GBXFgWBbjKd`](https://explorer.solana.com/address/CBzReYTcAy2uSAFHvtgpuKE5vXdKuF542GBXFgWBbjKd): the pool's guardian, 1 of 2, no time lock (pause, or freeze for at most 10 days) |
| Config | [`3Q4jBAto9Tc7nqpAUqqwDHUQuxFVrUyM3AayQcSq6czc`](https://explorer.solana.com/address/3Q4jBAto9Tc7nqpAUqqwDHUQuxFVrUyM3AayQcSq6czc): the pool's settings and state (PDA `["config"]`) |
| Vault | [`5jZVc3ZNvRznr4NT3o9MUMYpVkpb22Rpm9deFB8kR49e`](https://explorer.solana.com/address/5jZVc3ZNvRznr4NT3o9MUMYpVkpb22Rpm9deFB8kR49e): the pool's USDC (PDA `["vault"]`) |
| Rent fund | [`DpBzpgThwfsyzq8jqv5aibzDDmv2MJNJfdkgXk4jCu5R`](https://explorer.solana.com/address/DpBzpgThwfsyzq8jqv5aibzDDmv2MJNJfdkgXk4jCu5R): the SOL the pool pays its accounts' rent from (PDA `["rent_fund"]`) |
| VRF public key | `02d0dd32f7d4532a97d4270e83a7c0de02b6345e6ddb4ebef9c30bb5ba0ff313` (hex): the key draws were proven with at v1.1.0; the Config account holds the current one (`vrf_public_key`, changed only by `set_vrf_key`) |
<!-- deployments:end -->

## How it works

- **Depositors** list a collectible (Collector Crypt, Beezie or Rip Cars).
  Once it is priced, it enters the draw and is paid a share of every pull
  until a player draws it. Its earnings can be claimed at any time, and the
  collectible withdrawn with them.
- **Players** pull 1 to 10 collectibles. They sign the most they will pay per
  collectible, each collectible is charged the pool's price at its own draw,
  and the rest is refunded. What a player draws is theirs at once, held in
  the pool until they send it to their wallet or relist it.
- **Withdrawals go first.** A withdrawal asked for while no pull is pending
  completes before any new pull, so nobody draws what its owner is taking out.
  Once a withdrawal or a relisted collectible has waited a minute, new pulls
  wait for it, so a stream of pulls can never hold it back.
- **Governance.** Code upgrades wait 7 days and settings changes 48 hours,
  and the app shows both before they can run. A guardian can pause new pulls,
  or freeze the pool for at most 10 days while a security fix lands.

The program's README explains how prices, payouts and resting work under
[the rules](programs/vgacha/README.md#the-rules), and covers
[randomness](programs/vgacha/README.md#randomness),
[governance](programs/vgacha/README.md#governance) and
[known limits](programs/vgacha/README.md#known-limits).

### Who can sign what

| Action | Who can sign | Where funds and collectibles go |
|---|---|---|
| Pull, claim, withdraw, relist | your wallet only | your wallet |
| Draw a pull past its timeout, settle, refund, complete a withdrawal, return rent above the minimum (`reclaim_rent`) | anyone | always to their owners (rent to the pool's rent fund), never to the signer, who gets only the small SOL tip a pull sets aside for whoever draws it without a proof |

The pool's bot normally does the second row within seconds. When it does not,
anyone can, with the SDK or the [rescue script](#if-the-app-is-down).

Collector Crypt, Beezie and Rip Cars are trademarks of their owners, named only
to say where a collectible comes from. VGacha is not affiliated with or
endorsed by them.

## Repository

| Path | What | License |
|---|---|---|
| [`programs/vgacha/`](programs/vgacha/README.md) | the Solana program (Anchor), its tests and fuzzers | BSL 1.1 ([LICENSE](programs/vgacha/LICENSE)) |
| [`packages/vgacha/sdk/`](packages/vgacha/sdk/README.md) | the TypeScript SDK (Solana Kit, generated with Codama) | MIT ([LICENSE](packages/vgacha/LICENSE)) |
| `scripts/vgacha/` | the verifiable build, the IDL, the sequence fuzzer's fixtures, tests, the rescue script, and the Squads proposals for upgrades and exported transactions (`governance/`) | MIT ([LICENSE](scripts/vgacha/LICENSE)) |
| [`vendor/bigint-buffer/`](vendor/bigint-buffer/README.md) | `bigint-buffer`'s pure-JS code, without its native addon | Apache-2.0, its original authors' ([LICENSE](vendor/bigint-buffer/LICENSE)) |

## Build on it

```sh
npm install @vollectorid/vgacha-sdk @solana/kit
```

The [SDK's README](packages/vgacha/sdk/README.md#quick-start) starts with a
pull, its draw and its verification in a few lines, then covers deposits,
withdrawals, claims, keepers, live events and errors. Coding agents should
read [packages/vgacha/sdk/AGENTS.md](packages/vgacha/sdk/AGENTS.md).

## Verify it

- **The code.** The deployed program is a verifiable build of this
  repository, recorded on chain by its upgrade authority, so explorers show
  it as verified ([OtterSec's status](https://verify.osec.io/status/VGacha7NWJ7bmy5RN4F2UhW1sbUugBKjyftr6RbmaRc)).
  To check it yourself, with Docker and `cargo install solana-verify`:

  ```sh
  solana-verify verify-from-repo -um --program-id VGacha7NWJ7bmy5RN4F2UhW1sbUugBKjyftr6RbmaRc https://github.com/vollectorid/vgacha --mount-path programs/vgacha --library-name vgacha --arch v3 --commit-hash <commit>
  solana-verify get-program-hash -um VGacha7NWJ7bmy5RN4F2UhW1sbUugBKjyftr6RbmaRc
  ```

  `<commit>` is the commit of the release's tag (`git rev-parse v1.1.0^{commit}`
  for the latest), and [CHANGELOG.md](CHANGELOG.md) lists each release's commit
  and hash. Alternatively, from a checkout of the tag, `npm run verify` builds
  it and prints its hash, and `npm run verify -- verify VGacha7NWJ7bmy5RN4F2UhW1sbUugBKjyftr6RbmaRc`
  compares it with the deployed program's.
- **Each draw** comes from an RFC 9381 VRF proof verified on chain (or, past
  its timeout, from drand's round fixed when the pull was paid), and can be
  replayed from its proof with the SDK's `verifyPull` or any RFC 9381
  implementation. Its record (the input, the proof and the slot hash mixed into
  the seed) is in the program's events in the payment and draw transactions,
  which stay in Solana's history for good. The program's README explains how
  the seed picks the collectibles, under
  [Randomness](programs/vgacha/README.md#randomness).

## If the app is down

Everything stays on chain in your name. From this repository, with Node.js 22
or later:

```sh
git clone https://github.com/vollectorid/vgacha && cd vgacha
npm run sdk                                                          # the SDK, built (the script runs on it)

node scripts/vgacha/rescue.mjs status <wallet>                      # what the wallet has in the pool
node scripts/vgacha/rescue.mjs finish <wallet> --keypair <any.json>   # draw, settle, refund, complete (any funded key)
node scripts/vgacha/rescue.mjs claim --keypair <yours.json>           # your earnings
node scripts/vgacha/rescue.mjs withdraw all --keypair <yours.json>    # your collectibles
```

`--dry-run` simulates without sending, and `--rpc <url>` sets the RPC (by
default `RPC_URL`, or else Solana's public endpoint, which is rate-limited).
Use your own key only on a computer you trust, and never commit it.

## Security and audits

Report vulnerabilities privately through GitHub's advisory form, as
[SECURITY.md](SECURITY.md) describes, and never in a public issue.

**VGacha has not been externally audited yet.** Audit reports will be
published in `audits/` and listed here as they are completed.

| Auditor | Scope | Commit | Date | Report |
|---|---|---|---|---|
| none yet | | | | |

Meanwhile the program is tested with a sequence fuzzer that runs the
compiled program under random actions and attacks, formal proofs of its
arithmetic, and the RFC 9381 vectors for its VRF verifier.

## Build and test

The toolchains are pinned (Rust 1.97.1, Solana CLI 4.3.0, Node.js 22 or
later). [CONTRIBUTING.md](CONTRIBUTING.md) lists each with where it is pinned,
the common commands, and every test suite with what it needs and whether CI
runs it. The [program's README](programs/vgacha/README.md#build-and-test)
covers building and testing the program itself.

## Releases

- **The program** is tagged `v<version>`. Each release is recorded on chain
  by `record_release` (version, commit, notes and code hash), and its GitHub
  Release carries the verifiable build, the IDL and the build's hash.
  [CHANGELOG.md](CHANGELOG.md) lists each release with its commit, hash,
  Squads proposal and on-chain record.
- **The SDK** is tagged `sdk-v<version>` and published to npm from CI with
  provenance. Its changes are in
  [packages/vgacha/sdk/CHANGELOG.md](packages/vgacha/sdk/CHANGELOG.md).

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md),
or [AGENTS.md](AGENTS.md) if you are a coding agent. For anything that could
put funds or collectibles at risk, follow [SECURITY.md](SECURITY.md) instead.

## License

Each directory is under the license the [Repository](#repository) table names.
The program is under the Business Source License 1.1, which lets you read,
audit, verify and build on the deployed pool but not run a copy of it until
its Change Date, when it becomes GPL-2.0-or-later. The `LICENSE` at the root is
the program's. Contributions are licensed under the license of the directory
they change.
