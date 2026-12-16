import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Enum, type PolkadotClient } from "polkadot-api";
import { followBlockLoad, stateLabel, type BlockFollower, type BlockLoad } from "./block-load.js";
import { readProposals, type Proposal } from "./collator-log.js";
import { observeCredits, type CreditsOutcome } from "./credits.js";
import { observeDraws, type DrawOutcome } from "./draw.js";
import { readPhaseDurations, waitForGame } from "./join.js";
import type { Player } from "./keys.js";
import { findBlockLimits, splitStates } from "./phases.js";
import { total } from "./stats.js";
import { connectPeople, type PeopleApi, type Target } from "./target.js";
import { retryUntil, sleep, withTimeout } from "./time.js";

/** How long the run waits after the game for its last blocks to be finalized and read. */
const FINALIZED_WAIT_MS = 120_000;
/** How long one read of the game's state or chain time may take before the run reads again over a new connection. */
const STATE_READ_MS = 30_000;

export interface Phases {
  registration: number;
  shuffle: number;
  post_shuffle_margin: number;
  reporting: number;
  player_process: number;
}

export interface ChainRun {
  runId: string;
  /** The lite bots, which play from their own hosts. */
  players: Player[];
  target: Target;
  outDir: string;
  /** The game playing at this chain time, else the closest one scheduled. */
  gameAt: number | undefined;
  /** How long the run waits for its game to open registration. */
  registrationWaitMs: number;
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
  /** Every finalized People block from the run's start to its end. */
  blocks: BlockLoad[];
  /** Collator 1's proposals in the game's blocks, from previewnet's public log; null elsewhere or when the log wasn't read. */
  proposals: Proposal[] | null;
  /** What the run couldn't read, without failing it. */
  notes: string[];
  /** Where People blocks came close to their limits without failing the run. */
  capacity: string[];
  /** What the bots did in the game, read from the chain. */
  outcomes: GameOutcomes;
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
 * last block in Reporting, since the pallet resets the rows once it processes them. The run reads
 * the best block every `REPORT_READ_EVERY_MS`; once the game has left Reporting there, it walks
 * back through parent blocks to the last one still in Reporting, so reports included after the
 * last read count too. Null when no read in Reporting succeeded by `until`.
 */
export async function readReported(client: Pick<PolkadotClient, "getBestBlocks" | "getBlockHeader">, api: PeopleApi, players: Player[], gameIndex: number, until: number): Promise<number | null> {
  const countAt = async (hash: string) => (await readPlayerRows(api, players, hash)).filter((row) => row?.sent_report).length;
  const inReporting = async (hash: string) => {
    const game = await withTimeout(api.query.Game.Game.getValue({ at: hash }), STATE_READ_MS, "game read");
    return game?.index === gameIndex && game.state.type === "Reporting";
  };
  let reported: number | null = null;
  let lastRead: number | undefined;
  while (Date.now() < until) {
    try {
      const [best] = await withTimeout(client.getBestBlocks(), STATE_READ_MS, "best block read");
      if (!(await inReporting(best.hash))) {
        if (lastRead === undefined) return reported;
        // Back from the best block to the last block in Reporting, which the last read may have missed.
        for (let hash = best.hash, number = best.number; number - 1 > lastRead; number--) {
          hash = (await withTimeout(client.getBlockHeader(hash), STATE_READ_MS, "block header read")).parentHash;
          if (await inReporting(hash)) return await countAt(hash);
        }
        return reported;
      }
      reported = await countAt(best.hash);
      lastRead = best.number;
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

/**
 * Follows one game the lite bots play from their own hosts, as phones do, and reads from the chain
 * what they did: sign-ups, reports, attendance, prize and NFT claims. The run signs nothing. Every
 * deadline is the chain's clock.
 */
export async function runChain(run: ChainRun): Promise<ChainResult> {
  const { target, players } = run;
  const { client, api, engine } = connectPeople(target);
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
        () => withTimeout(watch.api.query.Timestamp.Now.getValue({ at: "best" }), STATE_READ_MS, "chain time read"),
        CHAIN_TIME_WAIT_MS,
        (error, attempt, pauseMs) => reconnectWatch(`${error.message} (attempt ${attempt}), next in ${pauseMs / 1000} s`),
      ),
    );
  let watching = true;
  // On a live network the next game starts as soon as this one ends, so the end is a new index.
  let gameIndex: number | undefined;
  let blockFollower: BlockFollower | undefined;

  try {
    const phases = await readPhaseDurations(api);
    blockFollower = await followBlockLoad(client, api);
    void (async () => {
      while (watching) {
        try {
          const current = await withTimeout(watch.api.query.Game.Game.getValue({ at: "best" }), STATE_READ_MS, "game state read");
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

    const game = await waitForGame(engine, run.gameAt, 0, run.registrationWaitMs);
    gameIndex = game.index;
    blockFollower.followGame(game.index);
    const outcomes: GameOutcomes = { signedUp: null, reported: null, attended: null, draw: null, credits: null };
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

    const untilGame = game.game_date * 1000 - (await chainNow());
    await waitFor((state) => state.startsWith("Reporting") || state === "None" || state.startsWith("Cancelling"), Math.max(0, untilGame) + 600_000, "Reporting");
    const lastState = timeline.at(-1)!.state;
    const reachedReporting = lastState.startsWith("Reporting");
    if (!reachedReporting) {
      findings.push(`shuffle: the game went to ${lastState} instead of Reporting`);
    } else {
      const untilReportEnd = Math.max(0, game.report_ends * 1000 - (await chainNow()));
      outcomes.reported = await readReported(client, api, players, game.index, Date.now() + untilReportEnd + 600_000);
      console.log(`[report] ${new Date().toISOString()} ${outcomes.reported ?? "–"} bots' reports counted in game ${game.index}`);
      if (outcomes.reported === null) findings.push("report: the bots' rows weren't read while the game took reports");
      else if (outcomes.signedUp !== null && outcomes.reported < outcomes.signedUp) {
        findings.push(`report: ${outcomes.signedUp - outcomes.reported} of ${outcomes.signedUp} bots signed up have no report counted by the end of reporting`);
      }
      const remainingMs = (game.report_ends + phases.player_process) * 1000 - (await chainNow());
      try {
        await waitFor((state) => state === "None" || state.startsWith("Cancelling"), Math.max(0, remainingMs) + 600_000, "game end");
        if (timeline.at(-1)!.state !== "None") findings.push(`player processing: the game went to ${timeline.at(-1)!.state}`);
      } catch (error) {
        findings.push(`player processing: ${(error as Error).message}`);
      }
    }
    if (reachedReporting && timeline.at(-1)!.state === "None") {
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
    } else {
      findings.push("outcomes: the game didn't end, so attendance, prizes and NFT credits weren't read");
    }
    // The game's last blocks are best, not yet finalized, when the run sees the game end.
    const lastBestBlock = blockFollower.bestNumber();
    const blocksComplete = await blockFollower.waitForBlock(lastBestBlock, FINALIZED_WAIT_MS);
    const blocks = [...blockFollower.blocks].sort((a, b) => a.number - b.number);
    const gameSummary = { index: game.index, gamePlayTime: game.game_date, registrationEnds: game.registration_ends, reportEnds: game.report_ends };
    const limits = findBlockLimits({ blocks, game: gameSummary, phases });
    findings.push(...limits.findings);
    const notes = blockFollower.notes();
    if (!blocksComplete) notes.push(`finalized blocks up to #${lastBestBlock} not read within ${FINALIZED_WAIT_MS / 1000} s of the game end`);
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
      blocks,
      proposals,
      notes,
      capacity: limits.capacity,
      outcomes,
    };
    await mkdir(run.outDir, { recursive: true });
    await writeFile(join(run.outDir, `chain.n${players.length}.json`), JSON.stringify(result, null, 2));
    return result;
  } finally {
    watching = false;
    watch.client.destroy();
    blockFollower?.stop();
    client.destroy();
  }
}
