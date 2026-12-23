/**
 * The RFC-0022 keys truapi derives for a person from their root entropy
 * (`truapi::host_logic::product_account`). The truapi-host CLI attests the
 * identity account, so the tests must sign and prove with these keys too.
 * Pinned to truapi's own vectors in tests/unit/truapi-identity.test.ts.
 */
import { blake2b } from "@noble/hashes/blake2.js";
import { HDKD, getPublicKey, secretFromSeed, sign } from "@scure/sr25519";
import { entropyToMiniSecret } from "@polkadot-labs/hdkd-helpers";
import { AccountId, str } from "@polkadot-api/substrate-bindings";
import { PERSONHOOD_PRODUCT_NAME, contextSuffixBytes } from "@parity/product-sdk-individuality";

const blake2b256 = (message: Uint8Array, key?: Uint8Array) =>
  blake2b(message, { dkLen: 32, ...(key ? { key } : {}) });

/** A Substrate junction's 32-byte chain code: its SCALE string, padded or hashed. */
function chainCode(junction: string): Uint8Array {
  const encoded = str.enc(junction);
  if (encoded.length > 32) return blake2b256(encoded);
  const code = new Uint8Array(32);
  code.set(encoded);
  return code;
}

const indexBytes = (value: number) => contextSuffixBytes({ tag: "Index", value });

/** The personhood product's id: it owns the identity account and the ring-VRF keys. */
export const personhoodProductId = (networkSuffix: string) => `${PERSONHOOD_PRODUCT_NAME}.${networkSuffix}`;

export interface IdentityKey {
  secretKey: Uint8Array;
  publicKey: Uint8Array;
  address: string;
  sign: (message: Uint8Array) => Uint8Array;
}

/** The `//product//<productId>` hard secret of `entropy`, which every account of that product derives from. */
export function deriveProductSecret(entropy: Uint8Array, productId: string): Uint8Array {
  let secret: Uint8Array = secretFromSeed(entropyToMiniSecret(entropy));
  for (const junction of ["product", productId]) {
    secret = HDKD.secretHard(secret, chainCode(junction));
  }
  return secret;
}

/** Product account `index` under a product secret: its soft `index_bytes(index)`. */
export function deriveProductAccount(secret: Uint8Array, index: number): IdentityKey {
  const secretKey = HDKD.secretSoft(secret, indexBytes(index));
  const publicKey = getPublicKey(secretKey);
  return {
    secretKey,
    publicKey,
    address: AccountId().dec(publicKey),
    sign: (message) => sign(secretKey, message),
  };
}

/** `//product//<productId>` hard, then the soft `index_bytes(index)`: a product account truapi derives. */
export function productAccountKey(entropy: Uint8Array, productId: string, index: number): IdentityKey {
  return deriveProductAccount(deriveProductSecret(entropy, productId), index);
}

/** The `peopl.<suffix>` product account at index 0: the person's identity account (RFC-0028). */
export function identityKey(entropy: Uint8Array, networkSuffix: string): IdentityKey {
  return productAccountKey(entropy, personhoodProductId(networkSuffix), 0);
}

/** Ring-VRF entropy of the person's `index`th member key under `peopl.<suffix>`. */
function ringEntropyAt(entropy: Uint8Array, networkSuffix: string, index: number): Uint8Array {
  const root = blake2b256(entropy, new TextEncoder().encode("ring-vrf"));
  const domain = blake2b256(root, chainCode(personhoodProductId(networkSuffix)));
  return blake2b256(domain, indexBytes(index));
}

export const liteRingEntropy = (entropy: Uint8Array, networkSuffix: string) =>
  ringEntropyAt(entropy, networkSuffix, 1);

type PersonCreds = { entropy: Uint8Array; networkSuffix: string };

export const personKey = (creds: PersonCreds) => identityKey(creds.entropy, creds.networkSuffix);

export const personRingEntropy = (creds: PersonCreds) =>
  liteRingEntropy(creds.entropy, creds.networkSuffix);
