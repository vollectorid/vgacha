// A version 1 and a version 0 transaction of the real program, end to end,
// on a local validator (solana-test-validator, Agave 4.3) with the program
// deployed upgradeable and the admin key as its upgrade authority: the pool
// is created at version 1 (the root and first page made in the same
// transaction), its guardian set at version 0, its settings changed at
// version 1 with a priority fee as a total, each sent and confirmed through
// the SDK's sender and read back at the version it was sent.
//
//   solana-test-validator --reset --upgradeable-program <program id> vgacha.so <admin> --mint <admin>
//   SDK_VALIDATOR=http://127.0.0.1:8899 SDK_VALIDATOR_ADMIN=admin.json npx vitest run test/validator.test.ts
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  createKeyPairSignerFromBytes, createSolanaRpc, createSolanaRpcSubscriptions, generateKeyPairSigner, type Signature,
} from "@solana/kit";
import { getInitializeMint2Instruction, getMintSize, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import {
  createAccountInstruction, createSender, fetchPool, findConfigPda, findProgramDataAddress, VGACHA_PROGRAM_ADDRESS, getInitializeInstructionAsync,
  getPageSize, getRootSize, getSetGuardianInstruction, getSetParamsInstruction, MAX_COMPUTE_UNITS, MAX_LOADED_DATA, paramsOf, READ_TRANSACTION, rentExemptMinimum,
  vrfKeyAlpha,
} from "../src/index.js";
import { prove, vrfPublicKey } from "../src/prover.js";
import { decodeWire } from "./send-fixture.js";

const RPC = process.env.SDK_VALIDATOR;
const WS = RPC?.replace(/^http/, "ws").replace(":8899", ":8900");
const USD = 1_000_000n;

describe.skipIf(!RPC)("the real program on a local validator, at both versions", () => {
  it("creates the pool at version 1, sets its guardian at version 0, changes its settings at version 1", async () => {
    const rpc = createSolanaRpc(RPC!);
    const send = createSender({ rpc, rpcSubscriptions: createSolanaRpcSubscriptions(WS!) });
    const admin = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(process.env.SDK_VALIDATOR_ADMIN!, "utf8"))));
    const readBack = async (signature: Signature) => {
      const tx = await rpc.getTransaction(signature, { ...READ_TRANSACTION, encoding: "json" }).send();
      expect(tx?.meta?.err ?? null).toBeNull();
      return tx!;
    };

    // The pool's USDC mint (6 decimals), at version 1.
    const mint = await generateKeyPairSigner();
    const mintSig = await send([
      createAccountInstruction(admin, mint, await rentExemptMinimum(rpc, getMintSize()), getMintSize(), TOKEN_PROGRAM_ADDRESS),
      getInitializeMint2Instruction({ mint: mint.address, decimals: 6, mintAuthority: admin.address, freezeAuthority: null }),
    ], admin);
    expect((await readBack(mintSig)).version).toBe(1);

    // initialize at version 1: the root and the first page, too large for a CPI, made in the same transaction.
    const [root, page0] = [await generateKeyPairSigner(), await generateKeyPairSigner()];
    const secret = crypto.getRandomValues(new Uint8Array(32));
    const key = vrfPublicKey(secret);
    const params = {
      treasury: admin.address, priceAuthority: admin.address, premiumBps: 500, protocolFeeBps: 200, minValue: USD, maxValue: 100_000n * USD,
      fulfillTimeoutSecs: 60n, paused: false, minFreeCollectibles: 1, minEntryValue: 10n * USD,
    };
    const init = await send([
      createAccountInstruction(admin, root, await rentExemptMinimum(rpc, getRootSize()), getRootSize(), VGACHA_PROGRAM_ADDRESS),
      createAccountInstruction(admin, page0, await rentExemptMinimum(rpc, getPageSize()), getPageSize(), VGACHA_PROGRAM_ADDRESS),
      await getInitializeInstructionAsync({
        admin, root: root.address, page0: page0.address, usdcMint: mint.address, programData: await findProgramDataAddress(),
        params, vrfPublicKey: key, pageSlots: 4096, vrfKeyProof: prove(secret, vrfKeyAlpha(key)).proof,
      }),
    ], admin);
    const initTx = await readBack(init);
    expect(initTx.version).toBe(1);
    // Its limits came from simulating it, so they cover what it used and stay under the ceilings a send declares while measuring.
    const declared = decodeWire((await rpc.getTransaction(init, { ...READ_TRANSACTION, encoding: "base64" }).send())!.transaction[0]);
    expect(declared.units).toBeGreaterThanOrEqual(Number(initTx.meta!.computeUnitsConsumed));
    expect(declared.units).toBeLessThan(MAX_COMPUTE_UNITS);
    expect(declared.data).toBeLessThan(MAX_LOADED_DATA);
    const pool = await fetchPool(rpc);
    expect([pool.config.admin, pool.config.root, pool.config.usdcMint]).toEqual([admin.address, root.address, mint.address]);

    // set_guardian at version 0 (Compute Budget instructions, as a Squads vault or a Ledger signs it).
    const [config] = await findConfigPda();
    const guardian = await generateKeyPairSigner();
    const guard = await send([getSetGuardianInstruction({ admin, config, guardian: guardian.address })], admin, { version: 0, priorityFee: 1_000 });
    const guardTx = await readBack(guard);
    expect(guardTx.version).toBe(0);
    expect(guardTx.transaction.message.accountKeys).toContain("ComputeBudget111111111111111111111111111111");
    expect((await fetchPool(rpc)).config.guardian).toBe(guardian.address);

    // set_params at version 1, a priority fee of 7,000 lamports in all in the message's config.
    const before = (await fetchPool(rpc)).config;
    const change = await send([getSetParamsInstruction({ admin, config, params: paramsOf(before, { premiumBps: 450 }), expectedVersion: before.settingsVersion })], admin, { priorityFeeLamports: 7_000n });
    const changeTx = await readBack(change);
    expect(changeTx.version).toBe(1);
    expect(changeTx.transaction.message.accountKeys).not.toContain("ComputeBudget111111111111111111111111111111");
    // The base fee (one signature) and the priority fee declared.
    expect(changeTx.meta!.fee).toBe(5_000n + 7_000n);
    expect((await fetchPool(rpc)).config.premiumBps).toBe(450);

    // A version 1 transaction read as only version 0 is refused (-32015), so every read takes version 1.
    await expect(rpc.getTransaction(change, { commitment: "confirmed", maxSupportedTransactionVersion: 0, encoding: "json" }).send()).rejects.toThrow();
  });
});
