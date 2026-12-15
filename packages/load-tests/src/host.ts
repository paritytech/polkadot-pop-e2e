import { spawn, execFile, type ChildProcess } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { ChainSeats } from "./chain-seats.js";
import { watchSpanMs, watchesDraw } from "./draw-watch.js";
import { hostGhostPlayer, hostMnemonic } from "./keys.js";
import type { Phase, PhoneModel, SignallingProfile } from "./profile.js";
import type { HostUsage, Shard, StartPlayers, StepRun } from "./signalling.js";
import { APP_NETWORKS } from "./target.js";
import { sleepUntil } from "./time.js";
import { bump, type SignallingStats } from "./stats.js";
import { botIceOf, type BotIce, type RunIce } from "./video/run.js";
import type { VideoGroups } from "./video/stats.js";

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
  /** With video: the run's ICE settings, and each ghost's group and TURN servers. */
  video?: { ice: RunIce; bots: BotIce[] };
  /**
   * In a game: where the runner writes the chain's seats, which the ghosts wait for before
   * playing, and with video the app's room key, under the app's product account as namespace.
   */
  game?: { seatsPath: string; room?: string };
  /** With `--watch-draw`, in a game, for a process with watchers: who of its ghosts stay on the game's draw once they leave. */
  drawWatch?: DrawWatchPlan;
}

/** Who watches the game's draw, as the app's draw page reads it, and for how long. */
export interface DrawWatchPlan {
  gameIndex: number;
  /** The process's ghosts that watch, by ghost index (`watchesDraw`). */
  ghosts: number[];
  watchMs: number;
}

/** What a host's ghost script writes to `resultPath`. */
export interface HostGhostResult {
  stats: SignallingStats;
  video?: VideoGroups;
}

export interface HostOptions {
  ghostsPerHost: number;
  /** The host index of player 0: lite bots are hosts from their first bot index on, one ghost each. */
  firstHost: number;
  botsPerProcess: number;
  productId: string;
  binary: string;
  /** `--stack <location>` or `--network <key>`: the stack the hosts run against. */
  stackArgs: string[];
  /** In a game: its index, and a read of the chain's seats of `bots` once the shuffle seats them. */
  game?: { index: number; readSeats(bots: string[]): Promise<ChainSeats> };
  /** With `--watch-draw`, in a game: how many of the run's players watch its draw, and for how long. */
  drawWatch?: { watchers: number; watchMs: number };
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
 * are split over shards.
 */
export function hostGhosts(run: StepRun, options: HostOptions): StartPlayers {
  const { ghostsPerHost, firstHost } = options;
  const { video } = run;
  const accounts = Array.from({ length: Math.max(...run.steps) }, (_, index) => hostGhostPlayer(run.seed, options.productId, ghostsPerHost, firstHost * ghostsPerHost + index).address);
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
    // With video, the app's topics, which real players use too; stand-in links would send them fake descriptions.
    const appRoom = options.game && run.video ? `g${options.game.index}` : undefined;
    const game = options.game && { seatsPath: join(planDir, "seats.json"), ...(appRoom && { room: appRoom }) };
    const watch = options.game && options.drawWatch && options.drawWatch.watchers > 0 ? { gameIndex: options.game.index, ...options.drawWatch } : undefined;
    let joined = 0;
    for (const { host, firstAccount, firstPlayer, ghosts } of owned) {
      const name = `host${host}-${firstAccount}`;
      const resultPath = join(workDir, `${name}.result.json`);
      const planPath = join(planDir, `${name}.plan.json`);
      const watching = watch ? Array.from({ length: ghosts }, (_, ghost) => ghost).filter((ghost) => watchesDraw(firstPlayer + ghost, count, ghostsPerHost, watch.watchers)) : [];
      const drawWatch: DrawWatchPlan | undefined = watch && watching.length > 0 ? { gameIndex: watch.gameIndex, ghosts: watching, watchMs: watch.watchMs } : undefined;
      const plan: HostGhostPlan = {
        profile: room.profile,
        namespace: appRoom ? options.productId : room.namespace,
        accounts: accounts.slice(0, count),
        phase: room.phase,
        phone: room.phone,
        gameStart: room.gameStart,
        window: room.window,
        firstPlayer,
        firstAccount,
        ghosts,
        joinAt: Array.from({ length: ghosts }, () => stepStart + (joined++ * run.timing.rampMs) / ownedGhosts),
        stopAt: room.window.end,
        leaveAt: room.window.end + run.timing.drainMs,
        resultPath,
        ...(video && {
          video: {
            ice: video.ice,
            bots: Array.from({ length: ghosts }, (_, ghost) => botIceOf(video, firstPlayer + ghost)),
          },
        }),
        ...(game && { game }),
        ...(drawWatch && { drawWatch }),
      };
      await writeFile(planPath, JSON.stringify(plan));
      resultPaths.push(resultPath);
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
    let atWindowStart: Array<ReturnType<typeof treeUsage> | undefined> = [];
    let atWindowEnd: Array<ReturnType<typeof treeUsage> | undefined> = [];
    const sampling = (async () => {
      await sleepUntil(room.window.start);
      atWindowStart = await sample();
      await sleepUntil(room.window.end);
      atWindowEnd = await sample();
    })();

    const failures: Record<string, number> = {};
    return {
      stopSending() {},
      async leave() {
        // Watchers stay on the draw after they leave, for at most watchSpanMs from then.
        const watchingMs = watch ? watchSpanMs(watch.watchMs) : 0;
        const deadline = room.window.end + run.timing.drainMs + watchingMs + EXIT_GRACE_MS;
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
        }
      },
      hosts(): HostUsage {
        const seconds = (room.window.end - room.window.start) / 1000;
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
