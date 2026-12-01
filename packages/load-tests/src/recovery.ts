import { RECOVERY_GRACE_MS } from "@jollity/statement-core";
import { bump } from "./stats.js";

/** The app's link supervisor timings (jollity-app `lib/webrtc/supervisor-timing.ts`). */
export const RECOVERY = {
  superviseMs: 3_000,
  initialTimeoutMs: 18_000,
  answerWaitMs: 30_000,
  disconnectGraceMs: 2_000,
  presenceFreshMs: 45_000,
  dropChaseMs: RECOVERY_GRACE_MS,
  negotiationQuietMs: 15_000,
  backoffBaseMs: 3_000,
  backoffMaxMs: 20_000,
  restartTries: 1,
  restartRebuildAfterMs: 2_500,
} as const;

/** How long after an attempt the next may come: 3, 6, 12, then 20 s. */
export const backoffMs = (failCount: number): number => Math.min(RECOVERY.backoffBaseMs * 2 ** failCount, RECOVERY.backoffMaxMs);

export type ConnectionState = "connecting" | "connected" | "disconnected" | "failed";

/** What a sweep reads of a link's current connection. */
export interface LinkSnapshot {
  state: ConnectionState;
  /** The connection holds this side's offer, unanswered. */
  haveLocalOffer: boolean;
  localDescription: boolean;
  remoteDescription: boolean;
  hasChannel: boolean;
  laneOpen: boolean;
}

/**
 * `rebuild` and `reinitiate` replace the connection with one this side offers on, `yield` with
 * one that waits for the co-player's offer.
 */
export type RecoveryAction = "rebuild" | "restart-ice" | "yield" | "reinitiate";

/** One co-player's recovery clock, as the app's peer actor keeps it (`lib/state-machines/peer-actor.ts`). */
export interface PeerRecovery {
  initiator: boolean;
  link: "connecting" | "connected" | "link-down" | "yielded";
  firstHeardAt: number | null;
  lastSignalAt: number | null;
  everConnected: boolean;
  downAt: number | null;
  failCount: number;
  lastAttemptAt: number | null;
  restartAt: number | null;
  connectingSince: number | null;
  offerSentAt: number | null;
  lastRecvDescAt: number | null;
  disconnectedAt: number | null;
  yieldedAt: number | null;
}

export const peerRecovery = (initiator: boolean, now: number): PeerRecovery => ({
  initiator,
  link: "connecting",
  firstHeardAt: null,
  lastSignalAt: null,
  everConnected: false,
  downAt: null,
  failCount: 0,
  lastAttemptAt: null,
  restartAt: null,
  connectingSince: now,
  offerSentAt: null,
  lastRecvDescAt: null,
  disconnectedAt: null,
  yieldedAt: null,
});

const after = (at: number | null, ms: number) => (at === null ? null : at + ms);

/**
 * The app's sweep decision for one co-player (`decideClock`), without its media, away and
 * gathering-stall rules: a connection not up 18 s after the co-player was heard is rebuilt (an
 * offering side whose offer is unanswered waits 30 s for it), a failed one at once and a
 * disconnected one after 2 s, the first of those with an ICE restart while its channel is open;
 * every attempt waits the backoff after the last.
 */
export function decideRecovery(peer: PeerRecovery, now: number, snapshot: LinkSnapshot): RecoveryAction | undefined {
  if (snapshot.state === "connected") return undefined;
  const reached = (deadline: number | null) => deadline !== null && now >= deadline;
  const before = (deadline: number | null) => deadline !== null && now < deadline;
  if (!before(after(peer.lastSignalAt, RECOVERY.presenceFreshMs)) && !before(after(peer.downAt, RECOVERY.dropChaseMs))) return undefined;
  if (reached(after(peer.yieldedAt, RECOVERY.answerWaitMs)) && !snapshot.localDescription && !snapshot.remoteDescription) {
    return snapshot.hasChannel ? undefined : "reinitiate";
  }
  const unansweredBy = after(peer.offerSentAt, RECOVERY.answerWaitMs);
  const connectBy = peer.firstHeardAt === null || peer.connectingSince === null ? null : Math.max(peer.firstHeardAt, peer.connectingSince) + RECOVERY.initialTimeoutMs;
  const heardBack = peer.lastRecvDescAt !== null;
  const connectByDue =
    peer.link === "connecting" &&
    reached(connectBy) &&
    !(heardBack && before(after(peer.lastRecvDescAt, RECOVERY.negotiationQuietMs))) &&
    (peer.initiator ? heardBack || !before(unansweredBy) : !heardBack);
  const due = snapshot.state === "failed" || (snapshot.state === "disconnected" && reached(after(peer.disconnectedAt, RECOVERY.disconnectGraceMs + 1))) || connectByDue;
  const unanswered = !due && peer.everConnected && !snapshot.laneOpen && snapshot.haveLocalOffer && reached(unansweredBy);
  // After the one ICE restart of a link still down, the rebuild comes at the next sweep.
  const restartedStillDown =
    peer.disconnectedAt !== null && peer.lastAttemptAt !== null && peer.disconnectedAt <= peer.lastAttemptAt && peer.lastAttemptAt === peer.restartAt;
  const waitMs = restartedStillDown && peer.failCount === RECOVERY.restartTries ? RECOVERY.restartRebuildAfterMs : backoffMs(peer.failCount);
  const nextAttemptAt = after(peer.lastAttemptAt, waitMs);
  if ((!due && !unanswered) || (nextAttemptAt !== null && now < nextAttemptAt)) return undefined;
  if (unanswered) return "yield";
  if (snapshot.state === "disconnected" && snapshot.laneOpen && peer.failCount + 1 <= RECOVERY.restartTries) return "restart-ice";
  return "rebuild";
}

/** How a bot's links carry out what its recovery decides. */
export interface RecoveryLinks {
  snapshot(peer: string): LinkSnapshot | undefined;
  /** A fresh connection to `peer` in place of the current one; with `offer`, this side offers on it. */
  replace(peer: string, offer: boolean): void;
  restartIce(peer: string): void;
}

/**
 * A bot's link recovery: what its links report feeds each co-player's clock, and a sweep every
 * 3 s, as the app's mesh supervises, acts on what `decideRecovery` decides. Actions are counted
 * in `counts`.
 */
export class LinkRecovery {
  private readonly peers = new Map<string, PeerRecovery>();
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly links: RecoveryLinks,
    private readonly counts: Record<string, number>,
    private readonly now: () => number = Date.now,
  ) {}

  open(peers: Array<{ peer: string; initiator: boolean }>): void {
    for (const { peer, initiator } of peers) this.peers.set(peer, peerRecovery(initiator, this.now()));
    this.timer = setInterval(() => this.sweep(), RECOVERY.superviseMs);
  }

  close(): void {
    clearInterval(this.timer);
  }

  /** A hello or a signal from `peer`. */
  heard(peer: string): void {
    const state = this.peers.get(peer);
    if (!state) return;
    state.lastSignalAt = this.now();
    state.firstHeardAt ??= state.lastSignalAt;
  }

  offerSent(peer: string): void {
    const state = this.peers.get(peer);
    if (state) state.offerSentAt = this.now();
  }

  /** A description of `peer`'s was applied to the current connection. */
  descriptionApplied(peer: string): void {
    const state = this.peers.get(peer);
    if (state) state.lastRecvDescAt = this.now();
  }

  /** The current connection to `peer` reads `connectionState`. */
  observe(peer: string, connectionState: ConnectionState): void {
    const state = this.peers.get(peer);
    if (!state) return;
    const now = this.now();
    if (connectionState === "connected") {
      Object.assign(state, { link: "connected", everConnected: true, disconnectedAt: null, downAt: null, failCount: 0 });
    } else if (connectionState === "connecting") {
      state.disconnectedAt = null;
    } else {
      if (connectionState === "disconnected") state.disconnectedAt ??= now;
      if (state.everConnected) state.downAt ??= now;
      state.link = "link-down";
    }
  }

  /** The co-player started a fresh connection, so this side replaced its own: an attempt, as the app counts one. */
  replacedByPeer(peer: string): void {
    const state = this.peers.get(peer);
    if (!state) return;
    this.startConnection(state);
    state.lastSignalAt = this.now();
  }

  sweep(): void {
    const now = this.now();
    for (const [peer, state] of this.peers) {
      const snapshot = this.links.snapshot(peer);
      const action = snapshot && decideRecovery(state, now, snapshot);
      if (!action) continue;
      bump(this.counts, action);
      if (action !== "reinitiate") state.failCount++;
      if (action === "restart-ice") {
        state.lastAttemptAt = state.restartAt = now;
        this.links.restartIce(peer);
        continue;
      }
      this.startConnection(state);
      if (action === "yield") {
        state.link = "yielded";
        state.yieldedAt = now;
      }
      if (action === "reinitiate") state.lastSignalAt = now;
      this.links.replace(peer, action !== "yield");
    }
  }

  private startConnection(state: PeerRecovery): void {
    const now = this.now();
    Object.assign(state, {
      link: "connecting",
      lastAttemptAt: now,
      connectingSince: now,
      offerSentAt: null,
      lastRecvDescAt: null,
      disconnectedAt: null,
      yieldedAt: null,
    });
  }
}
