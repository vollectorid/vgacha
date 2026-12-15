// Generate src/generated from the program's Anchor IDL with Codama: typed
// instructions, accounts, PDAs, errors and events for @solana/kit; and copy
// the IDL itself to idl/vgacha.json, published as the package's
// `./idl.json` export.
//
//   npm run generate            write src/generated and idl/vgacha.json
//   npm run generate -- --check fail if either is not what the IDL gives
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
const PAGES_IN_REMAINING = new Set(["fulfill_pull", "fulfill_fallback", "reclaim_rent"]);
// Compute estimates for packing, from what the program's runs on a validator
// measured: a draw 170,000; reclaim_rent 10,000
// and 2,500 for each page past its named accounts; claim_many 30,000 and
// 5,000 for each account of its page and position pairs (about 8,100 a
// position measured); any other 60,000 (a pNFT moved through Token Metadata
// is counted apart, from its accounts).
const COMPUTE = { fulfill_pull: 170_000, fulfill_fallback: 170_000, reclaim_rent: 10_000, claim_many: 30_000 };
const COMPUTE_PER_EXTRA_ACCOUNT = { reclaim_rent: 2_500, claim_many: 5_000 };
const DEFAULT_COMPUTE = 60_000;
for (const name of [...PAGES_IN_REMAINING, ...Object.keys(COMPUTE), ...Object.keys(COMPUTE_PER_EXTRA_ACCOUNT)]) {
  if (!idl.instructions.some((ix) => ix.name === name)) throw new Error(`generate.mjs names ${name}, which is no instruction of the IDL`);
}
// The most of the runtime's instruction trace (64 a transaction: each instruction
// and every one it calls) one call can take, from the programs it is given, as
// the program calls them on its worst path: Core moves a collectible (2, with
// room for a call of Core's own), SPL Token pays or closes (2), System creates
// an account by transfer, allocate and assign (3), and the Associated Token
// program creates a depositor's USDC account (7: itself and the calls it makes
// to Token and System). An instruction given none of them calls nothing (1).
// A pNFT moved through Token Metadata, which is in its remaining accounts, is
// counted apart, from its accounts. Measured on devnet (cu-report.mjs), each
// call stayed within this: a deposit took 4, a withdrawal or a settlement 2, a
// pull's payment 5.
const TRACE_OF_PROGRAM = {
  CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d: 2,
  TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: 2,
  "11111111111111111111111111111111": 3,
  ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL: 7,
};
const TRACE_OF_NAME = { system_program: "11111111111111111111111111111111", token_program: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", associated_token_program: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL" };
const traceOf = (ix) => 1 + [...new Set(ix.accounts.map((a) => a.address ?? TRACE_OF_NAME[a.name]).filter((p) => TRACE_OF_PROGRAM[p]))]
  .reduce((t, p) => t + TRACE_OF_PROGRAM[p], 0);
const facts = idl.instructions.map((ix) => {
  const key = ix.discriminator.map((b) => b.toString(16).padStart(2, "0")).join("");
  const contended = ix.accounts.flatMap((a, i) => (a.writable && CONTENDED.has(a.name) ? [i] : []));
  return `  "${key}": { name: ${JSON.stringify(ix.name)}, accounts: ${ix.accounts.length}, contended: [${contended.join(", ")}], `
    + `pagesInRemaining: ${PAGES_IN_REMAINING.has(ix.name)}, computeUnits: ${COMPUTE[ix.name] ?? DEFAULT_COMPUTE}, perExtraAccount: ${COMPUTE_PER_EXTRA_ACCOUNT[ix.name] ?? 0}, trace: ${traceOf(ix)} },`;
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
  /** Its compute estimate for packing, and what each remaining account adds. */
  computeUnits: number;
  perExtraAccount: number;
  /** The most of a transaction's instruction trace one call takes (itself and every instruction it calls), a pNFT's Token Metadata apart. */
  trace: number;
};

/** Each instruction of the program by its 8-byte discriminator, in hex. */
export const VGACHA_INSTRUCTION_FACTS: Readonly<Record<string, VGachaInstructionFacts>> = {
${facts.join("\n")}
};
`);

if (check) {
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
  console.log("src/generated and idl/vgacha.json match the IDL");
} else {
  fs.mkdirSync(path.dirname(idlCopy), { recursive: true });
  fs.writeFileSync(idlCopy, idlText);
  console.log(`generated from ${path.relative(pkg, idlPath)}`);
}
