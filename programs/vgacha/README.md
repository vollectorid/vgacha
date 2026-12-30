# VGacha program

The Solana program behind VGacha, a pool of tokenized collectibles (graded
cards and other physical collectibles held in vaults and issued on chain by
Collector Crypt, Beezie and Rip Cars).

- **Depositors** put a collectible in, and it is paid from every pull until a
  player draws it. No money goes in.
- **Players** pay a pull and draw 1 to 10 collectibles at random, with odds
  set by each collectible's price.
- **What a player draws is theirs at once**, held for them in the pool until
  they send it to their wallet or relist it.

There is no token. The program is written with Anchor, and its IDL is in
`idl/vgacha.json`. Its address is the one in `src/lib.rs` (`declare_id!`),
and the repository's README gives it too, with its explorer pages.

## The rules

| | At launch | Ceiling in the program |
|---|---|---|
| Pull price | H × (1 + premium + fee), H the harmonic mean of the prices in the draw | |
| Depositors' premium | 8% of H | 15% |
| Protocol fee | 2% of H | 3% |
| Keeper's share | 10% of each protocol fee set aside in the vault for the bot's network fees (`keeper_share_bps`), at most $50 held at once (`keeper_allowance_max`), taken only while the bot's SOL is under its floor, a page's rent plus a 0.2 SOL margin (`keeper_margin`) and never less than 1 SOL (`KEEPER_CUSHION`) | half the fee; $1,000; 10 SOL |
| Price bounds | from $1 (`min_value`, the program's least) with no upper cap, since `max_value` launches at the program's highest, $999,999,999,999 (under the draw weight's scale) | |
| Pulls per request | 1 to 10, drawn without replacement from one VRF proof | 10 |
| Odds of a collectible | (1/price) / Σ(1/price) | |
| What a pull pays depositors | everything but the protocol fee, the expected price (H) in equal shares to every collectible in the draw, the premium by premium weight, the square root of each price up to $100,000 (`PREMIUM_WEIGHT_CAP_VALUE`) | |
| Price changes | within ×2 or ÷2 of the price when its 24-hour window began | |
| Entry minimum | a collectible from a wallet enters at $100 or more (`min_entry_value`) | `max_value` |
| Resting line | under half the entry minimum ($50), a collectible leaves the draw (`rest`) and is paid what it earned. It comes back once priced at or above the line again | |
| Proof timeout | 60 seconds (`fulfill_timeout_secs`), after which no proof is taken and anyone can draw the pull from its round of drand's beacon, due right then. The bot proves in seconds, so this is how long a pull waits only when it is down. A proof also needs the hash of the slot the pull was paid in, which the chain keeps for 512 slots (about 100 seconds at 200 ms slots) | 90 seconds |

**What a listed collectible is paid.** A collectible priced v is drawn with
probability (1/v) / Σ(1/w), so the pulls before it is drawn average N × v / H.
Every pull pays each collectible in the draw an equal share of the pull's
expected price, H / N, and a share of the pull's premium, premium × H, in
proportion to its premium weight b(v) = √v (in USDC base units, capped at a
$100,000 collectible's, `PREMIUM_WEIGHT_CAP_VALUE`) against the sum B of those
in the draw. On average, the equal shares pay back its price v, whatever its
price and the pool's size. The premium adds premium × v × b(v) / (B / N), the
premium scaled by its premium weight over the average one. A collectible with
the average premium weight is paid about its price plus 8%, a pricier one
more and a cheaper one less, and across everything drawn the premium averages
exactly 8%. Pricier collectibles wait longer to be drawn, and their larger
premium weight pays them for that wait, so the pool attracts grails as well
as commons. These are averages, not promises, and results vary widely. Each
collectible has a chance of a loss, of being paid less than its price by the
time it is drawn (`underPriceOdds` in the SDK), and a few are paid several
times it.

**Why the draw is fair.** A draw's expected price is exactly H, so a pull
returns 1 / (1 + premium + fee) of its cost in collectible value (about 91% at
launch), and a collectible a player does not want can be relisted to be paid
the same way.

## Prices

Each collectible's price is stored in its position. The price authority (a key
held by the pool's bot) sets it with `set_value`. The first price puts a new
deposit in the draw, and later ones follow the market. The program keeps every
price within the pool's bounds (`min_value`, `max_value`), within ×2 or ÷2 per
24-hour window, and never changes the draw while a pull is pending. A first
price must also reach the entry minimum (`min_entry_value`) and what the
depositor accepted at deposit (`accept_min`), and so must any later price of a
deposit first priced during a pull, until it enters the draw. Once in the draw,
a price follows its sources down to half the entry minimum, the
[resting line](#resting).

Every collectible's price is read again from its sources once every 7 days
(and when it is deposited), and the bot sets it on chain when it differs from
the price there by 2% or more. A price that falls outside a 24-hour window's
×2 / ÷2 band is set in steps, a day apart.

Before signing, the operator checks each price against sources it does not
control. It uses an independent valuation of the collectible's certificate
and grade, or else the issuer's own figure, and never a marketplace listing.
A price that no source confirms is not signed, and whatever is signed, the
program keeps within the pool's bounds and the day's band.

A pull charges each collectible the pool's price at its own draw, under a
maximum per collectible that the player signs. What is not charged is
refunded (`refund_pull`). A pull that would cost more than its maximum is
refused (`PriceMoved`) and nothing is charged. A draw whose price would pass
it is not made, so the pull draws fewer, and its payment is refunded.

### Resting

A collectible priced under half the entry minimum (`REST_BELOW_BPS`, 50%, so
$50 with the $100 minimum) leaves the draw. Anyone may call `rest` on it once
no pull is pending, and the bot does so at its next price check. The
collectible is taken out of the draw tree, what it earned is paid to its
depositor at once (to its USDC account, or kept owed if that cannot take it),
and it becomes RESTING (status 6). While it rests it is not drawn and earns
nothing, but its value still counts in the pool's total, and its depositor
can withdraw it at any time (there is no queue, since it is not in the draw).

A resting collectible's price keeps following the market. Once priced back at
or above the resting line, it is PARKED and goes back in with the next
`reload_parked`, earning from the next pull. It already entered once, so no
ask or entry minimum binds it again. A relisted collectible or one valued
during a pull that `reload_parked` finds under the line rests instead of
going in.

Every collectible already in the pool, whether in the draw, relisted or
resting, is drawable at or above the line and rests under it. Only a deposit
from a wallet must reach the entry minimum itself, which keeps new
collectibles from entering right at the line. Because a price changes on chain
only on a move of 2% or more, a collectible near the line does not leave and
come back with every small move.

### Prices and rests around a pull

- **While a pull is paid and waiting**, no collectible in the draw is repriced
  or rested (`DrawPending`), so a pull is drawn and charged on the prices it
  was paid on. A resting or parked collectible is not in the draw, so it is
  still priced, and a resting one is withdrawn at once.
- **A collectible drawn but not yet settled** cannot be priced or rested
  (`PositionDrawn`). It goes to the player at the price it was drawn at.
- **A collectible the player relists after settlement** goes back in at any
  price at or above the line. Under the line, it rests on its reload, earning
  nothing, until its price is back at or above the line.
- **A collectible parked on its way back from resting** is priced like any
  other (no ask or entry minimum binds it again). The keeper reloads it within
  seconds, and `reload_parked` rests it again if a price in between took it
  under the line.
- **When a price and a rest land in the same slot**, whichever lands first
  wins. If a price at or above the line lands first, the rest is refused
  (`NotUnderRestLine`). If the rest lands first, the price lands on the
  resting collectible.

## A pull, step by step

1. **Pay** (`request_pull`). The player's maximum goes to the vault. The
   rent of each position the pull will draw, and a small tip for whoever
   draws it if the bot does not, go to the pull's own account.
   Each pull carries its wallet's next number (`PlayerState`), so a resent
   pull is refused (`StaleNonce`) and can never be paid twice.
2. **Draw** (`fulfill_pull`). The bot's VRF proof is verified on chain and
   picks the collectibles, each charged the pool's price at its own draw.
   The unused part of the payment goes back to the player (`refund_pull`).
   The bot adds the refund to the drawing transaction when it fits there, or
   else the bot's keeper sends it shortly after. Anyone may send
   `refund_pull`, but it pays only into a USDC account of the player's, and
   while the player has none that can take it, the refund stays in the pull's
   account until one does.
3. **Settle** (`settle`, by anyone, and the bot does it in seconds). Each
   collectible becomes the player's, held in custody, and its depositor is
   paid what it earned. The pull's account closes once every collectible is
   settled and its refund paid.
4. **Decide**, whenever the player likes. `withdraw` sends a collectible to
   the wallet, and `relist` puts it back in the draw as the player's own.

A pull can carry a standing order (Turbo), so that collectibles worth at most
`auto_relist_max` are relisted automatically when settled.

## Randomness

Draws use ECVRF-EDWARDS25519-SHA512-TAI from
[RFC 9381](https://www.rfc-editor.org/rfc/rfc9381), so any proven draw can
be checked with any RFC 9381 implementation. The on-chain verifier
(`src/ecvrf.rs`), the bot's prover and the key are VGacha's own. The verifier
is tested against the RFC's vectors and against proofs from an independent
implementation ([vrf-rfc9381](https://github.com/OtaK/vrf-rfc9381)).

- The program verifies each proof itself, in the instruction that draws
  (`fulfill_pull`), with Solana's curve25519 syscalls for the point
  arithmetic. A proof that does not verify draws nothing.
- The VRF input is fixed when the player pays, and the draw seed mixes the VRF
  output with the hash of the slot the payment landed in, so nobody, not even
  the key's holder, knows a pull's collectibles before paying.
- Only one proof is valid for a key and input, so the output cannot be chosen.
  Anyone can submit it, but only the key's holder can produce it.
- Points are decoded as RFC 9381 requires (its `string_to_point`, from RFC
  8032). Only the one canonical encoding of each point is read, for the key,
  the proof's Gamma and every hash-to-curve candidate (Solana's curve25519
  syscalls also accept two non-canonical forms, which the verifier refuses
  first). Hash-to-curve passes over a candidate of small order to the next
  counter.
- A pull of several collectibles comes from one VRF proof. Each collectible
  is drawn from its own number, derived from the seed and its position in the
  pull, and without replacement (a collectible drawn leaves the draw before
  the next is picked).
- A key is set (`initialize`, `set_vrf_key`) only with a proof by its own
  secret, so the pool can never be given a key nobody holds.
- While a pull waits for its proof, nothing enters or leaves the draw and no
  price in it changes.
- Pulls are drawn strictly in order.
- If no proof arrives within the timeout, anyone can draw the pull from
  [drand](https://docs.drand.love/), a public randomness beacon run by
  independent organizations (`fulfill_beacon`, below). A pull is never
  refunded instead, because a refund would let the key's holder keep only the
  draws it likes.

### When no proof comes: drand's beacon

drand's `evmnet` network signs the number of a round every 3 seconds, with a
key split between its members. A round has one valid signature, which nobody
knows before it is out and anyone can read for good after.

- **The pull's round is fixed when it is paid**: the first one due once its
  timeout is over. It is worked out from the pull's own time
  (`beacon_round`), so nobody picks it.
- **The program verifies the signature itself** (`src/beacon.rs`: BLS over
  BN254, with Solana's `alt_bn128` syscalls) under the network's public key,
  a constant of the code. Whoever sends it cannot change a byte of it.
- **So the pull has one possible draw**, whoever sends it and whenever, one
  minute late or a year late.
- **A proof and the beacon can never both draw a pull.** Proofs end the
  second the round is due by the chain's clock, and the beacon begins then.
  With no gap between them, a missed proof does not use up the time of the
  pulls queued behind it.

**Nothing else can draw it.** While the beacon is down the pull waits, and the
queue behind it, until drand publishes its round: a network that falls behind
still publishes every round it missed. A second source of randomness would
give whoever waits a second draw to choose from.

**A pull's round has to be still to come when it is paid.** After a halt the
chain's clock runs behind the world's, and a round due by it could be out
already. So for `RESTART_SETTLE_SLOTS` (432,000 slots, a day or two) after a
cluster restart no pull may be paid (`RestartedRecently`). The pulls that were
waiting are drawn as always.

Every proof and seed is emitted (`PullDrawn`, `PullSeeded`,
`PullDrawnBeacon`), so anyone can replay any draw. The SDK's `verifyPull`
does it.

**Where the record lives.** The input is in the payment transaction's
`PullRequested`, and the proof and the slot hash are in the draw
transaction's `PullDrawn` and `PullSeeded` (or, without a proof, the round
and its signature in `PullDrawnBeacon`). The program
checked both against the chain before emitting them, and a draw that did
not match would have failed. They are kept as events rather than
in an account. Events cost the player no rent, nobody can change them once
the block is final, and they stay in Solana's transaction history, which
archive RPCs serve back to the network's start. The pull's own account holds
what the program still needs while the pull is open, and it closes once the
pull settles, returning its rent to the player.

**From the seed to the collectibles.** In plain words, the collectibles in
the draw are laid end to end, each taking a length equal to its weight
(1/price, so a cheaper one takes more room). Each draw turns the seed into a
number below the total length, and the collectible whose stretch holds that
number is the one drawn. It then leaves, and the next draw does the same on
what is left. Here is the precise rule (`draw_request` in `src/lib.rs`):

- The seed is 64 bytes. For a proof, `seed = sha256(SEED_DOMAIN || beta ||
  slot || slot_hash || 0x00) || sha256(SEED_DOMAIN || beta || slot ||
  slot_hash || 0x01)` (`seeded_beta`), with `beta` the VRF output,
  `SEED_DOMAIN` the bytes `vgacha-seed-v1`, `slot` the payment's
  slot as 8 bytes little-endian and `slot_hash` that slot's hash. Without a
  proof, the same shape from the request's input in place of `beta`, under the
  domain `vgacha-beacon-v1`, with the beacon's round and its signature
  (`beacon_beta`).
- Draw `i` (0 for the first collectible of the pull, up to 9) takes
  `h = sha256(seed || i)`, `i` as one byte, reads the first 16 bytes of `h`
  as an unsigned little-endian integer and takes it modulo `total_weight`,
  the sum of the weights in the draw at that moment (earlier draws of the
  pull already removed). That is the draw's target.
- A collectible's weight is `10^18 / value`, `value` its price in USDC base
  units, rounded down.
- The target picks a page from the root's tree (pages in index order, each
  spanning its total weight), then a slot inside the page from the page's
  tree (slots in index order, each spanning its weight). It takes the first
  page, and then the first slot, whose running total of weights passes the
  target.

## Withdrawals always go first

- **Withdrawing** a collectible in the draw marks it as leaving, and anyone
  can complete it (`finish_withdraw`, which the bot does within seconds) once
  no pull is pending. With no pull pending, no new pull joins for its first
  10 seconds, so it completes before anyone can draw it. With pulls pending
  it stays in the draw until they are done, so they may draw it. Once one has
  waited 60 seconds, no new pull joins until the withdrawals are done
  (`ExitsFirst`).
- **Relisted collectibles** go back in the draw the same way (`reload_parked`).
  Once one has waited 60 seconds, new pulls wait for it (`ParkedFirst`).
- **No account outside the pool can stop a draw or a payout.** Fees stay in the
  vault until swept to the treasury (`sweep_fees`). Earnings that a depositor's
  USDC account cannot take (frozen, or handed to another owner) are kept in its
  `Owed` account for it to claim (`claim_owed`).
- **One collectible cannot stop the pool.** A withdrawal stuck for 10 minutes
  can be set aside by anyone (`strand_leaving`, which the pool's keeper may do
  at once), and so can a relisted collectible that cannot go back in
  (`strand_parked`, not while paused). Both stay in custody for their owner.
  The 10 minutes count from the latest of the wait's start, the last unpause
  and the end of the last freeze (`strand_due`).

## Collectibles their issuer freezes or takes

Issuers keep powers over their collectibles even in custody (Collector Crypt,
Rip Cars and Beezie hold permanent freeze, transfer or burn delegates). The
program reads each collectible's state from its Core account
(`src/core_state.rs`, checked against Metaplex's own decoder on 130 real
mainnet accounts):

- What can stop a Core transfer is read the way Core decides it. That means
  a freeze delegate or permanent freeze delegate that is frozen, or a rule
  set on Core's Royalties plugin that refuses the pool (an allow list without
  the System Program, or a deny list naming it). For each kind, the asset's
  own plugin replaces its collection's (Collector Crypt keeps a permanent
  freeze on its collection and on every asset, so only the asset's counts).
- A collectible in the draw that is frozen, moved or burned is taken out
  (`evict_blocked`, by anyone), with its earnings paid.
- A frozen collectible stays in custody and leaves once thawed.
- A collectible that is gone closes its position.
- A frozen collectible can never enter the draw.

pNFTs (Collector Crypt) move through Token Metadata's `Transfer`, with every
account derived and checked (`src/tm.rs`). When one leaves, Token Metadata
closes the pool's token record and the program closes the pool's emptied
token account, its rent to the recipient.

A block the program cannot read (a pNFT rule set that refuses the pool while
allowing marketplace programs, or a Core oracle or lifecycle-hook adapter) is
not treated as a freeze. A withdrawal it stops is set aside by
`strand_leaving`, so pulls go on, and the collectible waits in custody until
its issuer lifts it.

## Which collectibles can enter

Only collectibles of collections the admin admits (`allow_collection`) can
enter. That is the asset's Core collection, or a pNFT's **verified**
collection, which only the collection's authority can set. A first price must
reach the entry minimum ($100 at launch), and a collectible already in rests
under half of it ([Resting](#resting)). Collector Crypt's membership passes
are never admitted (the SDK lists them in `NEVER_ADMIT`).

## Capacity

Collectibles live in pages of `page_slots` (4,096 in production), indexed by a
root account. A draw picks a page, then a slot, in O(log N), for up to 16.7
million collectibles. Every deposit pays a slot's share of a page's rent into
a rent fund, which pays for each new page (`add_page`). The pool never needs
SOL from its operator after the first page.

### Rent coming back

Each account is funded at the rent of its day, and Solana's rent is falling
([SIMD-0437](https://github.com/solana-foundation/solana-improvement-documents)
lowers it from 6,960 lamports a byte to 696 in steps, and it is 2,575 in December 2026).
A page (172,056 bytes) funded at 5,080 holds 0.875 SOL, and at 696 its
minimum is 0.12 SOL. `reclaim_rent` returns what the root and the pages hold
above their minimum to the rent fund.

- Anyone may send it. It names the root and any number of pages, and each is
  checked (it must be this program's, a page by its discriminator, the one the
  root lists at its index, and not named twice), or the call fails with
  `WrongPage`.
- Each account is left exactly at its minimum at the chain's current rent,
  never under it, and every lamport goes to the rent fund (`RentReclaimed`). A
  call with nothing above the minimum is refused (`NothingToReclaim`).
- It moves only the pool's own rent, so it runs while paused, but it waits out
  a freeze like everything that moves lamports.
- The fund's surplus pays the keeper first (`take_rent_surplus`), so the
  pool's network fees come out of the reclaimed rent before any protocol fee.

The bot sends it about once a day, at the lowest priority fee. Should rent
rise again, the accounts stay where they are (the runtime lets an account
that does not grow stay under its minimum, SIMD-0392), and the pool goes on.

## Governance

The program is upgradeable. Its powers are held by three Squads v4 multisigs:

| Role | Can | Time lock |
|---|---|---|
| Code (2 of 2) | upgrade the program, with its release recorded on chain (`record_release`) | 7 days |
| Settings (admin) (2 of 2) | admit collections, change parameters within the program's ceilings, set the keeper's terms (`set_keeper`) and the VRF key (`set_vrf_key`), name the guardian, end a freeze early | 48 hours |
| Guardian (1 of 2) | pause pulls and deposits; freeze the pool for a security fix | none |

Both 2-of-2 multisigs are autonomous (no config authority), so their members,
threshold and time lock change only by their own vote. Every pending change is
shown on the VGacha page before it can run, with what it does and when.

**The pause** stops new pulls, deposits and relists entering the draw.
Withdrawals, claims and draws already paid for go on.

**The freeze** is for a vulnerability in what the pause leaves open. Until
`frozen_until`, every instruction that moves a collectible, money, a price or a
draw is refused (`Frozen`), withdrawals and claims included. Governance goes
on, so a fix can be proposed and run. The program bounds the freeze:

- it lasts at most 10 days (`FREEZE_SECS`) and ends by itself;
- nobody can lengthen it;
- a new freeze is refused until the pool has been open 3 days
  (`FREEZE_OPEN_SECS`) since the last one ended;
- the settings (admin) multisig can end it early (`lift_freeze`).

A freeze also pauses the pool. When it ends, withdrawals, claims and draws
run again at once. Pulls and deposits wait for the settings (admin) multisig
to unpause, which it can prepare during the freeze.

`src/freeze_coverage.rs` fails the tests if any instruction is neither refused
while frozen nor part of governance.

**Upgrades without migrations.** New fields go at the end of an account and
read as zero on older accounts, and `grow_account` extends an account in place.

## Programs and multisigs as players

Any account that can sign can deposit, pull, claim and withdraw, a program's
PDA included, since no instruction asks for a key on the curve. This was run
on a local validator with mainnet's features, through Squads v4's mainnet
program and through a test program that calls VGacha by CPI.

- The signer pays the rent of what it opens (its position, its pull and its
  pull counter) through the System program, so it must be a System account
  with no data, as a Squads vault or an SPL Governance treasury is. The
  System program refuses a PDA that holds data.
- Rust programs call VGacha with this crate's `cpi` feature (`vgacha::cpi`).
  Every account is passed in, the PDAs from their seeds in the IDL, and
  `root` and the pages as Config and Root name them, since they are not
  PDAs. A pNFT takes eleven remaining accounts in the order `tm.rs` checks
  them, and `claim_many` takes page and position pairs. The SDK builds the
  same instructions with the PDA as a no-op signer, which is the simplest way
  to get them right.
- A pNFT deposit made by a program reaches five levels of calls (the program,
  VGacha, Token Metadata, the Associated Token program and the System
  program), the runtime's limit until SIMD-0268 raises it. When that program
  is itself called by another one, as when a Squads vault transaction runs
  it, the transaction must first create the pool authority's token account
  for the pNFT with the Associated Token program's CreateIdempotent, which
  anyone can send.
- A multisig signs long after its instructions are built. The SDK's README
  covers what that changes, under Multisig vaults.

## Known limits

- **The price authority sets what pulls cost**, within the bounds above. Its
  prices are checked against independent sources before signing (with no
  upper cap on values, that check is what stops a wrong first price), later
  prices move at most ×2 or ÷2 a window, and the guardian can pause pulls at
  once.
- **The VRF operator could withhold a proof** to let the beacon draw a pull
  again. It cannot choose a draw, and a withheld proof holds every pull behind
  it for the full timeout, in public. The chain's clock runs about a second
  behind the world's, so in a pull's last second its holder could see both
  draws, which is worth little more than withholding blind. In a cluster
  restart it could see both for as long as the halt lasted.
- **The beacon is trusted for one thing**: that no group of drand's members
  large enough to sign a round (its threshold) works together to know it
  early. That only matters for pulls the bot did not prove in time.
- **A pull the bot did not prove waits for drand**, however long it is down,
  and with it the pulls behind it and what waits for no pull to be pending:
  withdrawals, relists, evictions and prices of collectibles in the draw, and
  a change of the VRF key. New pulls still join that queue until a withdrawal
  or a relist has waited 60 seconds, so the guardian pauses them if both the
  bot and drand stay down. Claims, and settling and refunding what is already
  drawn, go on. Were the
  network ever to stop for good, an upgrade would name another, after its 7
  days in public.
- **A long stall with no restart.** A halt the cluster recovers from by itself
  leaves the chain's clock behind the world's for as long as it lasted, with no
  mark the program can read. While it is behind by more than the timeout, a
  pull's round is already out when the pull is paid. Whoever pays then knows
  what the beacon would draw, which matters only if the bot also misses the
  proof. The guardian can pause pulls until the clock catches up.
- **A freeze holds everyone's exits for up to 10 days**, and a fix can run
  during it before anyone could withdraw.
- **Issuers' powers.** A pNFT's issuer could change its rule set to refuse
  the pool while allowing marketplace programs (Collector Crypt's own rule
  set did, in an earlier revision), and a Core collectible could be blocked
  by an oracle or lifecycle-hook adapter. The program cannot read either, so
  such a collectible stays drawable and waits in custody until its issuer
  lifts the block.
- **USDC's issuer** can freeze the vault. The USDC mint and the SPL Token
  program are fixed at initialisation, so should Circle move USDC to a new mint
  (Token-2022, say), the pool needs an upgrade and a migration.
- **A leaked price key, at a window's edge.** A value moves at most ×2 or ÷2
  from its window's starting price, but set to ×2 just before a 24-hour
  window ends it can move ×2 again from there as the next begins, for at most
  ×4 in a moment. The guardian's pause and freeze are the answer to a leaked
  key.
- **The programs it calls.** Transfers out go through Metaplex Core's and
  Token Metadata's current instructions, and the bot reads the program's
  loader (v3) to see upgrades. An incompatible change to either program
  holds exits of that kind until an upgrade (custody is never at risk, and
  pulls go on). The bot also detects an upgrade by the config's size, whatever
  the loader.
- **A gone collectible out of the draw** (moved or burned by its issuer while
  held or stuck) keeps its position until its owner withdraws it. Until then
  the same collectible cannot be deposited again.
- **Reprices under a stream of pulls.** A collectible in the draw is repriced
  only with no pull pending. When a stream of pulls keeps its price waiting,
  the price authority opens a reprice window. From 30 seconds after it opens,
  new pulls are refused (`RepricesFirst`, nothing charged) until it ends, at
  most 5 minutes after it opened. Another may open only an hour after the
  last one ended, so even a stolen price key holds pulls back at most 270
  seconds in every 3,900 (under 7%). Every price also names the value it was
  built on and is refused on any other (`StaleValue`), so an older price
  landing late changes nothing.

## Build and test

The toolchain, and the scripts' setup, are in
[CONTRIBUTING.md](../../CONTRIBUTING.md#toolchain). From `programs/vgacha/`:

```sh
cargo test --release                       # unit and property tests, parser fuzzers (the sequence fuzzer's tests show as ignored, and run with the fuzzer's line below)
cargo build-sbf --arch v3                  # the program (sBPF v3, as deployed)
../../scripts/vgacha/idl.sh                 # regenerate the IDL and the SDK's copy
FUZZ_FIXTURES=target/fixtures cargo test --release --test fuzz_sequences -- --include-ignored   # sequence fuzzer (after CLONE_RPC=<mainnet RPC> ../../scripts/vgacha/fuzz-prepare.sh; without the fixtures it fails, so it never passes unrun)
cargo kani --lib                           # formal proofs of the arithmetic (Kani)
```

The verifiable build is `../../scripts/vgacha/verify-build.sh` (Docker and
solana-verify), and the root README's
[Verify it](../../README.md#verify-it) compares it with the deployed program.

- **The sequence fuzzer** (`tests/fuzz_sequences/`) runs the compiled
  program with mainnet's Core and Token Metadata binaries and real
  collectibles, under random sequences of actions and attacks. It checks every
  invariant (USDC conservation, solvency, custody, the draw tree and every
  counter) after every step. Its mainnet fixtures need an RPC with DAS
  (`CLONE_RPC`).
- **The formal proofs** (`src/proofs.rs`, Kani) cover the arithmetic and the
  books. An inductive invariant, with one proof per instruction that moves
  USDC or what is owed, shows that the vault always holds everything the pool
  owes (pulls in flight, fees, owed claims and every position's earnings).

## Related

- The [SDK](../../packages/vgacha/sdk/README.md), to build on the pool from
  TypeScript.
- [SECURITY.md](../../SECURITY.md), to report a vulnerability.

## Acknowledgements

- [RFC 9381](https://www.rfc-editor.org/rfc/rfc9381) (IETF), the VRF standard.
- [vrf-rfc9381](https://github.com/OtaK/vrf-rfc9381), the independent
  implementation the verifier is tested against.
- [curve25519-dalek](https://github.com/dalek-cryptography/curve25519-dalek)
  (under vrf-rfc9381 and the Rust prover) and
  [@noble/curves](https://github.com/paulmillr/noble-curves) (the SDK's
  verifier).
- [Anchor](https://www.anchor-lang.com),
  [Metaplex Core and Token Metadata](https://github.com/metaplex-foundation),
  [Squads v4](https://github.com/Squads-Protocol/v4) and
  [solana-verify](https://github.com/Ellipsis-Labs/solana-verifiable-build).

## License

Business Source License 1.1 ([LICENSE](LICENSE)). You may read, audit, verify
and build on the deployed pool, but not run a copy of it until its Change Date,
when it becomes GPL-2.0-or-later.
