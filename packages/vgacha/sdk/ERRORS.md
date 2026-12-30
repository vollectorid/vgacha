<!-- Generated from the program's IDL by scripts/generate.mjs. Do not edit it: run npm run generate. -->
# The program's errors

What a transaction the VGacha program refused carries: its code, in decimal
and as the logs and wallets show it (`custom program error: 0x1770`), the
name `programErrorFrom(e)` gives, and what it means. `explainError(e)` words
the ones a player, a depositor or a keeper meets for them. The codes the SDK
raises itself, before anything is signed, are in the README, under Errors.

| Code | In logs | Name | What it means |
|---|---|---|---|
| 6000 | `0x1770` | `Paused` | The pool is paused |
| 6001 | `0x1771` | `ValueTooLow` | The collectible's value is below the pool minimum |
| 6002 | `0x1772` | `ValueTooHigh` | The collectible's value is above the pool maximum |
| 6003 | `0x1773` | `NotCoreAsset` | Not a Metaplex Core asset |
| 6004 | `0x1774` | `NotAssetOwner` | The signer does not own this asset |
| 6005 | `0x1775` | `WrongCollection` | Collection account does not match the asset |
| 6006 | `0x1776` | `PoolFull` | The pool has no page left |
| 6007 | `0x1777` | `PageFull` | This page has no free slot |
| 6008 | `0x1778` | `PageNotFull` | The last page still has never-used slots |
| 6009 | `0x1779` | `RentFundShort` | The rent fund cannot pay for a new page yet |
| 6010 | `0x177a` | `WrongPage` | Page account does not match the pool |
| 6011 | `0x177b` | `MissingPage` | A page the draw needs was not passed, or not writable |
| 6012 | `0x177c` | `NotEnoughCollectibles` | Not enough collectibles in the draw for this many pulls |
| 6013 | `0x177d` | `PoolTooSmall` | The draw holds fewer free collectibles than the pool's minimum for a pull |
| 6014 | `0x177e` | `BadCount` | Between 1 and 10 pulls per request |
| 6015 | `0x177f` | `PriceMoved` | The pull price is now above the most the player agreed to pay |
| 6016 | `0x1780` | `DrawPending` | A paid pull is waiting for its proof |
| 6017 | `0x1781` | `PositionDrawn` | This collectible was drawn and leaves the draw once its pull settles |
| 6018 | `0x1782` | `NotInDraw` | This collectible is not in the draw, or is already leaving it |
| 6019 | `0x1783` | `PositionStuck` | This collectible is stuck in custody (frozen, moved or set aside) and takes no value |
| 6020 | `0x1784` | `NotParked` | This position is not parked |
| 6021 | `0x1785` | `StillFrozen` | The collectible is still frozen by its issuer |
| 6022 | `0x1786` | `NotAllowedCollection` | This collection is not admitted to the pool |
| 6023 | `0x1787` | `NotPendingAdmin` | Only the proposed admin can accept the role |
| 6024 | `0x1788` | `CoreMalformed` | Core account data could not be read |
| 6025 | `0x1789` | `TmMalformed` | Token Metadata account data could not be read |
| 6026 | `0x178a` | `WrongTmAccount` | A Token Metadata account does not match what the collectible requires |
| 6027 | `0x178b` | `NotAPnft` | Not a programmable NFT (pNFT) with a master edition |
| 6028 | `0x178c` | `BadRequestState` | Request is not in the right state |
| 6029 | `0x178d` | `BadDrawIndex` | No such draw in this request |
| 6030 | `0x178e` | `AlreadySettled` | This draw is already settled |
| 6031 | `0x178f` | `OutOfOrder` | Pulls are drawn in request order |
| 6032 | `0x1790` | `BadProof` | The VRF proof does not verify |
| 6033 | `0x1791` | `BadVrfKey` | Not a usable VRF public key |
| 6034 | `0x1792` | `WrongPosition` | Position or player does not match the request |
| 6035 | `0x1793` | `NotPriceAuthority` | Only the pool's price authority can value collectibles |
| 6036 | `0x1794` | `ValueChangeTooLarge` | A collectible's value can at most double or halve in a day |
| 6037 | `0x1795` | `BadSysvar` | Wrong sysvar account |
| 6038 | `0x1796` | `NotUpgradeAuthority` | Only the program's upgrade authority can initialise the pool |
| 6039 | `0x1797` | `ParamOutOfRange` | Parameter out of range |
| 6040 | `0x1798` | `Overflow` | Arithmetic overflow |
| 6041 | `0x1799` | `NotLeaving` | No withdrawal was asked for on this collectible |
| 6042 | `0x179a` | `NotHeld` | This collectible is not held for its owner |
| 6043 | `0x179b` | `BadBatch` | A batch must be [page, position] pairs, each position once, at most 32 |
| 6044 | `0x179c` | `BelowEntryMinimum` | A collectible from a wallet must be valued at the pool's entry minimum or more |
| 6045 | `0x179d` | `ExitsFirst` | Withdrawals are going through first, and pulls resume in a moment |
| 6046 | `0x179e` | `BeaconNotDue` | Too soon. This pull waits for its proof until its timeout, and then its beacon round draws it |
| 6047 | `0x179f` | `BadRelease` | A release needs its version, commit and notes (280 bytes at most), and a buffer of the upgrade authority whose code hashes to the hash given |
| 6048 | `0x17a0` | `SeedNotReady` | This pull's own slot hash is not in SlotHashes yet, or has left it, and the pull is drawn without a proof |
| 6049 | `0x17a1` | `ProofTooLate` | This pull's time to be proven is over, so it is drawn without a proof |
| 6050 | `0x17a2` | `TooSoonToStrand` | Too soon to strand. A collectible is set aside or returned only after STRAND_AFTER_SECS of the pool running (not paused or frozen), and a withdrawal only with no draw pending |
| 6051 | `0x17a3` | `NotGuardian` | Only the pool's guardian may do this |
| 6052 | `0x17a4` | `BelowAsk` | This value is under the least the collectible's depositor accepts, so the collectible stays out for its depositor to take back |
| 6053 | `0x17a5` | `CollectibleNotBlocked` | This collectible is still the pool's and free to move. Only one its issuer froze, moved or burned can be evicted |
| 6054 | `0x17a6` | `StaleNonce` | This pull's number is not the wallet's next. It was already paid (a resend), or another pull of this wallet went first |
| 6055 | `0x17a7` | `NothingToRefund` | Nothing to pay back on this pull. It is not drawn yet, or its refund already went |
| 6056 | `0x17a8` | `NotUsdcAccount` | Not a USDC account of the depositor's (or, where none exists yet, not its associated token account) |
| 6057 | `0x17a9` | `KeeperNotSet` | No keeper to refill. The admin has not named one, or its share of the fees is set to nothing |
| 6058 | `0x17aa` | `KeeperNotLow` | The keeper already holds its floor of SOL or more and needs no refill |
| 6059 | `0x17ab` | `NoFeesOwed` | Nothing to refill the keeper with. No fees are owed, or its allowance is spent |
| 6060 | `0x17ac` | `NothingToGrow` | Not an account of this program shorter than its kind now is, so there is nothing to grow |
| 6061 | `0x17ad` | `ParkedFirst` | Relisted collectibles are going back into the draw first, and pulls resume in a moment |
| 6062 | `0x17ae` | `NoRentSurplus` | The rent fund holds nothing above the pages' rent it keeps |
| 6063 | `0x17af` | `FreedSlotFirst` | A never-used slot is taken only once no freed slot is left. Use a page with a freed one |
| 6064 | `0x17b0` | `StaleSettings` | The settings changed since this was built (a pause, or another change). Build it again on the settings as they are |
| 6065 | `0x17b1` | `WrongOwedAccount` | Not the depositor's earnings account (Owed) for this payout |
| 6066 | `0x17b2` | `NothingOwed` | Nothing is owed |
| 6067 | `0x17b3` | `RentSurplusFirst` | The rent fund's surplus goes to the keeper first. Call take_rent_surplus, then refill_keeper |
| 6068 | `0x17b4` | `Frozen` | The pool is frozen by its guardian, and nothing moves until the freeze ends (at most 10 days) |
| 6069 | `0x17b5` | `FreezeTooSoon` | The guardian may freeze the pool again only once it has been open 3 days since the last freeze ended |
| 6070 | `0x17b6` | `NotFrozen` | The pool is not frozen, or not by the freeze this was built for |
| 6071 | `0x17b7` | `VrfKeyNotProven` | The VRF key's proof does not verify. Whoever sets a key must prove it holds its secret |
| 6072 | `0x17b8` | `StaleValue` | The collectible's value is no longer the one this price was built on (a later price landed first, or the collectible was withdrawn and deposited again). Read it again |
| 6073 | `0x17b9` | `RepricesFirst` | Prices in the draw are being updated first, and pulls resume in a few minutes |
| 6074 | `0x17ba` | `RepriceWindowTooSoon` | A reprice window is open, or the last one ended less than an hour ago |
| 6075 | `0x17bb` | `NoRepriceWindow` | No reprice window is open |
| 6076 | `0x17bc` | `NotUnderRestLine` | The collectible's value is not under half the pool's entry minimum, so it stays in the draw |
| 6077 | `0x17bd` | `NothingToReclaim` | Neither the root nor any page given holds anything above its rent-exempt minimum, so there is nothing to reclaim |
| 6078 | `0x17be` | `NotCoreProgram` | The account given as Metaplex Core is not Metaplex Core's program |
| 6079 | `0x17bf` | `TotalsMismatch` | The pool's totals and its draw tree disagree, so this was refused and nothing changed |
| 6080 | `0x17c0` | `BadBeacon` | Not the beacon's signature of the round that draws this pull |
| 6081 | `0x17c1` | `RestartedRecently` | Solana restarted not long ago. Pulls open again within about two days, once its clock has had time to catch up |
