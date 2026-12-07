#!/usr/bin/env bash
# Regenerates programs/vgacha/idl/vgacha.json from the program
# (Anchor's idl-build test output: the program block, one block per event, and
# the errors), then the SDK's copy (packages/vgacha/sdk/idl/vgacha.json,
# published as @vollectorid/vgacha-sdk/idl.json), where the SDK is.
set -euo pipefail
cd "$(dirname "$0")/../.."
RAW=$(mktemp)
ERR=$(mktemp)
trap 'rm -f "$RAW" "$ERR"' EXIT
# cargo's own output goes to ERR, shown if the build fails (the IDL is on stdout).
if ! (cd programs/vgacha && ANCHOR_IDL_BUILD_RESOLUTION=TRUE cargo test --lib --no-default-features --features idl-build __anchor_private_print_idl -- --show-output --quiet 2>"$ERR") > "$RAW"; then
  cat "$ERR" >&2
  echo "idl.sh: the IDL build failed (cargo's output above)" >&2
  exit 1
fi
if ! grep -q -- "--- IDL begin program ---" "$RAW"; then
  cat "$ERR" >&2
  echo "idl.sh: the IDL build printed no IDL (cargo's output above)" >&2
  exit 1
fi
python3 - "$RAW" programs/vgacha/idl/vgacha.json <<'PY'
import json, re, sys
raw, out = sys.argv[1], sys.argv[2]
text = open(raw).read()
blocks = re.findall(r"--- IDL begin (\w+) ---\n(.*?)\n--- IDL end \1 ---", text, re.S)
short = lambda n: n.split("::")[-1] if isinstance(n, str) else n
def strip(o):
    if isinstance(o, dict):
        return {k: (short(v) if k in ("name", "defined") and isinstance(v, str) else strip(v)) for k, v in o.items()}
    if isinstance(o, list):
        return [strip(x) for x in o]
    return o
idl, events, types, errors, address = None, [], {}, [], None
for kind, body in blocks:
    if kind == "address":
        address = json.loads(body)
        while isinstance(address, str) and address.startswith("\""):
            address = json.loads(address)
        continue
    data = json.loads(body)
    if kind == "program":
        idl = data
    elif kind == "event":
        events.append(data["event"])
        for t in data.get("types", []):
            types[short(t["name"])] = t
    elif kind == "errors":
        errors = data
idl = strip(idl)
idl["address"] = address
for t in idl.get("types", []):
    types[t["name"]] = t
idl["events"] = sorted(strip(events), key=lambda e: e["name"])
idl["types"] = sorted(strip(list(types.values())), key=lambda t: t["name"])
idl["errors"] = strip(errors)
idl["metadata"]["description"] = "VGacha: a pool of tokenized collectibles. Depositors list collectibles, paid from every pull; players pull at the pool's expected value plus the depositors' premium and a fee, drawn with an on-chain verified VRF."
json.dump(idl, open(out, "w"), indent=2)
open(out, "a").write("\n")
print(f"{len(idl['instructions'])} instructions, {len(idl['accounts'])} accounts, {len(idl['events'])} events, {len(idl['types'])} types, {len(idl['errors'])} errors")
PY
if [ -d packages/vgacha/sdk/idl ]; then cp programs/vgacha/idl/vgacha.json packages/vgacha/sdk/idl/vgacha.json; fi
