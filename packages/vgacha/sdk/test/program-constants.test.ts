// The SDK repeats a few of the program's constants (limits, scales, the
// seeds' domains, the position states).
// They are read from the program's own source, so a change there that the SDK did not
// follow fails here instead of in a user's transaction. Skipped where the
// program's source is not beside the SDK (the published package).
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ACC_SCALE, BEACON, BEACON_GRACE_SECS, MAX_FULFILL_TIMEOUT_SECS, PREMIUM_WEIGHT_CAP_VALUE, BPS, CollectibleKind, EXIT_PRIORITY_SECS, FREEZE_OPEN_SECS, FREEZE_SECS, QUEUE_GRACE_SECS, MAX_CLAIM_BATCH, MAX_PAGES, MAX_PULLS,
  PositionStatus, REPRICE_COOLDOWN_SECS, REPRICE_GRACE_SECS, REPRICE_HOLD_SECS, VALUE_BAND_FACTOR, VALUE_BAND_SECS, REST_BELOW_BPS, RESTART_SETTLE_SLOTS, STRAND_AFTER_SECS, WEIGHT_SCALE,
} from "../src/index.js";

const source = new URL("../../../../programs/vgacha/src/constants.rs", import.meta.url);
const beaconSource = new URL("../../../../programs/vgacha/src/beacon.rs", import.meta.url);
const vrfSource = new URL("../src/vrf.ts", import.meta.url);
const here = existsSync(source);

/** A numeric or byte-string constant of the program, by name. */
function constant(name: string): string {
  const text = readFileSync(source, "utf8");
  const m = text.match(new RegExp(`const ${name}: [^=]+= ([^;]+);`));
  if (!m) throw new Error(`the program has no constant ${name}`);
  return m[1]!.trim();
}
const num = (name: string) => BigInt(constant(name).replace(/_/g, "").replace(/u\d+$/, ""));
const text = (name: string) => constant(name).match(/^b"([^"]*)"$/)?.[1];

describe.skipIf(!here)("the SDK's copies of the program's constants", () => {
  it("limits and scales", () => {
    expect(BigInt(MAX_PULLS)).toBe(num("MAX_PULLS"));
    expect(BigInt(MAX_CLAIM_BATCH)).toBe(num("MAX_CLAIM_BATCH"));
    expect(BigInt(MAX_PAGES)).toBe(num("MAX_PAGES"));
    expect(QUEUE_GRACE_SECS).toBe(num("QUEUE_GRACE_SECS"));
    expect(EXIT_PRIORITY_SECS).toBe(num("EXIT_PRIORITY_SECS"));
    expect(REPRICE_GRACE_SECS).toBe(num("REPRICE_GRACE_SECS"));
    expect(REPRICE_HOLD_SECS).toBe(num("REPRICE_HOLD_SECS"));
    expect(REPRICE_COOLDOWN_SECS).toBe(num("REPRICE_COOLDOWN_SECS"));
    expect(VALUE_BAND_SECS).toBe(num("VALUE_BAND_SECS"));
    expect(VALUE_BAND_FACTOR).toBe(num("VALUE_BAND_FACTOR"));
    expect(REST_BELOW_BPS).toBe(num("REST_BELOW_BPS"));
    expect(STRAND_AFTER_SECS).toBe(num("STRAND_AFTER_SECS"));
    // FREEZE_SECS and FREEZE_OPEN_SECS are written as days in the program (10 * 86_400).
    const days = (name: string) => { const m = constant(name).replace(/_/g, "").match(/^(\d+) \* (\d+)$/); return m ? BigInt(m[1]!) * BigInt(m[2]!) : num(name); };
    expect(FREEZE_SECS).toBe(days("FREEZE_SECS"));
    expect(FREEZE_OPEN_SECS).toBe(days("FREEZE_OPEN_SECS"));
    expect(WEIGHT_SCALE).toBe(num("WEIGHT_SCALE"));
    expect(ACC_SCALE).toBe(num("ACC_SCALE"));
    expect(PREMIUM_WEIGHT_CAP_VALUE).toBe(num("PREMIUM_WEIGHT_CAP_VALUE"));
    expect(BPS).toBe(num("BPS"));
  });
  it("the beacon: its network's key, genesis and period, and when it draws a pull", () => {
    expect(MAX_FULFILL_TIMEOUT_SECS).toBe(num("MAX_FULFILL_TIMEOUT_SECS"));
    expect(BEACON_GRACE_SECS).toBe(num("BEACON_GRACE_SECS"));
    expect(RESTART_SETTLE_SLOTS).toBe(num("RESTART_SETTLE_SLOTS"));
    const rs = readFileSync(beaconSource, "utf8");
    const of = (name: string) => rs.match(new RegExp(`const ${name}: [^=]+= ([^;]+);`))![1]!;
    expect(BEACON.genesis).toBe(BigInt(of("BEACON_GENESIS").replace(/_/g, "")));
    expect(BEACON.period).toBe(BigInt(of("BEACON_PERIOD_SECS")));
    expect(of("BEACON_KEY").replace(/hex\(\s*b"|[\\\s]|",?\s*\)$/g, "")).toBe(BEACON.publicKey);
  });
  it("the fallback's first slot is the one the program stored, not one reckoned here", () => {
    // The program measures the chain's pace when the pull is paid and keeps
    // the slot in the request, so the SDK repeats no slot rate and no window.
    const rs = readFileSync(source, "utf8");
    expect(rs).not.toMatch(/SLOTS_PER_SEC|FALLBACK_WINDOW_SLOTS/);
  });
  it("the seeds' domains", () => {
    const vrf = readFileSync(vrfSource, "utf8");
    for (const name of ["SEED_DOMAIN", "BEACON_DOMAIN", "FALLBACK_DOMAIN"]) expect(vrf).toContain(`const ${name} = enc("${text(name)}")`);
  });
  it("position states and collectible kinds", () => {
    for (const [name, value] of Object.entries({ LIVE: PositionStatus.Live, PARKED: PositionStatus.Parked, STUCK: PositionStatus.Stuck, LEAVING: PositionStatus.Leaving, PRICING: PositionStatus.Pricing, HELD: PositionStatus.Held, RESTING: PositionStatus.Resting })) {
      expect(BigInt(value)).toBe(num(name));
    }
    expect(BigInt(CollectibleKind.Core)).toBe(num("KIND_CORE"));
    expect(BigInt(CollectibleKind.Pnft)).toBe(num("KIND_PNFT"));
  });
});
