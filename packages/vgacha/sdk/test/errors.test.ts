// Errors in words. The SDK's own refusals, the program's errors and whose a custom code is, and the network's failures told from the transaction's.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  address, SolanaError, SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_NODE_UNHEALTHY, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
} from "@solana/kit";
import {
  explainError, explainErrorCode, getVGachaErrorMessage, isNetworkError, isVGachaError, programErrorCode, programErrorInfo, VGACHA_ERROR__REPRICES_FIRST,
  VGACHA_ERROR__STALE_VALUE, VGACHA_ERROR_CODES, VGACHA_PROGRAM_ADDRESS, VGachaError,
} from "../src/index.js";

describe("errors in words", () => {
  it("raises the SDK's own refusals with a stable code", () => {
    const e = new VGachaError("NOT_IN_WALLET", "this collectible is not in this wallet");
    expect(isVGachaError(e) && isVGachaError(e, "NOT_IN_WALLET") && !isVGachaError(e, "COLLECTIBLE_FROZEN")).toBe(true);
    expect(explainError(e)).toBe("this collectible is not in this wallet");
    expect(isVGachaError(new Error("x"))).toBe(false);
  });

  it("explains the program's errors", () => {
    expect(explainErrorCode(6015)).toMatch(/price rose/);
    expect(explainErrorCode(6053)).toMatch(/free to move/);
    expect(explainErrorCode(1)).toBeNull();
  });

  it("tells a pull refused for a reprice window, and a stale price, in words", () => {
    expect(explainErrorCode(VGACHA_ERROR__REPRICES_FIRST)).toMatch(/Prices in the pool are being updated first/);
    expect(getVGachaErrorMessage(VGACHA_ERROR__STALE_VALUE)).toMatch(/no longer the one this price was built on/);
  });

  it("lists every refusal code once, and the README says when each is raised", () => {
    expect(new Set(VGACHA_ERROR_CODES).size).toBe(VGACHA_ERROR_CODES.length);
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    const documented = [...readme.matchAll(/^\| `([A-Z_0-9]+)` \|/gm)].map((m) => m[1]);
    expect([...documented].sort()).toEqual([...VGACHA_ERROR_CODES].sort());
  });

  it("words a race lost to another transaction as one, not as the rule that refused it", () => {
    for (const name of ["NotAssetOwner", "PageFull", "MissingPage", "BadRequestState", "AlreadySettled", "OutOfOrder", "WrongPosition", "NotLeaving", "NotHeld", "NothingToRefund", "FreedSlotFirst"]) {
      const code = programErrorInfo(name)!.code;
      expect(explainErrorCode(code), name).not.toBe(getVGachaErrorMessage(code as Parameters<typeof getVGachaErrorMessage>[0]));
    }
  });

  it("says of a pull refused as already paid that the first one landed, never to pull again (in the retry flow it means the first one went through)", () => {
    const text = explainErrorCode(programErrorInfo("StaleNonce")!.code)!;
    expect(text).toMatch(/landed/);
    expect(text).not.toMatch(/pull again/i);
  });
});

describe("the network's failures", () => {
  it("tells the network's failures from the transaction's", () => {
    const limited = new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { headers: new Headers(), message: "Too Many Requests", statusCode: 429 });
    const unhealthy = new SolanaError(SOLANA_ERROR__JSON_RPC__SERVER_ERROR_NODE_UNHEALTHY, { numSlotsBehind: 90 });
    const network = [limited, unhealthy, new TypeError("Failed to fetch"), new TypeError("Load failed"), new Error("fetch failed", { cause: new Error("ECONNRESET") }),
      new Error("send", { cause: limited }), Object.assign(new Error("timed out"), { name: "TimeoutError" }), new Error("HTTP error (503): Service Unavailable")];
    for (const e of network) {
      expect(isNetworkError(e), String(e)).toBe(true);
      expect(explainError(e)).toMatch(/network did not answer/);
    }
    const refused = new SolanaError(SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM, { code: 6000, index: 0 });
    expect(isNetworkError(refused)).toBe(false);
    expect(isNetworkError(new Error("Failed to fetch", { cause: refused }))).toBe(false);
    expect(isNetworkError(Object.assign(new Error("fetch failed"), { logs: ["Program log: x"] }))).toBe(false);
    expect(isNetworkError(new Error("custom program error: 0x1770 after fetch failed"))).toBe(false);
    expect(isNetworkError(new Error("User rejected the request."))).toBe(false);
    expect(isNetworkError(undefined)).toBe(false);
  });
});

describe("whose error a custom code is", () => {
  const custom = (code: number, index: number, logs?: string[]) => {
    const e = Object.assign(new Error("custom program error"), { name: "SolanaError", context: { __code: SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM, code, index } });
    return logs ? Object.assign(new Error("preflight"), { context: { logs }, cause: e }) : e;
  };
  const token = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
  const message = { instructions: { 0: { programAddress: token }, 1: { programAddress: VGACHA_PROGRAM_ADDRESS } } };
  it("counts it as the program's when the failing instruction is the program's", () => {
    expect(programErrorCode(custom(6015, 1), { transactionMessage: message })).toBe(6015);
    expect(programErrorCode(custom(6015, 0), { transactionMessage: message })).toBeNull();
    expect(explainError(custom(1, 0), { transactionMessage: message })).toBe("custom program error");
  });
  it("by the logs, the first program to fail raised it", () => {
    const ours = [`Program ${VGACHA_PROGRAM_ADDRESS} invoke [1]`, "Program log: AnchorError", `Program ${VGACHA_PROGRAM_ADDRESS} failed: custom program error: 0x177f`];
    expect(programErrorCode(custom(6015, 0, ours))).toBe(6015);
    const inner = [`Program ${VGACHA_PROGRAM_ADDRESS} invoke [1]`, `Program ${token} invoke [2]`, `Program ${token} failed: custom program error: 0x1`,
      `Program ${VGACHA_PROGRAM_ADDRESS} failed: custom program error: 0x1`];
    expect(programErrorCode(custom(1, 0, inner))).toBeNull();
    expect(programErrorCode(custom(6015, 0, [`Program ${token} invoke [1]`, `Program ${token} failed: custom program error: 0x177f`]))).toBeNull();
  });
  it("without the message or logs, any custom code", () => {
    expect(programErrorCode(custom(6015, 0))).toBe(6015);
    expect(programErrorCode(new Error("x"))).toBeNull();
  });
  it("explainError reads a failure as the RPC reports it, as programErrorFrom does", () => {
    const ours = [`Program ${VGACHA_PROGRAM_ADDRESS} invoke [1]`, "Program log: AnchorError occurred. Error Code: PriceMoved. Error Number: 6015.",
      `Program ${VGACHA_PROGRAM_ADDRESS} failed: custom program error: 0x177f`];
    const priceMoved = explainErrorCode(6015)!;
    expect(explainError({ err: { InstructionError: [0, { Custom: 6015 }] }, logs: ours })).toBe(priceMoved);
    expect(explainError({ InstructionError: [0, { Custom: 6015 }] })).toBe(priceMoved);
    expect(explainError(new Error("simulation failed"), { logs: ours }), "by its name in the logs when there is no code").toBe(priceMoved);
    // Anchor's own account check, under 6000, is worded by its range.
    expect(explainError({ InstructionError: [0, { Custom: 2001 }] })).toBe(explainErrorCode(2001));
    const tokenFailed = [`Program ${VGACHA_PROGRAM_ADDRESS} invoke [1]`, `Program ${token} invoke [2]`, `Program ${token} failed: custom program error: 0x1`,
      `Program ${VGACHA_PROGRAM_ADDRESS} failed: custom program error: 0x1`];
    expect(explainError({ err: { InstructionError: [0, { Custom: 1 }] }, logs: tokenFailed })).toMatch(/custom program error/i);
  });
});
