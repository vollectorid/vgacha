<!-- Published at the public repository's root, so its links are relative to that root. -->
# Security

VGacha holds collectibles and USDC that belong to other people. If you find
a way to take, freeze or redirect either of them, or to steer a draw, please
tell us before you tell anyone else.

## Reporting a problem

Report it privately on GitHub, through the repository's Security tab
("Report a vulnerability", at
https://github.com/vollectorid/vgacha/security/advisories/new). Only the
maintainers see it, and the fix can be discussed and prepared there. Never
open a public issue or pull request for it.

Put the details (the vulnerability, the proof of concept, the transactions)
in that private advisory, not in an email. If you cannot use GitHub, write to
hi@vollector.id, the contact in the program's security.txt (which explorers
show on the program's page), saying only that you have something to report
and how to reach you. We will open an advisory and add you to it. Either way
reaches the same people.

Tell us what you found, which instructions or accounts are involved, and how
to reproduce it. We reply within 72 hours, agree on the severity with you in
the advisory, and keep you informed until the fix runs on chain.

## Proof of concept

Show it on a local validator or on devnet, never on mainnet. The program
builds and runs locally (see [CONTRIBUTING.md](CONTRIBUTING.md)), and the
sequence fuzzer in `programs/vgacha/tests/fuzz_sequences/` runs the
compiled program with mainnet's Core and Token Metadata programs and real
collectibles. A transaction on devnet or a test on a local validator is the
most useful thing you can send. Keep it private until the fix runs on chain.

## Bug bounty

There is no formal bug bounty yet. We reward reports at our discretion, by
severity (below). The program's settings, code and funds are held by
time-locked multisigs, so a fix takes days to land. Please give it that time.

## Severity

The levels are modelled on the Immunefi classification for smart contracts,
with examples for this program.

| Severity | What it means | Examples |
|---|---|---|
| Critical | funds or collectibles taken, or held for good | taking USDC from the vault or a collectible from custody; drawing or settling a collectible to someone other than the player; paying a depositor's earnings to someone else; choosing or predicting a draw before paying; an upgrade or settings change that skips its time lock |
| High | funds or collectibles held for a long time, or the pool's books broken | a pull that can never be drawn, settled or refunded; a withdrawal blocked beyond what the program's rules allow; the vault holding less than what the pool owes; a freeze longer than 10 days, or one that can be repeated |
| Medium | the pool working against its rules, without loss | a pull charged more than its signed maximum or than the pool's price at its draw; a price moved outside its bounds; a pull that cannot be drawn past its timeout though its beacon round is out, or that has a second draw to choose from; griefing that costs others more than it costs the attacker |
| Low | a rule bent with little impact | rounding in the pool's favour beyond its documented unit; an event or a record that misstates what happened; a check missing where another one still stops the harm |

We set the severity with you in the advisory. If we cannot agree, the
maintainers decide.

## In scope

- The on-chain program in `programs/vgacha/src`, as deployed at the address
  in the [README](README.md#deployments).
- The SDK in `packages/vgacha/sdk`.
- The pool's bot (its code is not published), as far as what it does can be
  seen on chain.

## Out of scope

- The limits the program's README lists under
  [Known limits](programs/vgacha/README.md#known-limits), and the trusted
  roles (price authority, VRF operator, settings (admin) and code multisigs,
  guardian) using the powers [Governance](programs/vgacha/README.md#governance)
  describes, within their limits.
- Findings already in a published audit report (listed in the
  [README](README.md#security-and-audits)), or fixed in a newer version.
- The issuers' own programs and powers (Metaplex Core, Token Metadata, the
  freeze and transfer delegates of each collection), USDC's freeze authority,
  and bugs in dependencies. Report those upstream.
- The website and app, and RPC providers' issues (rate limits, stale or wrong
  answers, outages).
- Anything that needs a privileged key (the multisigs' members, the price
  authority, the VRF key, the bot's keys) or a leaked one.
- Social engineering, phishing, and physical attacks.
- Anything you have already exploited on mainnet beyond a proof, or
  disclosed before it was fixed.

## Safe harbor

If you follow this policy, we will not take legal action or ask for a law
enforcement investigation against you over your report. We ask that:

- you give us reasonable time to investigate and fix the issue before making
  anything about it public or sharing it with others;
- you make a good faith effort to avoid harming others, causing no loss or
  disruption to users, their funds or collectibles, or the pool's service;
- you do not exploit the issue for any reason beyond the proof of concept
  above (on a local validator or devnet), including to show further impact;
- you do not violate any other applicable law or regulation, and are not
  subject to sanctions that bar us from dealing with you.

## Checking what runs

Every deployment is a verifiable build of this repository, and the upgrade
authority records that verification on chain, which is why explorers show
the program as verified. The README's [Verify it](README.md#verify-it) gives
the commands to rebuild it (`scripts/vgacha/verify-build.sh`) and compare its
hash with the deployed program's.

The program also keeps a record of every release on chain, with its version,
commit, notes and the hash of its code, checked against the bytes actually
deployed ([CHANGELOG.md](CHANGELOG.md) lists each). An upgrade has to wait
7 days in public in the code multisig before it can run.

The program's security.txt is part of its binary. The upgrade authority also
publishes it, with the IDL, in the Program Metadata program.
