import type { GameEngine, PalletGame } from "@jollity/protocol/src/engine";
import { describe, expect, it } from "vitest";
import { isFollowedGame, pickGame, planGame, type GameCalendar } from "./join.js";
import type { PeopleApi } from "./target.js";

const now = 1_800_000_000;
const phases = { registration: 600, shuffle: 60, post_shuffle_margin: 30 };
const open = { index: 357, state: { type: "Registration", value: { next_player_index: 0 } }, game_date: now + 390, registration_ends: now + 300 } as unknown as PalletGame;
const calendar: GameCalendar = { game: open, schedules: [{ game_play_time: now + 3_600 }, { game_play_time: now + 7_200 }], phases, now };

// A run whose bots can't tap Register before registration ends must say so before any machine
// starts, and point at a game it can make, instead of missing the game hours later.
describe("pickGame", () => {
  it("takes the game in registration when its sign-ups fit before registration ends", () => {
    expect(pickGame(calendar, undefined, { startMs: 0, signUpMs: 200_000 })).toEqual({
      index: 357,
      playsAt: now + 390,
      registrationEnds: now + 300,
      neededMs: 200_000,
    });
  });

  // The plan job picks the game minutes before the sign-up machines start, so a game whose
  // sign-ups fit at planning time can be out of reach once they do.
  it("fails on a game the start-up and sign-ups don't fit, and points to the next game that fits", () => {
    expect(() => pickGame(calendar, undefined, { startMs: 300_000, signUpMs: 144_000 })).toThrow(
      `game 357 at 2027-01-15 08:06:30 UTC: registration ends 2027-01-15 08:05:00 UTC, 300 s from now, and the run needs 444 s (start-up 300 s, sign-ups 144 s); the next game that fits is game 358 at 2027-01-15 09:00:00 UTC, --game-at ${now + 3_600}`,
    );
  });

  it("signs up to a scheduled game once it opens registration", () => {
    const plan = pickGame(calendar, now + 3_600, { startMs: 300_000, signUpMs: 200_000 });
    expect(plan).toEqual({ index: 358, playsAt: now + 3_600, registrationEnds: now + 3_510, neededMs: (3_600 - 690) * 1000 + 200_000 });
  });
});

// A scheduled game's registration ends shuffle and margin before it plays, by the durations the
// chain applies: a shuffle of 120 s ends it a minute earlier than the default 60 s.
describe("planGame", () => {
  const engine = { game: async () => undefined, schedules: async () => [{ game_play_time: now + 3_600 }], now: async () => now } as unknown as GameEngine;
  const apiWith = (stored: GameCalendar["phases"] | undefined) =>
    ({
      query: { Game: { StoredPhaseDurations: { getValue: async () => stored } } },
      constants: { Game: { DefaultPhaseDurations: async () => phases } },
    }) as unknown as PeopleApi;
  const lead = { startMs: 0, signUpMs: 0 };

  it("ends a scheduled game's registration by the chain's stored phase durations", async () => {
    const plan = await planGame(engine, apiWith({ registration: 600, shuffle: 120, post_shuffle_margin: 30 }), undefined, lead);
    expect(plan.registrationEnds).toBe(now + 3_600 - 150);
  });

  it("falls back to the pallet's default phase durations", async () => {
    const plan = await planGame(engine, apiWith(undefined), undefined, lead);
    expect(plan.registrationEnds).toBe(now + 3_600 - 90);
  });
});

// The same lite bots play every run, so another run may have them signed up to an earlier game:
// a phone machine that played that game would leave its own run's game without players.
describe("isFollowedGame", () => {
  const earlier = { ...open, index: 164, game_date: now + 600 } as PalletGame;
  const target = now + 3_000;

  it("skips a game its bots are signed up to that isn't the run's game", () => {
    expect(isFollowedGame(earlier, true, now, target)).toBe(false);
  });

  it("plays the run's game once its bots are signed up to it", () => {
    expect(isFollowedGame({ ...earlier, index: 165, game_date: target }, true, now, target)).toBe(true);
    expect(isFollowedGame({ ...earlier, index: 165, game_date: target }, false, now, target)).toBe(false);
  });

  it("without a target, plays the game its bots are signed up to", () => {
    expect(isFollowedGame(earlier, true, now, undefined)).toBe(true);
  });

  // The shuffle can finish before game time; a machine that first sees its sign-ups then still plays.
  it("plays a game already in reporting before its game time", () => {
    const reporting = { ...earlier, state: { type: "Reporting", value: undefined } } as unknown as PalletGame;
    expect(isFollowedGame(reporting, true, now, undefined)).toBe(true);
    expect(isFollowedGame({ ...reporting, game_date: now } as PalletGame, true, now, undefined)).toBe(false);
  });
});
