// `@vollectorid/vgacha-sdk/governance` against what the JavaScript client it
// replaced (its governance.js) returned on the same chain state, recorded
// before that client was removed (fixtures/parity/governance.json, see
// golden.ts): Squads v4 multisigs and their proposals (vault transactions
// decoded and described, configuration changes, batches kept as opaque,
// stale and executed ones left out), the releases the program records, the
// program's upgrade authority, and the instructions of an upgrade proposal.
import { describe, expect, it } from "vitest";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  createNoopSigner, getAddressEncoder, getProgramDerivedAddress, getUtf8Encoder, type Address, type Instruction,
} from "@solana/kit";
import {
  findConfigPda, VGACHA_PROGRAM_ADDRESS, getLiftFreezeInstruction, getProposeAdminInstruction, getReleaseEncoder, getSetGuardianInstruction, getSetKeeperInstruction,
  getSetParamsInstruction, decodePoolConfig, findProgramDataAddress, paramsOf,
} from "../src/index.js";
import {
  binaryHash, BPF_LOADER_UPGRADEABLE_ADDRESS, decodeConfigTransaction, decodeMultisig, decodeProposal, decodeVaultTransaction, describeChange, extensionNeeded,
  fetchPendingChanges, fetchReleases, fetchUpgradeAuthority, fetchVerification, findMultisigVaultPda, findReleasePda, getExtendProgramInstruction, getUpgradeProposalInstructions,
  MIN_EXTEND_BYTES, releaseView, SQUADS_V4_PROGRAM_ADDRESS, VERIFY_API_URL,
} from "../src/governance.js";
import { goldens, instructionView as kitView } from "./golden.js";
import { hex, plain } from "./helpers.js";
import { configBytes, fakeAccountsRpc, fixedAddress, NO_KEY, type Stored } from "./pool-fixture.js";

/** What the client returned for the same inputs. */
const g = goldens(new URL("./fixtures/parity/governance.json", import.meta.url));

const PROGRAM = VGACHA_PROGRAM_ADDRESS;
const enc = getAddressEncoder();
const utf8 = getUtf8Encoder();
/** An address named for what it is, the same on every run (the recorded outputs name some). */
const addr = (label: string) => fixedAddress(`governance: ${label}`);

// ------------------------------------------------------------------ Squads accounts, written by hand

/** A little Borsh writer. */
function writer() {
  const out: number[] = [];
  const le = (v: bigint, n: number) => { for (let i = 0; i < n; i++) { out.push(Number(v & 0xffn)); v >>= 8n; } };
  const w = {
    raw: (b: ArrayLike<number>) => { out.push(...Array.from(b)); return w; },
    u8: (v: number) => { out.push(v); return w; }, u16: (v: number) => { le(BigInt(v), 2); return w; }, u32: (v: number) => { le(BigInt(v), 4); return w; },
    u64: (v: bigint) => { le(v, 8); return w; }, i64: (v: bigint) => { le(BigInt.asUintN(64, v), 8); return w; },
    key: (a: Address) => w.raw(enc.encode(a)),
    bytes: () => Uint8Array.from(out),
  };
  return w;
}
const disc = (name: string) => sha256(utf8.encode(`account:${name}`) as Uint8Array).slice(0, 8);
const u64le = (n: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, n, true); return b; };
const squads = async (...seeds: Uint8Array[]) => (await getProgramDerivedAddress({ programAddress: SQUADS_V4_PROGRAM_ADDRESS, seeds })).at(0) as Address;
const proposalAt = (ms: Address, i: bigint) => squads(utf8.encode("multisig") as Uint8Array, enc.encode(ms) as Uint8Array, utf8.encode("transaction") as Uint8Array, u64le(i), utf8.encode("proposal") as Uint8Array);
const transactionAt = (ms: Address, i: bigint) => squads(utf8.encode("multisig") as Uint8Array, enc.encode(ms) as Uint8Array, utf8.encode("transaction") as Uint8Array, u64le(i));

function multisigBytes(f: { createKey: Address; configAuthority: Address; threshold: number; timeLock: number; index: bigint; stale: bigint; members: Address[] }) {
  const w = writer().raw(disc("Multisig")).key(f.createKey).key(f.configAuthority).u16(f.threshold).u32(f.timeLock).u64(f.index).u64(f.stale).u8(0).u8(254).u32(f.members.length);
  for (const m of f.members) w.key(m).u8(7);
  return w.bytes();
}
const STATUS = { draft: 0, active: 1, rejected: 2, approved: 3, executing: 4, executed: 5, cancelled: 6 } as const;
function proposalBytes(ms: Address, index: bigint, status: keyof typeof STATUS, timestamp: bigint, approved: Address[]) {
  const w = writer().raw(disc("Proposal")).key(ms).u64(index).u8(STATUS[status]);
  if (status !== "executing") w.i64(timestamp);
  w.u8(255).u32(approved.length);
  for (const a of approved) w.key(a);
  return w.u32(0).u32(0).bytes();
}
/** A vault transaction of `instructions`, compiled as Squads stores its message. */
function vaultTransactionBytes(ms: Address, creator: Address, index: bigint, instructions: Instruction[]) {
  const keys: Address[] = [];
  const at = (a: Address) => { let i = keys.indexOf(a); if (i < 0) { keys.push(a); i = keys.length - 1; } return i; };
  const compiled = instructions.map((ix) => ({ program: at(ix.programAddress), accounts: (ix.accounts ?? []).map((a) => at(a.address)), data: Uint8Array.from(ix.data ?? []) }));
  const w = writer().raw(disc("VaultTransaction")).key(ms).key(creator).u64(index).u8(255).u8(0).u8(253).u32(0).u8(1).u8(1).u8(keys.length - 1).u32(keys.length);
  for (const k of keys) w.key(k);
  w.u32(compiled.length);
  for (const c of compiled) { w.u8(c.program).u32(c.accounts.length).raw(c.accounts).u32(c.data.length).raw(c.data); }
  return w.u32(0).bytes();
}
function configTransactionBytes(ms: Address, creator: Address, index: bigint, member: Address) {
  return writer().raw(disc("ConfigTransaction")).key(ms).key(creator).u64(index).u8(255).u32(3)
    .u8(0).key(member).u8(7) // add_member
    .u8(2).u16(3) // change_threshold
    .u8(3).u32(604_800) // set_time_lock
    .bytes();
}

/** A multisig holding the admin role and the upgrade authority, with proposals of every kind. */
async function governed() {
  const m = new Map<string, Stored>();
  const ms = await addr("multisig"), creator = await addr("creator"), member = await addr("member"), newAdmin = await addr("new admin"), guardian = await addr("guardian");
  const keeper = await addr("keeper"), buffer = await addr("buffer"), spill = await addr("spill");
  const vault = await findMultisigVaultPda(ms);
  const squadsOwned = (data: Uint8Array): Stored => ({ owner: SQUADS_V4_PROGRAM_ADDRESS, data });
  m.set(ms, squadsOwned(multisigBytes({ createKey: creator, configAuthority: NO_KEY, threshold: 2, timeLock: 172_800, index: 6n, stale: 2n, members: [creator, member] })));
  const [config] = await findConfigPda();
  const current = decodePoolConfig(configBytes({ admin: vault, treasury: NO_KEY, priceAuthority: NO_KEY, premiumBps: 300, protocolFeeBps: 100, minValue: 5n, maxValue: 9n, paused: false, settingsVersion: 2 }));
  m.set(config, { owner: PROGRAM, data: configBytes({ admin: vault, treasury: NO_KEY, priceAuthority: NO_KEY, premiumBps: 300, protocolFeeBps: 100, minValue: 5n, maxValue: 9n, settingsVersion: 2 }) });
  const admin = createNoopSigner(vault);
  const strip = (ix: Instruction): Instruction => ({ ...ix, accounts: (ix.accounts ?? []).map((a) => ({ address: a.address, role: a.role })) });
  const settings = [
    getSetParamsInstruction({ admin, config, params: paramsOf(current, { premiumBps: 450, paused: true }), expectedVersion: 2 }),
    getSetGuardianInstruction({ admin, config, guardian }),
    getProposeAdminInstruction({ admin, config, newAdmin }),
    getSetKeeperInstruction({ admin, config, keeper, margin: 5n, shareBps: 120, allowanceMax: 9n }),
    getLiftFreezeInstruction({ admin, config, frozenUntil: 1_700_000_500n }),
  ].map(strip);
  const hash = hex(sha256(Uint8Array.of(1, 2, 3)));
  const upgrade = await getUpgradeProposalInstructions({ authority: vault, buffer, spill, releaseIndex: 0, version: "1.0.0", commit: "ab".repeat(20), binaryHash: hash, notes: "The first release" });
  const extend = await getExtendProgramInstruction({ payer: vault, bytes: 4 });
  const proposals: [bigint, keyof typeof STATUS, Uint8Array | null][] = [
    [1n, "approved", vaultTransactionBytes(ms, creator, 1n, settings)], // stale, approved: kept
    [2n, "active", vaultTransactionBytes(ms, creator, 2n, settings)], // stale, active: dropped
    [3n, "active", vaultTransactionBytes(ms, creator, 3n, [...upgrade.instructions, extend])],
    [4n, "approved", configTransactionBytes(ms, creator, 4n, member)],
    [5n, "approved", writer().raw(disc("Batch")).bytes()],
    [6n, "executed", vaultTransactionBytes(ms, creator, 6n, settings)],
  ];
  for (const [i, status, tx] of proposals) {
    m.set(await proposalAt(ms, i), squadsOwned(proposalBytes(ms, i, status, 1_700_000_000n + i, status === "approved" ? [creator, member] : [creator])));
    if (tx) m.set(await transactionAt(ms, i), squadsOwned(tx));
  }
  // The program's data account (authority: the vault) and the buffer, and a release the program recorded.
  const pd = new Uint8Array(45 + 1_000);
  new DataView(pd.buffer).setUint32(0, 3, true);
  pd[12] = 1;
  pd.set(enc.encode(vault), 13);
  m.set(await findProgramDataAddress(), { owner: BPF_LOADER_UPGRADEABLE_ADDRESS, data: pd });
  m.set(buffer, { owner: BPF_LOADER_UPGRADEABLE_ADDRESS, data: new Uint8Array(37 + 12_000) });
  const version = new Uint8Array(16); version.set(utf8.encode("0.9.0"));
  m.set(await findReleasePda(0), { owner: PROGRAM, data: new Uint8Array(getReleaseEncoder().encode({ index: 0, version, commit: new Uint8Array(20).fill(0xcd), binaryHash: new Uint8Array(32).fill(0xef), buffer, notes: "Earlier", recordedAt: 1_690_000_000n, recordedSlot: 5n, bump: 255 })) });
  return { m, ms, vault, buffer, spill, current, hash, member };
}

describe("governance, as the JavaScript client read it", () => {
  it("decodes Squads accounts as the client did", async () => {
    const { m, ms } = await governed();
    const data = m.get(ms)!.data;
    expect(plain(decodeMultisig(data))).toEqual(g("multisig"));
    for (const i of [1n, 4n, 6n]) {
      const p = m.get(await proposalAt(ms, i))!.data;
      expect(plain(decodeProposal(p))).toEqual(g(`proposal ${i}`));
    }
    const vt = m.get(await transactionAt(ms, 3n))!.data;
    // The client did not read the lookup tables. The rest is the same.
    const { addressTableLookups, ...decoded } = decodeVaultTransaction(vt);
    expect(addressTableLookups).toEqual([]);
    expect(plain(decoded)).toEqual(g("vault transaction 3"));
    const ct = m.get(await transactionAt(ms, 4n))!.data;
    expect(plain(decodeConfigTransaction(ct))).toEqual(g("config transaction 4"));
    expect(() => decodeMultisig(vt)).toThrow(/not a Squads Multisig/);
  });

  it("lists the same pending changes, described the same", async () => {
    const { m, ms, current } = await governed();
    const ours = await fetchPendingChanges({ rpc: fakeAccountsRpc(m), multisig: ms });
    expect(ours.partial).toBe(false);
    expect(ours.pending.map((p) => p.index)).toEqual(["1", "3", "4", "5"]);
    expect(plain(ours.pending)).toEqual(g("pending changes"));
    expect(plain(ours.multisig)).toEqual(g("pending changes: multisig"));
    const [settings, upgrade] = [ours.pending[0]!, ours.pending[1]!];
    expect(settings.stale && settings.executableAt === 1_700_000_001 + 172_800).toBe(true);
    expect(upgrade.undocumented).toBe(false);
    expect(ours.pending[3]!.opaque).toBe(true);
    // Each change in words, against the settings now.
    const lines = settings.actions.map((a) => describeChange(a, current));
    expect(lines).toEqual(g("pending changes: proposal 1 in words"));
    expect(lines[0]).toBe("changes the pool's parameters: depositors' premium (bps) 300 to 450, pauses the pool");
  });

  it("reads releases and the upgrade authority as the client did", async () => {
    const { m, buffer } = await governed();
    const rpc = fakeAccountsRpc(m);
    expect(plain(await fetchReleases(rpc))).toEqual(g("releases"));
    expect(await fetchUpgradeAuthority(rpc)).toBe(g("upgrade authority"));
    expect(await extensionNeeded(rpc, buffer)).toBe(g("extension needed"));
  });

  it("builds the same upgrade proposal and ExtendProgram, and hashes binaries the same", async () => {
    const { vault, buffer, spill, hash } = await governed();
    const args = { buffer, spill, releaseIndex: 3, version: "1.2.0", commit: "12".repeat(20), binaryHash: hash, notes: "Fixes" };
    const ours = await getUpgradeProposalInstructions({ authority: vault, ...args });
    expect(ours.instructions.map(kitView)).toEqual(g("upgrade proposal"));
    expect(ours.release).toBe(g("upgrade proposal: release"));
    expect(kitView(await getExtendProgramInstruction({ payer: vault, bytes: 50 }))).toEqual(g("ExtendProgram"));
    expect(new DataView(Uint8Array.from((await getExtendProgramInstruction({ payer: vault, bytes: 50 })).data!).buffer).getUint32(4, true)).toBe(MIN_EXTEND_BYTES);
    expect(await findMultisigVaultPda(vault, 2)).toBe(g("vault 2"));
    const so = Uint8Array.from([...Array.from({ length: 100 }, (_, i) => i + 1), 0, 0, 0]);
    expect(binaryHash(so)).toBe(g("binary hash"));
    const bufferData = Uint8Array.from([...new Uint8Array(37).fill(9), ...so]);
    expect(binaryHash(bufferData, { header: true })).toBe(g("binary hash, from a buffer"));
    expect(plain(releaseView({ version: Uint8Array.of(49, 0), commit: Uint8Array.of(1), binaryHash: Uint8Array.of(2), notes: "n" })))
      .toEqual(g("release view"));
    await expect(getUpgradeProposalInstructions({ authority: vault, ...args, commit: "xyz" })).rejects.toThrow(/commit/);
  });

  it("reads the source verification the upgrade authority recorded, as the client did", async () => {
    const authority = await addr("upgrade authority"), other = await addr("another signer");
    const rows = [
      { signer: other, is_verified: true, on_chain_hash: "aa", executable_hash: "aa", repo_url: "https://example.com/forged", commit: "1234567" },
      { signer: authority, is_verified: true, on_chain_hash: "bb", executable_hash: "bb", repo_url: "https://example.com/pool", commit: "abcdef1234", last_verified_at: "2026-11-01T00:00:00Z" },
    ];
    const asked: string[] = [];
    const answering = (body: unknown, ok = true) => (async (url: string) => { asked.push(url); return { ok, json: async () => body }; }) as unknown as typeof fetch;
    const ours = await fetchVerification(authority, { fetch: answering(rows) });
    expect(plain(ours)).toEqual(g("verification"));
    expect(ours).toEqual({ verified: true, repo: "https://example.com/pool", commit: "abcdef1234", onChainHash: "bb", checkedAt: "2026-11-01T00:00:00Z", signer: authority });
    expect(asked).toEqual([`${VERIFY_API_URL}/status-all/${PROGRAM}`]);
    // OtterSec names the repository with the commit appended: the repository alone.
    for (const url of ["https://example.com/pool/tree/abcdef1234", "https://example.com/pool/tree/abcdef1234/", "https://example.com/pool/"]) {
      expect((await fetchVerification(authority, { fetch: answering([{ ...rows[1], repo_url: url }]) }))?.repo).toBe("https://example.com/pool");
    }
    // A hash that differs from the build, or a commit that is not one: not verified, no commit.
    const mismatched = [{ ...rows[1], executable_hash: "cc", commit: "not a commit" }];
    expect(plain(await fetchVerification(authority, { fetch: answering(mismatched) })))
      .toEqual(g("verification, a hash that differs"));
    expect(await fetchVerification(authority, { fetch: answering(mismatched) })).toMatchObject({ verified: false, commit: null });
    // No record of the authority's own (only another signer's), no authority, an API error or a throw: null.
    expect(await fetchVerification(await addr("stranger"), { fetch: answering(rows) })).toBeNull();
    expect(await fetchVerification(null, { fetch: answering(rows) })).toBeNull();
    expect(await fetchVerification(authority, { fetch: answering(rows, false) })).toBeNull();
    expect(await fetchVerification(authority, { fetch: (async () => { throw new Error("down"); }) as unknown as typeof fetch })).toBeNull();
    // An API that never answers: null after the timeout.
    const hanging = ((_: string, init: { signal: AbortSignal }) => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))))) as unknown as typeof fetch;
    expect(await fetchVerification(authority, { fetch: hanging, timeoutMs: 20 })).toBeNull();
  });

  it("flags an instruction naming accounts from a lookup table, and a loader Close, as undocumented", async () => {
    const { m, ms, vault } = await governed();
    const programData = await findProgramDataAddress();
    const table = await addr("lookup table");
    // Static keys: the vault, the loader, the program's data. Index 3 and 4 come from the lookup table.
    const keys = [vault, BPF_LOADER_UPGRADEABLE_ADDRESS, programData];
    const w = writer().raw(disc("VaultTransaction")).key(ms).key(ms).u64(7n).u8(255).u8(0).u8(253).u32(0).u8(1).u8(1).u8(keys.length - 1).u32(keys.length);
    for (const k of keys) w.key(k);
    // An Upgrade whose program, buffer and spill are in the table. Read without it, it would look like a harmless "loader" instruction.
    const hidden = Uint8Array.of(3, 0, 0, 0);
    w.u32(1).u8(1).u32(7).raw([2, 3, 4, 4, 0, 0, 0]).u32(hidden.length).raw(hidden);
    w.u32(1).key(table).u32(2).raw([0, 1]).u32(0);
    const data = w.bytes();
    const vt = decodeVaultTransaction(data);
    expect(vt.addressTableLookups).toEqual([{ accountKey: table, writableIndexes: [0, 1], readonlyIndexes: [] }]);
    m.set(await proposalAt(ms, 7n), { owner: SQUADS_V4_PROGRAM_ADDRESS, data: proposalBytes(ms, 7n, "active", 1_700_000_007n, [vault]) });
    m.set(await transactionAt(ms, 7n), { owner: SQUADS_V4_PROGRAM_ADDRESS, data });
    // A loader Close of the program's data, all static.
    const close = writer().raw(disc("VaultTransaction")).key(ms).key(ms).u64(8n).u8(255).u8(0).u8(253).u32(0).u8(1).u8(1).u8(3).u32(4)
      .key(vault).key(BPF_LOADER_UPGRADEABLE_ADDRESS).key(programData).key(PROGRAM)
      .u32(1).u8(1).u32(4).raw([2, 0, 0, 3]).u32(4).raw([5, 0, 0, 0]).u32(0).bytes();
    m.set(await proposalAt(ms, 8n), { owner: SQUADS_V4_PROGRAM_ADDRESS, data: proposalBytes(ms, 8n, "active", 1_700_000_008n, [vault]) });
    m.set(await transactionAt(ms, 8n), { owner: SQUADS_V4_PROGRAM_ADDRESS, data: close });
    // The same Close naming no program, which the loader takes for a buffer only.
    const spare = writer().raw(disc("VaultTransaction")).key(ms).key(ms).u64(9n).u8(255).u8(0).u8(253).u32(0).u8(1).u8(1).u8(2).u32(3)
      .key(vault).key(BPF_LOADER_UPGRADEABLE_ADDRESS).key(programData)
      .u32(1).u8(1).u32(3).raw([2, 0, 0]).u32(4).raw([5, 0, 0, 0]).u32(0).bytes();
    m.set(await proposalAt(ms, 9n), { owner: SQUADS_V4_PROGRAM_ADDRESS, data: proposalBytes(ms, 9n, "active", 1_700_000_009n, [vault]) });
    m.set(await transactionAt(ms, 9n), { owner: SQUADS_V4_PROGRAM_ADDRESS, data: spare });
    const { pending } = await fetchPendingChanges({ rpc: fakeAccountsRpc(m), multisig: ms });
    const buffer = pending.find((p) => p.index === "9")!;
    expect(buffer).toMatchObject({ opaque: false, undocumented: false });
    expect(buffer.actions[0]).toEqual({ kind: "close_buffer", account: programData, recipient: vault });
    expect(describeChange(buffer.actions[0])).toBeNull();
    const opaque = pending.find((p) => p.index === "7")!;
    expect(opaque).toMatchObject({ opaque: true, undocumented: true });
    expect(opaque.actions[0]!.kind).toBe("opaque");
    expect(describeChange(opaque.actions[0])).toMatch(/review it by hand/);
    const closing = pending.find((p) => p.index === "8")!;
    expect(closing).toMatchObject({ opaque: false, undocumented: true });
    expect(closing.actions[0]).toMatchObject({ kind: "close", account: programData, recipient: vault, program: PROGRAM });
    expect(describeChange(closing.actions[0])).toMatch(/can no longer run/);
  });

  it("reads only the latest proposals when the RPC refuses the scan, and says so", async () => {
    const { m, ms } = await governed();
    const rpc = fakeAccountsRpc(m) as unknown as Record<string, unknown>;
    const refusing = { ...rpc, getProgramAccounts: () => ({ send: async () => { throw new Error("scan refused"); } }) };
    const got = await fetchPendingChanges({ rpc: refusing as never, multisig: ms, recent: 3 });
    expect(got.partial).toBe(true);
    expect(got.pending.map((p) => p.index)).toEqual(["4", "5"]);
  });

  it("reads every proposal when the RPC refuses the scan of a multisig with only a few, and says nothing is missing", async () => {
    const { m, ms } = await governed();
    const rpc = fakeAccountsRpc(m) as unknown as Record<string, unknown>;
    const refusing = { ...rpc, getProgramAccounts: () => ({ send: async () => { throw new Error("scan refused"); } }) };
    const scanned = await fetchPendingChanges({ rpc: fakeAccountsRpc(m), multisig: ms });
    const got = await fetchPendingChanges({ rpc: refusing as never, multisig: ms });
    expect(got.partial).toBe(false);
    expect(got.pending.map((p) => p.index)).toEqual(scanned.pending.map((p) => p.index));
  });
});
