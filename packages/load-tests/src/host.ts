import { spawn, execFile, type ChildProcess } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { joinAtMs } from "@individuality/sign-up/reminder";
import type { ChainSeats } from "./chain-seats.js";
import { hostGhostPlayer, hostMnemonic } from "./keys.js";
import { emptyPayoffStats, type PayoffResult } from "./phone/payoff.js";
import { PhoneStats } from "./phone/stats.js";
import { playMs, type Phase, type PhoneModel, type SignallingProfile } from "./profile.js";
import type { HostUsage, Shard, StartPlayers, StepRun } from "./signalling.js";
import { APP_NETWORKS } from "./target.js";
import { sleepUntil } from "./time.js";
import { addCounts, bump, type SignallingStats } from "./stats.js";
import { videoGroupOf, type RunIce } from "./video/run.js";
import type { VideoGroup, VideoGroups } from "./video/stats.js";

/** What one host's ghost script plays: written by the runner, read by `host-ghost.ts`. */
export interface HostGhostPlan {
  profile: SignallingProfile;
  phase: Phase;
  phone: PhoneModel;
  namespace: string;
  /** Every player's account, by player index: its id on the wire, its co-players' included. */
  accounts: string[];
  /** When the room opens, the pre-connect before the game. */
  gameStart: number;
  window: { start: number; end: number };
  /** Ghost `k` is player `firstPlayer + k`, signing as product account `firstAccount + k` of its host. */
  firstPlayer: number;
  firstAccount: number;
  ghosts: number;
  joinAt: number[];
  stopAt: number;
  leaveAt: number;
  resultPath: string;
  /** With video: the run's ICE settings, and each ghost's group of them. */
  video?: { ice: RunIce; groups: VideoGroup[] };
  game?: HostGame;
  /** A lite bot's phone: the deployed app runs in the host, opened by the alarm of the game at `gameAt` (chain seconds). */
  app?: { gameAt: number };
}

/**
 * A game's seats, at `seatsPath` once the runner writes them, which the ghosts wait for before
 * playing. With video the ghosts play on the app's own room under the app's product account as
 * namespace, where real players answer too; without it, on the run's topics among the bots alone,
 * where stand-in links send no real player a fake description.
 */
export type HostGame = { seatsPath: string; room: { key: string } } | { seatsPath: string; botsOnly: true };

/** What a host's ghost script writes to `resultPath`; a phone adds what its app did and its payoff. */
export interface HostGhostResult {
  stats: SignallingStats;
  video?: VideoGroups;
  phones?: PhoneStats;
  payoff?: PayoffResult;
}

export interface HostOptions {
  ghostsPerHost: number;
  /** The host index of player 0: lite bots are hosts from their first bot index on, one ghost each. */
  firstHost: number;
  /** The product account of each host's first ghost: the app's sign-up account for lite bots. */
  firstAccount: number;
  botsPerProcess: number;
  productId: string;
  binary: string;
  /** `--stack <location>` or `--network <key>`: the stack the hosts run against. */
  stackArgs: string[];
  /** In a game: its index, and a read of the chain's seats of `bots` once the shuffle seats them. */
  game?: { index: number; readSeats(bots: string[]): Promise<ChainSeats> };
  /**
   * Lite bots as phones: each host runs the deployed app from its alarm, T-60 s, and stays
   * `stayMs` past the game's play for its report and payoff. The app finds the seats itself.
   */
  phones?: { stayMs: number };
}

const SCRIPT = resolve(import.meta.dirname, "host-ghost.ts");
const EXIT_GRACE_MS = 60_000;

type ProcessTable = Map<number, { parent: number; cpuSeconds: number; rssKb: number }>;

/** CPU seconds and RSS of every process, keyed by pid, with each process's parent. */
async function readProcessTable(): Promise<ProcessTable> {
  const { stdout } = await promisify(execFile)("ps", ["-A", "-o", "pid=,ppid=,time=,rss="]);
  const table: ProcessTable = new Map();
  for (const line of stdout.trim().split("\n")) {
    const [pid, parent, time, rss] = line.trim().split(/\s+/);
    // `[DD-]HH:MM:SS` on Linux, `MM:SS.ss` on macOS.
    const [days, clock] = time.includes("-") ? time.split("-") : ["0", time];
    const cpuSeconds = clock.split(":").reduce((sum, part) => sum * 60 + Number(part), 0) + Number(days) * 86_400;
    table.set(Number(pid), { parent: Number(parent), cpuSeconds, rssKb: Number(rss) });
  }
  return table;
}

/** CPU seconds and RSS of `root` and every process below it, such as a host's bun script. */
function treeUsage(table: ProcessTable, root: number): { cpuSeconds: number; rssKb: number } {
  const usage = { cpuSeconds: 0, rssKb: 0 };
  for (const [pid, entry] of table) {
    let ancestor: number | undefined = pid;
    while (ancestor && ancestor !== root) ancestor = table.get(ancestor)?.parent;
    if (ancestor !== root) continue;
    usage.cpuSeconds += entry.cpuSeconds;
    usage.rssKb += entry.rssKb;
  }
  return usage;
}

/** The hosts of `count` bots that shard `shard` runs, dealt to shards in turn, and their players. */
export function shardHosts(count: number, ghostsPerHost: number, shard: Shard): Array<{ host: number; players: number[] }> {
  return Array.from({ length: Math.ceil(count / ghostsPerHost) }, (_, host) => host)
    .filter((host) => host % shard.count === shard.index)
    .map((host) => ({
      host,
      players: Array.from({ length: Math.min(ghostsPerHost, count - host * ghostsPerHost) }, (_, ghost) => host * ghostsPerHost + ghost),
    }));
}

/** The truapi-host processes of shard `shard`: each host's product accounts in runs of `botsPerProcess`. */
export function shardProcesses(
  count: number,
  ghostsPerHost: number,
  botsPerProcess: number,
  shard: Shard,
): Array<{ host: number; firstAccount: number; firstPlayer: number; ghosts: number }> {
  return shardHosts(count, ghostsPerHost, shard).flatMap(({ host, players }) =>
    Array.from({ length: Math.ceil(players.length / botsPerProcess) }, (_, processIndex) => {
      const firstAccount = processIndex * botsPerProcess;
      return { host, firstAccount, firstPlayer: players[firstAccount], ghosts: Math.min(botsPerProcess, players.length - firstAccount) };
    }),
  );
}

/**
 * Ghosts inside `truapi-host signing-host --script host-ghost.ts` processes, each signing and
 * submitting through its host as the app does. A host's `ghostsPerHost` product accounts are
 * split over processes of `botsPerProcess`, each its own client of People. Hosts, not ghosts,
 * are split over shards. With `phones`, each host is a lite bot's phone, which starts when its
 * alarm rings.
 */
export function hostGhosts(run: StepRun, options: HostOptions): StartPlayers {
  const { ghostsPerHost, firstHost } = options;
  const { video } = run;
  const accounts = Array.from(
    { length: Math.max(...run.steps) },
    (_, index) => hostGhostPlayer(run.seed, options.productId, ghostsPerHost, options.firstAccount, firstHost * ghostsPerHost + index).address,
  );
  return async ({ count, stepStart, room }) => {
    const owned = shardProcesses(count, ghostsPerHost, options.botsPerProcess, run.shard);
    const ownedGhosts = owned.reduce((sum, { ghosts }) => sum + ghosts, 0);
    const workDir = resolve(run.outDir, "hosts", `n${count}`);
    // Plans contain the bots' TURN credentials, so they stay out of the uploaded results.
    const planDir = join(tmpdir(), "pop-e2e-load", run.runId, `n${count}`);
    await Promise.all([mkdir(workDir, { recursive: true }), mkdir(planDir, { recursive: true })]);
    const exits: Array<Promise<string | null>> = [];
    const processes: Array<{ child: ChildProcess; ghosts: number }> = [];
    const resultPaths: string[] = [];
    const seatsPath = join(planDir, "seats.json");
    const { phones } = options;
    const game: HostGame | undefined =
      options.game && !phones ? (run.video ? { seatsPath, room: { key: `g${options.game.index}` } } : { seatsPath, botsOnly: true }) : undefined;
    // A phone: the app the alarm opens at T-60 s for the game `preconnectMs` after the room opens.
    const gameAt = (room.gameStart + room.profile.preconnectMs) / 1000;
    const alarmAt = joinAtMs(gameAt);
    const phonesLeaveAt = phones && gameAt * 1000 + playMs(room.profile) + phones.stayMs;
    const launches: Array<Promise<void>> = [];
    let joined = 0;
    for (const { host, firstAccount, firstPlayer, ghosts } of owned) {
      const name = `host${host}-${firstAccount}`;
      const resultPath = join(workDir, `${name}.result.json`);
      const planPath = join(planDir, `${name}.plan.json`);
      const plan: HostGhostPlan = {
        profile: room.profile,
        namespace: phones || (game && "room" in game) ? options.productId : room.namespace,
        accounts: accounts.slice(0, count),
        phase: room.phase,
        phone: room.phone,
        gameStart: room.gameStart,
        window: room.window,
        firstPlayer,
        firstAccount: options.firstAccount + firstAccount,
        ghosts,
        joinAt: Array.from({ length: ghosts }, () => (phones ? alarmAt : stepStart + (joined++ * run.timing.rampMs) / ownedGhosts)),
        stopAt: phonesLeaveAt || room.window.end,
        leaveAt: phonesLeaveAt || room.window.end + run.timing.drainMs,
        resultPath,
        ...(video && {
          video: {
            ice: video.ice,
            groups: Array.from({ length: ghosts }, (_, ghost) => videoGroupOf(firstPlayer + ghost, video.split)),
          },
        }),
        ...(game && { game }),
        ...(phones && { app: { gameAt } }),
      };
      await writeFile(planPath, JSON.stringify(plan));
      resultPaths.push(resultPath);
      const launch = () => {
        const log = createWriteStream(join(workDir, `${name}.log`));
        const child = spawn(
          options.binary,
          ["signing-host", ...options.stackArgs, "--product-id", options.productId, "--auto-accept", "--script", SCRIPT],
          {
            env: {
              ...process.env,
              TRUAPI_HOST_NO_UPDATE: "1",
              TRUAPI_HOST_BASE_PATH: join(tmpdir(), "pop-e2e-load", run.runId, `n${count}`, name),
              HOST_CLI_SIGNER_MNEMONIC: hostMnemonic(run.seed, firstHost + host),
              // The app's network, from which its chain reads take the genesis fallback and TLD.
              NEXT_PUBLIC_NETWORK_NAME: APP_NETWORKS[run.target.network],
              GHOST_PLAN: planPath,
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        // Both streams share one file, so neither may end it: stderr can still write after stdout ended.
        child.stdout!.pipe(log, { end: false });
        child.stderr!.pipe(log, { end: false });
        child.once("close", () => log.end());
        processes.push({ child, ghosts });
        exits.push(
          new Promise((done) => {
            child.once("error", (error) => done(`spawn: ${error.message}`));
            child.once("exit", (code, signal) => done(code === 0 ? null : signal ? `signal ${signal}` : `exit ${code}`));
          }),
        );
      };
      // A phone's host starts when its alarm rings: the CLI host's own alarm never does.
      if (phones) launches.push(sleepUntil(alarmAt).then(launch));
      else launch();
    }
    const unseated: Record<string, number> = {};
    const chainGame = options.game;
    const seating =
      chainGame && game
        ? (async () => {
            const bots = owned.flatMap(({ firstPlayer, ghosts }) => accounts.slice(firstPlayer, firstPlayer + ghosts));
            try {
              const seats = await chainGame.readSeats(bots);
              // Moved into place once complete, so a ghost never reads a partial file.
              await writeFile(`${game.seatsPath}.part`, JSON.stringify(seats));
              await rename(`${game.seatsPath}.part`, game.seatsPath);
              for (const [reason, count] of Object.entries(seats.unseated)) bump(unseated, reason, count);
              console.log(`[host] ${Object.keys(seats.rounds).length} of ${bots.length} bots seated, ${Object.keys(seats.identifiers).length} co-players' identifiers read`);
            } catch (error) {
              bump(unseated, (error as Error).message, bots.length);
              console.error(`[host] chain seats not read, the bots don't play: ${(error as Error).message}`);
            }
          })()
        : undefined;

    const sample = async () => {
      const table = await readProcessTable();
      return processes.map(({ child }) => (child.pid !== undefined && table.has(child.pid) ? treeUsage(table, child.pid) : undefined));
    };
    // A phone's host runs from its alarm, after the window opened.
    const sampledFrom = phones ? Math.max(room.window.start, alarmAt + 1_000) : room.window.start;
    let atWindowStart: Array<ReturnType<typeof treeUsage> | undefined> = [];
    let atWindowEnd: Array<ReturnType<typeof treeUsage> | undefined> = [];
    const sampling = (async () => {
      await sleepUntil(sampledFrom);
      atWindowStart = await sample();
      await sleepUntil(room.window.end);
      atWindowEnd = await sample();
    })();
    const phoneCounts = { phones: new PhoneStats(), payoff: emptyPayoffStats() };

    const failures: Record<string, number> = {};
    return {
      stopSending() {},
      async leave() {
        await Promise.all(launches);
        const deadline = (phonesLeaveAt || room.window.end + run.timing.drainMs) + EXIT_GRACE_MS;
        const timer = setTimeout(() => processes.forEach(({ child }) => child.kill("SIGKILL")), Math.max(0, deadline - Date.now()));
        for (const failure of await Promise.all(exits)) if (failure) bump(failures, failure);
        clearTimeout(timer);
        await sampling;
        await seating;
        for (const path of resultPaths) {
          const result = await readFile(path, "utf8").then((text) => JSON.parse(text) as HostGhostResult, () => undefined);
          if (!result) continue;
          room.stats.add(result.stats);
          if (result.video) room.video?.add(result.video);
          if (result.phones) phoneCounts.phones.add(result.phones);
          if (result.payoff) addCounts(phoneCounts.payoff, result.payoff);
        }
      },
      ...(phones && { phones: () => phoneCounts }),
      hosts(): HostUsage {
        const seconds = (room.window.end - sampledFrom) / 1000;
        let cpuSeconds = 0;
        let rssKb = 0;
        let ghostsInSample = 0;
        processes.forEach(({ ghosts }, index) => {
          const start = atWindowStart[index];
          const end = atWindowEnd[index];
          if (!start || !end) return;
          cpuSeconds += end.cpuSeconds - start.cpuSeconds;
          rssKb += end.rssKb;
          ghostsInSample += ghosts;
        });
        return {
          processes: processes.length,
          ghosts: ownedGhosts,
          failures,
          ...(chainGame && { unseated }),
          cpuPercentPerGhost: ghostsInSample > 0 ? (cpuSeconds / seconds / ghostsInSample) * 100 : 0,
          rssMbPerGhost: ghostsInSample > 0 ? rssKb / 1024 / ghostsInSample : 0,
        };
      },
    };
  };
}
