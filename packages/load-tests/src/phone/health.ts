// The app's host-chain health on a phone: its probes, the card or bar they raise, and the round's
// re-checks, run from the app's own lib (chain-health.ts, use-chain-health-card.ts, webrtc/ice.ts).
import { appModule, type ChainHealthResult, type ChainHealthWhere, type GameSource } from "./app.js";

/** Where the screen is, as the card reads it. */
export type HealthPhase = "pre-game" | "round" | "post-game";

/** `ChainHealthCardState` of lib/chain-health.ts. */
export interface CardState {
  lost: boolean;
  reason?: string;
  answering?: boolean;
  reconnectingSince?: number;
}

interface RoundLostState {
  afterRecovery: boolean;
  consecutiveLost: number;
}

/** `TurnOutcome` of lib/webrtc/ice.ts. */
export type TurnOutcome =
  | { received: "true" | "cached"; ttlLeftS: number; source?: string }
  | { received: "false"; stage: string; status?: number; reason: string; cause?: string; source?: string };

export interface ChainHealthModule {
  ROUND_RECHECK_MS: number;
  roundRecheckDelayMs(samples: { healthyInARow: number; timeoutsInARow: number; hostStuck: boolean }, random: number): number;
  nextChainHealthOrder(): number;
  acceptChainHealthResult(result: ChainHealthResult): boolean;
  reduceChainHealthCard(state: CardState, result: ChainHealthResult): CardState;
  armChainLostRecheck(options: {
    probe: () => Promise<ChainHealthResult | undefined>;
    hidden: () => boolean;
    onVisibility: (listener: () => void) => () => void;
  }): () => void;
  isTurnCredentialTimeout(outcome: TurnOutcome): boolean;
  consumeTurnChainHealthResult(outcome: TurnOutcome, order?: number): ChainHealthResult | null;
  confirmTurnProofTimeoutWithProbe(result: ChainHealthResult): ChainHealthResult;
}

interface HealthCardModule {
  gateRoundLostReappearance(
    card: CardState,
    result: ChainHealthResult,
    phase: HealthPhase,
    state: RoundLostState,
  ): { acceptForCard: boolean; state: RoundLostState };
  noteRoundLostClear(previous: CardState, next: CardState, phase: HealthPhase, state: RoundLostState): RoundLostState;
  chainHealthCardStep(options: {
    previous: CardState;
    result: ChainHealthResult;
    phase: HealthPhase;
    acceptForCard: boolean;
    returnedAtMs: number | null;
    nowMs: number;
  }): { next: CardState; advice: boolean | "bar" };
  turnProofTimeoutNeedsProbeNow(outcome: TurnOutcome, lastHealthyAtMs: number | null): boolean;
  armPreGameChainHealthProbes(options: {
    nowSeconds: () => number;
    gameAt: number;
    waiting: boolean;
    probe: (where: ChainHealthWhere) => Promise<ChainHealthResult | undefined>;
    hidden: () => boolean;
    onVisibility: (listener: () => void) => () => void;
  }): () => void;
}

interface IceHealthModule {
  TURN_OUTCOME_REPLAY_MAX_MS: number;
  observeTurnChainHealthOutcome(listener: (outcome: TurnOutcome) => void): () => void;
  lastTurnChainHealthOutcome(maxAgeMs?: number): TurnOutcome | null;
  turnOutcomeChainHealthOrder(outcome: TurnOutcome): number | undefined;
}

const noVisibility = () => () => {};

/**
 * One page's health card over `source` (lib/use-chain-health-card.ts `useChainHealthCard`): one
 * probe at a time, its result accepted in order, the card's re-check while it is up, and TURN
 * outcomes taken as evidence. A phone page is never hidden. `record` receives every probe this card
 * started, not the ones it shared.
 */
export class PhoneHealth {
  private card: CardState = { lost: false };
  private roundLost: RoundLostState = { afterRecovery: false, consecutiveLost: 0 };
  private running: Promise<ChainHealthResult | undefined> | undefined;
  private results: Promise<void> = Promise.resolve();
  private lastHealthyAt: number | null = null;
  private turnTimeoutPendingProbe = false;
  private stopRecheck: (() => void) | undefined;
  private stopRound: (() => void) | undefined;
  private readonly stopTurn: () => void;
  private stopped = false;
  phase: HealthPhase = "pre-game";
  /** The probe's call site for TURN evidence: `handover` while connecting, else `recheck` (game-session.ts:1025). */
  turnWhere: ChainHealthWhere = "open";

  private constructor(
    private readonly source: GameSource,
    private readonly health: ChainHealthModule,
    private readonly cardModule: HealthCardModule,
    ice: IceHealthModule,
    private readonly record: (where: ChainHealthWhere, result: ChainHealthResult) => void,
  ) {
    // use-chain-health-card.ts:399-419
    const handle = (outcome: TurnOutcome) => {
      if (this.health.isTurnCredentialTimeout(outcome)) {
        this.health.consumeTurnChainHealthResult(outcome, ice.turnOutcomeChainHealthOrder(outcome));
        if (this.cardModule.turnProofTimeoutNeedsProbeNow(outcome, this.lastHealthyAt)) {
          this.turnTimeoutPendingProbe = true;
          void this.probe(this.turnWhere);
        }
        return;
      }
      const result = this.health.consumeTurnChainHealthResult(outcome, ice.turnOutcomeChainHealthOrder(outcome));
      if (result) void this.accept(result);
    };
    this.stopTurn = ice.observeTurnChainHealthOutcome(handle);
    const latest = ice.lastTurnChainHealthOutcome(ice.TURN_OUTCOME_REPLAY_MAX_MS);
    if (latest) handle(latest);
  }

  static async open(source: GameSource, record: (where: ChainHealthWhere, result: ChainHealthResult) => void): Promise<PhoneHealth> {
    const [health, cardModule, ice] = await Promise.all([
      appModule<ChainHealthModule>("lib/chain-health"),
      appModule<HealthCardModule>("lib/use-chain-health-card"),
      appModule<IceHealthModule>("lib/webrtc/ice"),
    ]);
    return new PhoneHealth(source, health, cardModule, ice, record);
  }

  /** The host is stuck: the card or the in-round bar is up. */
  get lost(): boolean {
    return this.card.lost;
  }

  /** The last result said the host answers (`ChainHealthCardState.answering`): the waiting room's network check may run. */
  get answering(): boolean {
    return this.card.answering === true;
  }

  /** A registered player's probes before the handover (use-chain-health-card.ts:473-485): each minute, every 20 s from T-5 min or after a timeout, until T-30 s. */
  startPreGameProbes(gameAt: number, waiting: boolean): () => void {
    return this.cardModule.armPreGameChainHealthProbes({
      nowSeconds: () => this.source.nowSeconds(),
      gameAt,
      waiting,
      probe: (where) => this.probe(where),
      hidden: () => false,
      onVisibility: noVisibility,
    });
  }

  /** A probe now, or the answer of the one running (use-chain-health-card.ts:359-391). */
  probe(where: ChainHealthWhere): Promise<ChainHealthResult | undefined> {
    if (this.stopped || !this.source.probeChainHealth) return Promise.resolve(undefined);
    this.running ??= this.runProbe(where).finally(() => (this.running = undefined));
    return this.running;
  }

  /** Healthy evidence that built no transaction, such as a landed report (use-chain-health-card.ts:393-398). */
  noteHealthy(): Promise<void> {
    return this.accept({ outcome: "healthy", latencyMs: 0, order: this.health.nextChainHealthOrder() });
  }

  /** The round's re-checks while a round is on screen (game-session.ts:1085-1112): 10 s in, then `roundRecheckDelayMs`. */
  startRound(): void {
    this.stopRound?.();
    let stopped = false;
    let healthyInARow = 0;
    let timeoutsInARow = 0;
    let timer: NodeJS.Timeout | undefined;
    const schedule = (delayMs: number) => {
      timer = setTimeout(() => void probe(), delayMs);
    };
    const probe = async () => {
      const result = await this.probe("recheck");
      if (!result || stopped) return;
      const timedOut = result.outcome === "unknown" && result.errorClass === "timeout";
      healthyInARow = result.outcome === "healthy" ? healthyInARow + 1 : 0;
      timeoutsInARow = timedOut ? timeoutsInARow + 1 : 0;
      schedule(this.health.roundRecheckDelayMs({ healthyInARow, timeoutsInARow, hostStuck: this.card.lost }, Math.random()));
    };
    schedule(this.health.ROUND_RECHECK_MS);
    this.stopRound = () => {
      stopped = true;
      clearTimeout(timer);
    };
  }

  stopRoundRechecks(): void {
    this.stopRound?.();
    this.stopRound = undefined;
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.stopRoundRechecks();
    this.stopRecheck?.();
    this.stopTurn();
  }

  private async runProbe(where: ChainHealthWhere): Promise<ChainHealthResult | undefined> {
    const order = this.health.nextChainHealthOrder();
    let result: ChainHealthResult = { ...(await this.source.probeChainHealth!(where, { registered: true })), order };
    this.record(where, result);
    if (this.turnTimeoutPendingProbe) {
      this.turnTimeoutPendingProbe = false;
      result = this.health.confirmTurnProofTimeoutWithProbe(result);
    }
    await this.accept(result);
    return result;
  }

  /** use-chain-health-card.ts:300-357, without the restart advice's storage and telemetry. */
  private accept(result: ChainHealthResult): Promise<void> {
    if (!this.health.acceptChainHealthResult(result)) return Promise.resolve();
    this.results = this.results.then(() => {
      if (this.stopped) return;
      if (result.outcome === "healthy") this.lastHealthyAt = performance.now();
      const gated = this.cardModule.gateRoundLostReappearance(this.card, result, this.phase, this.roundLost);
      this.roundLost = gated.state;
      const previous = this.card;
      const { next } = this.cardModule.chainHealthCardStep({
        previous,
        result,
        phase: this.phase,
        acceptForCard: gated.acceptForCard,
        returnedAtMs: null,
        nowMs: performance.now(),
      });
      this.roundLost = this.cardModule.noteRoundLostClear(previous, next, this.phase, this.roundLost);
      this.card = next;
      // use-chain-health-card.ts:490-501: the card's re-check runs while it is up.
      if (next.lost && !previous.lost) {
        this.stopRecheck = this.health.armChainLostRecheck({ probe: () => this.probe("recheck"), hidden: () => false, onVisibility: noVisibility });
      } else if (!next.lost && previous.lost) {
        this.stopRecheck?.();
        this.stopRecheck = undefined;
      }
    });
    return this.results;
  }
}
