/**
 * A full person for the fork-only tests: a fresh mnemonic whose truapi People key a root call,
 * sent with the fork's //Alice sudo key, recognizes as a person. The first caller in a run sends
 * the root call and waits for the ring, and every later caller, in any test file, gets the same
 * person.
 */
import { generateMnemonic } from "@polkadot-labs/hdkd-helpers";
import { toHex } from "polkadot-api/utils";
import { getNetworkConfig } from "../config/networks.js";
import { createPeopleClient } from "./client.js";
import { waitForMemberInclusion } from "./ring.js";
import { createTestAccount } from "./signer.js";
import { assertSudoKey, sudoBatch } from "./sudo.js";
import { peopleMemberKey } from "./truapi-host.js";

let fullPerson: Promise<string> | undefined;

/** The mnemonic of a full person whose People key is in a ring. */
export function ensureFullPerson(): Promise<string> {
  fullPerson ??= recognizeFullPerson();
  return fullPerson;
}

async function recognizeFullPerson(): Promise<string> {
  const mnemonic = generateMnemonic(128);
  const { client, api } = createPeopleClient(getNetworkConfig().people.ws);
  try {
    const sudo = await createTestAccount();
    // Before the first write, so a wrong sudo key sends no root call.
    await assertSudoKey(api, sudo.address);
    const member = await peopleMemberKey(mnemonic);
    await sudoBatch(
      api,
      sudo.signer,
      [api.tx.People.force_recognize_personhood({ people: [toHex(member)] })],
      "recognize a full person",
    );
    await waitForMemberInclusion(api, "People", member, { peopleClient: client });
    return mnemonic;
  } finally {
    client.destroy();
  }
}
