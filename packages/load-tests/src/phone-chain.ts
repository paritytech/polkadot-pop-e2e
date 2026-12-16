// The chain traffic a phone's Jollity app makes through its host during a game, for a bot
// running inside truapi-host: the same SDK and engine calls, on the app's cadence.
import { createChainEngine, createPeopleClientFromProvider } from "@jollity/game-chain";
import { chainGenesis, network, type EngineSigner, type GameEngine } from "@jollity/protocol";
import { getAccountsProvider, getHostChainInfo, getHostProvider, type ProductAccountId } from "@parity/product-sdk-host";
import { bump, type SignallingStats } from "./stats.js";
import { sleep } from "./time.js";

/** The app's wait for the host's chain discovery before it falls back to the network's genesis (jollity-app `lib/engine.ts`). */
const DISCOVERY_TIMEOUT_MS = 5_000;

/** The app's bound on one health probe (jollity-app `lib/chain-health.ts`). */
export const PROBE_TIMEOUT_MS = 5_000;

/** Health probe cadences (jollity-app `lib/use-chain-health-card.ts`, `lib/game-session.ts`). */
const PRE_GAME_PROBE_MS = 20_000;
const ROUND_FIRST_PROBE_MS = 10_000;
const ROUND_PROBE_MS = 10_000;
const ROUND_HEALTHY_PROBE_MS = 30_000;
/** A first timeout's retry window, the waits after later timeouts in a row, and how close two timeouts' starts are for the second to say the host's chain is lost (jollity-app `lib/chain-health.ts`). */
const ROUND_TIMEOUT_RETRY_MS = 2_000;
const ROUND_TIMEOUT_BACKOFF_MS = [15_000, 30_000, 60_000] as const;
const HOST_STUCK_TIMEOUT_WINDOW_MS = 30_000;

/** The app's `roundRecheckDelayMs`: `random` in [0, 1) spreads the first retry over 0-2 s and the later ones ±20%. */
export function roundRecheckDelayMs(samples: { healthyInARow: number; timeoutsInARow: number; hostStuck: boolean }, random: number): number {
  const { healthyInARow, timeoutsInARow, hostStuck } = samples;
  if (timeoutsInARow === 1) return Math.floor(ROUND_TIMEOUT_RETRY_MS * random);
  if (timeoutsInARow > 1) {
    const base = ROUND_TIMEOUT_BACKOFF_MS[Math.min(timeoutsInARow - 2, ROUND_TIMEOUT_BACKOFF_MS.length - 1)]!;
    return Math.round(base * (0.8 + 0.4 * random));
  }
  if (hostStuck) return ROUND_PROBE_MS;
  return healthyInARow >= 2 ? ROUND_HEALTHY_PROBE_MS : ROUND_PROBE_MS;
}

/** `lost`: a timeout that started within `HOST_STUCK_TIMEOUT_WINDOW_MS` of the one before, which the app reads as the host's chain lost. */
export type ProbeOutcome = "healthy" | "timeout" | "lost" | "error";

/**
 * A player's health probes as the app runs them: each builds a transaction through the host and
 * counts as timed out after `PROBE_TIMEOUT_MS`, while the build carries on in the host; a call
 * while one runs takes its answer. A lite bot runs the app's own (phone/health.ts); this port
 * serves the deposit-backed bots, which run no app.
 */
export class HealthProbes {
  private running: Promise<ProbeOutcome> | undefined;
  private readonly timers = new Set<NodeJS.Timeout>();
  private stopped = false;
  /** When the last timeout's probe started, until any other outcome (`reduceHostStuckEvidence`). */
  private lastTimeoutStartedAt: number | undefined;
  /** The host is stuck: a lost result raised the bar, and only a healthy one takes it down (`reduceChainHealthCard`). */
  private hostStuck = false;

  constructor(
    private readonly build: () => Promise<void>,
    private readonly record: (outcome: ProbeOutcome, ms: number) => void,
    private readonly random: () => number = Math.random,
  ) {}

  probe(): Promise<ProbeOutcome> {
    this.running ??= this.runProbe().finally(() => (this.running = undefined));
    return this.running;
  }

  /** The home screen's probes of a registered player 5 minutes or less before the game: one now, then every 20 s once each settles, until `until`. */
  preGame(until: number): void {
    const fire = () => {
      if (Date.now() >= until) return;
      void this.probe().then(() => Date.now() < until && this.after(PRE_GAME_PROBE_MS, fire));
    };
    fire();
  }

  /** The game screen's one probe when it takes over at `at`, the room's opening. */
  handover(at: number): void {
    this.after(Math.max(0, at - Date.now()), () => void this.probe());
  }

  /**
   * A round's probes from `start` to `end`, as game-session.ts runs them: 10 s in, then on
   * `roundRecheckDelayMs`'s schedule, where only a timeout the app doesn't promote to a lost
   * chain counts in a row. A stalled host is so probed every 15 s (its 5 s bound and 10 s).
   */
  round(start: number, end: number): void {
    let healthyInARow = 0;
    let timeoutsInARow = 0;
    const fire = () => {
      if (Date.now() >= end) return;
      void this.probe().then((outcome) => {
        healthyInARow = outcome === "healthy" ? healthyInARow + 1 : 0;
        timeoutsInARow = outcome === "timeout" ? timeoutsInARow + 1 : 0;
        this.after(roundRecheckDelayMs({ healthyInARow, timeoutsInARow, hostStuck: this.hostStuck }, this.random()), fire);
      });
    };
    this.after(Math.max(0, start - Date.now()) + ROUND_FIRST_PROBE_MS, fire);
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.timers) clearTimeout(timer);
  }

  private after(ms: number, run: () => void): void {
    if (this.stopped) return;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!this.stopped) run();
    }, ms);
    this.timers.add(timer);
  }

  private async runProbe(): Promise<ProbeOutcome> {
    const startedAt = Date.now();
    const timeout = sleep(PROBE_TIMEOUT_MS).then(() => "timeout" as const);
    let outcome: ProbeOutcome = await Promise.race([this.build().then(() => "healthy" as const, () => "error" as const), timeout]);
    if (outcome === "timeout") {
      if (this.lastTimeoutStartedAt !== undefined && startedAt - this.lastTimeoutStartedAt <= HOST_STUCK_TIMEOUT_WINDOW_MS) outcome = "lost";
      this.lastTimeoutStartedAt = startedAt;
    } else this.lastTimeoutStartedAt = undefined;
    if (outcome === "lost") this.hostStuck = true;
    if (outcome === "healthy") this.hostStuck = false;
    this.record(outcome, Date.now() - startedAt);
    return outcome;
  }
}

export interface PhoneChain {
  engine: GameEngine;
  /** The app's health probe: a transaction built and signed through the host, not submitted. */
  probe(): Promise<void>;
}

/**
 * The app's People engine over the host's chain provider, and the player's host signer, as the
 * app's game source opens them (jollity-app `lib/engine.ts`, `lib/game-source.ts`). Reads
 * `NEXT_PUBLIC_NETWORK_NAME` for the genesis fallback and the TLD, as the app does.
 */
export async function openPhoneChain(account: ProductAccountId): Promise<PhoneChain> {
  const discovery = await Promise.race([getHostChainInfo(["People"]).catch(() => null), sleep(DISCOVERY_TIMEOUT_MS).then(() => null)]);
  const genesis = discovery?.chains?.People ?? chainGenesis("people");
  if (!genesis) throw new Error("no People genesis: the host's chain discovery didn't answer and the network has none");
  const provider = await getHostProvider(genesis);
  if (!provider) throw new Error("the host serves no People chain");
  const accounts = await getAccountsProvider();
  if (!accounts) throw new Error("the host gives no accounts");
  const derivationIndex = account.derivationIndex.tag === "Index" ? account.derivationIndex.value : 0;
  const productAccount = await accounts.getProductAccount(account.dotNsIdentifier, derivationIndex);
  if (productAccount.isErr()) throw new Error(`product account not given: ${JSON.stringify(productAccount.error)}`);
  const engine = createChainEngine(createPeopleClientFromProvider(provider), { tld: network().dotnsTLD });
  const signer = accounts.getProductAccountSigner(productAccount.value);
  return { engine, probe: () => engine.probeChainHealth?.(signer) ?? Promise.reject(new Error("the engine has no health probe")) };
}

/**
 * The app's per-block watches of a player in a game, counted in `stats.chainEvents` by watch:
 * `Game.Game` twice (the clock's and the status's), `Timestamp.Now`, the player's `Game.Players`
 * row and its `System.Account`. Each rides the client's block follow. Returns their stop.
 */
export function watchLikeApp(engine: GameEngine, player: string, stats: SignallingStats): () => void {
  const counted = (name: string) =>
    [() => bump(stats.chainEvents, name), (error: unknown) => bump(stats.chainEvents, `${name} failed: ${String(error).slice(0, 80)}`)] as const;
  const stops = [
    engine.watchGame(...counted("Game.Game (clock)")),
    engine.watchGame(...counted("Game.Game (status)")),
    engine.watchNow(...counted("Timestamp.Now")),
    engine.watchPlayer(player, ...counted("Game.Players")),
    engine.watchFreeBalance(player, ...counted("System.Account")),
  ];
  return () => stops.forEach((stop) => stop());
}
