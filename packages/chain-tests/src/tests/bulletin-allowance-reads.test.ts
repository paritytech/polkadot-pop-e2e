/**
 * Bulletin allowance status as product-sdk-cloud-storage reads it, so a runtime that
 * drops or retypes `TransactionStorage.Authorizations` fails here before a product's
 * pre-flight check does. Read-only: no signed extrinsic, no upload, no attested account.
 *
 * The existing-account test pins its reads to one finalized block. `getBulletinAllowanceStatus`
 * takes no block option, so the typed api is wrapped to pass `{ at }` to every storage
 * `getValue` it calls. The discovered entry is then compared with the SDK result from the same block.
 */
import { randomBytes } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { AccountId, Binary, type PolkadotClient } from "polkadot-api";
import { xxhashAsHex } from "@polkadot/util-crypto";
import { getBulletinAllowanceStatus, type CloudStorageApi } from "@parity/product-sdk-cloud-storage";
import { createBulletinClient, type BulletinApi } from "../lib/client.js";
import { assertChainHealthy } from "../lib/chain-cascade.js";
import { getNetworkConfig, networkKey } from "../config/networks.js";

type StorageEntry = { getValue: (...args: unknown[]) => Promise<unknown> };

// twox128("TransactionStorage") ++ twox128("Authorizations"): every key of the map starts with this.
const AUTHORIZATIONS_PREFIX =
  xxhashAsHex("TransactionStorage", 128) + xxhashAsHex("Authorizations", 128).slice(2);

/** `api` with every `query.<Pallet>.<Entry>.getValue` call read at block `at`. */
function pinnedTo(api: BulletinApi, at: string): CloudStorageApi {
  const pallets = api.query as unknown as Record<string, Record<string, StorageEntry>>;
  const query = new Proxy(pallets, {
    get: (palletTarget, pallet: string) =>
      new Proxy(palletTarget[pallet], {
        get: (entryTarget, entry: string) =>
          new Proxy(entryTarget[entry], {
            get: (target, property, receiver) =>
              property === "getValue"
                ? (...keys: unknown[]) => target.getValue(...keys, { at })
                : Reflect.get(target, property, receiver),
          }),
      }),
  });
  return new Proxy(api, {
    get: (target, property, receiver) =>
      property === "query" ? query : Reflect.get(target, property, receiver),
  }) as unknown as CloudStorageApi;
}

describe.skipIf(!getNetworkConfig().bulletin)("Bulletin allowance reads (product-sdk)", () => {
  let client: PolkadotClient;
  let api: BulletinApi;

  beforeAll(() => {
    assertChainHealthy("bulletin");
    ({ client, api } = createBulletinClient(getNetworkConfig().bulletin!.ws));
  });

  afterAll(() => {
    client?.destroy();
  });

  // A fresh 32-byte account has never been authorized, so the SDK returns its
  // documented "no allowance" state: every quota field zero, expiry at block 0,
  // and `usable` false.
  it("reports a fresh account as having no allowance", async () => {
    const address = AccountId().dec(randomBytes(32));
    const status = await getBulletinAllowanceStatus(api as unknown as CloudStorageApi, address);
    if (!status.ok) throw status.error;
    expect(status.value).toEqual({
      authorized: false,
      remainingTransactions: 0,
      remainingBytes: 0n,
      expiration: 0,
      remainingBlocks: 0,
      usable: false,
    });
  });

  // Picks the first Account-scoped entry in `Authorizations` at a pinned finalized block.
  // The SDK's authorized and expiration are checked against the raw entry read at that
  // same block. If no entry exists on the network, the test is skipped and the log names
  // the network.
  it("reads an existing Account authorization against its raw entry", async (ctx) => {
    const finalized = await client.getFinalizedBlock();
    const at = finalized.hash;

    // Pages through the map's keys at `at` until one is Account-scoped. The key is
    // prefix ++ hash ++ scope variant (1 byte, Account = 0x00) ++ AccountId32, so the
    // last 33 bytes hold the variant and the account.
    const PAGE = 50;
    let key: string | undefined;
    let startKey: string | null = null;
    for (;;) {
      const page: string[] = await client._request<string[], [string, number, string | null, string]>(
        "state_getKeysPaged",
        [AUTHORIZATIONS_PREFIX, PAGE, startKey, at],
      );
      key = page.find((k: string) => k.slice(-66, -64) === "00");
      if (key || page.length < PAGE) break;
      startKey = page[page.length - 1];
    }
    if (!key) {
      ctx.skip(
        `no Account-scoped Bulletin authorization on ${networkKey()} at finalized #${finalized.number}`,
      );
      return;
    }
    const address = AccountId().dec(Binary.fromHex(`0x${key.slice(-64)}`));
    const found = await api.query.TransactionStorage.Authorizations.getValue(
      { type: "Account", value: address },
      { at },
    );
    if (!found) throw new Error(`Authorizations key ${key} has no value on ${networkKey()}`);

    const status = await getBulletinAllowanceStatus(pinnedTo(api, at), address);
    if (!status.ok) throw status.error;

    expect(status.value.authorized).toBe(true);
    expect(status.value.expiration).toBe(found.expiration);
  }, 120_000);
});
