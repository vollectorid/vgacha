/**
 * Helpers for the admin, covering set_params arguments built from the current
 * settings, the collections never to admit, and the input a new VRF key
 * proves.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { getAddressEncoder, type Address } from "@solana/kit";
import { VGACHA_PROGRAM_ADDRESS } from "./generated/programs/index.js";
import type { Config } from "./generated/accounts/index.js";
import type { ParamsArgs } from "./generated/types/index.js";

/**
 * set_params Params from a decoded Config, which are the current parameters
 * with `changes` applied, so fields not touched keep their values.
 */
export function paramsOf(config: Config, changes: Partial<ParamsArgs> = {}): ParamsArgs {
  return {
    treasury: config.treasury, priceAuthority: config.priceAuthority, premiumBps: config.premiumBps, protocolFeeBps: config.protocolFeeBps,
    minValue: config.minValue, maxValue: config.maxValue, fulfillTimeoutSecs: config.fulfillTimeoutSecs, paused: config.paused,
    minFreeCollectibles: config.minFreeCollectibles, minEntryValue: config.minEntryValue, ...changes,
  };
}

/**
 * The set_params arguments, which are paramsOf(config, changes) and the settings version
 * they are based on (the program refuses them with StaleSettings if the
 * settings changed since).
 */
export function setParamsArgs(config: Config, changes: Partial<ParamsArgs> = {}): { params: ParamsArgs; expectedVersion: number } {
  return { params: paramsOf(config, changes), expectedVersion: config.settingsVersion };
}

/**
 * Collections that must never be admitted, because they are not collectibles (for
 * example interchangeable membership passes priced at a floor). The program
 * refuses any collection not admitted; this list stops one being admitted by
 * mistake (check it with isNeverAdmitted before building allow_collection).
 */
export const NEVER_ADMIT: Readonly<Record<string, string>> = Object.freeze({
  CGq5TajpcznCwkwXp5u99Tv1CmU2Hkb5pEajHxkMn63n: "Collector Crypt's membership passes",
});

/** Why `collection` must never be admitted (NEVER_ADMIT), or null. */
export const isNeverAdmitted = (collection: Address): string | null => NEVER_ADMIT[collection] ?? null;

/** The program's VRF_KEY_DOMAIN, the domain of the message a new VRF key proves when it is set. */
export const VRF_KEY_DOMAIN = new TextEncoder().encode("vgacha-vrf-key-v1");

/**
 * The input a VRF key must prove to be set (initialize, set_vrf_key), as the
 * program builds it: sha256(VRF_KEY_DOMAIN || program address || key). Prove
 * it with the key's secret (`prove(secret, vrfKeyAlpha(publicKey)).proof`,
 * from `@vollectorid/vgacha-sdk/prover`).
 */
export function vrfKeyAlpha(publicKey: Uint8Array, programAddress: Address = VGACHA_PROGRAM_ADDRESS): Uint8Array {
  const key = getAddressEncoder().encode(programAddress);
  const message = new Uint8Array(VRF_KEY_DOMAIN.length + 32 + publicKey.length);
  message.set(VRF_KEY_DOMAIN);
  message.set(key, VRF_KEY_DOMAIN.length);
  message.set(publicKey, VRF_KEY_DOMAIN.length + 32);
  return sha256(message);
}
