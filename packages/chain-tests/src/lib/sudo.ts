/**
 * Root calls on a fork's People chain, sent with the fork's //Alice sudo key. Only fork-gated
 * tests and the load tests' setup call these.
 */
import type { CommonSignerTxCreator } from "@polkadot-api/signers-common";
import { AccountId } from "polkadot-api";
import { formatDispatchError, submitAndWatch } from "@parity/product-sdk-tx";
import type { PeopleApi } from "./client.js";
import { READ_AT } from "./fork-account.js";

/** A call the `Utility.batch_all` takes, and the transaction that builds it. */
type Call = Parameters<PeopleApi["tx"]["Utility"]["batch_all"]>[0]["calls"][number];
export type Tx = { decodedCall: Call };

/**
 * Checks the fork's sudo key is `sudoAddress` before any root call. Compares public keys, so
 * the SS58 prefix does not matter.
 */
export async function assertSudoKey(api: PeopleApi, sudoAddress: string): Promise<void> {
  const key = await api.query.Sudo.Key.getValue(READ_AT);
  if (!key) throw new Error("the chain has no sudo key, so no root call can be sent");
  if (!Buffer.from(AccountId().enc(key)).equals(AccountId().enc(sudoAddress))) {
    throw new Error(`the sudo key is ${key}, not ${sudoAddress} (//Alice): no root call was sent`);
  }
}

/**
 * Sends the calls as one `Utility.batch_all` inside `Sudo.sudo`, and waits until the best block
 * contains it. A failing inner call fails the batch, and the error identifies which.
 */
export async function sudoBatch(
  api: PeopleApi,
  signer: CommonSignerTxCreator,
  calls: Tx[],
  label: string,
): Promise<void> {
  const batch = api.tx.Utility.batch_all({ calls: calls.map((call) => call.decodedCall) });
  const result = await submitAndWatch(api.tx.Sudo.sudo({ call: batch.decodedCall }), signer, {
    waitFor: "best-block",
  });
  if (!result.ok) throw new Error(`${label}: ${result.error.message}`);
  if (!result.value.ok) throw new Error(`${label}: ${formatDispatchError(result.value)}`);
  // `TxResult.events` is untyped, so the Sudid filter takes it at this one boundary.
  const [sudid] = api.event.Sudo.Sudid.filter(
    result.value.events as Parameters<PeopleApi["event"]["Sudo"]["Sudid"]["filter"]>[0],
  );
  if (!sudid) throw new Error(`${label}: the sudo call emitted no Sudid event`);
  const { sudo_result: sudoResult } = sudid.payload;
  if (!sudoResult.success) {
    const failure = formatDispatchError({ ok: false, dispatchError: sudoResult.value });
    throw new Error(`${label}: the root call failed: ${failure}`);
  }
  console.log(`[sudo] ${label}: included in #${result.value.block.number}`);
}
