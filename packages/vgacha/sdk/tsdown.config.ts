import { defineConfig } from "tsdown";

// The ESM entry points (the SDK, its prover and its governance reader)
// and their type declarations. @solana/kit is a peer dependency and the
// rest are dependencies, so none are bundled in.
export default defineConfig({
  entry: ["src/index.ts", "src/prover.ts", "src/governance.ts"],
  format: ["esm"],
  platform: "neutral",
  target: "es2022",
  dts: true,
  sourcemap: true,
  clean: true,
  treeshake: true,
});
