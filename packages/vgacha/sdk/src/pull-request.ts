/**
 * PullRequest reads that accept an account still at an older, shorter layout.
 * The program grows such accounts (`grow_account`) and reads the fields they
 * lack as zero, so the SDK pads their bytes the same way before decoding.
 */
import { fetchEncodedAccount, type Address, type FetchAccountConfig, type GetAccountInfoApi, type MaybeAccount, type Rpc } from "@solana/kit";
import { VGachaError } from "./errors.js";
import { getPullRequestDecoder, getPullRequestSize, PULL_REQUEST_DISCRIMINATOR, type PullRequest } from "./generated/accounts/index.js";
import { VGACHA_PROGRAM_ADDRESS } from "./generated/programs/index.js";

/** Decode a PullRequest's bytes, a shorter (older) layout padded with zeros. */
export function decodePullRequestData(data: Uint8Array): PullRequest {
  const size = getPullRequestSize();
  if (data.length >= size) return getPullRequestDecoder().decode(data);
  const full = new Uint8Array(size);
  full.set(data);
  return getPullRequestDecoder().decode(full);
}

/**
 * fetchMaybePullRequest, for an account at any layout the program can read.
 * Throws NOT_A_POOL_ACCOUNT for an account that is not a pull request of the
 * program (`programAddress`, default the VGacha program), such as another
 * program's account or one with another kind's discriminator.
 */
export async function fetchMaybePullRequestAnyLayout(
  rpc: Rpc<GetAccountInfoApi>, address: Address, config: FetchAccountConfig & { programAddress?: Address } = {},
): Promise<MaybeAccount<PullRequest>> {
  const { programAddress = VGACHA_PROGRAM_ADDRESS, ...fetchConfig } = config;
  const acc = await fetchEncodedAccount(rpc, address, fetchConfig);
  if (!acc.exists) return acc;
  if (acc.programAddress !== programAddress || acc.data.length < 8 || !PULL_REQUEST_DISCRIMINATOR.every((b, i) => acc.data[i] === b)) {
    throw new VGachaError("NOT_A_POOL_ACCOUNT", `${address} is not a pull request of ${programAddress}`);
  }
  return { ...acc, data: decodePullRequestData(acc.data) };
}
