// The chain traffic a phone's Jollity app makes through its host during a game, for a bot
// running inside truapi-host: the same SDK and engine calls, on the app's cadence.
import type { dotnsNames } from "@individuality/name-link";
import { createChainEngine, createPeopleClientFromProvider } from "@jollity/game-chain";
import { chainGenesis, network, productAccount as appProductAccount, type EngineSigner, type GameEngine } from "@jollity/protocol";
import { getAccountsProvider, getHostChainInfo, getHostProvider, type ProductAccountId } from "@parity/product-sdk-host";
import { createClient, type PolkadotClient } from "polkadot-api";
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

export type ProbeOutcome = "healthy" | "timeout" | "error";

/**
 * A player's health probes as the app runs them: each builds a transaction through the host and
 * counts as timed out after `PROBE_TIMEOUT_MS`, while the build carries on in the host; a call
 * while one runs takes its answer.
 */
export class HealthProbes {
  private running: Promise<ProbeOutcome> | undefined;
  private readonly timers = new Set<NodeJS.Timeout>();
  private stopped = false;

  constructor(
    private readonly build: () => Promise<void>,
    private readonly record: (outcome: ProbeOutcome, ms: number) => void,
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

  /** A round's probes from `start` to `end`: 10 s in, then every 10 s, every 30 s after two healthy in a row, and at once after a timeout. */
  round(start: number, end: number): void {
    let healthy = 0;
    const fire = () => {
      if (Date.now() >= end) return;
      void this.probe().then((outcome) => {
        healthy = outcome === "healthy" ? healthy + 1 : 0;
        this.after(outcome === "timeout" ? 0 : healthy >= 2 ? ROUND_HEALTHY_PROBE_MS : ROUND_PROBE_MS, fire);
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
    const outcome = await Promise.race([this.build().then(() => "healthy" as const, () => "error" as const), timeout]);
    this.record(outcome, Date.now() - startedAt);
    return outcome;
  }
}

export interface PhoneChain {
  engine: GameEngine;
  /** The engine's People client, which the draw's name reads take for usernames as the app's do. */
  people: PolkadotClient;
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
  const people = createPeopleClientFromProvider(provider);
  const engine = createChainEngine(people, { tld: network().dotnsTLD });
  const signer = accounts.getProductAccountSigner(productAccount.value);
  return { engine, people: people.client, probe: () => engine.probeChainHealth?.(signer) ?? Promise.reject(new Error("the engine has no health probe")) };
}

export interface NameReader {
  names: ReturnType<typeof dotnsNames>;
  destroy(): void;
}

/**
 * The DotNS reader the app's draw page reads ticket names with (jollity-app `lib/player-names.ts`
 * `dotnsReader`, `lib/engine.ts` `assetHubClient`): Asset Hub through the host's provider, its
 * genesis from the host's chain discovery, else the network's; usernames from `people`, the
 * engine's People client. A light-client host syncs Asset Hub on the first read.
 */
export async function openNameReader(people: PolkadotClient): Promise<NameReader> {
  const discovery = await Promise.race([getHostChainInfo(["AssetHub"]).catch(() => null), sleep(DISCOVERY_TIMEOUT_MS).then(() => null)]);
  const genesis = discovery?.chains?.AssetHub ?? chainGenesis("hubNextV2");
  if (!genesis) throw new Error("no Asset Hub genesis: the host's chain discovery didn't answer and the network has none");
  const provider = await getHostProvider(genesis);
  if (!provider) throw new Error("the host serves no Asset Hub");
  // Loaded here, not with the script: a bot that doesn't watch the draw carries none of it.
  const { dotnsNames, peopleNames, reviveCall } = await import("@individuality/name-link");
  const assetHub = createClient(provider);
  try {
    return { names: dotnsNames(reviveCall(assetHub), peopleNames(people), appProductAccount()), destroy: () => assetHub.destroy() };
  } catch (error) {
    assetHub.destroy();
    throw error;
  }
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
