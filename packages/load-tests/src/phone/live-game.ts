// The app's view of a live game (lib/game-source.ts), and the parts of its game source the game
// screen uses beyond `GameSource` of app.ts, as far as the bots use them.
import type { GameTimingInfo } from "@jollity/game-chain";
import type { CreateTransport } from "@jollity/statement-core";
import type { GameSource } from "./app.js";

/** `PlayerId` of lib/game-source.ts: an account's address, or `person:<alias>`. */
export type PlayerId = string;

/** `Vote` of lib/game-session.ts. */
export type Vote = "person" | "notperson";

/** `LiveSeat` of lib/game-source.ts: one chair of a round's group. */
export interface LiveSeat {
  index: number;
  player: { type: "Account" | "Person"; value: string } | null;
}

/** `LiveGameView` of lib/game-source.ts. */
export interface LiveGameView {
  gameIndex: number;
  timing: GameTimingInfo;
  mySeat: number[];
  seats: LiveSeat[][];
  reportSent: boolean | undefined;
}

export interface ClockState {
  ready: boolean;
  coldStartedAt?: number;
}

/** The game source as the game screen uses it (lib/game-source.ts `GameSource`). */
export interface GameScreenSource extends GameSource {
  /** The player's account as its 32 bytes. */
  playerAccountId?: Uint8Array;
  /** The store clock's calibration (lib/store-calibration.ts `Calibrate`). */
  calibrateSignalling?: () => Promise<{ outcome: string }>;
  /** `ChainClockState`: whether the clock can time a turn, and when a cold one became ready. */
  clockState?: () => ClockState;
  /** WebRTC signalling over the statement store, proved as the player. */
  signalling?: CreateTransport;
}