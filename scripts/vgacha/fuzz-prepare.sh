#!/usr/bin/env bash
# Fetches mainnet bytes for the sequence fuzzer (programs/vgacha/tests/fuzz_sequences/):
# the Metaplex Core, SPL Token, Token Metadata and Token Auth Rules binaries, the collections and
# rule sets, next to the fixtures from fixtures.mjs (real collectibles, the USDC mint).
#
#   CLONE_RPC=<mainnet rpc> scripts/vgacha/fuzz-prepare.sh
#   FUZZ_FIXTURES=programs/vgacha/target/fixtures cargo test --release --test fuzz_sequences -- --include-ignored
#   (the fuzzer's tests are ignored unless asked for, and fail without these fixtures)
set -euo pipefail
cd "$(dirname "$0")/../.."
: "${CLONE_RPC:?set CLONE_RPC to a mainnet RPC URL}"
export PATH="$HOME/.local/share/solana/install/active_release/bin:$HOME/.local/share/solana/dl/solana-release/bin:$PATH"
FIX=programs/vgacha/target/fixtures
[ -f "$FIX/manifest.json" ] || node scripts/vgacha/fixtures.mjs "$FIX"
mkdir -p "$FIX/collections"
# Retries rate limits (429) and dropped connections up to 6 times with
# exponential backoff; any other failure stops the run.
retry() {
  local i out
  for i in 1 2 3 4 5 6; do
    if out=$("$@" 2>&1); then printf '%s' "$out"; return 0; fi
    if ! grep -qiE "429|too many requests|timed out|connection (reset|refused|closed)|error sending request" <<<"$out" || [ "$i" = 6 ]; then
      printf '%s\n' "$out" | sed 's/api-key=[^ "&]*/api-key=REDACTED/g' >&2; return 1
    fi
    sleep $((2 ** i))
  done
}
retry solana program dump --url "$CLONE_RPC" CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d "$FIX/mpl_core.so" >/dev/null
# Mainnet's feature gates, which the fuzzer turns on as mainnet has them.
retry solana feature status --display-all --url "$CLONE_RPC" --output json > "$FIX/features-mainnet.json"
# SPL Token as deployed on mainnet (p-token, SIMD-0266), replacing LiteSVM's bundled build.
retry solana program dump --url "$CLONE_RPC" TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA "$FIX/spl_token.so" >/dev/null
for c in $(node -e 'const m=require(process.argv[1]);console.log(Object.values(m.collections).join(" "))' "$PWD/$FIX/manifest.json"); do
  retry solana account --url "$CLONE_RPC" --output json "$c" > "$FIX/collections/$c.json"
done
# Collector Crypt pNFTs transfer through Token Metadata, which checks their
# rule set with Token Auth Rules.
retry solana program dump --url "$CLONE_RPC" metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s "$FIX/token_metadata.so" >/dev/null
retry solana program dump --url "$CLONE_RPC" auth9SigNpDKz4sJJ1DfCTuZrZNSAgh9sFD3rboVmgg "$FIX/token_auth_rules.so" >/dev/null
for r in $(node -e 'const m=require(process.argv[1]);console.log(m.ruleSets.join(" "))' "$PWD/$FIX/manifest.json"); do
  retry solana account --url "$CLONE_RPC" --output json "$r" > "$FIX/collections/$r.json"
done
# The fuzzer loads the program's SBF build (LiteSVM 0.18, Agave 4.3).
( cd programs/vgacha && cargo build-sbf --arch v3 >/dev/null 2>&1 )
echo "fuzz fixtures ready in $FIX"
