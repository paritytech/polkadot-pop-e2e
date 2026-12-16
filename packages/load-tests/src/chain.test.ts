import { afterEach, describe, expect, it, vi } from "vitest";
import { readReported, readSignUps } from "./chain.js";
import { playerFromSecret } from "./keys.js";
import type { PolkadotClient } from "polkadot-api";
import type { PeopleApi } from "./target.js";

const player = playerFromSecret(0, new Uint8Array(64).fill(1));
const otherPlayer = playerFromSecret(1, new Uint8Array(64).fill(2));

/** A People API whose `Game.Game` and `Game.Players` read back as `games` and `rows` say at each block hash. */
function rowsApi(games: Record<string, string>, rows: Record<string, unknown[]>) {
  return {
    query: {
      Game: {
        Game: { getValue: async ({ at }: { at: string }) => ({ index: 7, state: { type: games[at] } }) },
        Players: { getValues: async (_keys: unknown[], { at }: { at: string }) => rows[at] },
      },
    },
  } as unknown as PeopleApi;
}

describe("readSignUps", () => {
  // previewnet's runtime stores `registration`, paseo-next-v2's `registered`.
  it("counts the bots signed up on either runtime's row", async () => {
    const rows = [{ registered: true }, { registration: { type: "Registered" } }, { registration: { type: "Unregistered" } }, { registered: false }, undefined];
    expect(await readSignUps(rowsApi({}, { best: rows }), [player, otherPlayer, player, otherPlayer, player])).toBe(2);
  });
});

describe("readReported", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // The pallet resets the rows once it processes them after Reporting, so a later read shows no reports;
  // reports included after the last read still count, at the last block in Reporting.
  it("counts the reports of the last block in Reporting, walking back from the first read past it", async () => {
    vi.useFakeTimers();
    const best = [
      { hash: "0x1", number: 1 },
      { hash: "0x2", number: 2 },
      { hash: "0x5", number: 5 },
    ];
    const parents: Record<string, string> = { "0x5": "0x4", "0x4": "0x3", "0x3": "0x2" };
    const client = {
      getBestBlocks: async () => [best.shift()!],
      getBlockHeader: async (hash: string) => ({ parentHash: parents[hash] }),
    } as unknown as Pick<PolkadotClient, "getBestBlocks" | "getBlockHeader">;
    const api = rowsApi(
      { "0x1": "Reporting", "0x2": "Reporting", "0x3": "Reporting", "0x4": "PlayerProcess", "0x5": "PlayerProcess" },
      {
        "0x1": [{ sent_report: false }, { sent_report: false }],
        "0x2": [{ sent_report: true }, { sent_report: false }],
        "0x3": [{ sent_report: true }, { sent_report: true }],
        "0x4": [undefined, undefined],
        "0x5": [undefined, undefined],
      },
    );
    const reading = readReported(client, api, [player, otherPlayer], 7, Date.now() + 60_000);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await reading).toBe(2);
  });
});
