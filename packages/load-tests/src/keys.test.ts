import { mnemonicToEntropy } from "@polkadot-labs/hdkd-helpers";
import { productAccountKey } from "@pop-e2e/chain-tests/src/lib/truapi-identity.js";
import { describe, expect, it } from "vitest";
import { hostMnemonic, hostPlayer } from "./keys.js";

// truapi-host signs a bot's statements and transactions with its product account, so the account
// the run reads on chain has to be the one truapi derives.
describe("hostPlayer", () => {
  it("is the product account truapi derives for the host and account index", () => {
    for (const account of [0, 1]) {
      for (const host of [0, 23]) {
        const expected = productAccountKey(mnemonicToEntropy(hostMnemonic("keys-test", host)), "dim2.testnet", account);
        expect(hostPlayer("keys-test", "dim2.testnet", host, account).address).toBe(expected.address);
      }
    }
  });
});
