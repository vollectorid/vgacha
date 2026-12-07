//! The fixtures the Core reader's tests and the parser fuzzers share.
#![allow(dead_code, reason = "each test crate reads only some of it")]

use base64::Engine;
use serde_json::Value;

/// A JSON file of tests/fixtures.
pub fn fixture(name: &str) -> Value {
    let path = format!("{}/tests/fixtures/{name}", env!("CARGO_MANIFEST_DIR"));
    serde_json::from_str(&std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{path}: {e}"))).unwrap()
}

/// The bytes of a base64 string in a fixture.
pub fn b64(s: &Value) -> Vec<u8> {
    base64::engine::general_purpose::STANDARD.decode(s.as_str().unwrap()).unwrap()
}

/// A real mainnet Core collectible and the collection it is in, from
/// core_vectors.json (written by scripts/vgacha/core-vectors.mjs).
pub struct CoreSample {
    /// Its address and issuer, for messages.
    pub name: String,
    pub asset: Vec<u8>,
    pub collection: Vec<u8>,
    /// Frozen by a plugin of its own, as Metaplex's deserializer reads it.
    pub asset_frozen: bool,
    /// Frozen by a plugin of its collection.
    pub collection_frozen: bool,
}

pub fn core_samples() -> Vec<CoreSample> {
    let v = fixture("core_vectors.json");
    v["vectors"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| {
            let col = &v["collections"][a["collection"].as_str().unwrap()];
            CoreSample {
                name: format!("{} ({})", a["id"], a["issuer"]),
                asset: b64(&a["data"]),
                collection: b64(&col["data"]),
                asset_frozen: a["frozen"].as_bool().unwrap(),
                collection_frozen: col["frozen"].as_bool().unwrap(),
            }
        })
        .collect()
}
