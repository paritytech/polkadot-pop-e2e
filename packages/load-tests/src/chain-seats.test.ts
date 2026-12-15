import { p256 } from "@noble/curves/nist.js";
import { toHex } from "@jollity/statement-core";
import type { GameEngine } from "@jollity/protocol/src/engine";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readChainSeats, waitForGroups } from "./chain-seats.js";
import { communicationIdentifier, derivePlayer } from "./keys.js";

const [bot, otherBot, person] = [0, 1, 2].map((index) => derivePlayer("seats-test", index));
const registered = p256.getPublicKey(p256.utils.randomSecretKey(), false);

// Seats by round and player index, in groups of index pairs [0, 1] and [2].
const seating = [
  [bot, person, otherBot],
  [otherBot, bot, person],
];
const indices = new Map([
  [bot.address, [0, 1]],
  [otherBot.address, [2, 0]],
  [person.address, [1, 2]],
]);

const engine = {
  game: async () => ({ index: 7, max_group_size: 2, state: { type: "Reporting", value: { player_count: 3 } } }),
  playerIndices: async (address: string) => indices.get(address),
  groupMembers: async (round: number, ownIndex: number) =>
    (ownIndex < 2 ? [0, 1] : [2]).map((index) => ({ index, player: { type: "Account", value: seating[round][index].address } })),
  communicationIdentifier: async (address: string) =>
    address === person.address ? registered : communicationIdentifier([bot, otherBot].find((player) => player.address === address)!.publicKey),
} as unknown as GameEngine;

// Real players sign up through the app with keys of their own and sit at the bots' tables: a bot
// links to them only when its rooms follow the chain's groups and it seals to their registered keys.
describe("readChainSeats", () => {
  it("seats each bot with its chain co-players, a real player included, and reads their registered identifiers", async () => {
    const seats = await readChainSeats(engine, 7, [bot.address, otherBot.address], Date.now() + 10_000);
    expect(seats.rounds).toEqual({ [bot.address]: [[person.address], [otherBot.address]], [otherBot.address]: [[], [bot.address]] });
    expect(seats.identifiers[person.address]).toBe(toHex(registered));
    expect(seats.identifiers[person.address]).not.toBe(toHex(communicationIdentifier(person.publicKey)));
  });

  // One bot's failed read must not leave the machine's other bots without rooms.
  it("leaves a bot whose seat read fails unseated and seats the others", { timeout: 10_000 }, async () => {
    const failing = {
      ...engine,
      playerIndices: async (address: string) => {
        if (address === otherBot.address) throw new Error("connection closed");
        return indices.get(address);
      },
    } as unknown as GameEngine;
    const seats = await readChainSeats(failing, 7, [bot.address, otherBot.address], Date.now() + 10_000);
    expect(Object.keys(seats.rounds)).toEqual([bot.address]);
    expect(seats.unseated).toEqual({ "connection closed": 1 });
  });

  it("fails when the game shows no groups in time", async () => {
    const unseated = { ...engine, game: async () => ({ index: 7, max_group_size: 2, state: { type: "Registration", value: {} } }) } as unknown as GameEngine;
    await expect(readChainSeats(unseated, 7, [bot.address], Date.now())).rejects.toThrow("game 7 shows no groups");
  });
});

// A node that stops answering a connection leaves its reads waiting forever.
describe("reads that never answer", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stops waiting for the groups at its limit when the game read never answers", async () => {
    vi.useFakeTimers();
    const silent = { ...engine, game: () => new Promise(() => {}) } as unknown as GameEngine;
    const waiting = expect(waitForGroups(silent, 7, Date.now() + 60_000)).rejects.toThrow("last read: game read: no answer in 30 s");
    await vi.advanceTimersByTimeAsync(70_000);
    await waiting;
  });

  it("leaves a bot whose seat read never answers unseated after three reads, and seats the others", async () => {
    vi.useFakeTimers();
    const silent = {
      ...engine,
      playerIndices: (address: string) => (address === otherBot.address ? new Promise(() => {}) : Promise.resolve(indices.get(address))),
    } as unknown as GameEngine;
    const reading = readChainSeats(silent, 7, [bot.address, otherBot.address], Date.now() + 10_000);
    await vi.advanceTimersByTimeAsync(3 * 30_000 + 2 * 1_000);
    const seats = await reading;
    expect(Object.keys(seats.rounds)).toEqual([bot.address]);
    expect(seats.unseated).toEqual({ "seat read: no answer in 30 s": 1 });
  });
});
