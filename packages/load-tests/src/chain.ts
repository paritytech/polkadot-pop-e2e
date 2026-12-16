import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Enum, type PolkadotClient } from "polkadot-api";
import { clearGames } from "@pop-e2e/chain-tests/src/lib/game-fork.js";
import { fromPapi, groupSeats, reportTx, type ReportVote } from "@parity/product-sdk-individuality";
import type { GameEngine } from "@jollity/protocol/src/engine";
import { GROUP_READ_MS, readGroups, waitForGroups } from "./chain-seats.js";
import { followBlockLoad, stateLabel, type BlockFollower, type BlockLoad } from "./block-load.js";
import { accountSigner, submitBurst, summarizeBurst, type Burst, type BurstSummary } from "./burst.js";
import { readProposals, type Proposal } from "./collator-log.js";
import { claimCredits, observeCredits, type ClaimResult, type CreditsOutcome } from "./claim.js";
import { buildDraw, claimDrawPrizes, GAME_AIRDROP_SOURCE, observeDraws, type DrawOutcome, type DrawResult } from "./draw.js";
import {
  ALREADY_REGISTERED,
  NOT_MEMBER_YET,
  planGame,
  PLAYER_FUNDS,
  readPhaseDurations,
  signSignUps,
  signUpLeadMs,
  topUpPlayers,
  waitForGame,
  type GamePlan,
  type SignedSignUps,
} from "./join.js";
import type { Keypair, Player } from "./keys.js";
import { dispatchAsRoot, fundPlayers } from "./root.js";
import { findBlockLimits, splitStates } from "./phases.js";
import { claimFindings } from "./report.js";
import { SigningPool } from "./signing-pool.js";
import { bump, total } from "./stats.js";
import { connectPeople, type PeopleApi, type Target } from "./target.js";
import { iso, readInLanes, retryUntil, sleep, withTimeout } from "./time.js";

/** How long the run waits after the game for its last blocks to be finalized and read. */
const FINALIZED_WAIT_MS = 120_000;
const SEAT_READ_CONNECTIONS = 20;

export interface Phases {
  registration: number;
  shuffle: number;
  post_shuffle_margin: number;
  reporting: number;
  player_process: number;
}

export interface ChainRun {
  runId: string;
  /** The accounts that play: lite bots, which play from their own hosts, or deposit-backed ones this run signs for. */
  players: Player[];
  target: Target;
  outDir: string;
  /**
   * With a root key (a fork), this run schedules its own game, after clearing the chain when
   * `takeOver`. Without one (a live network), the players join a scheduled game like any
   * player: the one playing at `gameAt` (chain seconds), or else the closest.
   */
  gameAt: number | undefined;
  /** Seconds overriding the chain's phase durations for an own game. */
  phases: Partial<Phases>;
  rounds: number;
  maxGroupSize: number;
  /** Time from the game date to the players' reports: the game's length. */
  playMs: number;
  /** Time after the game within which a player's report has to be in a block. */
  reportWindowMs: number;
  /** RPC connections the players' transactions are spread over. */
  connections: number;
  /** Cancels a running game and removes scheduled ones instead of failing on them. */
  takeOver: boolean;
  /** How long a joining run waits for its game to open registration. */
  registrationWaitMs: number;
  /** Deposit-backed players claim the credits the game awarded as NFTs on Asset Hub once they arrive there. */
  claim: boolean;
  /** Every deposit-backed player enters the game's prize draws, and the winners claim; a game this run schedules gets one draw. */
  draw: boolean;
}

export interface ChainResult {
  layer: "chain";
  runId: string;
  players: number;
  target: string;
  verdict: "pass" | "fail";
  findings: string[];
  phases: Phases;
  game: { index: number; gamePlayTime: number; registrationEnds: number; reportEnds: number };
  /** Every game state and step seen, with the wall-clock time it was first seen. */
  timeline: Array<{ state: string; at: number }>;
  /** The deposit-backed players' bursts; null for lite bots, which sign up and report from their own hosts. */
  signUp: BurstSummary | null;
  report: BurstSummary | null;
  /** Claiming the game's credits as NFTs on Asset Hub, when the run claims for deposit-backed players. */
  claim: ClaimResult | null;
  /** Every finalized People block from the run's start to its end. */
  blocks: BlockLoad[];
  /** Collator 1's proposals in the game's blocks, from previewnet's public log; null elsewhere or when the log wasn't read. */
  proposals: Proposal[] | null;
  /** What the run couldn't read, without failing it. */
  notes: string[];
  /** Where People blocks came close to their limits without failing the run. */
  capacity: string[];
  /** What lite bots did in the game, read from the chain; null for deposit-backed players. */
  outcomes: GameOutcomes | null;
  /** The deposit-backed players' prize draws: sign-ups that entered them and why the others didn't, then tickets, winners and claims; null without `draw`. */
  draw: { entries: number; skips: Record<string, number>; outcome: DrawResult | null } | null;
  /** The game the run aimed at before it started, on a live network; null for a game the run schedules. */
  plan: GamePlan | null;
}

/** As root: clears the chain's game and schedule when `takeOver`, then funds the players. */
async function clearAndFund(api: PeopleApi, run: ChainRun, sudo: Keypair, players: Player[]): Promise<void> {
  const { target } = run;
  const existing = await api.query.Game.Game.getValue();
  const schedules = await api.query.Game.GameSchedules.getValue();
  if (existing || schedules.length > 0) {
    if (!run.takeOver) {
      throw new Error(`${target.label} has a game ${existing ? "running" : "scheduled"}; pass --take-over to cancel it, or --game-at to play a load game`);
    }
    // null: the take-over leaves the chain's phases as they are.
    await clearGames(api, accountSigner(sudo), null);
  }
  await fundPlayers(api, sudo, players, PLAYER_FUNDS);
}

/** As root: schedules one game with `run.phases` from now, returning its play time and the phases to set back. */
async function scheduleOwnGame(
  api: PeopleApi,
  run: ChainRun,
  sudo: Keypair,
  chainPhases: Phases,
): Promise<{ gamePlayTime: number; phases: Phases; previous: Phases | undefined }> {
  const phases: Phases = { ...chainPhases, ...run.phases };
  const now = Number(await api.query.Timestamp.Now.getValue({ at: "best" }));
  // Slack of a few blocks: the chain starts the game only before its registration start.
  const gamePlayTime = Math.ceil(now / 1000) + phases.registration + phases.shuffle + phases.post_shuffle_margin + 30;
  const airdrops = run.draw ? [await buildDraw(api)] : [];
  const schedule = api.tx.Game.schedule_games({
    games_schedules: [{ game_play_time: gamePlayTime, rounds: run.rounds, max_group_size: run.maxGroupSize, airdrops, tenure_claim_window: 0 }],
  });
  await dispatchAsRoot(api, sudo, [api.tx.Game.set_game_phases({ phases }).decodedCall, schedule.decodedCall], 2, "schedule");
  return { gamePlayTime, phases, previous: Object.keys(run.phases).length > 0 ? chainPhases : undefined };
}

/**
 * A player's report as the app's game view and `buildReport` lay it out: per round, one vote per
 * co-player of its group in seat order, its own seat and empty seats left out, and every vote
 * `Person`. Undefined for a player missing from the roster or whose group reads back
 * inconsistent, for which the app shows no game view either.
 */
export async function buildReport(engine: GameEngine, player: Player, playerCount: number, maxGroupSize: number): Promise<ReportVote[][] | undefined> {
  const groups = await readGroups(engine, player.address, playerCount, maxGroupSize);
  if (!groups) return undefined;
  const rounds = groups.map(({ ownIndex, members }) => {
    const memberIndices = new Set(members.map((member) => member.index));
    const chairs = groupSeats(ownIndex, playerCount, maxGroupSize);
    if (memberIndices.size !== chairs.filter((chair) => chair.occupied).length || chairs.some((chair) => chair.occupied !== memberIndices.has(chair.index))) return undefined;
    return chairs.filter((chair) => chair.occupied && chair.index !== ownIndex).map((): ReportVote => "Person");
  });
  return rounds.every((votes): votes is ReportVote[] => votes !== undefined) ? rounds : undefined;
}

/**
 * Every player's report as `buildReport` lays it out, read one player at a time in each of
 * `lanes`, with the players whose report wasn't built counted by error: a read that fails or gets
 * no answer in `GROUP_READ_MS` leaves its player without one. A read that timed out still runs on
 * its connection, so the lane goes on over one from `reconnect`.
 */
export async function readReports<Connection extends { engine: GameEngine; client: { destroy(): void } }>(
  players: Player[],
  lanes: Array<{ connection: Connection }>,
  reconnect: () => Connection,
  playerCount: number,
  maxGroupSize: number,
): Promise<{ built: Array<{ player: Player; fullReport: ReportVote[][] }>; notBuilt: Record<string, number> }> {
  const notBuilt: Record<string, number> = {};
  const replaceConnection = (lane: { connection: Connection }) => {
    lane.connection.client.destroy();
    lane.connection = reconnect();
  };
  const entries = await readInLanes(players, lanes, async (lane, player) => ({
    player,
    fullReport: await withTimeout(buildReport(lane.connection.engine, player, playerCount, maxGroupSize), GROUP_READ_MS, "seat read", () => replaceConnection(lane)).catch(
      (error: Error) => {
        bump(notBuilt, error.message);
        return undefined;
      },
    ),
  }));
  return { built: entries.filter((entry): entry is { player: Player; fullReport: ReportVote[][] } => entry.fullReport !== undefined), notBuilt };
}

/** How long the run reads chain time again, reconnecting, before it gives up on the node. */
const CHAIN_TIME_WAIT_MS = 600_000;

/** How long one read of every bot's row may take. */
const OUTCOME_READ_MS = 120_000;
/** How often the run reads the bots' rows while the game takes reports: about every 3 blocks. */
const REPORT_READ_EVERY_MS = 6_000;

/** What the chain shows of a game lite bots played from their own hosts, as phones do: read, never signed. */
export interface GameOutcomes {
  /** Bots in `Game.Players` once registration ended; null when not read. */
  signedUp: number | null;
  /** Bots whose report counted at the last block read while the game took reports; null when not read. */
  reported: number | null;
  /** Bots whose `Score.Participants` names the game as their last attended one after it ended; null when not read. */
  attended: number | null;
  /** Null for a game without a prize draw, or when not read. */
  draw: DrawOutcome | null;
  /** Null without an Asset Hub, or when not read. */
  credits: CreditsOutcome | null;
}

/** A `Game.Players` row: `registration` on previewnet's runtime, `registered` on paseo-next-v2's. */
type PlayerRow = { registered?: boolean; registration?: { type: string }; sent_report: boolean } | undefined;

async function readPlayerRows(api: PeopleApi, players: Player[], at: string): Promise<PlayerRow[]> {
  const rows = await withTimeout(api.query.Game.Players.getValues(players.map((player) => [Enum("Account", player.address)]), { at }), OUTCOME_READ_MS, "player rows read");
  return rows as unknown as PlayerRow[];
}

/** How many of `players` the game's `Game.Players` has signed up at the best block. */
export async function readSignUps(api: PeopleApi, players: Player[]): Promise<number> {
  const rows = await readPlayerRows(api, players, "best");
  return rows.filter((row) => row?.registered ?? row?.registration?.type === "Registered").length;
}

/**
 * How many of `players` have a report counted in game `gameIndex`: their `sent_report` at the
 * last best block read while the game was in Reporting there, read every `REPORT_READ_EVERY_MS`
 * until it isn't, since the pallet resets the rows once it processes them. Null when no read in
 * Reporting succeeded by `until`.
 */
export async function readReported(client: Pick<PolkadotClient, "getBestBlocks">, api: PeopleApi, players: Player[], gameIndex: number, until: number): Promise<number | null> {
  let reported: number | null = null;
  while (Date.now() < until) {
    try {
      const [best] = await withTimeout(client.getBestBlocks(), GROUP_READ_MS, "best block read");
      const game = await withTimeout(api.query.Game.Game.getValue({ at: best.hash }), GROUP_READ_MS, "game read");
      if (game?.index !== gameIndex || game.state.type !== "Reporting") return reported;
      reported = (await readPlayerRows(api, players, best.hash)).filter((row) => row?.sent_report).length;
    } catch (error) {
      console.warn(`[report] ${(error as Error).message}`);
    }
    await sleep(REPORT_READ_EVERY_MS);
  }
  return reported;
}

/** How many of `players` attended game `gameIndex`, by `Score.Participants` once the game ended. */
async function readAttended(api: PeopleApi, players: Player[], gameIndex: number): Promise<number> {
  const participants = await withTimeout(api.query.Score.Participants.getValues(players.map((player) => [Enum("Account", player.address)]), { at: "best" }), OUTCOME_READ_MS, "participants read");
  return participants.filter((participant) => participant?.last_attended_game === gameIndex).length;
}

/** A chain run that stopped before its result, with the claim steps it never reached. */
export class ChainStopped extends Error {
  constructor(
    message: string,
    readonly skipped: string[],
    cause: unknown,
  ) {
    super(message, { cause });
  }
}

/**
 * Plays one game with `players`. For deposit-backed players, funded accounts, the run signs: every
 * player signs up at once, the chain shuffles, and every player reports at once after the game's
 * length. Lite bots play from their own hosts as phones do, so the run signs nothing for them and
 * reads from the chain what they did: sign-ups, reports, attendance, prize and NFT claims. With a
 * root key the game is one this run schedules; without one the players join a scheduled game,
 * reusing the same accounts from game to game, so each pays its play deposit once. Every deadline
 * is the chain's clock, which a dev node runs at its own pace. A run that stops early throws
 * `ChainStopped`.
 */
export async function runChain(run: ChainRun): Promise<ChainResult> {
  const { target, players } = run;
  const isLite = players.length > 0 && players.every((player) => player.liteEntropy !== undefined);
  const { client, api, appClient, engine } = connectPeople(target);
  const pool = isLite ? undefined : SigningPool.open(target);
  const timeline: ChainResult["timeline"] = [];
  const findings: string[] = [];
  // Chain time and the game's state come over a connection of their own, opened again after a read
  // that gets no answer: one slow read must not end a run that follows its game for hours.
  let watch = connectPeople(target);
  const reconnectWatch = (reason: string) => {
    console.warn(`[chain] ${new Date().toISOString()} ${reason}; reconnecting`);
    watch.client.destroy();
    watch = connectPeople(target);
  };
  const chainNow = async () =>
    Number(
      await retryUntil(
        () => withTimeout(watch.api.query.Timestamp.Now.getValue({ at: "best" }), GROUP_READ_MS, "chain time read"),
        CHAIN_TIME_WAIT_MS,
        (error, attempt, pauseMs) => reconnectWatch(`${error.message} (attempt ${attempt}), next in ${pauseMs / 1000} s`),
      ),
    );
  let previousPhases: Phases | undefined;
  let watching = true;
  // On a live network the next game starts as soon as this one ends, so the end is a new index.
  let gameIndex: number | undefined;
  let blockFollower: BlockFollower | undefined;
  // The claim steps the run hasn't reached, which a run that stops early skips.
  const pending = new Set(pool ? [...(run.claim ? ["NFT claims"] : []), ...(run.draw ? ["prize draw claims"] : [])] : []);

  try {
    const ownGame = target.sudo !== undefined && run.gameAt === undefined;
    const chainPhases = await readPhaseDurations(api);
    let phases = chainPhases;
    let gameAt = run.gameAt;
    const signUpMs = pool ? signUpLeadMs(players.length, pool.size) : 0;
    // On a live network the game is someone else's: one whose registration ends before this run's
    // sign-ups are in fails here, before anything slow.
    const plan = ownGame ? null : await planGame(engine, api, gameAt, { bindMs: 0, signUpMs });
    if (plan) {
      gameAt = plan.playsAt;
      console.log(
        `[plan] ${new Date().toISOString()} target game ${plan.index ?? "next"} plays at ${iso(plan.playsAt)}, registration ends ${iso(plan.registrationEnds)}, needs ${Math.round(plan.neededMs / 1000)} s`,
      );
    }
    if (ownGame) {
      // Lite bots sign up free after a bind, so they get no funds.
      await clearAndFund(api, run, target.sudo!, isLite ? [] : players);
      const scheduled = await scheduleOwnGame(api, run, target.sudo!, chainPhases);
      gameAt = scheduled.gamePlayTime;
      phases = scheduled.phases;
      previousPhases = scheduled.previous;
    }

    blockFollower = await followBlockLoad(client, api);
    void (async () => {
      while (watching) {
        try {
          const current = await withTimeout(watch.api.query.Game.Game.getValue({ at: "best" }), GROUP_READ_MS, "game state read");
          const label = gameIndex !== undefined && current && current.index !== gameIndex ? "None" : stateLabel(current);
          if (timeline.at(-1)?.state !== label) {
            timeline.push({ state: label, at: Date.now() });
            console.log(`[chain] game: ${label}`);
          }
        } catch (error) {
          if (watching) reconnectWatch(`game state not read: ${(error as Error).message}`);
        }
        await sleep(1_000);
      }
    })();
    const waitFor = async (accept: (state: string) => boolean, timeoutMs: number, what: string) => {
      const until = Date.now() + timeoutMs;
      while (!accept(timeline.at(-1)?.state ?? "")) {
        if (Date.now() > until) throw new Error(`no ${what} within ${timeoutMs / 1000} s; game ${timeline.at(-1)?.state}`);
        await sleep(500);
      }
    };

    // The players sign up as soon as the game takes sign-ups and report after it, so the run lasts
    // until the game: one further away than the run's wait fails at once.
    const game = await waitForGame(engine, gameAt, ownGame ? 0 : signUpMs, run.registrationWaitMs);
    gameIndex = game.index;
    blockFollower.followGame(game.index);
    if (run.draw && game.airdrops_scheduled === 0) {
      const remedy = ownGame ? `: fund ${GAME_AIRDROP_SOURCE} with the prize asset` : "";
      findings.push(`draw: game ${game.index} has no prize draw${remedy}`);
    }
    let signUp: Burst | null = null;
    let signedSignUps: SignedSignUps | null = null;
    const outcomes: GameOutcomes = { signedUp: null, reported: null, attended: null, draw: null, credits: null };
    if (pool) {
      // Funded only now on a live network: a deposit of the previous game counts until that game lets it go.
      if (!ownGame) await topUpPlayers(target, api, players);
      signedSignUps = await signSignUps(pool, players, run.draw);
      const { extrinsics: signUpExtrinsics, refusals, drawSkips } = signedSignUps;
      for (const [reason, count] of Object.entries(refusals)) {
        if (reason !== ALREADY_REGISTERED) findings.push(`sign-up not built, ${reason}: ${count}`);
      }
      if (run.draw && game.airdrops_scheduled > 0) {
        for (const [kind, count] of Object.entries(drawSkips)) {
          if (kind !== NOT_MEMBER_YET) findings.push(`draw: ${count} sign-ups entered no draw, ${kind}`);
        }
      }

      console.log(`[chain] game ${game.index}: ${signUpExtrinsics.length} players sign up`);
      signUp = await submitBurst(signUpExtrinsics, api, client, target.rpc, run.connections, () => game.registration_ends * 1000);
      console.log(`[chain] sign-ups: ${signUp.ok}/${signUp.submitted} in ${signUp.durationMs} ms`);
      const signedUp = await withTimeout(api.query.Game.Game.getValue({ at: "best" }), GROUP_READ_MS, "game read").then(
        (current) => (current?.index === game.index && current.state.type === "Registration" ? `${current.state.value.next_player_index} players in game ${game.index}` : `game ${game.index} ${current?.index === game.index ? current.state.type : "over"}`),
        (error: Error) => error.message,
      );
      console.log(`[sign-up] ${new Date().toISOString()} on chain: ${signUp.inTime} of ${signUpExtrinsics.length} before registration ended; ${signedUp}`);
      if (signUp.inTime < signUpExtrinsics.length) {
        findings.push(`sign-up: ${signUpExtrinsics.length - signUp.inTime} of ${signUpExtrinsics.length} not in before registration ended`);
      }
    } else {
      const untilRegistrationEnd = game.registration_ends * 1000 - (await chainNow());
      await waitFor((state) => !state.startsWith("Registration"), Math.max(0, untilRegistrationEnd) + 600_000, "registration end");
      if (timeline.at(-1)!.state.startsWith("Shuffle")) {
        try {
          outcomes.signedUp = await readSignUps(api, players);
          console.log(`[sign-up] ${new Date().toISOString()} ${outcomes.signedUp} of ${players.length} bots in game ${game.index}`);
          if (outcomes.signedUp < players.length) findings.push(`sign-up: ${players.length - outcomes.signedUp} of ${players.length} bots not in game ${game.index} when registration ended`);
        } catch (error) {
          findings.push(`sign-up: bots' rows not read, ${(error as Error).message}`);
        }
      }
    }

    const untilGame = game.game_date * 1000 - (await chainNow());
    await waitFor((state) => state.startsWith("Reporting") || state === "None" || state.startsWith("Cancelling"), Math.max(0, untilGame) + 600_000, "Reporting");
    const lastState = timeline.at(-1)!.state;
    const reachedReporting = lastState.startsWith("Reporting");
    let report: BurstSummary | null = null;
    let claim: ClaimResult | null = null;
    if (!reachedReporting) {
      findings.push(`shuffle: the game went to ${lastState} instead of Reporting`);
    } else {
      if (pool) {
        // Built and signed now, while the last turns play, and sent once the last turn is over: over
        // connections of their own, since reads that share one client queue behind each other.
        // Every step ends by the end of reporting.
        const reading = connectPeople(target);
        const seatLanes = Array.from({ length: SEAT_READ_CONNECTIONS }, () => ({ connection: connectPeople(target) }));
        let step = "roster read";
        let reports: Player[] = [];
        let reportExtrinsics: string[] = [];
        const prepareReports = async () => {
          const { game: current, playerCount } = await waitForGroups(reading.engine, game.index, Date.now() + 120_000);
          step = "seat reads";
          const { built, notBuilt } = await readReports(players, seatLanes, () => connectPeople(target), playerCount, current.max_group_size);
          step = "signing";
          const chain = fromPapi(client, api);
          const signingStarted = Date.now();
          const outcomes = await Promise.allSettled(
            built.map(({ player, fullReport }) => pool.signOne({ player, chain: "people", signer: "participant", tx: reportTx(chain, { fullReport }) }, "report")),
          );
          const signed: Array<{ player: Player; extrinsic: string }> = [];
          for (const [position, outcome] of outcomes.entries()) {
            if (outcome.status === "fulfilled") signed.push({ player: built[position].player, extrinsic: outcome.value });
            else bump(notBuilt, (outcome.reason as Error).message);
          }
          console.log(`[report] ${signed.length}/${built.length} reports signed in ${((Date.now() - signingStarted) / 1000).toFixed(1)} s on ${pool.size} threads`);
          return { current, notBuilt, signed };
        };
        try {
          const untilReportEnd = Math.max(0, game.report_ends * 1000 - (await chainNow()));
          const { current, notBuilt, signed } = await withTimeout(prepareReports(), untilReportEnd, "reporting end");
          reports = signed.map(({ player }) => player);
          reportExtrinsics = signed.map(({ extrinsic }) => extrinsic);
          if (current.rounds !== run.rounds || current.max_group_size !== run.maxGroupSize) {
            findings.push(`game shape: the game plays ${current.rounds} rounds in groups of up to ${current.max_group_size}, the bots' messages assume ${run.rounds} of ${run.maxGroupSize}`);
          }
          if (reports.length < players.length) findings.push(`report: ${players.length - reports.length} of ${players.length} players' reports not built ${JSON.stringify(notBuilt)}`);
        } catch (error) {
          findings.push(`report: ${step} stopped, ${(error as Error).message}`);
        } finally {
          reading.client.destroy();
          for (const { connection } of seatLanes) connection.client.destroy();
        }
        while ((await chainNow()) < game.game_date * 1000 + run.playMs) await sleep(1_000);
        console.log(`[chain] ${reports.length} players report`);
        const burst = await submitBurst(
          reportExtrinsics,
          api,
          client,
          target.rpc,
          run.connections,
          (chainStart) => Math.min(chainStart + run.reportWindowMs, game.report_ends * 1000),
        );
        report = summarizeBurst(burst);
        console.log(`[chain] reports: ${burst.ok}/${burst.submitted}, ${burst.inTime} within ${run.reportWindowMs / 1000} s`);
        if (burst.inTime < reports.length) {
          findings.push(`report: ${reports.length - burst.inTime} of ${reports.length} not in within ${run.reportWindowMs / 1000} s`);
        }
        pending.delete("NFT claims");
        if (run.claim && burst.firstBlock !== null) {
          // The credits arrive on Asset Hub while the game still takes reports.
          try {
            claim = await claimCredits(target, appClient, players, game.index, { kind: "live", sinceBlock: burst.firstBlock }, run.connections, pool);
            findings.push(...claimFindings(claim));
          } catch (error) {
            findings.push(`claim: stopped on ${(error as Error).message}`);
          }
        }
      } else {
        const untilReportEnd = Math.max(0, game.report_ends * 1000 - (await chainNow()));
        outcomes.reported = await readReported(client, api, players, game.index, Date.now() + untilReportEnd + 600_000);
        console.log(`[report] ${new Date().toISOString()} ${outcomes.reported ?? "–"} bots' reports counted in game ${game.index}`);
        if (outcomes.reported === null) findings.push("report: the bots' rows weren't read while the game took reports");
        else if (outcomes.signedUp !== null && outcomes.reported < outcomes.signedUp) {
          findings.push(`report: ${outcomes.signedUp - outcomes.reported} of ${outcomes.signedUp} bots signed up have no report counted by the end of reporting`);
        }
      }
      const remainingMs = (game.report_ends + phases.player_process) * 1000 - (await chainNow());
      try {
        await waitFor((state) => state === "None" || state.startsWith("Cancelling"), Math.max(0, remainingMs) + 600_000, "game end");
        if (timeline.at(-1)!.state !== "None") findings.push(`player processing: the game went to ${timeline.at(-1)!.state}`);
      } catch (error) {
        findings.push(`player processing: ${(error as Error).message}`);
      }
    }
    const ended = reachedReporting && timeline.at(-1)!.state === "None";
    let draw: ChainResult["draw"] = null;
    pending.delete("prize draw claims");
    if (pool && signedSignUps && run.draw && game.airdrops_scheduled > 0) {
      const { drawEntries, drawTickets, drawSkips } = signedSignUps;
      draw = { entries: drawEntries, skips: drawSkips, outcome: null };
      if (drawEntries > 0 && ended) {
        try {
          const outcome = await claimDrawPrizes(engine, pool, client, api, target, players, game.index, run.connections);
          draw.outcome = outcome;
          console.log(`[chain] draw: ${outcome.tickets} tickets, ${outcome.winners.length} wins, ${outcome.claimCount} claimed`);
          if (outcome.tickets < drawTickets) findings.push(`draw: ${drawTickets - outcome.tickets} of ${drawTickets} tickets the sign-ups carried are not on chain`);
          // In a game of the run's own only bots enter, so one wins; real players may win a live game's.
          if (outcome.winners.length === 0 && ownGame) findings.push("draw: no winner");
          if (outcome.claimCount < outcome.winners.length) findings.push(`draw: ${outcome.winners.length - outcome.claimCount} of ${outcome.winners.length} prizes not claimed`);
          for (const [reason, count] of Object.entries(outcome.ineligible)) findings.push(`draw claim not eligible, ${reason}: ${count}`);
          for (const [failure, count] of Object.entries(outcome.claimFailures)) findings.push(`draw claim ${failure}: ${count}`);
        } catch (error) {
          findings.push(`draw: stopped on ${(error as Error).message}`);
        }
      } else if (drawEntries > 0) {
        findings.push("draw: the game didn't end, so no prize was claimed");
      }
    }
    if (isLite && ended) {
      // The bots claim their prizes and NFTs after the game, so these reads wait for them to.
      const [attended, drawOutcome, credits] = await Promise.allSettled([
        readAttended(api, players, game.index),
        game.airdrops_scheduled > 0 ? observeDraws(engine, api, players, game.index) : null,
        target.assetHubRpc ? observeCredits(target, players, game.index) : null,
      ]);
      if (attended.status === "fulfilled") outcomes.attended = attended.value;
      else findings.push(`attendance: not read, ${(attended.reason as Error).message}`);
      if (drawOutcome.status === "fulfilled") outcomes.draw = drawOutcome.value;
      else findings.push(`draw: not read, ${(drawOutcome.reason as Error).message}`);
      if (outcomes.draw && outcomes.draw.claimed < outcomes.draw.wins) {
        findings.push(`draw: ${outcomes.draw.wins - outcomes.draw.claimed} of ${outcomes.draw.wins} prizes the bots won not claimed within ${Math.round(outcomes.draw.claimWaitMs / 1000)} s`);
      }
      if (credits.status === "fulfilled") outcomes.credits = credits.value;
      else findings.push(`NFT credits: not read, ${(credits.reason as Error).message}`);
      if (outcomes.credits && outcomes.credits.awarded === 0 && (outcomes.reported ?? 0) > 0) findings.push("NFT credits: the game awarded the bots none");
    } else if (isLite) {
      findings.push("outcomes: the game didn't end, so attendance, prizes and NFT credits weren't read");
    }
    for (const [failure, count] of Object.entries(signUp?.failures ?? {})) findings.push(`sign-up ${failure}: ${count}`);
    for (const [failure, count] of Object.entries(report?.failures ?? {})) findings.push(`report ${failure}: ${count}`);
    // The game's last blocks are best, not yet finalized, when the run sees the game end.
    const lastBestBlock = blockFollower.bestNumber();
    const blocksComplete = await blockFollower.waitForBlock(lastBestBlock, FINALIZED_WAIT_MS);
    const blocks = [...blockFollower.blocks].sort((a, b) => a.number - b.number);
    const gameSummary = { index: game.index, gamePlayTime: game.game_date, registrationEnds: game.registration_ends, reportEnds: game.report_ends };
    const signUpSummary = signUp && summarizeBurst(signUp);
    const limits = findBlockLimits({ blocks, game: gameSummary, phases, signUp: signUpSummary, report });
    findings.push(...limits.findings);
    const notes = blockFollower.notes();
    if (!blocksComplete) notes.push(`finalized blocks up to #${lastBestBlock} not read within ${FINALIZED_WAIT_MS / 1000} s of the game end`);
    for (const [label, burst] of [["sign-up", signUp], ["report", report]] as const) {
      for (const [error, count] of Object.entries(burst?.connectFailures ?? {})) notes.push(`${label}: ${count} of ${run.connections} connections not opened, ${error}`);
    }
    if (outcomes.credits && total(outcomes.credits.unread) > 0) notes.push(`NFT credits of ${total(outcomes.credits.unread)} bots not read ${JSON.stringify(outcomes.credits.unread)}`);
    let proposals: Proposal[] | null = null;
    const gameBlocks = splitStates(blocks, game.index).flatMap((window) => window.blocks);
    if (target.network === "previewnet" && gameBlocks.length > 0) {
      const [first, last] = [gameBlocks[0], gameBlocks.at(-1)!];
      proposals = await readProposals(first.number, last.number, first.timestamp, last.timestamp).catch((error: Error) => {
        notes.push(`collator log not read: ${error.message}`);
        return null;
      });
    }

    const result: ChainResult = {
      layer: "chain",
      runId: run.runId,
      players: players.length,
      target: target.label,
      verdict: findings.length === 0 ? "pass" : "fail",
      findings,
      phases,
      game: gameSummary,
      timeline,
      signUp: signUpSummary,
      report,
      claim,
      blocks,
      proposals,
      notes,
      capacity: limits.capacity,
      outcomes: isLite ? outcomes : null,
      plan,
      draw,
    };
    await mkdir(run.outDir, { recursive: true });
    await writeFile(join(run.outDir, `chain.n${players.length}.json`), JSON.stringify(result, null, 2));
    return result;
  } catch (error) {
    throw new ChainStopped((error as Error).message, [...pending], error);
  } finally {
    watching = false;
    watch.client.destroy();
    blockFollower?.stop();
    // The phases apply to every later game, so a run on a shared network sets them back.
    if (previousPhases && target.sudo) {
      await dispatchAsRoot(api, target.sudo, [api.tx.Game.set_game_phases({ phases: previousPhases }).decodedCall], 1, "restore phases").catch(
        (error: Error) => console.warn(`[chain] phases not restored: ${error.message}`),
      );
    }
    await pool?.close();
    client.destroy();
  }
}
