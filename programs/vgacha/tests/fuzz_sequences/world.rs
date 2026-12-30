//! The chain the pool runs on (LiteSVM with mainnet's programs and feature
//! set, a clock, SlotHashes and rent the tests move), the fixtures, and
//! `World`, the pool with everyone who uses it, built by `setup`.

use super::*;

/// The mainnet bytes every test here runs on. A test that cannot run must not
/// pass, so without the fixtures it fails and says how to get them.
pub fn fixtures() -> PathBuf {
    std::env::var_os("FUZZ_FIXTURES").map(PathBuf::from)
        .expect("FUZZ_FIXTURES is not set: run scripts/vgacha/fuzz-prepare.sh, then FUZZ_FIXTURES=<its output>")
}

/// The environment variable `name` parsed, or `default` when it is unset or does not parse.
pub fn env_or<T: std::str::FromStr>(name: &str, default: T) -> T {
    std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}

pub const USD: u64 = 1_000_000;
/// Lamports the runtime charges for each signature.
pub const SIGNATURE_FEE: u64 = 5_000;

/// Keeper terms used in the runs: margin over a new page's rent (0.5 SOL),
/// share of the fees (10%) and allowance cap (100 USDC).
pub const KEEPER_MARGIN: u64 = 500_000_000;
pub const KEEPER_SHARE_BPS: u16 = 1_000;
pub const KEEPER_ALLOWANCE_MAX: u64 = 100 * USD;

/// An SPL Token account's size and the fields the tests read or alter.
pub const TOKEN_ACCOUNT_LEN: usize = 165;
pub const TOKEN_OWNER: Range<usize> = 32..64;
pub const TOKEN_AMOUNT: Range<usize> = 64..72;
pub const TOKEN_STATE: usize = 108;
pub const TOKEN_INITIALIZED: u8 = 1;
pub const TOKEN_FROZEN: u8 = 2;
/// Where an SPL mint keeps its decimals.
pub const MINT_DECIMALS: usize = 44;
/// A Core asset's key byte (AssetV1), its owner, and its update authority (a
/// kind byte, then the collection when the kind says so).
pub const CORE_ASSET_V1: u8 = 1;
pub const CORE_OWNER: Range<usize> = 1..33;
pub const CORE_UPDATE_KIND: usize = 33;
pub const CORE_UPDATE_COLLECTION: u8 = 2;
pub const CORE_COLLECTION: Range<usize> = 34..66;

/// The amount a token account's data holds.
pub fn token_amount(d: &[u8]) -> u64 { u64::from_le_bytes(d[TOKEN_AMOUNT].try_into().unwrap()) }

thread_local! {
    /// How many entries the chain's SlotHashes holds (512 on mainnet). The
    /// chain-change test alters it mid-run, as a runtime change could.
    pub static SLOT_HASHES_LEN: Cell<usize> = const { Cell::new(512) };
    /// Whether `setup` draws the run's economics and page size from its seed.
    /// The random runs do; the targeted tests keep the fixed defaults they are
    /// written for.
    pub static VARY_BY_SEED: Cell<bool> = const { Cell::new(false) };
    /// When `setup`'s chain begins (Unix seconds).
    pub static STARTS_AT: Cell<i64> = const { Cell::new(1_800_000_000) };
    /// Whether `setup` deploys the binary untouched, the beacon's real key in it.
    pub static REAL_BEACON: Cell<bool> = const { Cell::new(false) };
}
pub fn slot_hashes_len() -> u64 { SLOT_HASHES_LEN.with(Cell::get) as u64 }

/// SlotHashes as the chain holds it at `now`: the most recent slots before it
/// that produced a block (one in nine skipped), each with its own hash, as many
/// as `slot_hashes_len`.
pub fn slot_hashes_at(now: u64) -> SlotHashes {
    let entries: Vec<(u64, Hash)> = (0..now).rev().filter(|s| s % 9 != 4).take(slot_hashes_len() as usize)
        .map(|s| (s, Hash::new_from_array(solana_sha256_hasher::hashv(&[b"slot", &s.to_le_bytes()]).to_bytes())))
        .collect();
    SlotHashes::new(&entries)
}

/// The secret key the tests sign the beacon's rounds with, big-endian.
const BEACON_SECRET: [u8; 32] = [0x17; 32];

/// The program's binary with the tests' key in place of the beacon's.
pub fn with_beacon_key(mut elf: Vec<u8>) -> Vec<u8> {
    use ark_ec::AffineRepr;
    use ark_ff::{BigInteger, PrimeField};
    let g = ark_bn254::G2Affine::generator();
    let mut input: Vec<u8> = [g.x.c1, g.x.c0, g.y.c1, g.y.c0].iter().flat_map(|c| c.into_bigint().to_bytes_be()).collect();
    input.extend_from_slice(&BEACON_SECRET);
    let ours = solana_bn254::prelude::alt_bn128_g2_multiplication_be(&input.try_into().unwrap()).unwrap();
    let at: Vec<usize> = (0..=elf.len() - ours.len()).filter(|&i| elf[i..].starts_with(&vgacha::beacon::BEACON_KEY)).collect();
    assert_eq!(at.len(), 1, "the beacon's key is not in the binary once: {at:?}");
    elf[at[0]..at[0] + ours.len()].copy_from_slice(&ours);
    elf
}

/// `round`'s signature by the tests' key.
pub fn beacon_signature(round: u64) -> [u8; 64] {
    let input = [vgacha::beacon::hash_to_curve(round).unwrap().as_slice(), &BEACON_SECRET].concat();
    solana_bn254::prelude::alt_bn128_g1_multiplication_be(&input).unwrap().try_into().unwrap()
}

/// Salts that give each choice drawn from a run's seed a stream of its own.
const ECONOMICS_SALT: u64 = 0x9e37_79b9_7f4a_7c15;
const PAGE_SIZE_SALT: u64 = 0xc2b2_ae3d_27d4_eb4f;
const KEYS_SALT: u64 = 0x5bd1_e995_7f4a_7c15;
const VRF_KEY_SALT: u64 = 0xa5a5;
const RESTART_SALT: u64 = 0x3c6e_f372_fe94_f82b;

/// Slots per page: FUZZ_PAGE_SLOTS if set (4096 exercises the deepest draw
/// trees possible on mainnet). Otherwise a random run draws it from its seed
/// among small sizes (8 twice as often as the others), so a run spreads over
/// many pages and every page size's rounding is exercised; the targeted tests
/// use 8, and those about full pages use it always (`pages_of_8`).
pub fn page_slots_for(seed: u64) -> u32 {
    const SIZES: [u32; 6] = [8, 8, 16, 32, 64, 128];
    if PAGES_OF_8.with(Cell::get) { return 8; }
    if let Some(n) = std::env::var("FUZZ_PAGE_SLOTS").ok().and_then(|v| v.parse().ok()) { return n; }
    if !VARY_BY_SEED.with(Cell::get) { return 8; }
    SIZES[Rng::new(seed ^ PAGE_SIZE_SALT).below(SIZES.len())]
}

thread_local! { static PAGES_OF_8: Cell<bool> = const { Cell::new(false) }; }
/// This test fills pages, so it keeps them at 8 slots whatever FUZZ_PAGE_SLOTS says.
pub fn pages_of_8() { PAGES_OF_8.with(|c| c.set(true)); }

/// The launch's upper bound on a value, no cap in practice (the most whole
/// dollars under WEIGHT_SCALE, 10^18 base units).
pub const NO_CAP: u64 = 999_999_999_999 * USD;

/// The pool's economic settings for a run.
pub struct Economics {
    pub premium_bps: u16,
    pub protocol_fee_bps: u16,
    pub min_value: u64,
    pub max_value: u64,
    pub fulfill_timeout_secs: i64,
    pub min_entry_value: u64,
    /// The launch's own settings rather than drawn ones.
    pub launch: bool,
}

/// The pool's economic settings for a run. The targeted tests keep fixed
/// defaults (800 / 200 bps, $10 to $50,000, a minute, $50 to enter). Of the
/// random runs, one in four runs the launch's settings (800 / 200 bps, $1 and
/// no upper cap, the longest timeout, $100 to enter); the others draw each setting
/// across its whole allowed range, so every check (each charge, refund, fee,
/// earning and payout is computed from the config) runs at no premium, no fee,
/// the most of each, and in between.
pub fn economics(seed: u64) -> Economics {
    if !VARY_BY_SEED.with(Cell::get) {
        return Economics { premium_bps: 800, protocol_fee_bps: 200, min_value: 10 * USD, max_value: 50_000 * USD,
            fulfill_timeout_secs: 60, min_entry_value: 50 * USD, launch: false };
    }
    let mut r = Rng::new(seed ^ ECONOMICS_SALT);
    if r.below(4) == 0 {
        return Economics { premium_bps: 800, protocol_fee_bps: 200, min_value: USD, max_value: NO_CAP,
            fulfill_timeout_secs: 90, min_entry_value: 100 * USD, launch: true };
    }
    let premium_bps = [0, 1, 800, vgacha::MAX_PREMIUM_BPS, r.below(vgacha::MAX_PREMIUM_BPS as usize + 1) as u16][r.below(5)];
    let protocol_fee_bps = [0, 1, 200, vgacha::MAX_PROTOCOL_FEE_BPS, r.below(vgacha::MAX_PROTOCOL_FEE_BPS as usize + 1) as u16][r.below(5)];
    let min_value = [USD, 10 * USD, 25 * USD][r.below(3)];
    // Never under $50,000 (the fixed values some actions use), up to the launch's.
    let max_value = [50_000 * USD, 1_000_000 * USD, 100_000_000_000 * USD, NO_CAP][r.below(4)];
    let fulfill_timeout_secs = [60, 61, 75, vgacha::MAX_FULFILL_TIMEOUT_SECS][r.below(4)];
    let min_entry_value = min_value.max([10, 25, 50, 100][r.below(4)] * USD);
    Economics { premium_bps, protocol_fee_bps, min_value, max_value, fulfill_timeout_secs, min_entry_value, launch: false }
}

/// Xorshift64: the same sequence on every platform, so a seed replays a run exactly.
pub struct Rng(u64);
impl Rng {
    /// A generator from `seed` (made odd, since xorshift never leaves zero).
    pub fn new(seed: u64) -> Rng { Rng(seed | 1) }
    pub fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    pub fn below(&mut self, n: usize) -> usize {
        (self.next() % n.max(1) as u64) as usize
    }
    pub fn chance(&mut self, pct: usize) -> bool {
        self.below(100) < pct
    }
    /// A keypair from the next 32 random bytes.
    pub fn keypair(&mut self) -> Keypair {
        Keypair::new_from_array(std::array::from_fn(|_| self.next() as u8))
    }
}

pub struct Collectible {
    pub asset: Pubkey,
    pub collection: Pubkey,
    pub frozen: bool,
    /// KIND_CORE or KIND_PNFT (a Collector Crypt pNFT, moved by Token Metadata).
    pub kind: u8,
    /// The issuer moved or burned it while in custody (issuer_act).
    pub taken: bool,
    /// Its account data before the issuer froze it in custody (issuer_act), used to thaw it.
    pub saved: Option<Vec<u8>>,
}

/// One draw: who paid what for which collectible, and whose it was.
pub struct DrawLog { pub player: Pubkey, pub depositor: Pubkey, pub charged: u64, pub value: u64 }
#[derive(Default)]
pub struct YieldLog {
    /// Prices move while collectibles are in the pool (else set once, on entry).
    pub moving: bool,
    pub draws: Vec<DrawLog>,
    /// Settlements: (depositor, value, earnings).
    pub settled: Vec<(Pubkey, u64, u64)>,
    /// Earnings claimed by collectibles still in the draw: (depositor, value, amount).
    pub claimed: Vec<(Pubkey, u64, u64)>,
}

pub struct World {
    pub svm: LiteSVM,
    pub rng: Rng,
    /// Source of keys generated during the run (separate from `rng`, so the action sequence is unaffected).
    pub keys: Rng,
    pub program: Pubkey,
    pub admin: Keypair,
    pub vrf_sk: [u8; 32],
    pub usdc: Pubkey,
    pub treasury: Pubkey,
    /// Treasuries rotated out, still counted in USDC conservation.
    pub old_treasuries: Vec<Pubkey>,
    pub pricer: Keypair,
    /// Depositors and players alike.
    pub actors: Vec<Keypair>,
    pub attacker: Keypair,
    pub usdc_of: BTreeMap<Pubkey, Pubkey>,
    pub collectibles: Vec<Collectible>,
    pub root: Pubkey,
    pub open_requests: BTreeSet<u64>,
    /// Each request's address ([pull, player, nonce]), by request id.
    pub request_keys: BTreeMap<u64, Pubkey>,
    /// How many transactions went through and how many were refused, by label.
    pub sent: BTreeMap<&'static str, (u32, u32)>,
    /// Everything else the run counts (cases met, refusals the model foresaw), by name.
    pub notes: BTreeMap<&'static str, u32>,
    /// The most compute units a transaction of each label used.
    pub cu: BTreeMap<&'static str, u64>,
    /// Why the last refused transaction was refused (for failure messages).
    pub last_err: String,
    /// The logs of the last transaction `send` landed.
    pub last_logs: Vec<String>,
    pub total_usdc: u64,
    /// Each pNFT's rule set (Token Auth Rules), as named in its metadata. Collector
    /// Crypt mints pNFTs with one and without, so each is passed its own.
    pub rule_sets: BTreeMap<Pubkey, Option<Pubkey>>,
    /// Chain speed in slots per 10 seconds (20 means 2 slots a second; mainnet
    /// keeps about 4.7). A run may set it far from that.
    pub slots_per_10s: u64,
    /// Rent at the start of the run. With `rent_drifts`, the chain's rent
    /// varies between a tenth of it and double it during the run.
    pub rent0: u64,
    pub rent_drifts: bool,
    /// The lowest rent (lamports a byte) the run has had. No account of the
    /// draw (root, pages) ever holds less than its minimum at that rent, since
    /// each was funded at a rent at least that and `reclaim_rent` leaves each at
    /// its minimum at the rent of its day.
    pub rent_low: u64,
    /// The bot's fee payer named by the admin (set_keeper), refilled from the
    /// fees while below its floor. Its USDC account is in `usdc_of`.
    pub keeper: Keypair,
    pub keeper_decoy: Pubkey,
    /// While the guardian's freeze holds, ordinary actions run as probes. Each
    /// transaction must either be refused with Frozen (ending the action) or
    /// not reach the program at all.
    pub probe: bool,
    /// Names of the program instructions refused with Frozen so far.
    pub frozen_refused: BTreeSet<String>,
    /// Yield mode (Some): collectibles are valued once, on entry, and every
    /// draw and settlement is recorded (depositors_and_players_get_what_the_pool_says).
    pub yields: Option<YieldLog>,
}

pub fn pda(program: &Pubkey, seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, program).0
}

pub fn read_fixture(path: &Path) -> (Pubkey, Account) {
    let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let a = &v["account"];
    let data = base64::engine::general_purpose::STANDARD.decode(a["data"][0].as_str().unwrap()).unwrap();
    (
        v["pubkey"].as_str().unwrap().parse().unwrap(),
        Account {
            lamports: a["lamports"].as_u64().unwrap(),
            data,
            owner: a["owner"].as_str().unwrap().parse().unwrap(),
            executable: false,
            rent_epoch: 0,
        },
    )
}

/// An initialized SPL token account of `mint` owned by `owner`, holding `amount`.
pub fn token_account(svm: &LiteSVM, mint: &Pubkey, owner: &Pubkey, amount: u64) -> Account {
    let mut d = vec![0u8; TOKEN_ACCOUNT_LEN];
    d[..32].copy_from_slice(mint.as_ref());
    d[TOKEN_OWNER].copy_from_slice(owner.as_ref());
    d[TOKEN_AMOUNT].copy_from_slice(&amount.to_le_bytes());
    d[TOKEN_STATE] = TOKEN_INITIALIZED;
    Account { lamports: svm.minimum_balance_for_rent_exemption(TOKEN_ACCOUNT_LEN), data: d, owner: TOKEN, executable: false, rent_epoch: 0 }
}

/// A zero-filled account of `space` bytes owned by `owner`, rent-exempt at the rent now.
pub fn blank_account(svm: &LiteSVM, owner: Pubkey, space: usize) -> Account {
    Account { lamports: svm.minimum_balance_for_rent_exemption(space), data: vec![0; space], owner, executable: false, rent_epoch: 0 }
}

impl World {
    pub fn cfg_key(&self) -> Pubkey { pda(&self.program, &[b"config"]) }
    pub fn authority(&self) -> Pubkey { pda(&self.program, &[b"authority"]) }
    pub fn vault(&self) -> Pubkey { pda(&self.program, &[b"vault"]) }
    pub fn rent_fund(&self) -> Pubkey { pda(&self.program, &[b"rent_fund"]) }
    pub fn position_key(&self, asset: &Pubkey) -> Pubkey { pda(&self.program, &[b"position", asset.as_ref()]) }
    pub fn pull_address(&self, player: &Pubkey, nonce: u64) -> Pubkey { pda(&self.program, &[b"pull", player.as_ref(), &nonce.to_le_bytes()]) }
    pub fn player_state_key(&self, player: &Pubkey) -> Pubkey { pda(&self.program, &[b"player", player.as_ref()]) }
    pub fn allowed_key(&self, col: &Pubkey) -> Pubkey { pda(&self.program, &[b"allowed", col.as_ref()]) }
    pub fn release_key(&self, index: u32) -> Pubkey { pda(&self.program, &[b"release", &index.to_le_bytes()]) }
    /// The wallet's Owed account, which holds payouts that could not be delivered to it.
    pub fn owed_key(&self, d: &Pubkey) -> Pubkey { pda(&self.program, &[b"owed", d.as_ref()]) }
    /// The program's ProgramData account (the upgradeable loader's).
    pub fn program_data(&self) -> Pubkey { pda(&bpf_loader_upgradeable::ID, &[self.program.as_ref()]) }
    /// A wallet's next pull nonce, from its on-chain counter (0 before its first pull).
    pub fn next_nonce(&self, player: &Pubkey) -> u64 { self.anchor::<PlayerState>(&self.player_state_key(player)).map(|r| r.next_nonce).unwrap_or(0) }
    pub fn pull_key(&self, id: u64) -> Pubkey { self.request_keys.get(&id).copied().unwrap_or_default() }

    pub fn data(&self, key: &Pubkey) -> Option<Vec<u8>> {
        self.svm.get_account(key).filter(|a| a.lamports > 0).map(|a| a.data)
    }
    pub fn anchor<T: AccountDeserialize>(&self, key: &Pubkey) -> Option<T> {
        self.data(key).map(|d| T::try_deserialize(&mut &d[..]).unwrap())
    }
    pub fn lamports(&self, key: &Pubkey) -> u64 { self.svm.get_balance(key).unwrap_or(0) }
    pub fn config(&self) -> Config { self.anchor(&self.cfg_key()).unwrap() }
    pub fn position(&self, asset: &Pubkey) -> Option<Position> { self.anchor(&self.position_key(asset)) }
    pub fn request(&self, id: u64) -> Option<PullRequest> { self.anchor(&self.pull_key(id)) }
    pub fn balance(&self, token: &Pubkey) -> u64 { self.data(token).map(|d| token_amount(&d)).unwrap_or(0) }
    pub fn root(&self) -> Box<Root> {
        Box::new(bytemuck::pod_read_unaligned::<Root>(&self.data(&self.root).unwrap()[8..Root::SPACE]))
    }
    pub fn page(&self, key: &Pubkey) -> Box<Page> {
        Box::new(bytemuck::pod_read_unaligned::<Page>(&self.data(key).unwrap()[8..Page::SPACE]))
    }
    pub fn pages(&self) -> Vec<Pubkey> {
        let r = self.root();
        (0..r.page_count as usize).map(|i| Pubkey::new_from_array(r.pages[i])).collect()
    }
    /// The page a position in the draw holds its slot on (none out of the draw).
    pub fn draw_page(&self, pos: &Position) -> Option<Pubkey> { in_draw(pos).then(|| self.pages()[pos.page as usize]) }
    /// Whether `asset` still holds its slot (a drawn collectible stays LIVE until settled, its slot cleared at the draw).
    pub fn in_slot(&self, asset: &Pubkey, pos: &Position) -> bool {
        self.draw_page(pos).is_some_and(|p| self.page(&p).occupant[pos.slot as usize] == asset.to_bytes())
    }
    /// A Core asset's owner (default once burned, since Core leaves a single Uninitialized byte).
    pub fn core_owner(&self, asset: &Pubkey) -> Pubkey {
        match self.data(asset) {
            Some(d) if d.len() >= CORE_OWNER.end && d[0] == CORE_ASSET_V1 => Pubkey::new_from_array(d[CORE_OWNER].try_into().unwrap()),
            _ => Pubkey::default(),
        }
    }
    pub fn collectible(&self, asset: &Pubkey) -> &Collectible { self.collectibles.iter().find(|c| c.asset == *asset).unwrap() }
    /// A collectible's holder: the Core asset's owner, or the wallet whose token account holds the pNFT.
    pub fn holder(&self, asset: &Pubkey) -> Pubkey {
        if self.collectible(asset).kind == vgacha::KIND_CORE { return self.core_owner(asset); }
        let holds = |owner: &Pubkey| self.data(&vgacha::tm::ata(owner, asset))
            .is_some_and(|d| d.len() >= TOKEN_AMOUNT.end && d[TOKEN_OWNER] == owner.to_bytes() && token_amount(&d) == 1);
        let authority = self.authority();
        if holds(&authority) { return authority; }
        self.actors.iter().chain([&self.attacker]).map(|k| k.pubkey()).find(|k| holds(k)).unwrap_or_default()
    }
    /// Token Metadata accounts for moving a pNFT from `from` to `to` (the program's TmAccounts order).
    pub fn tm_tail(&self, mint: &Pubkey, from: &Pubkey, to: &Pubkey) -> Vec<AccountMeta> {
        use vgacha::tm;
        let (src, dst) = (tm::ata(from, mint), tm::ata(to, mint));
        vec![
            AccountMeta::new_readonly(tm::TOKEN_METADATA_ID, false), AccountMeta::new(src, false), AccountMeta::new(dst, false),
            AccountMeta::new(tm::metadata_pda(mint), false), AccountMeta::new_readonly(tm::edition_pda(mint), false),
            AccountMeta::new(tm::token_record_pda(mint, &src), false), AccountMeta::new(tm::token_record_pda(mint, &dst), false),
            AccountMeta::new_readonly(tm::SYSVAR_INSTRUCTIONS_ID, false), AccountMeta::new_readonly(tm::ATA_PROGRAM_ID, false),
            AccountMeta::new_readonly(tm::AUTH_RULES_ID, false), AccountMeta::new_readonly(self.rule_sets.get(mint).copied().flatten().unwrap_or(tm::TOKEN_METADATA_ID), false),
        ]
    }
    /// The collection account to pass for a collectible (none for a pNFT). For
    /// Core, the collection its data names now (the issuer may have moved it
    /// since the deposit).
    pub fn collection_arg(&self, asset: &Pubkey) -> Option<Pubkey> {
        let c = self.collectible(asset);
        if c.kind != vgacha::KIND_CORE { return None; }
        let now = self.svm.get_account(asset)
            .filter(|a| a.data.len() >= CORE_COLLECTION.end && a.data[0] == CORE_ASSET_V1 && a.data[CORE_UPDATE_KIND] == CORE_UPDATE_COLLECTION)
            .map(|a| Pubkey::try_from(&a.data[CORE_COLLECTION]).unwrap());
        Some(now.unwrap_or(c.collection))
    }
    /// Trailing accounts that move this collectible out of custody to `to` (none for Core).
    pub fn out_tail(&self, asset: &Pubkey, to: &Pubkey) -> Vec<AccountMeta> {
        if self.collectible(asset).kind == vgacha::KIND_PNFT { self.tm_tail(asset, &self.authority(), to) } else { vec![] }
    }
    pub fn wallet(&self, key: &Pubkey) -> Option<&Keypair> {
        self.actors.iter().chain([&self.attacker, &self.admin, &self.pricer]).find(|k| k.pubkey() == *key)
    }
    pub fn now(&self) -> i64 { self.svm.get_sysvar::<Clock>().unix_timestamp }
    pub fn frozen(&self) -> bool { self.now() < self.config().frozen_until }
    /// What the wallet's Owed account holds (0 without one).
    pub fn owed_amount(&self, d: &Pubkey) -> u64 {
        let owed = self.svm.get_account(&self.owed_key(d)).filter(|a| a.owner == self.program);
        // Made at its type's size, no more (the payer funds exactly that rent).
        if let Some(a) = &owed { assert_eq!(a.data.len(), 8 + Owed::INIT_SPACE, "{d}'s Owed account is {} bytes", a.data.len()); }
        owed.map(|a| Owed::try_deserialize(&mut &a.data[..]).unwrap().amount).unwrap_or(0)
    }
    /// The wallet's USDC account exists but cannot receive a transfer (frozen,
    /// or reassigned to another owner, both allowed by SPL Token).
    pub fn spoiled(&self, d: &Pubkey) -> bool {
        self.svm.get_account(&self.usdc_of[d]).filter(|a| a.lamports > 0)
            .is_some_and(|a| a.data.len() > TOKEN_STATE && (a.data[TOKEN_OWNER] != d.to_bytes() || a.data[TOKEN_STATE] != TOKEN_INITIALIZED))
    }
    /// Whether the wallet's payout would be owed rather than paid, its USDC account spoiled or closed.
    pub fn cannot_receive(&self, d: &Pubkey) -> bool { self.spoiled(d) || self.lamports(&self.usdc_of[d]) == 0 }
    /// Where a payout sent to `d` by someone else goes. The Owed account is
    /// required when the USDC account cannot receive, and must go unused
    /// otherwise (it is sometimes passed anyway).
    pub fn pay_to(&mut self, d: &Pubkey) -> PayTo {
        let owed = (self.cannot_receive(d) || self.rng.chance(20)).then(|| self.owed_key(d));
        PayTo { usdc: self.usdc_of[d], owed }
    }
    /// Cost of creating `d`'s Owed account for the payer (zero once it exists).
    pub fn owed_cost(&self, d: &Pubkey) -> u64 {
        let k = self.owed_key(d);
        if self.svm.get_account(&k).is_some_and(|a| a.owner == self.program) { return 0; }
        self.svm.minimum_balance_for_rent_exemption(8 + Owed::INIT_SPACE).saturating_sub(self.lamports(&k))
    }
    /// The pool's current parameters, as a base for set_params.
    pub fn params(&self) -> Params {
        let c = self.config();
        Params { treasury: c.treasury, price_authority: c.price_authority, premium_bps: c.premium_bps, protocol_fee_bps: c.protocol_fee_bps,
            min_value: c.min_value, max_value: c.max_value, fulfill_timeout_secs: c.fulfill_timeout_secs, paused: c.paused,
            min_free_collectibles: c.min_free_collectibles, min_entry_value: c.min_entry_value }
    }

    /// Counts one more of `what`.
    pub fn note(&mut self, what: &'static str) { *self.notes.entry(what).or_default() += 1; }
    pub fn noted(&self, what: &str) -> u32 { self.notes.get(what).copied().unwrap_or(0) }
    /// How many transactions labelled `label` went through.
    pub fn went_through(&self, label: &str) -> u32 { self.sent.get(label).map_or(0, |t| t.0) }

    /// The chain's rent changes, to anywhere from a tenth of the starting rent to double it. The
    /// tenth is where SIMD-0437's last step takes mainnet (6,960 to 696 lamports a byte).
    pub fn rent_change(&mut self) {
        if !self.rent_drifts { return; }
        let mut r = self.svm.get_sysvar::<Rent>();
        r.lamports_per_byte = self.rent0 / 10 + self.rng.next() % (self.rent0 * 19 / 10 + 1);
        self.rent_low = self.rent_low.min(r.lamports_per_byte);
        self.svm.set_sysvar(&r);
        self.note("rent changed");
    }
    /// Sets the chain's rent to `per_byte` lamports a byte.
    pub fn set_rent(&mut self, per_byte: u64) {
        let mut r = self.svm.get_sysvar::<Rent>();
        r.lamports_per_byte = per_byte;
        self.svm.set_sysvar(&r);
        self.rent_low = self.rent_low.min(per_byte);
    }

    pub fn warp(&mut self, secs: i64) {
        let mut c = self.svm.get_sysvar::<Clock>();
        c.unix_timestamp += secs;
        c.slot += ((secs.max(1) as u64) * self.slots_per_10s / 10).max(1);
        self.svm.set_sysvar(&c);
        self.svm.set_sysvar(&slot_hashes_at(c.slot));
    }

    /// The cluster restarts at this slot.
    pub fn restart_cluster(&mut self) {
        let last_restart_slot = self.svm.get_sysvar::<Clock>().slot;
        self.svm.set_sysvar(&LastRestartSlot { last_restart_slot });
        self.note("cluster restarted");
    }
    /// The slots after a restart in which no pull may be paid go by.
    pub fn settle_restart(&mut self) {
        let left = self.svm.get_sysvar::<LastRestartSlot>().last_restart_slot + vgacha::RESTART_SETTLE_SLOTS - self.svm.get_sysvar::<Clock>().slot;
        self.warp((left * 10 / self.slots_per_10s + 1) as i64);
        assert!(!self.restarted_recently());
    }

    pub fn random_position(&mut self, keep: impl Fn(&Position) -> bool) -> Option<(Pubkey, Position)> {
        let all: Vec<(Pubkey, Position)> = self.positions().into_iter().filter(|(_, p)| keep(p)).collect();
        if all.is_empty() { return None; }
        let i = self.rng.below(all.len());
        all.into_iter().nth(i)
    }
    /// Every collectible's position, in the run's order.
    pub fn positions(&self) -> Vec<(Pubkey, Position)> {
        self.collectibles.iter().filter_map(|c| self.position(&c.asset).map(|p| (c.asset, p))).collect()
    }

    /// The fixtures' Core collectibles (role "stress") that `setup` left out, as
    /// (address, account, collection): more real collectibles, for a test that needs many.
    pub fn spare_core(&self, fix: &Path) -> Vec<(Pubkey, Account, Pubkey)> {
        let manifest: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(fix.join("manifest.json")).unwrap()).unwrap();
        manifest["assets"].as_array().unwrap().iter()
            .filter(|a| a["role"].as_str() == Some("stress"))
            .filter(|a| fix.join("accounts").join(format!("{}.json", a["id"].as_str().unwrap())).exists())
            .map(|a| {
                let (k, acct) = read_fixture(&fix.join("accounts").join(format!("{}.json", a["id"].as_str().unwrap())));
                (k, acct, a["collection"].as_str().unwrap().parse().unwrap())
            })
            .filter(|(k, _, _)| !self.collectibles.iter().any(|c| c.asset == *k))
            .collect()
    }
    /// Puts a spare Core collectible in `owner`'s wallet, and in the run.
    pub fn take_spare(&mut self, spare: (Pubkey, Account, Pubkey), owner: &Pubkey) -> Pubkey {
        let (k, mut acct, collection) = spare;
        acct.data[CORE_OWNER].copy_from_slice(owner.as_ref());
        self.svm.set_account(k, acct).unwrap();
        self.collectibles.push(Collectible { asset: k, collection, frozen: false, kind: vgacha::KIND_CORE, taken: false, saved: None });
        k
    }
    /// A new wallet with SOL and no USDC account yet (its associated one is where
    /// its USDC goes, once made), counted among the actors.
    pub fn new_wallet(&mut self) -> Keypair {
        let k = self.keys.keypair();
        self.svm.airdrop(&k.pubkey(), 100_000_000_000).unwrap();
        self.usdc_of.insert(k.pubkey(), vgacha::tm::ata(&k.pubkey(), &self.usdc));
        self.actors.push(k.insecure_clone());
        k
    }
    /// Core collectibles in the actors' wallets, not in the pool.
    pub fn core_in_wallets(&self) -> Vec<Pubkey> {
        self.collectibles.iter()
            .filter(|c| c.kind == vgacha::KIND_CORE && !c.frozen && !c.taken && self.position(&c.asset).is_none() && self.wallet(&self.holder(&c.asset)).is_some())
            .map(|c| c.asset).collect()
    }
}

/// Mainnet's active features (saved by scripts/vgacha/fuzz-prepare.sh), so the fuzzer runs the
/// program under the same rules as mainnet.
fn mainnet_features(fix: &Path) -> agave_feature_set::FeatureSet {
    // FUZZ_ALL_FEATURES=1: every feature gate this runtime knows, active or not
    // yet on mainnet (stricter account checks, repriced calls, new loaders),
    // so a change already scheduled for mainnet is met here first.
    if std::env::var("FUZZ_ALL_FEATURES").is_ok_and(|v| v == "1") { return agave_feature_set::FeatureSet::all_enabled(); }
    let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(fix.join("features-mainnet.json"))
        .expect("features-mainnet.json: run scripts/vgacha/fuzz-prepare.sh once")).unwrap();
    let mut fs = agave_feature_set::FeatureSet::default();
    for f in v["features"].as_array().unwrap() {
        if f["status"] == "active" {
            fs.activate(&f["id"].as_str().unwrap().parse().unwrap(), 0);
        }
    }
    fs
}

/// A pool initialized on a fresh chain, its collections admitted and its keeper named,
/// with every key, collectible owner and choice derived from `seed`.
pub fn setup(fix: &Path, seed: u64) -> World {
    let mut svm = LiteSVM::default()
        .with_feature_set(mainnet_features(fix))
        .with_builtins()
        .with_lamports(1_000_000_000_000_000_000)
        .with_sysvars()
        .with_default_programs()
        .with_sigverify(true)
        .with_blockhash_check(true);
    let mut clock = svm.get_sysvar::<Clock>();
    clock.unix_timestamp = STARTS_AT.with(Cell::get);
    clock.slot = 1_000;
    svm.set_sysvar(&clock);
    svm.set_sysvar(&slot_hashes_at(1_000));

    let program = vgacha::ID;
    // Every key derives from the seed, so a run is fully reproducible.
    let mut keys = Rng::new(seed ^ KEYS_SALT);
    let admin = keys.keypair();
    // Deploy the SBF build itself (SBPF v3, from cargo build-sbf) through the
    // upgradeable loader, with `admin` as upgrade authority. LiteSVM 0.18 runs
    // Agave 4.3, the runtime mainnet executes it on. FUZZ_PROGRAM points at a
    // copy of the build, so a long campaign is unaffected by a rebuild.
    let elf = std::fs::read(std::env::var_os("FUZZ_PROGRAM").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target/deploy/vgacha.so")))
        .expect("cargo build-sbf first (scripts/vgacha/fuzz-prepare.sh does)");
    let elf = if REAL_BEACON.with(Cell::get) { elf } else { with_beacon_key(elf) };
    let program_data = pda(&bpf_loader_upgradeable::ID, &[program.as_ref()]);
    let mut pd = bincode::serialize(&UpgradeableLoaderState::ProgramData { slot: 0, upgrade_authority_address: Some(admin.pubkey()) }).unwrap();
    pd.resize(UpgradeableLoaderState::size_of_programdata_metadata(), 0);
    pd.extend_from_slice(&elf);
    let pd_acc = Account { lamports: svm.minimum_balance_for_rent_exemption(pd.len()), data: pd, owner: bpf_loader_upgradeable::ID, executable: false, rent_epoch: 0 };
    svm.set_account(program_data, pd_acc).unwrap();
    let prog = bincode::serialize(&UpgradeableLoaderState::Program { programdata_address: program_data }).unwrap();
    let prog_lamports = svm.minimum_balance_for_rent_exemption(prog.len());
    svm.set_account(program, Account { lamports: prog_lamports, data: prog, owner: bpf_loader_upgradeable::ID, executable: true, rent_epoch: 0 }).unwrap();
    svm.add_program(MPL_CORE, &std::fs::read(fix.join("mpl_core.so")).unwrap()).unwrap();
    // SPL Token as deployed on mainnet (p-token, SIMD-0266), dumped by
    // fuzz-prepare.sh, replacing LiteSVM's bundled build.
    if let Ok(token) = std::fs::read(fix.join("spl_token.so")) {
        svm.add_program(TOKEN, &token).unwrap();
    }
    // Mainnet Token Metadata and Token Auth Rules, for Collector Crypt's pNFTs (dumped by fuzz-prepare.sh).
    let with_pnfts = fix.join("token_metadata.so").exists() && fix.join("token_auth_rules.so").exists();
    if with_pnfts {
        svm.add_program(vgacha::tm::TOKEN_METADATA_ID, &std::fs::read(fix.join("token_metadata.so")).unwrap()).unwrap();
        svm.add_program(vgacha::tm::AUTH_RULES_ID, &std::fs::read(fix.join("token_auth_rules.so")).unwrap()).unwrap();
    }

    let manifest: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(fix.join("manifest.json")).unwrap()).unwrap();
    let (usdc, usdc_acc) = read_fixture(&fix.join("accounts").join(format!("{}.json", manifest["usdc"].as_str().unwrap())));
    svm.set_account(usdc, usdc_acc).unwrap();
    for col in manifest["collections"].as_object().unwrap().values() {
        let (k, a) = read_fixture(&fix.join("collections").join(format!("{}.json", col.as_str().unwrap())));
        svm.set_account(k, a).unwrap();
    }

    let mut actors: Vec<Keypair> = (0..8).map(|_| keys.keypair()).collect();
    // The pNFT owners: the fixture wallets their token accounts and token records were created for.
    let pnfts: Vec<serde_json::Value> = if with_pnfts { manifest["pnfts"].as_array().cloned().unwrap_or_default() } else { vec![] };
    let pnft_owner = |p: &serde_json::Value| {
        let f = fix.join("keys").join(format!("{}.json", p["owner"].as_str().unwrap()));
        Keypair::try_from(&serde_json::from_str::<Vec<u8>>(&std::fs::read_to_string(f).unwrap()).unwrap()[..]).unwrap()
    };
    for p in &pnfts {
        let k = pnft_owner(p);
        if !actors.iter().any(|a| a.pubkey() == k.pubkey()) { actors.push(k); }
    }
    let mut rule_set = None;
    let mut rule_sets = BTreeMap::new();
    let attacker = keys.keypair();
    let pricer = keys.keypair();
    let treasury_owner = keys.keypair();
    for k in actors.iter().chain([&attacker, &admin, &pricer, &treasury_owner]) {
        svm.airdrop(&k.pubkey(), 1_000_000_000_000).unwrap();
    }
    let mut usdc_of = BTreeMap::new();
    let mut total_usdc = 0;
    for k in actors.iter().chain([&attacker]) {
        let t = keys.keypair().pubkey();
        let amount = 5_000_000 * USD;
        svm.set_account(t, token_account(&svm, &usdc, &k.pubkey(), amount)).unwrap();
        usdc_of.insert(k.pubkey(), t);
        total_usdc += amount;
    }
    let treasury = keys.keypair().pubkey();
    svm.set_account(treasury, token_account(&svm, &usdc, &treasury_owner.pubkey(), 0)).unwrap();

    // Real collectibles: twelve live ones per issuer (Collector Crypt, Rip Cars,
    // Beezie, each with its collection's own plugins) assigned to the actors,
    // plus the issuer-frozen ones.
    let mut collectibles = Vec::new();
    let mut n = 0;
    let mut per_issuer: BTreeMap<String, usize> = BTreeMap::new();
    for a in manifest["assets"].as_array().unwrap() {
        let role = a["role"].as_str().unwrap();
        if role != "stress" && role != "frozen" { continue; }
        if role == "stress" {
            let taken = per_issuer.entry(a["issuer"].as_str().unwrap().to_string()).or_default();
            if *taken >= 12 { continue; }
            *taken += 1;
        }
        let (k, mut acct) = read_fixture(&fix.join("accounts").join(format!("{}.json", a["id"].as_str().unwrap())));
        let owner = actors[n % actors.len()].pubkey();
        acct.data[CORE_OWNER].copy_from_slice(owner.as_ref());
        svm.set_account(k, acct).unwrap();
        collectibles.push(Collectible { asset: k, collection: a["collection"].as_str().unwrap().parse().unwrap(), frozen: role == "frozen", kind: vgacha::KIND_CORE, taken: false, saved: None });
        n += 1;
    }
    // Real Collector Crypt pNFTs: mint, metadata, master edition, and the token
    // account and token record of their fixture owner, as written by fixtures.mjs.
    for p in &pnfts {
        let mint: Pubkey = p["id"].as_str().unwrap().parse().unwrap();
        let owner = pnft_owner(p).pubkey();
        let token = vgacha::tm::ata(&owner, &mint);
        let keys = [mint, vgacha::tm::metadata_pda(&mint), vgacha::tm::edition_pda(&mint), token, vgacha::tm::token_record_pda(&mint, &token)];
        if !keys.iter().all(|k| fix.join("accounts").join(format!("{k}.json")).exists()) { continue; }
        for k in keys {
            let (key, acct) = read_fixture(&fix.join("accounts").join(format!("{k}.json")));
            svm.set_account(key, acct).unwrap();
        }
        let own: Option<Pubkey> = p["ruleSet"].as_str().map(|rs| rs.parse().unwrap());
        if let Some(rs) = own {
            if rule_set != Some(rs) {
                let (key, mut acct) = read_fixture(&fix.join("collections").join(format!("{rs}.json")));
                acct.executable = false;
                svm.set_account(key, acct).unwrap();
            }
            rule_set = Some(rs);
        }
        rule_sets.insert(mint, own);
        collectibles.push(Collectible { asset: mint, collection: p["collection"].as_str().unwrap().parse().unwrap(), frozen: false, kind: vgacha::KIND_PNFT, taken: false, saved: None });
    }

    let root_kp = keys.keypair();
    let page0 = keys.keypair();
    svm.set_account(root_kp.pubkey(), blank_account(&svm, program, Root::SPACE)).unwrap();
    svm.set_account(page0.pubkey(), blank_account(&svm, program, Page::SPACE)).unwrap();
    let vrf_sk: [u8; 32] = { let mut r = Rng(seed ^ VRF_KEY_SALT); std::array::from_fn(|_| r.next() as u8) };
    let vrf_pk = ed25519_dalek::SigningKey::from_bytes(&vrf_sk).verifying_key().to_bytes();
    // The keeper, with 2 SOL and an empty USDC account (created last, so earlier keys stay the same for a given seed).
    let keeper = keys.keypair();
    svm.airdrop(&keeper.pubkey(), 2_000_000_000).unwrap();
    // Its associated USDC account, the only valid refill destination.
    let keeper_usdc = anchor_spl::associated_token::get_associated_token_address(&keeper.pubkey(), &usdc);
    svm.set_account(keeper_usdc, token_account(&svm, &usdc, &keeper.pubkey(), 0)).unwrap();
    usdc_of.insert(keeper.pubkey(), keeper_usdc);
    // A decoy, another USDC account owned by the keeper, which anyone could create.
    let decoy = Pubkey::new_unique();
    svm.set_account(decoy, token_account(&svm, &usdc, &keeper.pubkey(), 0)).unwrap();

    let mut w = World { svm, rng: Rng(seed), keys, program, admin, vrf_sk, usdc, treasury, old_treasuries: Vec::new(), pricer, actors, attacker, usdc_of, collectibles,
        root: root_kp.pubkey(), open_requests: BTreeSet::new(), request_keys: BTreeMap::new(), sent: BTreeMap::new(), notes: BTreeMap::new(), cu: BTreeMap::new(),
        last_err: String::new(), last_logs: Vec::new(), total_usdc, rule_sets,
        slots_per_10s: 20, rent0: 0, rent_drifts: false, rent_low: 0, keeper, keeper_decoy: decoy, probe: false, frozen_refused: BTreeSet::new(), yields: None };
    w.rent0 = w.svm.get_sysvar::<Rent>().lamports_per_byte;
    w.rent_low = w.rent0;
    // One random run in four begins just after a cluster restart, with no pull paid for a day or more.
    if VARY_BY_SEED.with(Cell::get) && Rng::new(seed ^ RESTART_SALT).below(4) == 0 {
        w.restart_cluster();
    }
    let e = economics(seed);
    if e.launch { w.note("run: the launch's settings"); }
    let params = Params { treasury, price_authority: w.pricer.pubkey(), premium_bps: e.premium_bps, protocol_fee_bps: e.protocol_fee_bps,
        min_value: e.min_value, max_value: e.max_value, fulfill_timeout_secs: e.fulfill_timeout_secs, paused: false, min_free_collectibles: 1,
        min_entry_value: e.min_entry_value };
    let page_slots = page_slots_for(seed);
    assert!(page_slots as usize <= PAGE_CAP);
    let init = |w: &World, usdc_mint: Pubkey, vrf_key_proof: [u8; 80]| w.initialize_ix(page0.pubkey(), usdc_mint,
        args::Initialize { params: params.clone(), vrf_public_key: vrf_pk, page_slots, vrf_key_proof });
    let admin = w.admin.insecure_clone();
    // A mint with decimals other than USDC's 6 (all pool amounts are 6-decimal
    // base units) must be refused by an on-chain check.
    let mut odd = w.svm.get_account(&w.usdc).unwrap();
    odd.data[MINT_DECIMALS] = 9;
    let odd_mint = Pubkey::new_unique();
    w.svm.set_account(odd_mint, odd).unwrap();
    let i = init(&w, odd_mint, key_proof(&w.vrf_sk, &program));
    w.fails_with("attack: initialize with a mint of 9 decimals", vec![i], &[&admin], E::ParamOutOfRange);
    // A VRF key whose secret is not proven: no proof, or another key's.
    for proof in [[0u8; 80], key_proof(&[7u8; 32], &program)] {
        let i = init(&w, w.usdc, proof);
        w.fails_with("attack: initialize with a VRF key not proven", vec![i], &[&admin], E::VrfKeyNotProven);
    }
    let i = init(&w, w.usdc, key_proof(&w.vrf_sk, &program));
    assert!(w.send("initialize", vec![i], &[&admin]), "initialize: {}", w.last_err);
    w.admit_every_collection();
    // Name the keeper, after the attacks on doing so.
    let kp = w.keeper.pubkey();
    let attacker = w.attacker.insecure_clone();
    let i = w.set_keeper_ix(&attacker.pubkey(), attacker.pubkey(), KEEPER_MARGIN, KEEPER_SHARE_BPS, KEEPER_ALLOWANCE_MAX);
    w.must_fail("attack: name oneself the keeper", vec![i], &[&attacker]);
    let i = w.set_keeper_ix(&admin.pubkey(), kp, vgacha::MAX_KEEPER_MARGIN + 1, KEEPER_SHARE_BPS, KEEPER_ALLOWANCE_MAX);
    w.fails_with("a keeper margin over the most allowed", vec![i], &[&admin], E::ParamOutOfRange);
    let i = w.set_keeper_ix(&admin.pubkey(), kp, KEEPER_MARGIN, vgacha::MAX_KEEPER_SHARE_BPS + 1, KEEPER_ALLOWANCE_MAX);
    w.fails_with("a keeper share over the most allowed", vec![i], &[&admin], E::ParamOutOfRange);
    let i = w.set_keeper_ix(&admin.pubkey(), kp, KEEPER_MARGIN, KEEPER_SHARE_BPS, vgacha::MAX_KEEPER_ALLOWANCE + 1);
    w.fails_with("a keeper allowance over the most allowed", vec![i], &[&admin], E::ParamOutOfRange);
    let i = w.set_keeper_ix(&admin.pubkey(), kp, KEEPER_MARGIN, KEEPER_SHARE_BPS, KEEPER_ALLOWANCE_MAX);
    assert!(w.send("set_keeper", vec![i], &[&admin]), "set_keeper: {}", w.last_err);
    let cfg = w.config();
    assert_eq!((cfg.keeper, cfg.keeper_margin, cfg.keeper_share_bps, cfg.keeper_allowance_max, cfg.keeper_allowance), (kp, KEEPER_MARGIN, KEEPER_SHARE_BPS, KEEPER_ALLOWANCE_MAX, 0));
    w
}
