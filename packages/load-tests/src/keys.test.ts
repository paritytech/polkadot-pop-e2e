import { signupAccountIndex } from "@jollity/protocol/src/config";
import { mnemonicToEntropy } from "@polkadot-labs/hdkd-helpers";
import { productAccountKey } from "@pop-e2e/chain-tests/src/lib/truapi-identity.js";
import { describe, expect, it } from "vitest";
import { hostMnemonic, hostPlayer } from "./keys.js";

// truapi-host signs a bot's statements and transactions with its product account, so the account
// the run reads on chain has to be the one truapi derives.
describe("hostPlayer", () => {
  it("is the sign-up account truapi derives for the host", () => {
    for (const host of [0, 23]) {
      const expected = productAccountKey(mnemonicToEntropy(hostMnemonic("keys-test", host)), "dim2.testnet", signupAccountIndex());
      expect(hostPlayer("keys-test", "dim2.testnet", host).address).toBe(expected.address);
    }
  });
});
