import { appendFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { runChain } from "./chain.js";
import { runPhones, shardBots, type Shard } from "./host.js";
import { buildWorker, requireAppCheckout } from "./phone/app.js";
import { planGame, waitForSignUp } from "./join.js";
import { deriveLiteBot, LITE_FIRST_INDEX, provisionLitePeople, type LiteBot } from "./lite.js";
import { chainMarkdown, DEFAULT_THRESHOLDS, writeSummary } from "./report.js";
import { APP_NETWORKS, gameProductId, networkTld, resolveTarget, connectPeople, type Target } from "./target.js";
import { iso } from "./time.js";
import { runSignUps, signUpLeadMs, signUpMarkdown } from "./phone/signup.js";
import { APP_STUN_URLS } from "./video/ice.js";
import { parseBotSplit, videoGroupOf, type VideoRun } from "./video/run.js";
import type { VideoGroup } from "./video/stats.js";

const USAGE = `Usage: pnpm --filter @pop-e2e/load-tests load <command> [options]

Every bot is a phone: a lite person with a wallet of its own, whose truapi-host runs the deployed app
(the checkout app/prepare.sh makes, or APP_ROOT).

Commands:
  people      Make lite bots --lite-from.. of --players lite people as phones become one, with
              truapi-host attest through the stack's identity backend (DUB); bots that are lite people already are skipped
  target      Print the play time of the game a run would play (--game-at, else the closest), failing
              when its registration ends before the run's sign-up taps can be in
  signup      Sign this machine's share of --players lite bots up to the run's game as phones do: each bot
              opens the app in its own truapi-host at a tap time in the registration and taps Register
  host        Play this machine's share of --players lite bots as phones in the game they are signed up
              to: each bot's host opens the app at the game's alarm, 60 s before it, and runs the game,
              its report and payoff
  chain       Follow the run's game on chain and read what the bots did: sign-ups, reports, attendance,
              prize claims and NFT claims; it signs nothing
  summary     Merge the machines' results in --out into summary.json and summary.md

Target (default: the stack STACK or NETWORK selects, as for the chain-tests):
  --rpc <ws,...>        People RPC endpoints: the whole target, or with STACK in place of its People endpoint;
                        not for signup and host, whose truapi-hosts connect through the stack
  --network <key>       previewnet | paseo-next-v2 (descriptors; with --rpc, default previewnet)
  --metrics <url,...>   Prometheus endpoints of the People nodes, scraped around the game by host; repeatable

Bots:
  --seed <text>         Bot key seed; default LOAD_SEED, else pop-e2e-load
  --players <n>         How many bots
  --lite-from <index>   First bot index (default ${Object.entries(LITE_FIRST_INDEX).map(([network, from]) => `${from} on ${network}`).join(", ")}). A bot's keys follow from --seed, the
                        network and its index alone, so a later run with the same seed and range finds the same lite people
  --attest-concurrency <n>  people: attests running at once (default 3); DUB registers about 4.5
                        names a minute, and truapi-host waits 2 min for a name, so more fail

Game:
  --game-at <s|iso>     Play time of the game to play (default: the closest scheduled one)
  --registration-wait <min>  How long the run may wait for its game to open sign-ups and, for host,
                        for its bots to be signed up (default 120); a game further away fails at once

Sign-up (signup and target):
  --signup-window <min>  Taps spread uniformly over this window before the registration ends (default 4);
                        with the margin it fits in what is left of the game's registration once it opens
  --signup-margin <s>   Gap between the window's end and the registration's end (default 30)
  --signup-concurrency <n>  signup: truapi-host processes running at once on a machine (default 100); a bot
                        whose tap time finds every one taken starts late

Phones (host; truapi-host from TRUAPI_HOST_BIN or PATH, with bun on PATH):
  --shard <i/n>         This machine's share of the bots, also for signup (default 0/1)
  --stay <s>            How long each phone stays after the game's play for its report and payoff (default 480)
  --worker-stay <s>     How long each phone's Jollity worker runs after the app is put away, for its NFT
                        claims of the credits the app pocketed (default 300)
  --run-id <id>         Separates the results of runs (default local-<time>)
  --out <dir>           Result directory (default results/<run-id>)
  Each phone's mesh makes real WebRTC peer connections (werift), each link negotiated as the app's
  mesh does, H.264 360x360 at 24 fps to the current round's group, the next round's co-players on standby.
  --relay               Every bot relay-only, as --relay-bots with every bot
  --stun <url,...>      STUN servers (default the app's six); empty for none
  --turn-bots <n>       Only bots --lite-from..--lite-from+n-1 use the TURN credentials their app
                        fetched; the others use the app's STUN servers only (default every bot; 0 for none)
  --relay-bots <n>      Bots --lite-from..--lite-from+n-1 allow relay candidates only, as a phone on a
                        network where only TURN works; at most --turn-bots (default 0)
  --ice-address <ip>    Gather host candidates on this address alone, such as 127.0.0.1 when every
                        bot runs on one machine
  --light-debug <n>     Bots --lite-from..--lite-from+n-1 log their light client's network at debug in their host
                        log: each light request and its error, each peer dropped and why, each statement link
                        and broadcast (default 0). Light-client chain backend only; tens of MB a bot per game
`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    rpc: { type: "string", multiple: true, default: [] },
    network: { type: "string" },
    metrics: { type: "string", multiple: true, default: [] },
    seed: { type: "string", default: process.env.LOAD_SEED ?? "pop-e2e-load" },
    players: { type: "string" },
    shard: { type: "string", default: "0/1" },
    "run-id": { type: "string", default: `local-${Date.now()}` },
    out: { type: "string" },
    "game-at": { type: "string" },
    "registration-wait": { type: "string", default: "120" },
    "lite-from": { type: "string" },
    "attest-concurrency": { type: "string", default: "3" },
    help: { type: "boolean", short: "h" },
    relay: { type: "boolean", default: false },
    stun: { type: "string" },
    stay: { type: "string", default: "480" },
    "worker-stay": { type: "string", default: "300" },
    "turn-bots": { type: "string" },
    "relay-bots": { type: "string" },
    "ice-address": { type: "string" },
    "light-debug": { type: "string", default: "0" },
    "signup-window": { type: "string", default: "4" },
    "signup-margin": { type: "string", default: "30" },
    "signup-concurrency": { type: "string", default: "100" },
  },
});

const list = (entries: string[]) => entries.flatMap((entry) => entry.split(",")).map((entry) => entry.trim()).filter(Boolean);

function positiveInteger(name: string, text: string | undefined): number {
  const value = Number(text);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`--${name} must be a positive integer, not '${text}'`);
  return value;
}

function nonNegativeInteger(name: string, text: string): number {
  const value = Number(text);
  if (!Number.isInteger(value) || value < 0) throw new Error(`--${name} must be a whole number, not '${text}'`);
  return value;
}

function seconds(name: string, text: string): number {
  const value = Number(text);
  if (!(value >= 0)) throw new Error(`--${name} must be a number of seconds, not '${text}'`);
  return value * 1000;
}

/** A game's play time in chain seconds, from unix seconds or an ISO date. */
function gameTime(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const value = /^\d+$/.test(text) ? Number(text) : Date.parse(text) / 1000;
  if (!Number.isInteger(value)) throw new Error(`--game-at must be unix seconds or an ISO date on a whole second, not '${text}'`);
  return value;
}

function parseShard(text: string): Shard {
  const [index, count] = text.split("/").map(Number);
  if (!(index >= 0 && index < count)) throw new Error(`--shard must be i/n with 0 <= i < n, not '${text}'`);
  return { index, count };
}

/** The tap window of `signup`, from `--signup-window` and `--signup-margin`. */
function signUpTiming(): { windowMs: number; marginMs: number } {
  const windowMinutes = Number(values["signup-window"]);
  if (!(windowMinutes > 0)) throw new Error(`--signup-window must be a positive number of minutes, not '${values["signup-window"]}'`);
  return { windowMs: windowMinutes * 60_000, marginMs: seconds("signup-margin", values["signup-margin"]) };
}

const command = positionals[0];
const outDir = values.out ?? `results/${values["run-id"]}`;
const targetOptions = { rpc: list(values.rpc), network: values.network, metrics: list(values.metrics) };
const gameAt = gameTime(values["game-at"]);
const registrationWaitMs = () => positiveInteger("registration-wait", values["registration-wait"]) * 60_000;
/** The app's product on the network, as the app resolves it (`productAccount()`). */
const productIdOf = (target: Target) => gameProductId(target.network);

/** The lite bots' seed on the network, and the first bot index. Lite bots are the same on every run, since a lite person stays one. */
function liteRange(target: Target): { seed: string; from: number } {
  return { seed: `${values.seed}/${target.network}`, from: positiveInteger("lite-from", values["lite-from"] ?? String(LITE_FIRST_INDEX[target.network])) };
}

/** Lite bots `--lite-from + offset` of the network, for each of `offsets`. */
function deriveLiteBots(target: Target, offsets: number[]): LiteBot[] {
  const { seed, from } = liteRange(target);
  return offsets.map((offset) => deriveLiteBot(seed, productIdOf(target), networkTld(target.network), from + offset));
}

const firstOffsets = (count: number) => Array.from({ length: count }, (_, offset) => offset);

/** From the plan job's pick until the sign-up machines can tap: runner pickup, checkout, install and the app checkout. */
const SIGNUP_JOB_START_MS = 300_000;

/** truapi-host connects through the stack STACK or NETWORK selects, never `--rpc`; the module reads it when it loads. */
async function truapiHostStackArgs(name: string): Promise<string[]> {
  if (targetOptions.rpc.length > 0) throw new Error(`${name} doesn't take --rpc: each bot's truapi-host connects through the stack STACK or NETWORK selects`);
  return (await import("@pop-e2e/chain-tests/src/config/networks.js")).truapiHostStackArgs();
}

async function printSummary(text: string): Promise<void> {
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

/** Appends a failed section, `title` and `error`'s message, to the run's step summary when `GITHUB_STEP_SUMMARY` is set. */
async function summarizeFailure(title: string, error: Error): Promise<void> {
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `### ${title}: fail\n\n- ${error.message}\n`);
}

switch (values.help ? undefined : command) {
  case "people": {
    if (targetOptions.rpc.length > 0 && !process.env.STACK) {
      throw new Error("people attests through the stack's identity backend: set STACK to the stack's descriptor, with --rpc only in place of its People endpoint");
    }
    const target = await resolveTarget(targetOptions);
    try {
      const bots = deriveLiteBots(target, firstOffsets(positiveInteger("players", values.players)));
      console.log(`[people] ${target.label}: lite bots ${bots[0].player.index}..${bots.at(-1)!.player.index} of seed ${values.seed}`);
      const result = await provisionLitePeople(target, bots, {
        concurrency: positiveInteger("attest-concurrency", values["attest-concurrency"]),
        inclusionTimeoutMs: 20 * 60_000,
      });
      const { p50, p95, max } = result.attestMs;
      console.log(
        [
          `### Lite people on ${target.label}`,
          "",
          `- ${bots.length} lite bots, ${bots[0].player.index}..${bots.at(-1)!.player.index}: ${result.alreadyLite} lite people already, ${result.attestCount} attested now, ${result.pending} pending at DUB, failures ${JSON.stringify(result.failures)}`,
          `- attest p50 / p95 / max: ${[p50, p95, max].map((ms) => (ms === null ? "–" : `${(ms / 1000).toFixed(1)} s`)).join(" / ")}, ${values["attest-concurrency"]} at a time`,
          `- ${result.inRing} of ${bots.length} in a lite ring root after ${(result.durationMs / 1000).toFixed(1)} s`,
        ].join("\n"),
      );
      if (result.inRing < bots.length) throw new Error(`${bots.length - result.inRing} of ${bots.length} lite bots are in no ring root`);
    } catch (error) {
      await summarizeFailure(`Lite people on ${target.label}`, error as Error);
      throw error;
    }
    break;
  }
  case "host": {
    const stackArgs = await truapiHostStackArgs("host");
    const target = await resolveTarget(targetOptions);
    try {
      // The phones run the app checkout: missing, the run stops now, not after the sign-up wait.
      requireAppCheckout();
      await buildWorker(APP_NETWORKS[target.network], productIdOf(target));
      const shard = parseShard(values.shard);
      const players = positiveInteger("players", values.players);
      const own = shardBots(players, shard);
      console.log(`[host] waiting for this machine's ${own.length} bots to be signed up to ${gameAt === undefined ? "a game" : `the game at ${iso(gameAt)}`}`);
      const watched = deriveLiteBots(target, own.slice(0, 50)).map(({ player }) => player);
      const game = await waitForSignUp(target, watched, gameAt, registrationWaitMs());
      console.log(`[host] game ${game.index} plays at ${iso(game.game_date)}`);
      // Each phone's app fetches its own TURN credentials; the split decides which bots use them.
      const split = parseBotSplit({ turnBots: values["turn-bots"], relayBots: values["relay-bots"], relay: values.relay });
      const video: VideoRun = { ice: { stunUrls: values.stun === undefined ? APP_STUN_URLS : list([values.stun]), interfaceAddress: values["ice-address"] }, split };
      const count = (group: VideoGroup) => own.filter((offset) => videoGroupOf(offset, split) === group).length;
      console.log(`[host] of ${own.length} bots: ${count("relayOnly")} relay-only, ${count("turnAndDirect")} with TURN and direct, ${count("stunOnly")} STUN only`);
      const lightDebugBots = nonNegativeInteger("light-debug", values["light-debug"]);
      const debugged = own.filter((offset) => offset < lightDebugBots).length;
      if (debugged > 0) {
        const backend = process.env.TRUAPI_CHAIN_BACKEND ?? "rpc";
        console.log(`[host] ${debugged} of this machine's bots log their light client's network at debug`);
        if (backend !== "light-client") console.warn(`[host] --light-debug logs nothing more with the ${backend} chain backend`);
      }
      const { seed, from } = liteRange(target);
      await runPhones({
        runId: values["run-id"],
        seed,
        firstBot: from,
        players,
        shard,
        game,
        stayMs: seconds("stay", values.stay),
        target,
        productId: productIdOf(target),
        binary: process.env.TRUAPI_HOST_BIN ?? "truapi-host",
        stackArgs,
        outDir,
        video,
        workerStayMs: seconds("worker-stay", values["worker-stay"]),
        lightDebugBots,
      });
      if (shard.count === 1) console.log((await writeSummary(outDir, DEFAULT_THRESHOLDS)).text);
    } catch (error) {
      await summarizeFailure(`Phones on ${target.label}`, error as Error);
      throw error;
    }
    break;
  }
  case "chain": {
    const target = await resolveTarget(targetOptions);
    try {
      const result = await runChain({
        runId: values["run-id"],
        players: deriveLiteBots(target, firstOffsets(positiveInteger("players", values.players))).map(({ player }) => player),
        target,
        outDir,
        gameAt,
        registrationWaitMs: registrationWaitMs(),
      });
      const text = chainMarkdown(result);
      await writeFile(`${outDir}/chain.n${result.players}.md`, text);
      await printSummary(text);
    } catch (error) {
      await summarizeFailure(`Chain game on ${target.label}`, error as Error);
      throw error;
    }
    break;
  }
  case "summary": {
    const summary = await writeSummary(outDir, DEFAULT_THRESHOLDS);
    await printSummary(summary.text);
    // The jobs that produced the results end green on a failed verdict, so the run fails here.
    if (summary.failed) process.exitCode = 1;
    break;
  }
  case "signup": {
    const stackArgs = await truapiHostStackArgs("signup");
    const target = await resolveTarget(targetOptions);
    const { seed, from } = liteRange(target);
    try {
      const run = await runSignUps({
        target,
        seed,
        firstBot: from,
        players: positiveInteger("players", values.players),
        shard: parseShard(values.shard),
        ...signUpTiming(),
        concurrency: positiveInteger("signup-concurrency", values["signup-concurrency"]),
        gameAt,
        registrationWaitMs: registrationWaitMs(),
        productId: productIdOf(target),
        binary: process.env.TRUAPI_HOST_BIN ?? "truapi-host",
        stackArgs,
        runId: values["run-id"],
        outDir,
      });
      await printSummary(signUpMarkdown(run));
    } catch (error) {
      await summarizeFailure(`Sign-up on ${target.label}`, error as Error);
      throw error;
    }
    break;
  }
  case "target": {
    const target = await resolveTarget(targetOptions);
    const { client, api, engine } = connectPeople(target);
    try {
      const plan = await planGame(engine, api, gameAt, { startMs: SIGNUP_JOB_START_MS, signUpMs: signUpLeadMs(signUpTiming()) });
      console.log(`[plan] target game ${plan.index ?? "next"} plays at ${iso(plan.playsAt)}, registration ends ${iso(plan.registrationEnds)}, needs ${Math.round(plan.neededMs / 1000)} s`);
      if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `game_at=${plan.playsAt}\n`);
    } catch (error) {
      await summarizeFailure(`Target game on ${target.label}`, error as Error);
      throw error;
    } finally {
      client.destroy();
    }
    break;
  }
  default:
    console.log(USAGE);
    process.exit(command && !values.help ? 1 : 0);
}
// Open clients would stop the process from ending; exiting without a code uses the one a command set.
process.exit();
