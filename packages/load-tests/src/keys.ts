import { signupAccountIndex } from "@jollity/protocol/src/config";
import { blake2b256, entropyToMnemonic, mnemonicToEntropy, ss58Address } from "@polkadot-labs/hdkd-helpers";
import { getPublicKey } from "@scure/sr25519";
import { deriveProductAccount, deriveProductSecret } from "@pop-e2e/chain-tests/src/lib/truapi-identity.js";

/** A bot's game account: product account of the bot's own host wallet. */
export interface Player {
  index: number;
  publicKey: Uint8Array;
  address: string;
}

/** Player `index` with sr25519 secret key `secretKey`. */
export function playerFromSecret(index: number, secretKey: Uint8Array): Player {
  const publicKey = getPublicKey(secretKey);
  return { index, publicKey, address: ss58Address(publicKey) };
}

/** Host `host`'s wallet: one per truapi-host, as a phone has one. */
export function hostMnemonic(seed: string, host: number): string {
  return entropyToMnemonic(blake2b256(new TextEncoder().encode(`${seed}/host/${host}`)).slice(0, 16));
}

/** The app's sign-up account of `productId` in host `host`'s wallet, the account that host signs with. */
export function hostPlayer(seed: string, productId: string, host: number): Player {
  const secret = deriveProductSecret(mnemonicToEntropy(hostMnemonic(seed, host)), productId);
  return playerFromSecret(host, deriveProductAccount(secret, signupAccountIndex()).secretKey);
}
