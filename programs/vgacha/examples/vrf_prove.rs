//! Reference prover: ECVRF-EDWARDS25519-SHA512-TAI proofs for VGacha pulls.
//!
//!   vrf_prove pubkey <secret-key-hex>             -> public key hex
//!   vrf_prove prove  <secret-key-hex> <alpha-hex> -> "<proof-hex> <beta-hex>"
//!
//! The secret key is read from the argument, for tests only. The SDK's JS
//! prover (packages/vgacha/sdk/src/prover.ts) is checked against it byte
//! for byte (packages/vgacha/sdk/test/rust-prover.test.ts).

use vrf_rfc9381::ec::edwards25519::tai::EdVrfEdwards25519TaiSecretKey;
use vrf_rfc9381::{Ciphersuite, Proof, Prover};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let sk: [u8; 32] = hex::decode(&args[2]).expect("hex secret key").try_into().expect("32 bytes");
    match args[1].as_str() {
        "pubkey" => {
            let pk = ed25519_dalek::SigningKey::from_bytes(&sk).verifying_key().to_bytes();
            println!("{}", hex::encode(pk));
        }
        "prove" => {
            let alpha = hex::decode(&args[3]).expect("hex alpha");
            let proof = EdVrfEdwards25519TaiSecretKey::from_slice(&sk).unwrap().prove(&alpha).unwrap();
            let beta = proof.proof_to_hash(Ciphersuite::ECVRF_EDWARDS25519_SHA512_TAI).unwrap();
            println!("{} {}", hex::encode(proof.encode_to_pi()), hex::encode(beta));
        }
        other => panic!("unknown command {other}"),
    }
}
