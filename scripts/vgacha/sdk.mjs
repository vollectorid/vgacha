// The VGacha SDK (@vollectorid/vgacha-sdk) as the scripts import it: its
// built entry points (`npm ci && npm run build` in packages/vgacha/sdk).
// One place names the path, so the scripts move to the published package by
// changing these lines alone. The prover and governance stay apart, as the
// package's subpaths are, so import them from here as `prover` and `governance`.
export * from "../../packages/vgacha/sdk/dist/index.js";
export * as governance from "../../packages/vgacha/sdk/dist/governance.js";
export * as prover from "../../packages/vgacha/sdk/dist/prover.js";
