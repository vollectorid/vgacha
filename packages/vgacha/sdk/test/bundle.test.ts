// The built SDK (dist), as an application's bundler would ship it. It loads
// where there is no `process` global (browsers, workers), and a production
// build keeps the program's error messages. Run after `npm run build`
// (npm run test:bundle).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { build } from "rolldown";
import { SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM } from "@solana/kit";

const dist = new URL("../dist/index.js", import.meta.url);
const idl = JSON.parse(readFileSync(new URL("../../../../programs/vgacha/idl/vgacha.json", import.meta.url), "utf8"));
// An error the SDK has no words of its own for, so explainError gives the program's.
const staleValue = idl.errors.find((e: { name: string }) => e.name === "StaleValue") as { code: number; msg: string };

/** dist and its dependencies in one script, NODE_ENV defined as a bundler defines it for the dependencies (Kit reads it). */
async function bundle(nodeEnv: "development" | "production"): Promise<string> {
  const out = await build({
    input: dist.pathname, platform: "browser", write: false, logLevel: "silent",
    transform: { define: { "process.env.NODE_ENV": JSON.stringify(nodeEnv) } },
    output: { format: "iife", name: "VGacha" },
  });
  return `${out.output[0]!.code};globalThis.VGacha = VGacha;`;
}

/** A context with the web platform's globals and nothing of Node's, unless `extra` adds it. */
function webContext(extra: Record<string, unknown> = {}) {
  return vm.createContext({ TextEncoder, TextDecoder, crypto: globalThis.crypto, atob, btoa, URL, AbortController, setTimeout, clearTimeout, ...extra });
}

/** A failed instruction's custom error, as Kit raises it, made in `context`. */
const customError = (context: vm.Context, code: number) =>
  vm.runInContext(`(() => { const e = new Error("custom program error"); e.name = "SolanaError"; e.context = { __code: ${SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM}, code: ${code}, index: 0 }; return e; })()`, context);

/** What an application ships for `code` (an entry importing from the built SDK), minified, NODE_ENV production. */
async function shipped(code: string): Promise<string> {
  const out = await build({
    input: "entry", platform: "browser", write: false, logLevel: "silent",
    plugins: [{ name: "entry", resolveId: (id) => (id === "entry" ? id : null), load: (id) => (id === "entry" ? code : null) }],
    transform: { define: { "process.env.NODE_ENV": JSON.stringify("production") } }, output: { format: "esm", minify: true },
  });
  return out.output[0]!.code;
}

describe("the built SDK", () => {
  it("ships an application only what it imports: no governance or prover code from the main entry", async () => {
    const app = await shipped(`import { fetchPool, getPullInstructions, createSender } from ${JSON.stringify(dist.pathname)}; globalThis.x = [fetchPool, getPullInstructions, createSender];`);
    // The Squads program, the loader's upgrade and the prover's nonce derivation are not in it.
    expect(app).not.toMatch(/SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf/);
    expect(app).not.toMatch(/getExtendedPublicKey/);
    const prover = await shipped(`import { prove } from ${JSON.stringify(new URL("../dist/prover.js", import.meta.url).pathname)}; globalThis.x = prove;`);
    expect(prover).toMatch(/getExtendedPublicKey|extended/i);
    const gov = await shipped(`import { fetchPendingChanges } from ${JSON.stringify(new URL("../dist/governance.js", import.meta.url).pathname)}; globalThis.x = fetchPendingChanges;`);
    expect(gov).toMatch(/SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf/);
  });

  it("ships a sender without the instructions' codecs: it reads the table generated from the IDL", async () => {
    const sender = await shipped(`import { createSender } from ${JSON.stringify(dist.pathname)}; globalThis.x = createSender;`);
    // Argument names of request_pull and deposit, which only their codecs (the parsers') carry.
    expect(sender).not.toMatch(/autoRelistMax|acceptMin/);
    // The table's names are there instead.
    expect(sender).toMatch(/fulfill_pull/);
  });

  it("keeps the IDL out of its code: only the ./idl.json export, the program's file as is", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(pkg.exports["./idl.json"]).toBe("./idl/vgacha.json");
    const shipped = readFileSync(new URL("../idl/vgacha.json", import.meta.url), "utf8");
    expect(JSON.parse(shipped)).toEqual(idl);
    // The IDL's description (its documentation, not the program's error messages) is in no built module.
    const code = readdirSync(new URL("../dist/", import.meta.url)).filter((f) => f.endsWith(".js"));
    expect(code.length).toBeGreaterThan(0);
    for (const f of code) expect(readFileSync(new URL(`../dist/${f}`, import.meta.url), "utf8")).not.toContain(idl.metadata.description);
  });

  it("never reads `process` itself", () => {
    expect(existsSync(dist), "build it first: npm run build").toBe(true);
    expect(readFileSync(dist, "utf8")).not.toMatch(/\bprocess\b/);
  });

  it("loads where there is no process global, with the program's error messages", async () => {
    const context = webContext();
    vm.runInContext(await bundle("development"), context);
    expect("process" in context).toBe(false);
    const sdk = context.VGacha;
    expect(typeof sdk.fetchPool).toBe("function");
    expect(sdk.explainErrorCode(staleValue.code)).toBe(staleValue.msg);
    expect(sdk.explainError(customError(context, staleValue.code))).toBe(staleValue.msg);
  });

  it("keeps the program's error messages in a production build", async () => {
    const context = webContext({ process: { env: { NODE_ENV: "production" } } });
    vm.runInContext(await bundle("production"), context);
    const sdk = context.VGacha;
    expect(sdk.explainErrorCode(staleValue.code)).toBe(staleValue.msg);
    expect(sdk.explainError(customError(context, staleValue.code))).toBe(staleValue.msg);
    expect(sdk.getVGachaErrorMessage(staleValue.code)).not.toMatch(/not available/);
  });
});
