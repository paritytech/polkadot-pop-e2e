import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fromPapi, groupSeats, reportTx, type ReportVote } from "@parity/product-sdk-individuality";
import type { GameEngine } from "@jollity/protocol/src/engine";
import { GROUP_READ_MS, readGroups, waitForGroups } from "./chain-seats.js";
import { followBlockLoad, stateLabel, type BlockFollower, type BlockLoad } from "./block-load.js";
import { submitBurst, summarizeBurst, type BurstSummary } from "./burst.js";
import { readProposals, type Proposal } from "./collator-log.js";
import { claimCredits, type ClaimResult } from "./claim.js";
import { buildDraw, claimDrawPrizes, GAME_AIRDROP_SOURCE, type DrawResult } from "./draw.js";
import {
  ALREADY_REGISTERED,
  BIND_MS,
  bindLiteBots,
  NOT_MEMBER_YET,
  planGame,
  PLAYER_FUNDS,
  readPhaseDurations,
  signSignUps,
  signUpLeadMs,
  topUpPlayers,
  unboundBots,
  waitForGame,
  type GamePlan,
} from "./join.js";
import type { Keypair, Player } from "./keys.js";
import { dispatchAsRoot, fundPlayers } from "./root.js";
import { findBlockLimits, splitStates } from "./phases.js";
import { SigningPool } from "./signing-pool.js";
import { bump } from "./stats.js";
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
  /** The accounts that play, the same ones a run's message bots sign with. */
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
  /** Claims the credits the game awarded as NFTs on Asset Hub once they arrive there. */
  claim: boolean;
  /** Every player enters the game's prize draws, and the winners claim; a game this run schedules gets one draw. */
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
  signUp: BurstSummary;
  report: BurstSummary | null;
  /** Claiming the game's credits as NFTs on Asset Hub, when the run claims. */
  claim: ClaimResult | null;
  /** Every finalized People block from the run's start to its end. */
  blocks: BlockLoad[];
  /** Collator 1's proposals in the game's blocks, from previewnet's public log; null elsewhere or when the log wasn't read. */
  proposals: Proposal[] | null;
  /** What the run couldn't read, without failing it. */
  notes: string[];
  /** Where People blocks came close to their limits without failing the run. */
  capacity: string[];
  /** Lite bots' binds this run made, by outcome, with how long they took, and how many have a deposit reserved after signing up; null for deposit-backed bots. */
  lite: { binds: Record<string, number>; bindMs: number; withDeposit: number } | null;
  /** The prize draws: sign-ups that entered them and why the others didn't, then tickets, winners and claims; null without `draw`. */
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
    // The schedules go first, so no copied game starts once the current one ends. Only a game in
    // registration or the shuffle can be cancelled; reporting can be ended at once on a testnet;
    // player processing and cancelling finish by themselves within a few blocks.
    const endCurrent =
      existing?.state.type === "Registration" || existing?.state.type === "Shuffle"
        ? [api.tx.Game.cancel_game().decodedCall]
        : existing?.state.type === "Reporting"
          ? [api.tx.Game.testnet_force_end_reporting().decodedCall]
          : [];
    const calls = [
      ...schedules.map((schedule) => api.tx.Game.remove_scheduled_game({ game_play_time: schedule.game_play_time }).decodedCall),
      ...endCurrent,
    ];
    if (calls.length > 0) await dispatchAsRoot(api, sudo, calls, calls.length, "take-over");
    const until = Date.now() + 600_000;
    while (await api.query.Game.Game.getValue({ at: "best" })) {
      if (Date.now() > until) throw new Error(`${target.label}: the game on chain did not end within 10 min of the take-over`);
      await sleep(2_000);
    }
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

/** How long the run reads chain time again, reconnecting, before it gives up on the node. */
const CHAIN_TIME_WAIT_MS = 600_000;

/** A chain run that stopped before its result, with the claim steps it never reached. */
export class ChainStopped extends Error {
  constructor(
    message: string,
    readonly skipped: string[],
  ) {
    super(message);
  }
}

/**
 * Plays one game with `players` funded accounts: every player signs up at once, the chain
 * shuffles, and every player reports at once after the game's length. With a root key the game
 * is one this run schedules; without one the players join a scheduled game, reusing the same
 * accounts from game to game, so each pays its play deposit once. Every deadline is the chain's
 * clock, which a dev node runs at its own pace. A run that stops early throws `ChainStopped`.
 */
export async function runChain(run: ChainRun): Promise<ChainResult> {
  const { target } = run;
  const { client, api, appClient, engine } = connectPeople(target);
  const pool = SigningPool.open(target);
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
  const pending = new Set([...(run.claim ? ["NFT claims"] : []), ...(run.draw ? ["prize draw claims"] : [])]);

  try {
    const { players } = run;
    // Lite bots sign up free after a bind, so they get no funds.
    const isLite = players.length > 0 && players.every((player) => player.liteEntropy !== undefined);
    const ownGame = target.sudo !== undefined && run.gameAt === undefined;
    const chainPhases = await readPhaseDurations(api);
    let phases = chainPhases;
    let gameAt = run.gameAt;
    const unbound = isLite ? await unboundBots(api, players) : [];
    const signUpMs = signUpLeadMs(players.length, pool.size);
    // On a live network the game is someone else's: one whose registration ends before this run's
    // binds and sign-ups are in fails here, before anything slow.
    const plan = ownGame ? null : await planGame(engine, api, gameAt, { bindMs: unbound.length * BIND_MS, signUpMs });
    if (plan) {
      gameAt = plan.playsAt;
      console.log(
        `[plan] ${new Date().toISOString()} target game ${plan.index ?? "next"} plays at ${iso(plan.playsAt)}, registration ends ${iso(plan.registrationEnds)}, needs ${Math.round(plan.neededMs / 1000)} s`,
      );
    }
    // `load people` binds every lite bot; the ones still unbound are bound here, before the game opens.
    const bind = unbound.length > 0 ? await bindLiteBots(pool, unbound) : { outcomes: {}, refusals: {}, durationMs: 0 };
    if (isLite) console.log(`[bind] ${unbound.length} of ${players.length} lite bots needed a bind, ${(bind.durationMs / 1000).toFixed(1)} s`);
    for (const [reason, count] of Object.entries(bind.refusals)) findings.push(`bind refused, ${reason}: ${count}`);
    if (ownGame) {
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
    // Funded only now on a live network: a deposit of the previous game counts until that game lets it go.
    if (!ownGame && !isLite) await topUpPlayers(target, api, players);
    const { extrinsics: signUpExtrinsics, refusals, drawEntries, drawTickets, drawSkips } = await signSignUps(pool, players, run.draw);
    for (const [reason, count] of Object.entries(refusals)) {
      if (reason !== ALREADY_REGISTERED) findings.push(`sign-up not built, ${reason}: ${count}`);
    }
    if (run.draw && game.airdrops_scheduled > 0) {
      for (const [kind, count] of Object.entries(drawSkips)) {
        if (kind !== NOT_MEMBER_YET) findings.push(`draw: ${count} sign-ups entered no draw, ${kind}`);
      }
    }

    console.log(`[chain] game ${game.index}: ${signUpExtrinsics.length} players sign up`);
    const signUp = await submitBurst(signUpExtrinsics, api, client, target.rpc, run.connections, () => game.registration_ends * 1000);
    console.log(`[chain] sign-ups: ${signUp.ok}/${signUp.submitted} in ${signUp.durationMs} ms`);
    const signedUp = await withTimeout(api.query.Game.Game.getValue({ at: "best" }), GROUP_READ_MS, "game read").then(
      (current) => (current?.index === game.index && current.state.type === "Registration" ? `${current.state.value.next_player_index} players in game ${game.index}` : `game ${game.index} ${current?.index === game.index ? current.state.type : "over"}`),
      (error: Error) => error.message,
    );
    console.log(`[sign-up] ${new Date().toISOString()} on chain: ${signUp.inTime} of ${signUpExtrinsics.length} before registration ended; ${signedUp}`);
    if (signUp.inTime < signUpExtrinsics.length) {
      findings.push(`sign-up: ${signUpExtrinsics.length - signUp.inTime} of ${signUpExtrinsics.length} not in before registration ended`);
    }
    let lite: ChainResult["lite"] = null;
    if (isLite) {
      const accounts = await api.query.System.Account.getValues(players.map((player) => [player.address]), { at: "best" });
      lite = { binds: bind.outcomes, bindMs: bind.durationMs, withDeposit: accounts.filter((account) => account.data.reserved > 0n).length };
      console.log(`[chain] lite sign-ups: ${lite.withDeposit} of ${players.length} lite bots have a deposit reserved`);
      if (lite.withDeposit > 0) findings.push(`sign-up: ${lite.withDeposit} of ${players.length} lite bots have a deposit reserved`);
    }

    const untilGame = game.game_date * 1000 - (await chainNow());
    await waitFor((state) => state.startsWith("Reporting") || state === "None" || state.startsWith("Cancelling"), Math.max(0, untilGame) + 600_000, "Reporting");
    const lastState = timeline.at(-1)!.state;
    let report: BurstSummary | null = null;
    let claim: ClaimResult | null = null;
    if (!lastState.startsWith("Reporting")) {
      findings.push(`shuffle: the game went to ${lastState} instead of Reporting`);
    } else {
      // Built and signed now, while the last turns play, and sent once the last turn is over: over
      // fresh connections, since the run's own one was idle through the shuffle and a congested
      // node closes idle subscriptions. Every step ends by the end of reporting.
      const reading = connectPeople(target);
      const seatLanes = Array.from({ length: SEAT_READ_CONNECTIONS }, () => ({ connection: connectPeople(target) }));
      let step = "roster read";
      let reports: Array<{ player: Player; fullReport: ReportVote[][] }> = [];
      let reportExtrinsics: string[] = [];
      const prepareReports = async () => {
        const { game: current, playerCount } = await waitForGroups(reading.engine, game.index, Date.now() + 120_000);
        step = "seat reads";
        const notBuilt: Record<string, number> = {};
        // A read that timed out still runs on its connection, so the lane goes on over a new one.
        const replaceConnection = (lane: (typeof seatLanes)[number]) => {
          lane.connection.client.destroy();
          lane.connection = connectPeople(target);
        };
        const entries = await readInLanes(players, seatLanes, async (lane, player) => ({
          player,
          fullReport: await withTimeout(buildReport(lane.connection.engine, player, playerCount, current.max_group_size), GROUP_READ_MS, "seat read", () =>
            replaceConnection(lane),
          ).catch((error: Error) => {
            bump(notBuilt, error.message);
            return undefined;
          }),
        }));
        const built = entries.filter((entry): entry is { player: Player; fullReport: ReportVote[][] } => entry.fullReport !== undefined);
        step = "signing";
        const chain = fromPapi(client, api);
        const extrinsics = await pool.sign(
          built.map(({ player, fullReport }) => ({ player, chain: "people" as const, signer: "participant" as const, tx: reportTx(chain, { fullReport }) })),
          "report",
        );
        return { current, notBuilt, built, extrinsics };
      };
      try {
        const untilReportEnd = Math.max(0, game.report_ends * 1000 - (await chainNow()));
        const { current, notBuilt, built, extrinsics } = await withTimeout(prepareReports(), untilReportEnd, "reporting end");
        reports = built;
        reportExtrinsics = extrinsics;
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
          claim = await claimCredits(target, appClient, players, game.index, burst.firstBlock, run.connections, pool);
          if (claim.claimable < claim.awarded) {
            findings.push(`claim: ${claim.awarded - claim.claimable} of ${claim.awarded} credits not claimable after ${Math.round(claim.claimableAfterMs / 1000)} s`);
          }
          if (claim.collections.length === 0) findings.push("claim: no claimable collection on Asset Hub");
          if (claim.burst && claim.claimed < claim.claimable) findings.push(`claim: ${claim.claimable - claim.claimed} of ${claim.claimable} credits not claimed on chain`);
          for (const [failure, count] of Object.entries(claim.burst?.failures ?? {})) findings.push(`claim ${failure}: ${count}`);
        } catch (error) {
          findings.push(`claim: stopped on ${(error as Error).message}`);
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
    let draw: ChainResult["draw"] = null;
    pending.delete("prize draw claims");
    if (run.draw && game.airdrops_scheduled > 0) {
      draw = { entries: drawEntries, skips: drawSkips, outcome: null };
      if (drawEntries > 0 && timeline.at(-1)!.state === "None") {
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
    for (const [failure, count] of Object.entries(signUp.failures)) findings.push(`sign-up ${failure}: ${count}`);
    for (const [failure, count] of Object.entries(report?.failures ?? {})) findings.push(`report ${failure}: ${count}`);
    // The game's last blocks are best, not yet finalized, when the run sees the game end.
    const lastBestBlock = blockFollower.bestNumber();
    const blocksComplete = await blockFollower.waitForBlock(lastBestBlock, FINALIZED_WAIT_MS);
    const blocks = [...blockFollower.blocks].sort((a, b) => a.number - b.number);
    const gameSummary = { index: game.index, gamePlayTime: game.game_date, registrationEnds: game.registration_ends, reportEnds: game.report_ends };
    const signUpSummary = summarizeBurst(signUp);
    const limits = findBlockLimits({ blocks, game: gameSummary, phases, signUp: signUpSummary, report });
    findings.push(...limits.findings);
    const notes = blockFollower.notes();
    if (!blocksComplete) notes.push(`finalized blocks up to #${lastBestBlock} not read within ${FINALIZED_WAIT_MS / 1000} s of the game end`);
    for (const [label, burst] of [["sign-up", signUp], ["report", report]] as const) {
      for (const [error, count] of Object.entries(burst?.connectFailures ?? {})) notes.push(`${label}: ${count} of ${run.connections} connections not opened, ${error}`);
    }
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
      lite,
      plan,
      draw,
    };
    await mkdir(run.outDir, { recursive: true });
    await writeFile(join(run.outDir, `chain.n${players.length}.json`), JSON.stringify(result, null, 2));
    return result;
  } catch (error) {
    throw new ChainStopped((error as Error).message, [...pending]);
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
    await pool.close();
    client.destroy();
  }
}
