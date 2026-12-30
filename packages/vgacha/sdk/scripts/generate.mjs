// Generate src/generated from the program's Anchor IDL with Codama: typed
// instructions, accounts, PDAs, errors and events for @solana/kit; and copy
// the IDL itself to idl/vgacha.json, published as the package's
// `./idl.json` export. ERRORS.md lists the program's errors from it too.
//
//   npm run generate            write src/generated, idl/vgacha.json and ERRORS.md
//   npm run generate -- --check fail if any is not what the IDL gives
//
// The IDL is the one the program's build writes (programs/vgacha/idl),
// so the SDK cannot drift from the program it is published with.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  accountValueNode, createFromRoot, deleteNodesVisitor, pdaSeedValueNode, pdaValueNode, updateInstructionsVisitor,
} from "codama";
import { rootNodeFromAnchor } from "@codama/nodes-from-anchor";
import { DEFAULT_NAME_TRANSFORMERS, renderVisitor } from "@codama/renderers-js";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = path.resolve(here, "..");
const idlPath = path.resolve(pkg, "../../../programs/vgacha/idl/vgacha.json");
const check = process.argv.includes("--check");

const idlText = fs.readFileSync(idlPath, "utf8");
const idl = JSON.parse(idlText);
// The IDL as the package ships it: the program's file, byte for byte.
const idlCopy = path.join(pkg, "idl/vgacha.json");
const codama = createFromRoot(rootNodeFromAnchor(idl));
// deposit_pnft derives its position from its `mint` account, the other
// instructions from `asset`. The seeds are the same ("position", the collectible's
// address), but Codama reads the different names as two PDAs and emits a
// duplicate, findDepositPnftPositionPda. One helper, findPositionPda, is kept.
codama.update(deleteNodesVisitor(["[pdaNode]depositPnftPosition"]));
codama.update(updateInstructionsVisitor({
  depositPnft: { accounts: { position: { defaultValue: pdaValueNode("position", [pdaSeedValueNode("asset", accountValueNode("mint"))]) } } },
}));
// The product's name is cased VGacha in every exported name (VGachaInstruction,
// identifyVGachaInstruction), as in the SDK's own exports. Codama would derive
// Vgacha from the IDL's name. Two of its names are the SDK's own already
// (the VGachaError class, isVGachaError), so the program's error codes are
// VGachaProgramErrorCode and their test isVGachaProgramError.
const programName = rootNodeFromAnchor(idl).program.name;
const nameTransformers = Object.fromEntries(Object.entries(DEFAULT_NAME_TRANSFORMERS)
  .filter(([key]) => key.startsWith("program"))
  .map(([key, name]) => [key, (n) => (n === programName ? name(n).replace(/Vgacha/g, "VGacha") : name(n))]));
nameTransformers.programErrorUnion = (n) => (n === programName ? "VGachaProgramErrorCode" : DEFAULT_NAME_TRANSFORMERS.programErrorUnion(n));
nameTransformers.programIsErrorFunction = (n) => (n === programName ? "isVGachaProgramError" : DEFAULT_NAME_TRANSFORMERS.programIsErrorFunction(n));
const out = check ? fs.mkdtempSync(path.join(os.tmpdir(), "vgacha-sdk-")) : pkg;
await codama.accept(renderVisitor(out, {
  kitImportStrategy: "rootOnly", // @solana/kit is a peer dependency
  importExtension: "js", // plain Node ESM resolution
  erasableSyntax: true, // no TypeScript enums, so it runs under type stripping
  syncPackageJson: false, // this package's dependencies are pinned by hand
  nameTransformers,
}));

// Codama keeps the error messages only where process.env.NODE_ENV is not
// "production", read when the module loads. That throws where there is no
// process global (browsers, workers) and empties explainError in production
// bundles. The SDK keeps its messages everywhere.
const errorsFile = path.join(out, "src/generated/errors/vgacha.ts");
const errors = fs.readFileSync(errorsFile, "utf8");
const withMessages = errors
  .replace(/let (\w+): (Record<\w+, string>) \| undefined;\nif \(process\.env\["NODE_ENV"\] !== "production"\) \{\n {2}\1 = \{\n([\s\S]*?)\n {2}\};\n\}\n/,
    (_, name, type, body) => `const ${name}: ${type} = {\n${body.replace(/^ {2}/gm, "")}\n};\n`)
  .replace(/ {2}if \(process\.env\["NODE_ENV"\] !== "production"\) \{\n {4}return \((\w+) as [^)]+\)\[\s*code\s*\];\n {2}\}\n\n {2}return "Error message not available in production bundles\.";\n/,
    (_, name) => `  return ${name}[code];\n`);
if (withMessages.includes("process.env")) throw new Error("Codama's error file changed shape: update the NODE_ENV rewrite in generate.mjs");
// Codama keeps each error's name only in a comment. The SDK also needs it
// (explainError takes a name, as the program's logs give it), so a table of
// names by code is appended.
const names = idl.errors.map((e) => `  ${e.code}: ${JSON.stringify(e.name)},`).join("\n");
const withNames = `${withMessages}
/** Each error's name in the program (its variant in VGachaError), by code. */
const vgachaErrorNames: Record<VGachaProgramErrorCode, string> = {
${names}
};

/** The program's name for an error code (for example "StaleNonce"), as its logs give it. */
export function getVGachaErrorName(code: VGachaProgramErrorCode): string {
  return vgachaErrorNames[code];
}
`;
fs.writeFileSync(errorsFile, withNames);

// A small table of the program's instructions by discriminator, so sending
// (createSender) can tell which of the pool's shared accounts a transaction
// writes and estimate its compute without the generated parsers, which
// would bring every instruction's codecs into an application's bundle.
// The pool's shared accounts, by their names in the program's instructions:
// what every pool transaction writes and competes for in the fee market.
const CONTENDED = new Set(["config", "root", "page", "page0", "last_page", "vault", "rent_fund"]);
// Instructions whose writable remaining accounts are the pool's pages (a draw's, a rent reclaim's).
const PAGES_IN_REMAINING = new Set(["fulfill_pull", "fulfill_beacon", "reclaim_rent"]);
// What one call of each instruction takes at most, for packing: its compute
// units, its entries in the runtime's instruction trace (64 a transaction,
// itself and every instruction it calls) and the bytes it logs (the runtime
// cuts a transaction's logs at 10,000, and an event past the cut is lost).
// From the program's sequence fuzzer (programs/vgacha/tests/fuzz_sequences),
// run on its binary and mainnet's Core, SPL Token, Token Metadata and Token
// Auth Rules, also with lamports already sent to every address an
// instruction creates: the most each took, with room for what a run does not
// meet (a longer search for an address, a page at its deepest, a call of
// Core's own). Never under what was measured (test/worst-case.test.ts keeps
// the measurements), but for the length of a proof's check, as said there:
// raise a figure when a run passes it. An instruction not listed fails the generation, so a new one is
// measured before it is packed.
const COST = {
  initialize: [240_000, 5, 800],
  set_params: [20_000, 1, 300],
  // It hashes the release's code, half a unit a byte: up to about 840 KB.
  record_release: [450_000, 2, 550],
  set_vrf_key: [215_000, 1, 400],
  set_guardian: [20_000, 1, 400],
  sweep_fees: [30_000, 2, 550],
  set_keeper: [35_000, 1, 350],
  refill_keeper: [40_000, 2, 600],
  claim_owed: [35_000, 2, 550],
  take_rent_surplus: [20_000, 2, 500],
  reclaim_rent: [12_000, 1, 350],
  grow_account: [10_000, 2, 450],
  guardian_pause: [20_000, 1, 400],
  guardian_freeze: [20_000, 1, 400],
  lift_freeze: [20_000, 1, 400],
  propose_admin: [20_000, 1, 400],
  accept_admin: [20_000, 1, 400],
  allow_collection: [30_000, 2, 450],
  disallow_collection: [20_000, 1, 350],
  add_page: [25_000, 2, 450],
  deposit: [65_000, 5, 1_040],
  deposit_pnft: [75_000, 3, 800],
  set_value: [35_000, 1, 350],
  open_reprice_window: [20_000, 1, 350],
  end_reprice_window: [20_000, 1, 350],
  claim: [35_000, 2, 540],
  claim_many: [30_000, 2, 500],
  withdraw: [55_000, 4, 820],
  // Creating the depositor's USDC account, paying it and sending the collectible.
  finish_withdraw: [100_000, 11, 2_300],
  strand_leaving: [55_000, 4, 800],
  evict_blocked: [55_000, 4, 850],
  rest: [55_000, 4, 800],
  reload_parked: [45_000, 1, 370],
  strand_parked: [25_000, 1, 370],
  request_pull: [75_000, 5, 950],
  // Ten draws, 8,800 each. Checking the proof takes 103,000 to 201,000 (its
  // search is random, 115,000 on average) and counts 150,000: the room a
  // batch leaves under the ceiling covers the longer ones (PACK_COMPUTE_BUDGET).
  fulfill_pull: [238_000, 1, 1_450],
  fulfill_beacon: [300_000, 1, 1_400],
  // Creating the depositor's USDC account and paying it.
  settle: [100_000, 9, 1_850],
  refund_pull: [40_000, 2, 510],
  relist: [25_000, 1, 370],
};
// What each account past the named ones adds: a page of reclaim_rent, and a
// claim_many's pages and positions (two accounts a position). [compute units, log bytes]
const COST_PER_EXTRA_ACCOUNT = { reclaim_rent: [2_000, 0], claim_many: [4_500, 40] };
// Instructions that move a pNFT through Token Metadata when its accounts are
// given (the transfer is counted apart, in send.ts). Any other that names
// them only reads them.
const MOVES_COLLECTIBLES = new Set(["deposit_pnft", "withdraw", "finish_withdraw"]);
for (const name of [...PAGES_IN_REMAINING, ...Object.keys(COST), ...Object.keys(COST_PER_EXTRA_ACCOUNT), ...MOVES_COLLECTIBLES]) {
  if (!idl.instructions.some((ix) => ix.name === name)) throw new Error(`generate.mjs names ${name}, which is no instruction of the IDL`);
}
for (const { name } of idl.instructions) if (!COST[name]) throw new Error(`generate.mjs has no cost for ${name}: measure it (the sequence fuzzer) and add it to COST`);
const facts = idl.instructions.map((ix) => {
  const key = ix.discriminator.map((b) => b.toString(16).padStart(2, "0")).join("");
  const contended = ix.accounts.flatMap((a, i) => (a.writable && CONTENDED.has(a.name) ? [i] : []));
  const [computeUnits, trace, logBytes] = COST[ix.name];
  const [perExtraAccount, logBytesPerExtraAccount] = COST_PER_EXTRA_ACCOUNT[ix.name] ?? [0, 0];
  return `  "${key}": { name: ${JSON.stringify(ix.name)}, accounts: ${ix.accounts.length}, contended: [${contended.join(", ")}], `
    + `pagesInRemaining: ${PAGES_IN_REMAINING.has(ix.name)}, movesCollectible: ${MOVES_COLLECTIBLES.has(ix.name)}, `
    + `computeUnits: ${computeUnits}, perExtraAccount: ${perExtraAccount}, trace: ${trace}, logBytes: ${logBytes}, logBytesPerExtraAccount: ${logBytesPerExtraAccount} },`;
});
fs.writeFileSync(path.join(out, "src/generated/instructionFacts.ts"), `/**
 * This code was generated by scripts/generate.mjs from the program's IDL. Do
 * not edit it: run npm run generate.
 */

/** What sending needs to know of one of the program's instructions. */
export type VGachaInstructionFacts = {
  /** Its name in the program and its IDL. */
  name: string;
  /** How many named accounts it takes (the rest are remaining accounts). */
  accounts: number;
  /** Indexes of the named accounts that are the pool's shared accounts it writes (config, root, pages, vault, rent fund). */
  contended: readonly number[];
  /** Whether its writable remaining accounts are the pool's pages. */
  pagesInRemaining: boolean;
  /** Whether it moves a pNFT through Token Metadata when given its accounts (counted apart). */
  movesCollectible: boolean;
  /** The most compute one call takes, for packing, and what each remaining account adds. */
  computeUnits: number;
  perExtraAccount: number;
  /** The most of a transaction's instruction trace one call takes (itself and every instruction it calls). */
  trace: number;
  /** The most bytes one call logs, and what each remaining account adds. */
  logBytes: number;
  logBytesPerExtraAccount: number;
};

/** Each instruction of the program by its 8-byte discriminator, in hex. */
export const VGACHA_INSTRUCTION_FACTS: Readonly<Record<string, VGachaInstructionFacts>> = {
${facts.join("\n")}
};
`);

// The program's errors as a page to read, with their numbers as wallets and explorers show them.
const errorsPage = path.join(pkg, "ERRORS.md");
const errorsText = `<!-- Generated from the program's IDL by scripts/generate.mjs. Do not edit it: run npm run generate. -->
# The program's errors

What a transaction the VGacha program refused carries: its code, in decimal
and as the logs and wallets show it (\`custom program error: 0x1770\`), the
name \`programErrorFrom(e)\` gives, and what it means. \`explainError(e)\` words
the ones a player, a depositor or a keeper meets for them. The codes the SDK
raises itself, before anything is signed, are in the README, under Errors.

| Code | In logs | Name | What it means |
|---|---|---|---|
${idl.errors.map((e) => `| ${e.code} | \`0x${e.code.toString(16)}\` | \`${e.name}\` | ${e.msg.replaceAll("|", "\\|")} |`).join("\n")}
`;

if (check) {
  if (!fs.existsSync(errorsPage) || fs.readFileSync(errorsPage, "utf8") !== errorsText) {
    fs.rmSync(out, { recursive: true, force: true });
    console.error("ERRORS.md is out of date with the IDL: run npm run generate");
    process.exit(1);
  }
  if (!fs.existsSync(idlCopy) || fs.readFileSync(idlCopy, "utf8") !== idlText) {
    fs.rmSync(out, { recursive: true, force: true });
    console.error(`idl/vgacha.json differs from ${path.relative(pkg, idlPath)}: run npm run generate`);
    process.exit(1);
  }
  const list = (dir) => fs.readdirSync(dir, { recursive: true }).filter((f) => fs.statSync(path.join(dir, f)).isFile()).sort();
  const a = path.join(pkg, "src/generated"), b = path.join(out, "src/generated");
  const files = [...new Set([...list(a), ...list(b)])];
  const stale = files.filter((f) => !fs.existsSync(path.join(a, f)) || !fs.existsSync(path.join(b, f))
    || fs.readFileSync(path.join(a, f), "utf8") !== fs.readFileSync(path.join(b, f), "utf8"));
  fs.rmSync(out, { recursive: true, force: true });
  if (stale.length) {
    console.error(`src/generated is out of date with the IDL (${stale.length} files): run npm run generate`);
    process.exit(1);
  }
  console.log("src/generated, idl/vgacha.json and ERRORS.md match the IDL");
} else {
  fs.mkdirSync(path.dirname(idlCopy), { recursive: true });
  fs.writeFileSync(idlCopy, idlText);
  fs.writeFileSync(errorsPage, errorsText);
  console.log(`generated from ${path.relative(pkg, idlPath)}`);
}
