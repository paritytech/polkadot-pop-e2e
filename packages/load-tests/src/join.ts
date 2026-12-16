import type { GameEngine, PalletGame } from "@jollity/protocol/src/engine";
import type { Player } from "./keys.js";
import { connectPeople, type PeopleApi, type Target } from "./target.js";
import { iso, readAll, sleep, withTimeout } from "./time.js";

/** The game a run signs up to, with the time the run's sign-ups need before its registration ends. */
export interface GamePlan {
  /** Undefined for a scheduled game while no game has an index to count from. */
  index: number | undefined;
  playsAt: number;
  registrationEnds: number;
  neededMs: number;
}

/** What the chain shows of its games: the current one, the scheduled ones and the phase durations, at chain time `now` (seconds). */
export interface GameCalendar {
  game: PalletGame | undefined;
  schedules: Array<{ game_play_time: number }>;
  phases: { registration: number; shuffle: number; post_shuffle_margin: number };
  now: number;
}

/**
 * What a run spends before its game's registration ends: `startMs` before its sign-up machines
 * can do anything, then `signUpMs` of taps once the game is in registration.
 */
export interface SignUpLead {
  startMs: number;
  signUpMs: number;
}

/**
 * The game playing at `gameAt` (chain seconds), or else the current game while it takes sign-ups,
 * or else the next one scheduled. Fails when the game's registration ends before `lead` is over,
 * and the error points to the next game that leaves enough time.
 */
export function pickGame(calendar: GameCalendar, gameAt: number | undefined, lead: SignUpLead): GamePlan {
  const { game, schedules, phases, now } = calendar;
  const candidates = [
    ...(game?.state.type === "Registration" ? [{ index: game.index, playsAt: game.game_date, opensAt: now, registrationEnds: game.registration_ends }] : []),
    ...schedules.map(({ game_play_time: playsAt }, position) => ({
      index: game && game.index + 1 + position,
      playsAt,
      opensAt: playsAt - phases.registration - phases.shuffle - phases.post_shuffle_margin,
      registrationEnds: playsAt - phases.shuffle - phases.post_shuffle_margin,
    })),
  ];
  const readyAt = (candidate: (typeof candidates)[number]) => Math.max(now * 1000 + lead.startMs, candidate.opensAt * 1000) + lead.signUpMs;
  const plan = (candidate: (typeof candidates)[number]): GamePlan => ({
    index: candidate.index,
    playsAt: candidate.playsAt,
    registrationEnds: candidate.registrationEnds,
    neededMs: readyAt(candidate) - now * 1000,
  });
  const target = gameAt === undefined ? candidates[0] : candidates.find((candidate) => candidate.playsAt === gameAt);
  if (!target) {
    if (gameAt !== undefined && game?.game_date === gameAt) throw new Error(`game ${game.index} at ${iso(gameAt)} is past its registration (${game.state.type})`);
    throw new Error(gameAt === undefined ? "no game is scheduled" : `no game is scheduled at ${iso(gameAt)}`);
  }
  if (readyAt(target) <= target.registrationEnds * 1000) return plan(target);
  const next = candidates.find((candidate) => candidate.playsAt > target.playsAt && readyAt(candidate) <= candidate.registrationEnds * 1000);
  const label = (candidate: (typeof candidates)[number]) => `game ${candidate.index ?? "next"} at ${iso(candidate.playsAt)}`;
  throw new Error(
    `${label(target)}: registration ends ${iso(target.registrationEnds)}, ${target.registrationEnds - now} s from now, and the run needs ${Math.round(plan(target).neededMs / 1000)} s` +
      ` (start-up ${Math.round(lead.startMs / 1000)} s, sign-ups ${Math.round(lead.signUpMs / 1000)} s); ` +
      (next ? `the next game that fits is ${label(next)}, --game-at ${next.playsAt}` : "no scheduled game fits"),
  );
}

/** The chain's phase durations: `Game.StoredPhaseDurations`, or else the pallet's defaults. */
export async function readPhaseDurations(api: PeopleApi) {
  return (await api.query.Game.StoredPhaseDurations.getValue()) ?? (await api.constants.Game.DefaultPhaseDurations());
}

/** `pickGame` over the chain's current calendar: the games as the app's engine reads them, the phase durations as the chain applies them. */
export async function planGame(engine: GameEngine, api: PeopleApi, gameAt: number | undefined, lead: SignUpLead): Promise<GamePlan> {
  const [game, schedules, phases, now] = await withTimeout(Promise.all([engine.game(), engine.schedules(), readPhaseDurations(api), engine.now()]), 60_000, "game calendar read");
  return pickGame({ game, schedules, phases, now }, gameAt, lead);
}

/** How long a game just scheduled may take to show in the finalized schedule the engine reads. */
const SCHEDULE_FINALITY_MS = 60_000;

/**
 * The game players sign up to, once the app's engine reads it in registration with at least
 * `minRemainingMs` of it left by chain time: the one playing at `gameAt` (chain seconds), or else
 * the closest one scheduled. Fails at once when that game plays later than `timeoutMs` from now,
 * and after `timeoutMs` in any case.
 */
export async function waitForGame(engine: GameEngine, gameAt: number | undefined, minRemainingMs: number, timeoutMs: number): Promise<PalletGame> {
  const started = Date.now();
  const until = started + timeoutMs;
  let reported: string | undefined;
  for (;;) {
    const [game, nowSeconds, schedules] = await Promise.all([engine.game(), engine.now(), engine.schedules()]);
    // The run lasts until the game is over, so the wait bounds when the game plays, not only when it opens.
    const requirePlayWithinWait = (playTime: number) => {
      if (playTime > nowSeconds + (until - Date.now()) / 1000) {
        throw new Error(`the game at ${iso(playTime)} plays after this run's ${timeoutMs / 60_000} min wait; start the run later`);
      }
    };
    const open = game?.state.type === "Registration" && game.registration_ends - nowSeconds >= minRemainingMs / 1000;
    if (open && (gameAt === undefined || game.game_date === gameAt)) {
      requirePlayWithinWait(game.game_date);
      return game;
    }
    if (gameAt !== undefined && game?.game_date === gameAt) {
      throw new Error(`game ${game.index} at ${iso(gameAt)} is past its registration (${game.state.type})`);
    }
    const position = gameAt === undefined ? 0 : schedules.findIndex((schedule) => schedule.game_play_time === gameAt);
    const next = schedules[position]?.game_play_time;
    if (next === undefined) {
      if (gameAt !== undefined && Date.now() - started < SCHEDULE_FINALITY_MS) {
        await sleep(5_000);
        continue;
      }
      throw new Error(gameAt === undefined ? "no game is scheduled" : `no game is scheduled at ${iso(gameAt)}`);
    }
    requirePlayWithinWait(next);
    const state = game ? `game ${game.index} at ${iso(game.game_date)} is in ${game.state.type}` : "no game is running";
    if (state !== reported) console.log(`[join] ${state}; waiting for the game at ${iso(next)} to open registration`);
    reported = state;
    if (Date.now() > until) throw new Error(`no game opened registration within ${timeoutMs / 60_000} min; ${state}`);
    await sleep(5_000);
  }
}

/**
 * Whether a phone machine plays `game` now: some of its bots are signed up, the game hasn't
 * started, and it is the run's game, the one playing at `gameAt` (chain seconds) when set. A
 * sign-up goes only into a game in registration, so without `gameAt` the game in registration,
 * its shuffle, or its reporting before game time (the shuffle can finish ahead of game time) is
 * the one the bots signed up to; with it, bots another run signed up to an earlier
 * game don't count.
 */
export function isFollowedGame(game: PalletGame, signedUp: boolean, now: number, gameAt: number | undefined): boolean {
  const seating = game.state.type === "Registration" || game.state.type === "Shuffle" || game.state.type === "Reporting";
  return seating && signedUp && game.game_date > now && (gameAt === undefined || game.game_date === gameAt);
}

/**
 * The game the sign-up job signs `players` up to, once one of them is signed up and the
 * game hasn't started, by `isFollowedGame`. Fails once the chain's clock passes `gameAt` with
 * none of them signed up to it (the sign-up job failed: no game is left to wait for), and after
 * `timeoutMs`, also when the chain stops answering, with the last failed check's error.
 */
export async function waitForSignUp(target: Target, players: Player[], gameAt: number | undefined, timeoutMs: number): Promise<PalletGame> {
  let { client, engine } = connectPeople(target);
  const until = Date.now() + timeoutMs;
  let lastError: string | undefined;
  let reported: number | undefined;
  let chainNow = 0;
  try {
    for (;;) {
      try {
        const [game, rows, now] = await withTimeout(
          Promise.all([engine.game(), readAll(players, (player) => engine.player(player.address)), engine.now()]),
          30_000,
          "sign-up check",
        );
        chainNow = now;
        const signedUp = rows.some((row) => row?.registered);
        if (game && isFollowedGame(game, signedUp, now, gameAt)) return game;
        if (game && signedUp && gameAt !== undefined && reported !== game.index) {
          console.log(`[host] game ${game.index} at ${iso(game.game_date)} has this machine's bots; waiting for the run's game at ${iso(gameAt)}`);
          reported = game.index;
        }
      } catch (error) {
        lastError = (error as Error).message;
        console.warn(`[host] ${lastError}; reconnecting`);
        client.destroy();
        ({ client, engine } = connectPeople(target));
      }
      if (gameAt !== undefined && chainNow >= gameAt) {
        throw new Error(`none of this machine's bots was signed up to the game at ${iso(gameAt)}, which has started`);
      }
      if (Date.now() > until) {
        const cause = lastError ? `; last check failed: ${lastError}` : "";
        const game = gameAt === undefined ? "a game" : `the game at ${iso(gameAt)}`;
        throw new Error(`none of this machine's bots was signed up to ${game} within ${timeoutMs / 60_000} min${cause}`);
      }
      await sleep(5_000);
    }
  } finally {
    client.destroy();
  }
}
