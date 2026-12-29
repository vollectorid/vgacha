//! Sequence fuzzer: thousands of random instructions in LiteSVM against the
//! compiled program (target/deploy/vgacha.so, deployed through the
//! upgradeable loader as on mainnet), mainnet's Metaplex Core binary and real
//! Core collectibles. After every step it checks invariants that must always hold:
//!
//!   - USDC is conserved across the vault, the treasury and every wallet;
//!   - the vault covers every unpaid earning and pending price (solvency);
//!   - the config's total value equals the sum over positions;
//!   - the draw tree's total weight and live count equal the live positions,
//!     and each page's total equals its leaf in the root;
//!   - every collectible is held by the pool exactly when it has a position;
//!   - the pending-pull counters match the open requests.
//!
//! Random actions include the ordinary ones (deposit, valuation by the price
//! authority within and beyond its daily bounds, withdraw, pulls with and
//! without an auto-relist order, fulfillment, settlement, relisting a held
//! collectible, claims, reloads, rests, strands, evictions, governance, the
//! guardian's freeze, clock jumps) and attacks that must
//! always fail (a stranger withdrawing, valuing or relisting a collectible, a
//! settlement paying someone else). Every run ends by draining the pool, and
//! everyone must get out whole.
//!
//! The modules:
//!
//!   - `world`: the chain, the fixtures, the pool and everyone in it (`setup`);
//!   - `send`: sending transactions, with the pause and freeze checks every one passes;
//!   - `ix`: one builder per program instruction, and the instructions around them;
//!   - `model`: the pool's rules worked out independently of the program;
//!   - `actions`: what each participant does, checked against the model;
//!   - `flows`: multi-step helpers the actions and tests share;
//!   - `invariants`: `check`, after every step, and `drain`, the exit every run ends with;
//!   - `driver`: the random step, the freeze probes and the random-run tests;
//!   - the targeted tests, by topic: `compute`, `beacon`, `rent_and_accounts`,
//!     `pricing_and_resting`, `freeze_and_reprice`, `returns`, `keeper`, `edges`.
//!
//! Only drand's network can sign its rounds, so the binary runs with one change:
//! its 128 bytes of the beacon's key are the tests' own (`world::with_beacon_key`).
//! `beacon` also runs it untouched on real rounds.
//!
//! Requires mainnet bytes prepared by scripts/vgacha/fuzz-prepare.sh:
//!   FUZZ_FIXTURES=<dir> cargo test --release --test fuzz_sequences -- --include-ignored
//! Every test here is ignored unless asked for that way, so a plain
//! `cargo test` reports them as ignored, not passed; asked for without the
//! fixtures, they fail.
//!
//! Environment variables:
//!
//!   - FUZZ_FIXTURES: the directory fuzz-prepare.sh wrote (required);
//!   - FUZZ_SEEDS, FUZZ_STEPS: the random run's size (default 4 seeds x 2,500
//!     steps, the seeds side by side, one per core, FUZZ_THREADS at most);
//!   - FUZZ_SEED_BASE: offsets the seeds, to skip those covered by earlier runs;
//!   - FUZZ_MAX_PULL: the most collectibles a random pull asks for (default 4, at most MAX_PULLS);
//!   - FUZZ_PAGE_SLOTS: slots per page for every test that does not fill pages (by default the random
//!     runs draw it from the seed, the targeted tests use 8);
//!   - FUZZ_ALL_FEATURES=1: every feature gate the runtime knows, not only mainnet's active ones;
//!   - FUZZ_PROGRAM: the program binary to load instead of target/deploy/vgacha.so;
//!   - CHAIN_STEPS: steps per pace in the_pool_holds_whatever_the_chain_does (default 1,200);
//!   - YIELD_STEPS: steps per seed in the returns test (default 12,000);
//!   - SPREAD_SEEDS, SPREAD_STATES: seeds and states per seed that
//!     what_a_person_signs_costs_the_same_whatever_others_do measures (default
//!     6 and 120); SPREAD_WHY, when set, prints why a measured transaction was refused.

mod actions;
mod beacon;
mod compute;
mod driver;
mod edges;
mod flows;
mod freeze_and_reprice;
mod invariants;
mod ix;
mod keeper;
mod model;
mod pricing_and_resting;
mod rent_and_accounts;
mod returns;
mod send;
mod world;

use anchor_lang::prelude::{AccountMeta, Pubkey};
use anchor_lang::{AccountDeserialize, Discriminator, InstructionData, Space, ToAccountMetas};
use base64::Engine;
use litesvm::LiteSVM;
use solana_account::Account;
use solana_clock::Clock;
use solana_hash::Hash;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_last_restart_slot::LastRestartSlot;
use solana_loader_v3_interface::state::UpgradeableLoaderState;
use solana_rent::Rent;
use solana_sdk_ids::bpf_loader_upgradeable;
use solana_signer::Signer;
use solana_slot_hashes::SlotHashes;
use solana_transaction::Transaction;
use std::cell::Cell;
use std::collections::{BTreeMap, BTreeSet};
use std::ops::Range;
use std::path::{Path, PathBuf};
use vgacha::{accounts as acc, instruction as args, state::*, VGachaError as E, PAGE_CAP};
use vrf_rfc9381::ec::edwards25519::tai::EdVrfEdwards25519TaiSecretKey;
use vrf_rfc9381::{Proof, Prover};

use driver::*;
use ix::*;
use model::*;
use send::*;
use world::*;

const TOKEN: Pubkey = anchor_spl::token::ID;
const ATA_PROGRAM: Pubkey = anchor_spl::associated_token::ID;
const MPL_CORE: Pubkey = vgacha::MPL_CORE_ID;
const COMPUTE_BUDGET: Pubkey = solana_sdk_ids::compute_budget::ID;
const SYSTEM_PROGRAM: Pubkey = solana_sdk_ids::system_program::ID;
const SLOT_HASHES: Pubkey = solana_sdk_ids::sysvar::slot_hashes::ID;
