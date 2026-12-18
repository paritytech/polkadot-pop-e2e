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
import type { PolkadotClient } from "polkadot-api";
import { toHex } from "polkadot-api/utils";
import { personhoodContext } from "@parity/product-sdk-individuality";
import { createPeopleClient, type PeopleApi } from "../lib/client.js";
import { assertChainHealthy } from "../lib/chain-cascade.js";
import { ensureFullPerson } from "../lib/full-person.js";
import { networkSuffix, runPersonAliasStep } from "../lib/truapi-host.js";
import { getNetworkConfig } from "../config/networks.js";

const STEP_TIMEOUT_MS = 240_000;

describe.skipIf(!getNetworkConfig().testAccountUri || !getNetworkConfig().features.identity)(
  "Full person alias (fork)",
  () => {
    let mnemonic: string;
    let genesis: string;
    let peopleClient: PolkadotClient | undefined;
    let peopleApi: PeopleApi | undefined;
    let boundAddress: string | undefined;

    beforeAll(async () => {
      assertChainHealthy("people");
      ({ client: peopleClient, api: peopleApi } = createPeopleClient(getNetworkConfig().people.ws));
      ({ genesisHash: genesis } = await peopleClient.getChainSpecData());
      mnemonic = await ensureFullPerson();
    }, 600_000);

    afterAll(() => {
      peopleClient?.destroy();
    });

    it(
      "binds the personhood product's account to the person's Resources alias",
      async () => {
        const api = peopleApi!;
        const { address, block, error } = await runPersonAliasStep(mnemonic, "bind", genesis, STEP_TIMEOUT_MS);
        console.log(`[person-alias] ${address} bound in #${block}`);
        expect(error).toBeUndefined();

        await vi.waitFor(
          async () => {
            const binding = await api.query.People.AccountToAlias.getValue(address);
            expect(binding?.ca.context).toBe(toHex(personhoodContext(networkSuffix(), "resources")));
            // The script takes its context from the same product-sdk table, so a wrong index there
            // would bind in another context the runtime accepts; the ones it publishes rule that out.
            expect([
              await api.constants.Score.score_context(),
              await api.constants.PeopleAirdrops.people_airdrops_context(),
            ]).not.toContain(binding?.ca.context);
            expect(await api.query.People.AliasToAccount.getValue(binding!.ca)).toBe(address);
          },
          { timeout: 120_000, interval: 3_000 },
        );
        boundAddress = address;
      },
      STEP_TIMEOUT_MS + 180_000,
    );

    it(
      "sends a call as the alias from the bound account",
      async () => {
        const api = peopleApi!;
        const bound = boundAddress;
        if (!bound) throw new Error("no account is bound to the alias, so nothing can act as it");
        const binding = await api.query.People.AccountToAlias.getValue(bound);

        const { address, block, error } = await runPersonAliasStep(mnemonic, "unset", genesis, STEP_TIMEOUT_MS);
        console.log(`[person-alias] ${address} unset the alias in #${block}`);
        expect(error).toBeUndefined();

        await vi.waitFor(
          async () => {
            expect(await api.query.People.AccountToAlias.getValue(bound)).toBeUndefined();
            expect(await api.query.People.AliasToAccount.getValue(binding!.ca)).toBeUndefined();
          },
          { timeout: 120_000, interval: 3_000 },
        );
      },
      STEP_TIMEOUT_MS + 180_000,
    );
  },
);
