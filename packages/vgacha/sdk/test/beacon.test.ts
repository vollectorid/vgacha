// The beacon that draws a pull not proven in time, held to the program's. The
// network's real rounds verify and nothing else does, the round and the
// deadlines of a pull are the program's, a signature is read from whichever
// endpoint gives a valid one, and a draw by it is verified from its events.
import { describe, expect, it, vi } from "vitest";
import {
  BEACON, beaconBeta, beaconDraws, beaconRoundOf, beaconRoundTime, canBeProven, fallbackOpensAt, fetchBeaconSignature, isVGachaError, verifyBeacon, verifyPull, type PullResult,
} from "../src/index.js";
import { fixture, hex, unhex } from "./helpers.js";

const rounds: { round: number; signature: string; alpha: string; seed: string }[] = fixture("beacon_rounds.json");
const [first, second] = [rounds[4]!, rounds[5]!];
const P = 0x30644e72e131a029b85045b68181585d97816a916871ca8d3c208c16d87cfd47n;

describe("a round's signature", () => {
  it("verifies for the network's own rounds, and gives the program's draw seed", () => {
    for (const r of rounds) {
      expect(verifyBeacon(BigInt(r.round), unhex(r.signature)), `round ${r.round}`).toBe(true);
      expect(hex(beaconBeta(unhex(r.alpha), BigInt(r.round), unhex(r.signature)))).toBe(r.seed);
    }
  });

  it("verifies for no other round, and in no other bytes", () => {
    const signature = unhex(first.signature);
    for (const other of [first.round - 1, first.round + 1, second.round, 0]) expect(verifyBeacon(BigInt(other), signature)).toBe(false);
    for (let i = 0; i < 64; i += 5) {
      const bad = Uint8Array.from(signature);
      bad[i]! ^= 1;
      expect(verifyBeacon(BigInt(first.round), bad), `byte ${i}`).toBe(false);
    }
    // The same point with a coordinate past the prime, and its negation.
    const at = (h: string) => BigInt(`0x${h}`);
    const [x, y] = [at(first.signature.slice(0, 64)), at(first.signature.slice(64))];
    const bytes = (...n: bigint[]) => unhex(n.map((v) => v.toString(16).padStart(64, "0")).join(""));
    for (const bad of [bytes(x + P, y), bytes(x, y + P), bytes(x, P - y), bytes(0n, 0n), signature.subarray(0, 63), new Uint8Array(65)]) {
      expect(verifyBeacon(BigInt(first.round), bad)).toBe(false);
    }
  });
});

describe("the round and the deadlines of a pull", () => {
  const config = { fulfillTimeoutSecs: 90n, frozenUntil: 0n };
  const paid = { requestedAt: 1_798_546_392n, requestedSlot: 1_000_000n, fallbackSlot: 1_000_300n };

  it("is the first round due once its timeout is over, as the program reckons it", () => {
    // The program's own case (a_late_pulls_round_and_deadlines).
    expect(beaconRoundOf(paid, config)).toBe(23_675_137n);
    expect(beaconRoundOf(paid, { fulfillTimeoutSecs: 92n })).toBe(23_675_138n);
    expect(beaconRoundOf({ requestedAt: 0n }, config)).toBe(1n);
    for (let t = 0n; t < 12n; t++) {
      const round = beaconRoundOf({ requestedAt: paid.requestedAt + t }, config), from = paid.requestedAt + t + 90n;
      expect(beaconRoundTime(round) >= from && beaconRoundTime(round - 1n) < from).toBe(true);
    }
  });

  it("ends its time to be proven by the clock or by slots, whichever is first", () => {
    const at = (slot: bigint, unixTimestamp: bigint) => canBeProven(paid, config, { slot, unixTimestamp });
    const due = beaconRoundTime(beaconRoundOf(paid, config));
    expect(at(paid.fallbackSlot - 1n, due - 1n)).toBe(true);
    expect(at(paid.fallbackSlot, paid.requestedAt)).toBe(false);
    expect(at(paid.requestedSlot, due)).toBe(false);
  });

  it("leaves the pulls around a cluster restart to the fallback, with no hour to wait", () => {
    for (const [restart, draws] of [[0n, true], [568_000n, true], [568_001n, false], [1_000_000n, false], [1_000_001n, false]] as const) {
      expect(beaconDraws(paid, restart), `restart at ${restart}`).toBe(draws);
      expect(fallbackOpensAt(paid, config, restart)).toBe(draws ? paid.requestedAt + 3_690n : paid.requestedAt);
    }
  });

  it("keeps the beacon's hour after a freeze that outlasted the timeout", () => {
    const thawed = paid.requestedAt + 864_000n;
    expect(fallbackOpensAt(paid, { ...config, frozenUntil: thawed }, 0n)).toBe(thawed + 3_600n);
    expect(fallbackOpensAt(paid, { ...config, frozenUntil: paid.requestedAt + 90n }, 0n)).toBe(paid.requestedAt + 3_690n);
  });
});

describe("reading a signature from the network", () => {
  const round = BigInt(first.round);
  const answer = (body: unknown, status = 200) => async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  /** A `fetch` answering each endpoint its own way. */
  const network = (byHost: Record<string, () => Promise<Response>>) => vi.fn(async (url: string | URL | Request) => byHost[new URL(String(url)).host]!()) as unknown as typeof fetch;
  const endpoints = ["https://a.test", "https://b.test", "https://c.test"];

  it("takes the first valid one, whatever the other endpoints do", async () => {
    const get = network({
      "a.test": answer("<html>502</html>", 502), "b.test": answer({ round: first.round, signature: second.signature }), "c.test": answer({ round: first.round, signature: first.signature }),
    });
    expect(hex((await fetchBeaconSignature(round, { endpoints, fetch: get }))!)).toBe(first.signature);
    expect(vi.mocked(get).mock.calls.map(([url]) => String(url))).toEqual(endpoints.map((e) => `${e}/${BEACON.chainHash}/public/${round}`));
  });

  it("says which endpoint failed and why when none gives it", async () => {
    const get = network({ "a.test": answer("", 500), "b.test": answer({ signature: second.signature }), "c.test": async () => { throw new TypeError("fetch failed"); } });
    const failure = await fetchBeaconSignature(round, { endpoints, fetch: get }).catch((e) => e);
    expect(isVGachaError(failure, "BEACON_UNAVAILABLE")).toBe(true);
    expect(failure.message).toMatch(/a\.test: HTTP 500; https:\/\/b\.test: not the round's signature; https:\/\/c\.test: fetch failed/);
  });

  it("gives up on an endpoint that never answers", async () => {
    const hangs = ((_: string, init: RequestInit) => new Promise((_, no) => { init.signal!.addEventListener("abort", () => no(init.signal!.reason)); })) as unknown as typeof fetch;
    await expect(fetchBeaconSignature(round, { endpoints: ["https://a.test"], fetch: hangs, timeoutMs: 20 })).rejects.toThrow(/no endpoint gave/);
  });

  it("says a round is not out yet when an endpoint does, whatever this device's clock says", async () => {
    vi.useFakeTimers({ now: Number(beaconRoundTime(round) - 600n) * 1000, toFake: ["Date"] });
    try {
      const out = network({ "a.test": answer({ round: first.round, signature: first.signature }) });
      expect(await fetchBeaconSignature(round, { endpoints: ["https://a.test"], fetch: out })).not.toBeNull();
    } finally { vi.useRealTimers(); }
    const early = network({ "a.test": answer("", 502), "b.test": answer("Requested future beacon", 425), "c.test": answer("", 404) });
    expect(await fetchBeaconSignature(round, { endpoints, fetch: early })).toBeNull();
    // One endpoint behind does not hide the answer of another.
    const behind = network({ "a.test": answer("Requested future beacon", 425), "b.test": answer({ signature: first.signature }), "c.test": answer("", 404) });
    expect(hex((await fetchBeaconSignature(round, { endpoints, fetch: behind }))!)).toBe(first.signature);
  });
});

describe("verifying a pull drawn by the beacon", () => {
  // Paid so that the fixture's round draws it under a 90-second timeout.
  const requestedAt = beaconRoundTime(BigInt(first.round)) - 90n;
  const beacon = { round: BigInt(first.round), signature: unhex(first.signature), requestedAt, fulfillTimeoutSecs: 90n };
  const pull = { id: 7n, alpha: unhex(first.alpha), proof: null, seedSlot: null, fallback: null, beacon } as unknown as PullResult;
  const key = new Uint8Array(32);

  it("proves it from its events alone, whenever it is checked", () => {
    const check = verifyPull(pull, key);
    expect([check.how, check.valid, check.checks.beacon, check.checks.beaconRound]).toEqual(["beacon", true, "passed", "passed"]);
    expect(hex(check.seed!)).toBe(first.seed);
  });

  it("fails a genuine signature of a round other than the one fixed, and a forged one", () => {
    for (const other of [{ requestedAt: requestedAt - 3n }, { requestedAt: requestedAt + 1n }, { fulfillTimeoutSecs: 60n }]) {
      const check = verifyPull({ ...pull, beacon: { ...beacon, ...other } }, key);
      expect([check.valid, check.checks.beacon, check.checks.beaconRound]).toEqual([false, "passed", "failed"]);
    }
    const forged = verifyPull({ ...pull, beacon: { ...beacon, signature: unhex(second.signature) } }, key);
    expect([forged.valid, forged.checks.beacon]).toEqual([false, "failed"]);
  });

  it("compares when it was paid with the open account's", () => {
    const request = { id: 7n, player: pull.player, requestedCount: 1, requestedSlot: 1n, requestedAt, fallbackSlot: 513n, alpha: pull.alpha };
    expect(verifyPull(pull, key, { request }).valid).toBe(true);
    expect(verifyPull(pull, key, { request: { ...request, requestedAt: requestedAt - 1n } }).checks.beaconRound).toBe("failed");
  });
});
