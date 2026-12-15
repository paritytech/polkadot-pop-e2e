/** A game as the Jollity app plays it, and the negotiation one link carries through the statement store. */
export interface SignallingProfile {
  name: string;
  /** Players per group: each player negotiates a link with every other member. */
  groupSize: number;
  rounds: number;
  /** The room opens this long before the first round (the app's pre-connect), and the links to
   *  every co-player of every round are negotiated then. */
  preconnectMs: number;
  roundMs: number;
  breakMs: number;
  /** SDP of the data-channel-only description each side of a link sends, and the ICE candidates
   *  it trickles after it. */
  descriptionBytes: number;
  candidates: number;
}

// Chrome's data-channel-only offer is about 1 KB of SDP, and its 8 gathered candidates about
// 1.7 KB of JSON. The video offer goes down the data channel once it is open, not through the store.
export const PROFILES: Record<string, SignallingProfile> = {
  jollity: {
    name: "jollity",
    groupSize: 6,
    rounds: 2,
    preconnectMs: 64_000,
    roundMs: 6 * 12_000,
    breakMs: 7_000,
    descriptionBytes: 1_000,
    candidates: 8,
  },
};

/** The game's play: every round and the breaks between them. */
export function playMs(profile: SignallingProfile): number {
  return profile.rounds * profile.roundMs + (profile.rounds - 1) * profile.breakMs;
}

/** The room's life: the pre-connect, then the game's play. */
export function gameMs(profile: SignallingProfile): number {
  return profile.preconnectMs + playMs(profile);
}

/**
 * How a room's statements line up in time. `phone` opens each player's room once its phone
 * would: the app's room waits for the camera and its TURN credentials, side by side, before it
 * subscribes and says hello. `sync` opens every room at the same instant, the pre-connect's
 * start; `random` up to one heartbeat later.
 */
export type Phase = "phone" | "sync" | "random";
export const PHASES: Phase[] = ["phone", "sync", "random"];

/** The statement transport's heartbeat period. */
const HEARTBEAT_MS = 8_000;

/** A phone's camera start, from one already live to a cold start. */
const CAMERA_START_MS = 1_500;

/** With no pass cached, the app's mesh waits this long for TURN credentials before it starts on
 *  STUN only (`FIRST_START_MS`, jollity-app `lib/webrtc/ice.ts`). */
const FIRST_START_MS = 8_000;

/** A cached pass with this long left starts the mesh at once (the app's `REFRESH_BELOW_S`). */
const CACHED_PASS_MIN_MS = 10 * 60_000;

/** When a player opens the room that opens at `openAt` for everyone in `sync`; `turnExpiresAt` is when the player's cached TURN pass runs out. */
export function roomOpensAt(phase: Phase, openAt: number, turnExpiresAt?: number): number {
  if (phase === "sync") return openAt;
  if (phase === "random") return openAt + Math.random() * HEARTBEAT_MS;
  const cached = turnExpiresAt !== undefined && turnExpiresAt - openAt >= CACHED_PASS_MIN_MS;
  return openAt + Math.max(Math.random() * CAMERA_START_MS, cached ? 0 : Math.random() * FIRST_START_MS);
}

/** How the bots behave like phones beyond the app's statement transport. */
export interface PhoneModel {
  /** Share of co-player pairs whose stand-in links never connect. */
  linkFailureShare: number;
  /** Host bots read the chain through their hosts as the app does: watches, identifiers and health probes. */
  chainReads: boolean;
}
