// Solana Kit as the VGacha scripts use it: the copy the SDK is built and
// tested with (packages/vgacha/sdk, `npm ci` there), so a script and the
// SDK share one Kit (one SolanaError class, one set of codecs). The program
// clients (Token, System) come from the same install.
export * from "../../packages/vgacha/sdk/node_modules/@solana/kit/dist/index.node.mjs";
