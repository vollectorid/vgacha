//! Error codes. Once the program is live the codes are part of its interface, so
//! never reorder or remove a variant, and add new ones at the end.

use crate::*;

#[error_code]
pub enum VGachaError {
    #[msg("The pool is paused")]
    Paused,
    #[msg("The collectible's value is below the pool minimum")]
    ValueTooLow,
    #[msg("The collectible's value is above the pool maximum")]
    ValueTooHigh,
    #[msg("Not a Metaplex Core asset")]
    NotCoreAsset,
    #[msg("The signer does not own this asset")]
    NotAssetOwner,
    #[msg("Collection account does not match the asset")]
    WrongCollection,
    #[msg("The pool has no page left")]
    PoolFull,
    #[msg("This page has no free slot")]
    PageFull,
    #[msg("The last page still has never-used slots")]
    PageNotFull,
    #[msg("The rent fund cannot pay for a new page yet")]
    RentFundShort,
    #[msg("Page account does not match the pool")]
    WrongPage,
    #[msg("A page the draw needs was not passed, or not writable")]
    MissingPage,
    #[msg("Not enough collectibles in the draw for this many pulls")]
    NotEnoughCollectibles,
    #[msg("The draw holds fewer free collectibles than the pool's minimum for a pull")]
    PoolTooSmall,
    #[msg("Between 1 and 10 pulls per request")]
    BadCount,
    #[msg("The pull price is now above the most the player agreed to pay")]
    PriceMoved,
    #[msg("A paid pull is waiting for its proof")]
    DrawPending,
    #[msg("This collectible was drawn and leaves the draw once its pull settles")]
    PositionDrawn,
    #[msg("This collectible is not in the draw, or is already leaving it")]
    NotInDraw,
    #[msg("This collectible is stuck in custody (frozen, moved or set aside) and takes no value")]
    PositionStuck,
    #[msg("This position is not parked")]
    NotParked,
    #[msg("The collectible is still frozen by its issuer")]
    StillFrozen,
    #[msg("This collection is not admitted to the pool")]
    NotAllowedCollection,
    #[msg("Only the proposed admin can accept the role")]
    NotPendingAdmin,
    #[msg("Core account data could not be read")]
    CoreMalformed,
    #[msg("Token Metadata account data could not be read")]
    TmMalformed,
    #[msg("A Token Metadata account does not match what the collectible requires")]
    WrongTmAccount,
    #[msg("Not a programmable NFT (pNFT) with a master edition")]
    NotAPnft,
    #[msg("Request is not in the right state")]
    BadRequestState,
    #[msg("No such draw in this request")]
    BadDrawIndex,
    #[msg("This draw is already settled")]
    AlreadySettled,
    #[msg("Pulls are drawn in request order")]
    OutOfOrder,
    #[msg("The VRF proof does not verify")]
    BadProof,
    #[msg("Not a usable VRF public key")]
    BadVrfKey,
    #[msg("Position or player does not match the request")]
    WrongPosition,
    #[msg("Only the pool's price authority can value collectibles")]
    NotPriceAuthority,
    #[msg("A collectible's value can at most double or halve in a day")]
    ValueChangeTooLarge,
    #[msg("Wrong sysvar account")]
    BadSysvar,
    #[msg("Only the program's upgrade authority can initialise the pool")]
    NotUpgradeAuthority,
    #[msg("Parameter out of range")]
    ParamOutOfRange,
    #[msg("Arithmetic overflow")]
    Overflow,
    #[msg("No withdrawal was asked for on this collectible")]
    NotLeaving,
    #[msg("This collectible is not held for its owner")]
    NotHeld,
    #[msg("A batch must be [page, position] pairs, each position once, at most 32")]
    BadBatch,
    #[msg("A collectible from a wallet must be valued at the pool's entry minimum or more")]
    BelowEntryMinimum,
    #[msg("Withdrawals are going through first, and pulls resume in a moment")]
    ExitsFirst,
    #[msg("Too soon. This pull waits for its proof until its timeout, then for its beacon round, and the fallback opens an hour after the timeout")]
    FallbackNotReady,
    #[msg("A release needs its version, commit and notes (280 bytes at most), and a buffer of the upgrade authority whose code hashes to the hash given")]
    BadRelease,
    #[msg("This pull's own slot hash is not in SlotHashes yet, or has left it, and the pull is drawn without a proof")]
    SeedNotReady,
    #[msg("This pull's time to be proven is over, so it is drawn without a proof")]
    ProofTooLate,
    #[msg("Too soon to strand. A collectible is set aside or returned only after STRAND_AFTER_SECS of the pool running (not paused or frozen), and a withdrawal only with no draw pending")]
    TooSoonToStrand,
    #[msg("Only the pool's guardian may do this")]
    NotGuardian,
    #[msg("This value is under the least the collectible's depositor accepts, so the collectible stays out for its depositor to take back")]
    BelowAsk,
    #[msg("This collectible is still the pool's and free to move. Only one its issuer froze, moved or burned can be evicted")]
    CollectibleNotBlocked,
    #[msg("This pull's number is not the wallet's next. It was already paid (a resend), or another pull of this wallet went first")]
    StaleNonce,
    #[msg("Nothing to pay back on this pull. It is not drawn yet, or its refund already went")]
    NothingToRefund,
    #[msg("Not a USDC account of the depositor's (or, where none exists yet, not its associated token account)")]
    NotUsdcAccount,
    #[msg("No keeper to refill. The admin has not named one, or its share of the fees is set to nothing")]
    KeeperNotSet,
    #[msg("The keeper already holds its floor of SOL or more and needs no refill")]
    KeeperNotLow,
    #[msg("Nothing to refill the keeper with. No fees are owed, or its allowance is spent")]
    NoFeesOwed,
    #[msg("Not an account of this program shorter than its kind now is, so there is nothing to grow")]
    NothingToGrow,
    #[msg("Relisted collectibles are going back into the draw first, and pulls resume in a moment")]
    ParkedFirst,
    #[msg("The rent fund holds nothing above the pages' rent it keeps")]
    NoRentSurplus,
    #[msg("A never-used slot is taken only once no freed slot is left. Use a page with a freed one")]
    FreedSlotFirst,
    #[msg("The settings changed since this was built (a pause, or another change). Build it again on the settings as they are")]
    StaleSettings,
    #[msg("Not the depositor's earnings account (Owed) for this payout")]
    WrongOwedAccount,
    #[msg("Nothing is owed")]
    NothingOwed,
    #[msg("The rent fund's surplus goes to the keeper first. Call take_rent_surplus, then refill_keeper")]
    RentSurplusFirst,
    #[msg("The pool is frozen by its guardian, and nothing moves until the freeze ends (at most 10 days)")]
    Frozen,
    #[msg("The guardian may freeze the pool again only once it has been open 3 days since the last freeze ended")]
    FreezeTooSoon,
    #[msg("The pool is not frozen, or not by the freeze this was built for")]
    NotFrozen,
    #[msg("The VRF key's proof does not verify. Whoever sets a key must prove it holds its secret")]
    VrfKeyNotProven,
    #[msg("The collectible's value is no longer the one this price was built on (a later price landed first, or the collectible was withdrawn and deposited again). Read it again")]
    StaleValue,
    #[msg("Prices in the draw are being updated first, and pulls resume in a few minutes")]
    RepricesFirst,
    #[msg("A reprice window is open, or the last one ended less than an hour ago")]
    RepriceWindowTooSoon,
    #[msg("No reprice window is open")]
    NoRepriceWindow,
    #[msg("The collectible's value is not under half the pool's entry minimum, so it stays in the draw")]
    NotUnderRestLine,
    #[msg("Neither the root nor any page given holds anything above its rent-exempt minimum, so there is nothing to reclaim")]
    NothingToReclaim,
    #[msg("The account given as Metaplex Core is not Metaplex Core's program")]
    NotCoreProgram,
    #[msg("The pool's totals and its draw tree disagree, so this was refused and nothing changed")]
    TotalsMismatch,
    #[msg("Not the beacon's signature of the round that draws this pull")]
    BadBeacon,
    #[msg("The cluster restarted too close to this pull for the beacon, so the fallback draws it")]
    BeaconUnsettled,
}
