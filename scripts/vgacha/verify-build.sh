#!/usr/bin/env bash
# Verifiable build of VGacha, so anyone can check that the program on
# chain matches this source (solana-verify builds in a pinned Docker image).
#
#   scripts/vgacha/verify-build.sh build                 # local, prints the hash
#   scripts/vgacha/verify-build.sh verify <program-id>   # against mainnet
#
# Needs Docker and `cargo install solana-verify`. `verify` compares the program
# on chain with the binary `build` left in target/deploy (build first, at the
# release's commit), and exits 1 when they differ. Deploy only the binary this produces
# (target/deploy/vgacha.so). The verification explorers show is written by
# the upgrade authority, the code multisig's vault. Its transaction is exported with
#   solana-verify export-pda-tx https://github.com/vollectorid/vgacha \
#     --program-id <id> --uploader <code vault> --encoding base58 \
#     --compute-unit-price 0 --mount-path programs/vgacha \
#     --library-name vgacha --arch v3 --commit-hash <commit> -u <rpc>
# and proposed with scripts/vgacha/governance/propose-exported.mjs. Anyone can
# also rebuild from the repository and compare it with the program on chain:
#   solana-verify verify-from-repo -u mainnet --program-id <id> \
#     https://github.com/vollectorid/vgacha --mount-path programs/vgacha \
#     --library-name vgacha --arch v3 --commit-hash <commit>
set -euo pipefail
SELF="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
cd "$(dirname "$0")/../../programs/vgacha"
usage() { echo "usage:" >&2; sed -n '5,6p' "$SELF" | sed 's/^#  */  /' >&2; }
case "${1:-build}" in
  build)
    solana-verify build --library-name vgacha --arch v3
    solana-verify get-executable-hash target/deploy/vgacha.so
    ;;
  verify)
    [ -n "${2:-}" ] || { usage; exit 1; }
    [ -f target/deploy/vgacha.so ] || { echo "no target/deploy/vgacha.so: run '$0 build' first, at the release's commit" >&2; exit 1; }
    DEPLOYED=$(solana-verify get-program-hash -u mainnet "$2")
    BUILT=$(solana-verify get-executable-hash target/deploy/vgacha.so)
    echo "deployed $DEPLOYED"
    echo "built    $BUILT"
    if [ "$DEPLOYED" != "$BUILT" ]; then echo "the program on chain is not this build" >&2; exit 1; fi
    echo "the program on chain is this build"
    ;;
  *)
    usage; exit 1
    ;;
esac
