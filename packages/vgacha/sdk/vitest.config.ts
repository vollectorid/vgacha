import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Plugin } from "vite";
import { configDefaults, defineConfig } from "vitest/config";

// Every test file belongs to one project. "unit" holds whatever runs offline
// as it is, so a new test file is in `npm test` without being listed. The
// others need something first and run only when named, "bundle" a build
// (npm run build) and "chain" a local validator.
const needsBuild = ["test/bundle.test.ts"];
const needsChain = ["test/validator.test.ts"];

// The tests that compare with recorded outputs (test/fixtures/parity, see
// test/golden.ts), found by what they read and run offline by `npm test`.
// Those outputs name the program they were recorded with and every account
// derived from it. A released SDK carries its deployed address instead, so
// these tests load the SDK's code with the recorded address in its place: the
// same code, compared with what was recorded. In development the two are the
// same and the code is loaded as it is.
const RECORDED_PROGRAM = "6NiTZRfp7cDuXKyfZPMSKtK5Pn8DQVn5oXS6eyAGMkeQ";
const tests = resolve(import.meta.dirname, "test");
const goldens = readdirSync(tests)
  .filter((f) => f.endsWith(".test.ts") && readFileSync(resolve(tests, f), "utf8").includes("fixtures/parity/"))
  .map((f) => `test/${f}`)
  .filter((f) => !needsBuild.includes(f) && !needsChain.includes(f));
const src = resolve(import.meta.dirname, "src");
const generated = readFileSync(resolve(src, "generated/programs/vgacha.ts"), "utf8");
const program = /VGACHA_PROGRAM_ADDRESS =\s*"([1-9A-HJ-NP-Za-km-z]{32,44})"/.exec(generated)?.[1];
if (!program) throw new Error("no VGACHA_PROGRAM_ADDRESS in src/generated/programs/vgacha.ts");
const recordedProgram: Plugin = {
  name: "recorded-program",
  enforce: "pre",
  transform: (code, id) => (program !== RECORDED_PROGRAM && id.startsWith(src) ? code.replaceAll(program, RECORDED_PROGRAM) : null),
};

export default defineConfig({
  test: {
    testTimeout: 120_000,
    projects: [
      { extends: true, test: { name: "unit", include: ["test/**/*.test.ts"], exclude: [...configDefaults.exclude, ...needsBuild, ...needsChain, ...goldens] } },
      { extends: true, plugins: [recordedProgram], test: { name: "goldens", include: goldens } },
      { extends: true, test: { name: "bundle", include: needsBuild } },
      { extends: true, test: { name: "chain", include: needsChain } },
    ],
  },
});
