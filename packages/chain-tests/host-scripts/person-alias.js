// A product script for `truapi-host signing-host --script`, run as the personhood product
// `peopl.<tld>`, which binds and uses its Resources alias the way the personhood app does.
// PERSON_ALIAS_STEP=bind binds the product's account 0 to the person's alias with
// `People.set_alias_account`, proved by the host with the person's key. PERSON_ALIAS_STEP=unset
// sends `People.unset_alias_account` as that alias from the bound account. Prints one
// `{"personAlias": …}` line.

import { AccountId, createClient } from "polkadot-api";
import { getAccountsProvider, getHostProvider } from "@parity/product-sdk/host";
import { PERSONHOOD_CONTEXT_INDEX, peopleRing, withAsPerson } from "@parity/product-sdk/individuality";
import { hostPersonhoodProver } from "@parity/product-sdk/individuality/host";
import { formatDispatchError, submitAndWatch } from "@parity/product-sdk-tx";

const step = process.env.PERSON_ALIAS_STEP;
const genesis = process.env.PEOPLE_GENESIS;
const product = host.productId;

const accounts = await getAccountsProvider();
const account = await accounts.getProductAccount(product, 0).match(
  (value) => value,
  (error) => {
    throw new Error(`the host did not return ${product}/0: ${JSON.stringify(error)}`);
  },
);
const address = AccountId().dec(account.publicKey);
const client = createClient(await getHostProvider(genesis));
const api = client.getUnsafeApi();
const signer = accounts.getProductAccountSigner(account);
// Inside the test's limit for the whole run, so a transaction that never lands fails with its own error.
const submitOptions = { waitFor: "best-block", timeoutMs: 150_000 };

let submission;
if (step === "bind") {
  const prover = hostPersonhoodProver(accounts);
  const ring = { key: "full", owner: product, ring: peopleRing(genesis) };
  const context = { productId: product, suffix: { tag: "Index", value: PERSONHOOD_CONTEXT_INDEX.resources } };
  const { number } = await client.getFinalizedBlock();
  submission = submitAndWatch(
    api.tx.People.set_alias_account({ account: address, call_valid_at: number }),
    withAsPerson(signer, { tag: "AliasWithProof", createProof: (message) => prover.prove(ring, context, message) }),
    submitOptions,
  );
} else if (step === "unset") {
  submission = submitAndWatch(
    api.tx.People.unset_alias_account(),
    withAsPerson(signer, { tag: "AliasWithAccount" }),
    submitOptions,
  );
} else {
  throw new Error(`PERSON_ALIAS_STEP is ${step}, not bind or unset`);
}

const result = await submission;
client.destroy();
if (!result.ok) throw result.error;
console.log(
  JSON.stringify({
    personAlias: {
      address,
      block: result.value.block.number,
      error: result.value.ok ? undefined : formatDispatchError(result.value),
    },
  }),
);
