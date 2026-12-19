/**
 * A full person's alias as the personhood product uses it: the host proves with the person's key
 * to bind the product's account 0 to the person's Resources alias through
 * `People.set_alias_account` (`AsPerson` with a proof), and the bound account then sends
 * `People.unset_alias_account` as that alias (`AsPerson` with the account). A runtime that stops
 * accepting either origin, or the context the personhood product binds in, fails here.
 *
 * Fork only: the person is made through a root call sent with //Alice's sudo key, so it runs only
 * when `testAccountUri` is set.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { AccountId, type PolkadotClient } from "polkadot-api";
import { toHex } from "polkadot-api/utils";
import { mnemonicToEntropy } from "@polkadot-labs/hdkd-helpers";
import { personhoodContext } from "@parity/product-sdk-individuality";
import { createPeopleClient, type PeopleApi } from "../lib/client.js";
import { assertChainHealthy } from "../lib/chain-cascade.js";
import { ensureFullPerson } from "../lib/full-person.js";
import { networkSuffix, runPersonAliasStep } from "../lib/truapi-host.js";
import { identityKey, type IdentityKey } from "../lib/truapi-identity.js";
import { getNetworkConfig } from "../config/networks.js";

const STEP_TIMEOUT_MS = 240_000;

describe.skipIf(!getNetworkConfig().testAccountUri || !getNetworkConfig().features.identity)(
  "Full person alias (fork)",
  () => {
    let mnemonic: string;
    let genesis: string;
    /** The personhood product's account 0, which truapi derives from the mnemonic. */
    let account: IdentityKey;
    let peopleClient: PolkadotClient | undefined;
    let peopleApi: PeopleApi | undefined;

    beforeAll(async () => {
      assertChainHealthy("people");
      ({ client: peopleClient, api: peopleApi } = createPeopleClient(getNetworkConfig().people.ws));
      ({ genesisHash: genesis } = await peopleClient.getChainSpecData());
      mnemonic = await ensureFullPerson();
      account = identityKey(mnemonicToEntropy(mnemonic), networkSuffix());
    }, 600_000);

    afterAll(() => {
      peopleClient?.destroy();
    });

    it(
      "binds the personhood product's account to the person's Resources alias",
      async () => {
        const api = peopleApi!;
        await runPersonAliasStep(mnemonic, "bind", genesis, STEP_TIMEOUT_MS);

        await vi.waitFor(
          async () => {
            const binding = await api.query.People.AccountToAlias.getValue(account.address);
            expect(binding?.ca.context).toBe(toHex(personhoodContext(networkSuffix(), "resources")));
            // The expected context and the script's both come from product-sdk's table, so a wrong
            // index there would still pass the check above. The check below rejects the Score and
            // PeopleAirdrops contexts, which the runtime also accepts.
            expect([
              await api.constants.Score.score_context(),
              await api.constants.PeopleAirdrops.people_airdrops_context(),
            ]).not.toContain(binding?.ca.context);
            const owner = await api.query.People.AliasToAccount.getValue(binding!.ca);
            expect(owner && AccountId().enc(owner)).toEqual(account.publicKey);
          },
          { timeout: 120_000, interval: 3_000 },
        );
      },
      STEP_TIMEOUT_MS + 180_000,
    );

    it(
      "sends a call as the alias from the bound account",
      async () => {
        const api = peopleApi!;
        const binding = await api.query.People.AccountToAlias.getValue(account.address);
        if (!binding) throw new Error(`${account.address} isn't bound to an alias`);

        await runPersonAliasStep(mnemonic, "unset", genesis, STEP_TIMEOUT_MS);

        await vi.waitFor(
          async () => {
            expect(await api.query.People.AccountToAlias.getValue(account.address)).toBeUndefined();
            expect(await api.query.People.AliasToAccount.getValue(binding.ca)).toBeUndefined();
          },
          { timeout: 120_000, interval: 3_000 },
        );
      },
      STEP_TIMEOUT_MS + 180_000,
    );
  },
);
