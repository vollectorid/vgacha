// The program's events, each decoded from its bytes and read from a transaction's logs only where the program itself logged them.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { decodeEvent, eventsFromLogs, getPullSeededEventEncoder, VGACHA_PROGRAM_ADDRESS } from "../src/index.js";
import { programData } from "./helpers.js";

const idl = JSON.parse(readFileSync(new URL("../../../../programs/vgacha/idl/vgacha.json", import.meta.url), "utf8"));
const P = VGACHA_PROGRAM_ADDRESS;
const other = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
/** The log line of a PullSeeded event of pull `id`. */
const seeded = (id: bigint) => programData(getPullSeededEventEncoder().encode({ id, slot: 99n, slotHash: new Uint8Array(32).fill(5) }));
/** The ids of the PullSeeded events read from `logs`. */
const ids = (logs: string[]) => eventsFromLogs(logs).map((e) => (e.name === "PullSeeded" ? e.data.id : null));

describe("decoding the program's events", () => {
  it("decodes every event the program emits", () => {
    for (const e of idl.events as Array<{ name: string; discriminator: number[] }>) {
      const def = idl.types.find((t: { name: string }) => t.name === e.name);
      // Enough zero bytes for any event's fields. The decoder reads what it needs.
      const bytes = new Uint8Array([...e.discriminator, ...new Uint8Array(4096)]);
      expect(def, e.name).toBeTruthy();
      expect(decodeEvent(bytes)?.name, e.name).toBe(e.name);
    }
  });

  it("reads an event from before a field was appended, the missing field as zero", () => {
    // EarningsOwed { depositor, amount, total }, as an older program would
    // have emitted it without `total` (the last 8 bytes).
    const e = idl.events.find((x: { name: string }) => x.name === "EarningsOwed");
    const full = new Uint8Array([...e.discriminator, ...new Uint8Array(32).fill(7), 5, 0, 0, 0, 0, 0, 0, 0, 9, 0, 0, 0, 0, 0, 0, 0]);
    const old = full.subarray(0, full.length - 8);
    const a = decodeEvent(full), b = decodeEvent(old);
    if (a?.name !== "EarningsOwed" || b?.name !== "EarningsOwed") throw new Error("not read as EarningsOwed");
    expect(a.data.total).toBe(9n);
    expect(b.data.amount).toBe(5n);
    expect(b.data.total).toBe(0n);
  });
});

describe("events in the logs a transaction may print", () => {
  it("reads the program's own events, in their invocation", () => {
    const [e] = eventsFromLogs([`Program ${P} invoke [1]`, seeded(7n), `Program ${P} success`]);
    expect(e?.name).toBe("PullSeeded");
    expect(e?.name === "PullSeeded" && e.data.id === 7n && e.data.slot === 99n).toBe(true);
  });

  it("reads the program's events around a call into another program, and when it is called from one", () => {
    expect(ids([`Program ${P} invoke [1]`, seeded(1n), `Program ${other} invoke [2]`, `Program ${other} success`, seeded(2n), `Program ${P} success`])).toEqual([1n, 2n]);
    expect(ids([`Program ${other} invoke [1]`, `Program ${P} invoke [2]`, seeded(3n), `Program ${P} success`, `Program ${other} success`])).toEqual([3n]);
  });

  it("ignores an inner program printing the program's event bytes, before or after the program's own", () => {
    const logs = [`Program ${P} invoke [1]`, `Program ${other} invoke [2]`, seeded(66n), `Program ${other} success`, seeded(4n),
      `Program ${other} invoke [2]`, seeded(67n), `Program ${other} failed: custom program error: 0x1`, `Program ${P} success`];
    expect(ids(logs)).toEqual([4n]);
    // Another program alone in the transaction.
    expect(ids([`Program ${other} invoke [1]`, seeded(68n), `Program ${other} success`])).toEqual([]);
  });

  it("keeps what it read from logs cut short, and never throws on them", () => {
    const truncated = [`Program ${P} invoke [1]`, seeded(5n), `Program ${other} invoke [2]`, "Log truncated"];
    expect(ids(truncated)).toEqual([5n]);
    // An event line cut short reads what it holds, the rest as zero (as an event from before a field was appended).
    expect(ids([`Program ${P} invoke [1]`, seeded(6n).slice(0, 30)])).toEqual([6n]);
    expect(ids([`Program ${P} invoke [1]`, "Program data: !!!not base64"])).toEqual([]);
    expect(ids([seeded(7n), `Program ${P} success`, `Program ${P} success`])).toEqual([]);
    expect(eventsFromLogs(null)).toEqual([]);
  });
});
