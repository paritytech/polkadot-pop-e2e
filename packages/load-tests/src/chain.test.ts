import { afterEach, describe, expect, it, vi } from "vitest";
import type { GameEngine } from "@jollity/protocol/src/engine";
import { buildReport, readReported, readReports, readSignUps } from "./chain.js";
import { derivePlayer } from "./keys.js";
import type { PolkadotClient } from "polkadot-api";
import type { PeopleApi } from "./target.js";

const player = derivePlayer("chain-test", 0);
const otherPlayer = derivePlayer("chain-test", 1);

/** The pallet's group of `index`: every `groups`-th index from its residue, below `playerCount`. */
function palletGroup(index: number, playerCount: number, maxGroupSize: number): number[] {
  const groups = Math.ceil(playerCount / maxGroupSize);
  return Array.from({ length: maxGroupSize }, (_, member) => (index % groups) + member * groups).filter((member) => member < playerCount);
}

/** An engine whose roster seats the player at `indices` and returns each group as the pallet forms it, or `members` in its place. */
function rosterEngine(indices: number[], playerCount: number, maxGroupSize: number, members = palletGroup) {
  return {
    playerIndices: async () => indices,
    groupMembers: async (_round: number, ownIndex: number) =>
      members(ownIndex, playerCount, maxGroupSize).map((index) => ({ index, player: { type: "Account", value: `player ${index}` } })),
  } as unknown as GameEngine;
}

// The pallet rejects a round whose vote count differs from the reporter's co-players that round
// (`InvalidReport`), so a bot's report has to follow the pallet's groups, short last groups included.
describe("buildReport", () => {
  for (const [playerCount, maxGroupSize] of [
    [10, 6],
    [24, 6],
    [301, 6],
    [5, 6],
  ]) {
    it(`votes Person once per co-player of each round, ${playerCount} players in groups of ${maxGroupSize}`, async () => {
      const indices = [3 % playerCount, (playerCount - 1) % playerCount];
      const report = await buildReport(rosterEngine(indices, playerCount, maxGroupSize), player, playerCount, maxGroupSize);
      expect(report).toEqual(indices.map((index) => Array(palletGroup(index, playerCount, maxGroupSize).length - 1).fill("Person")));
    });
  }

  it("builds no report for a player the roster doesn't seat", async () => {
    const engine = { playerIndices: async () => undefined } as unknown as GameEngine;
    expect(await buildReport(engine, player, 10, 6)).toBeUndefined();
  });

  // The app's game view shows nothing for a group that reads back short, and polls again.
  it("builds no report when a group reads back without one of its members", async () => {
    const short = (index: number, playerCount: number, maxGroupSize: number) => palletGroup(index, playerCount, maxGroupSize).slice(1);
    expect(await buildReport(rosterEngine([3, 4], 10, 6, short), player, 10, 6)).toBeUndefined();
  });
});

describe("readReports", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // A node that stops answering a connection leaves its reads waiting forever.
  it("gives up on a seat read that never answers and reads the next player over a new connection", async () => {
    vi.useFakeTimers();
    const silent = { playerIndices: () => new Promise(() => {}) } as unknown as GameEngine;
    const destroyed: string[] = [];
    const lanes = [{ connection: { engine: silent, client: { destroy: () => destroyed.push("silent") } } }];
    const reconnect = () => ({ engine: rosterEngine([3, 4], 10, 6), client: { destroy: () => destroyed.push("fresh") } });
    const reading = readReports([player, otherPlayer], lanes, reconnect, 10, 6);
    await vi.advanceTimersByTimeAsync(31_000);
    const { built, notBuilt } = await reading;
    expect(built.map((entry) => entry.player)).toEqual([otherPlayer]);
    expect(notBuilt).toEqual({ "seat read: no answer in 30 s": 1 });
    expect(destroyed).toEqual(["silent"]);
  });
});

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
  // previewnet's runtime keeps `registration`, paseo-next-v2's `registered`.
  it("counts the bots signed up on either runtime's row", async () => {
    const rows = [{ registered: true }, { registration: { type: "Registered" } }, { registration: { type: "Unregistered" } }, { registered: false }, undefined];
    expect(await readSignUps(rowsApi({}, { best: rows }), [player, otherPlayer, player, otherPlayer, player])).toBe(2);
  });
});

describe("readReported", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // The pallet resets the rows once it processes them after Reporting, so a later read shows no reports.
  it("counts the reports of the last block read while the game was in Reporting", async () => {
    vi.useFakeTimers();
    const hashes = ["0x1", "0x2", "0x3"];
    const client = { getBestBlocks: async () => [{ hash: hashes.shift()! }] } as unknown as Pick<PolkadotClient, "getBestBlocks">;
    const api = rowsApi(
      { "0x1": "Reporting", "0x2": "Reporting", "0x3": "PlayerProcess" },
      { "0x1": [{ sent_report: true }, { sent_report: false }], "0x2": [{ sent_report: true }, { sent_report: true }], "0x3": [undefined, undefined] },
    );
    const reading = readReported(client, api, [player, otherPlayer], 7, Date.now() + 60_000);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await reading).toBe(2);
  });
});
