# Changelog

Every release of the VGacha program (`programs/vgacha`), newest first, in the
style of [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions
follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html) and are
tagged `v<version>`. The SDK has its own changelog,
[packages/vgacha/sdk/CHANGELOG.md](packages/vgacha/sdk/CHANGELOG.md), and its
own tags (`sdk-v<version>`).

Each release is also recorded on chain by `record_release`, with its version,
commit, notes and the SHA-256 of its code (which the program checks against
the code it deploys). Each entry below lists:

| Field | What it is |
|---|---|
| Tag | the release's tag and its GitHub Release, which has the verifiable build (`vgacha.so`), the IDL and the build's hash attached |
| Commit | the commit the tag points to, which is the one the release records |
| Verifiable build hash | what `solana-verify get-program-hash` returns for the program once this version runs (see the README's [Verify it](README.md#verify-it)) |
| Squads proposal | the code multisig's proposal that recorded the release and upgraded the program, after its 7-day time lock |
| record_release | the release record on chain, whose first transaction is the `record_release` call |
| Audit | the audit covering this version, if any |

A release's commit, hash and record are known only once its tag is pushed and
its proposal made, so they are written into its entry at the next release.
Until then, its GitHub Release and the chain hold them.

## Unreleased

Nothing yet.

## v1.1.1 (2026-12-30)

- Tag: [v1.1.1](https://github.com/vollectorid/vgacha/releases/tag/v1.1.1)
- Commit: the commit tag v1.1.1 points to (`git rev-parse v1.1.1^{commit}`), written here at the next release
- Verifiable build hash: in this version's GitHub Release (`vgacha.so.sha256`) and on chain, written here at the next release
- Squads proposal: a proposal of the [code multisig](https://app.squads.so/squads/997cZhhaTzJoR4FPRVpk6j11xmjmD71pzFs5sHUJXdDK/home), with the upgrade, after its 7-day time lock
- record_release: the release record on chain, written here at the next release
- Audit: not yet externally audited (see the README's [Security and audits](README.md#security-and-audits))

### Notes

- **Pulls the bot does not prove in time are drawn by drand's public beacon**
  (`fulfill_beacon`, `PullDrawnBeacon`). Paying fixes the round, the first
  one due once the pool's timeout is over, and the program checks the round's
  signature under the network's public key. A round has one signature, which
  nobody knows before it is out, so the pull has one possible draw, whoever
  sends it and whenever.
- **Nothing else draws them.** `fulfill_fallback` is gone. It drew from a slot
  hash that changed with every window of 512 slots, so whoever waited while
  nobody drew a pull could pick among windows. No pull was ever drawn that way
  on mainnet. While drand is down such a pull waits, and is drawn the same
  once its round is published.
- **It takes the place of v1.1.0**, which never ran on chain. That version kept
  the slot hash for an hour after the timeout, in case drand was down. The
  program cannot tell that it is, so past that hour a pull nobody had drawn
  still had more than one possible draw.
- **No pull is paid near a cluster restart** (`RestartedRecently`), for 432,000
  slots, a day or two: after a halt the chain's clock runs behind the world's,
  and a pull's round could be out before it is paid. Pulls already waiting are
  drawn as always.
- **Proofs end the second the beacon begins**, so a missed proof costs no other
  pull its own. The proof timeout goes up to 90 seconds (it was 180), inside
  the time the chain keeps the slot hash a proof needs.
- **No account changes size**, nor does what a pull costs or how its
  collectibles are picked. Pulls open across the upgrade are drawn by the new
  rules.
- **The SDK** for this release is `@vollectorid/vgacha-sdk` 2.0.0.

## v1.1.0 (2026-12-29)

- Tag: [v1.1.0](https://github.com/vollectorid/vgacha/releases/tag/v1.1.0)
- Commit: [`59d1ed8825167913faae9d85dcb5590869fb0304`](https://github.com/vollectorid/vgacha/commit/59d1ed8825167913faae9d85dcb5590869fb0304)
- Verifiable build hash: `35c59b8b3db490b607480dbff04acd830a74ed977e1d47995ea1ce284bd2b267`
- Squads proposal: cancelled before it ran, for v1.1.1
- record_release: none: this version never ran on chain
- Audit: not yet externally audited (see the README's [Security and audits](README.md#security-and-audits))

### Notes

- **Pulls the bot does not prove in time are drawn by drand's public beacon**
  (`fulfill_beacon`, `PullDrawnBeacon`). Paying fixes the round, the first
  one due once the pool's timeout is over, and the program checks the round's
  signature under the network's public key. A round has one signature, which
  nobody knows before it is out, so the pull has one possible draw, whoever
  sends it and whenever.
- **What it fixes.** Until now such a pull was drawn from a slot hash that
  changed with every window of 512 slots, so if nobody drew it for a whole
  window, whoever waited could draw it from the next one instead. No pull was
  ever drawn that way on mainnet.
- **The slot hash is the last resort** (`fulfill_fallback`): only an hour after
  the timeout, or after a freeze that outlasted it, for when drand itself is
  down, and for pulls paid near a cluster restart, when the chain's clock runs
  behind the world's.
- **Proofs end the second the beacon begins**, so a missed proof costs no other
  pull its own. The proof timeout goes up to 90 seconds (it was 180), inside
  the time the chain keeps the slot hash a proof needs.
- **Nothing changes in the accounts**, nor in what a pull costs or how its
  collectibles are picked. Pulls open across the upgrade are drawn by the new
  rules.
- **The SDK** for this release is `@vollectorid/vgacha-sdk` 2.0.0.

## v1.0.0 (2026-12-07)

- Tag: [v1.0.0](https://github.com/vollectorid/vgacha/releases/tag/v1.0.0)
- Commit: [`f8b0da9d2bed14a937196a2f518fcae41d52fdd1`](https://github.com/vollectorid/vgacha/commit/f8b0da9d2bed14a937196a2f518fcae41d52fdd1)
- Verifiable build hash: `e13d8d8adf66217cf2d392425e00669807d420b6e3d44e3c0af5397a70645718`
- Squads proposal: none: recorded by the deployer before the upgrade authority went to the code multisig
- record_release: release 0, account [`99JDWDT53tTNm2AtyuhYE3ihQnppKKAAJz4xnzwtXY89`](https://explorer.solana.com/address/99JDWDT53tTNm2AtyuhYE3ihQnppKKAAJz4xnzwtXY89) (its first transaction is the record_release call)
- Audit: not yet externally audited (see the README's [Security and audits](README.md#security-and-audits))

### Notes

The pool at launch.

The first release, v1.0.0, of the VGacha pool on Solana mainnet.

- **The pool.** Collectibles of the admitted collections (Metaplex Core
  assets and programmable NFTs) are held in the program's custody. A
  depositor's collectible earns from every pull while it is in the draw. It
  gets an equal share of the pull's expected price and a share of the premium
  by premium weight, the square root of its price, capped at a $100,000
  collectible's. It can be withdrawn, with what it earned, at any time.
- **Pulls.** A pull of 1 to 10 collectibles costs the pool's harmonic-mean
  price plus the depositors' premium (8%) and the protocol's fee (2%). Each
  collectible is charged its price at its own draw, the rest is refunded,
  and what is drawn is the player's at once.
- **Prices.** The pool's price authority sets each collectible's price,
  within the pool's bounds and ×2 or ÷2 per 24-hour window, and never in the
  draw while a pull is pending. A deposit enters at the entry minimum or more
  ($100 at launch). A collectible priced under half of it rests out of the
  draw, earning nothing, until it is priced back at or above that line.
- **Randomness.** Each draw comes from an RFC 9381 ECVRF proof the program
  verifies on chain, reading points strictly as the RFC requires. Past the
  pool's proof timeout (2 minutes at launch, 1 to 3 by its settings), anyone
  can draw the pull from a slot hash fixed when it was paid
  (`fulfill_fallback`).
- **Nothing waits on the operator.** Anyone can settle, refund, complete
  withdrawals, evict, and return the accounts' rent above their minimum to
  the rent fund as Solana's rent falls (`reclaim_rent`). Withdrawals and
  relisted collectibles go before new pulls.
- **Governance.** Code upgrades wait 7 days and settings changes 48 hours,
  each behind a Squads multisig. A guardian can pause pulls and deposits,
  or freeze the pool for at most 10 days. Every release is recorded on
  chain with the hash of its verifiable build (`record_release`).
- **The SDK** for this release is `@vollectorid/vgacha-sdk` 1.0.0.
