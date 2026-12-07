// The scripts' link to the chain, on Solana Kit and the VGacha SDK: an RPC
// and the SDK's sender (createSender: each transaction simulated, its limits
// set from the measurement, version 1 unless asked for 0), keys read from
// Solana CLI keypair files as Kit signers, and the few reads every script
// repeats (an account's bytes, a balance, a landed transaction).
import crypto from "node:crypto";
import fs from "node:fs";
import {
  createKeyPairSignerFromBytes, createSolanaRpc, createSolanaRpcSubscriptions, getAddressDecoder, getBase64Decoder, getBase64Encoder,
} from "./kit.mjs";
import { system } from "./programs.mjs";
import { createSender, READ_TRANSACTION } from "./sdk.mjs";

const b64 = getBase64Encoder();
const b64text = getBase64Decoder();
/** Base64 text as bytes. */
export const fromBase64 = (text) => new Uint8Array(b64.encode(text));
/** Bytes as base64 text. */
export const toBase64 = (bytes) => b64text.decode(Uint8Array.from(bytes));
/** Bytes as hex. */
export const hex = (bytes) => Buffer.from(bytes).toString("hex");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const LAMPORTS_PER_SOL = 1_000_000_000n;

/** The 64 bytes of a Solana CLI keypair file. */
export const keyBytes = (file) => Uint8Array.from(JSON.parse(fs.readFileSync(file, "utf8")));
/** A Solana CLI keypair file as a Kit signer. */
export const signerFromFile = (file) => createKeyPairSignerFromBytes(keyBytes(file));
/** A fresh Ed25519 keypair as a Solana CLI file holds it: 64 bytes, the seed then the public key. */
export function newSecretKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const seed = Buffer.from(privateKey.export({ format: "jwk" }).d, "base64url");
  const pub = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  return Uint8Array.from([...seed, ...pub]);
}
/** The address of 64 secret-key bytes (their public half). */
export const addressOfSecret = (bytes) => getAddressDecoder().decode(Uint8Array.from(bytes).subarray(32, 64));
/** 64 secret-key bytes as a Kit signer. */
export const signerFromBytes = (bytes) => createKeyPairSignerFromBytes(Uint8Array.from(bytes));

/**
 * An RPC and the SDK's sender for `url`. With `ws` (a WebSocket URL, or
 * true to derive it from `url`), sends are confirmed through subscriptions;
 * otherwise by polling.
 */
export function connect(url, { ws = null } = {}) {
  const rpc = createSolanaRpc(url);
  const wsUrl = ws === true ? url.replace(/^http/, "ws").replace(/:8899\b/, ":8900") : ws;
  const rpcSubscriptions = wsUrl ? createSolanaRpcSubscriptions(wsUrl) : undefined;
  return { url, rpc, rpcSubscriptions, send: createSender({ rpc, rpcSubscriptions }) };
}

/** An account as the scripts read it: its owner program, lamports, bytes and size; null when missing. */
const accountOf = (address, v) => (v ? { address, programAddress: v.owner, owner: v.owner, lamports: BigInt(v.lamports), data: fromBase64(v.data[0]), executable: !!v.executable, space: Number(v.space ?? 0) } : null);

/** One account, or null. */
export async function readAccount(rpc, address, { commitment = "confirmed", dataSlice } = {}) {
  const r = await rpc.getAccountInfo(address, { encoding: "base64", commitment, ...(dataSlice ? { dataSlice } : {}) }).send();
  return accountOf(address, r.value);
}

/** Accounts read 100 a call, each an account or null. */
export async function readAccounts(rpc, addresses, { commitment = "confirmed", dataSlice } = {}) {
  const out = [];
  for (let i = 0; i < addresses.length; i += 100) {
    const part = addresses.slice(i, i + 100);
    const r = await rpc.getMultipleAccounts(part, { encoding: "base64", commitment, ...(dataSlice ? { dataSlice } : {}) }).send();
    r.value.forEach((v, j) => out.push(accountOf(part[j], v)));
  }
  return out;
}

/** A balance in lamports (bigint). */
export async function balanceOf(rpc, address, commitment = "confirmed") {
  return BigInt((await rpc.getBalance(address, { commitment }).send()).value);
}

/** Wait until `signature` reaches confirmed (or throws with its error). */
export async function confirmed(rpc, signature, { tries = 120, waitMs = 500 } = {}) {
  for (let i = 0; i < tries; i++) {
    const { value: [s] } = await rpc.getSignatureStatuses([signature], { searchTransactionHistory: true }).send();
    if (s?.err) throw new Error(`${signature} failed: ${JSON.stringify(s.err, (_, v) => (typeof v === "bigint" ? String(v) : v))}`);
    if (s?.confirmationStatus === "confirmed" || s?.confirmationStatus === "finalized") return signature;
    await sleep(waitMs);
  }
  throw new Error(`${signature} did not confirm`);
}

/** An airdrop of `lamports` (local validator, devnet), confirmed. */
export async function airdrop(rpc, address, lamports) {
  return confirmed(rpc, await rpc.requestAirdrop(address, BigInt(lamports)).send());
}

/** The System program's transfer of `lamports` from `from` (a signer) to `to`. */
export const transferSol = (from, to, lamports) => system.getTransferSolInstruction({ source: from, destination: to, amount: BigInt(lamports) });

/** A landed transaction as `json` (its logs, its version), read until the RPC serves it. */
export async function landed(rpc, signature, { tries = 30 } = {}) {
  for (let i = 0; i < tries; i++) {
    const tx = await rpc.getTransaction(signature, { ...READ_TRANSACTION, encoding: "json" }).send();
    if (tx) return tx;
    await sleep(300);
  }
  throw new Error(`${signature} not found`);
}

/**
 * `instructions` with each signing account that one of `signers` holds
 * given that signer (the SDK leaves an authority a multisig's vault signs for
 * without one, and when it is sent directly, the key signs it here).
 */
export const withSigners = (instructions, signers) => {
  const by = new Map(signers.map((s) => [s.address, s]));
  return instructions.map((ix) => ({ ...ix, accounts: (ix.accounts ?? []).map((a) => (a.role >= 2 && by.has(a.address) ? { ...a, signer: by.get(a.address) } : a)) }));
};

/** JSON of anything, bigints as their digits and bytes as hex. */
export const jsonOf = (v) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? String(x) : x instanceof Uint8Array ? hex(x) : x));
