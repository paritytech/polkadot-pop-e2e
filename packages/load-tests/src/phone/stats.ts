import { Histogram } from "../histogram.js";
import { addCounts } from "../stats.js";

/** What a machine's phones did besides their messages, summed over their bots with `add`. */
export class PhoneStats {
  /** Bots whose app opened. */
  bots = 0;
  /** App opens, by outcome. */
  opens: Record<string, number> = {};
  /** The app's health probes, by where and outcome (`open healthy`, `recheck unknown timeout`), and how long each took. */
  probes: Record<string, number> = {};
  probeMs = new Histogram();
  /** The app's TURN outcomes (lib/webrtc/ice.ts `TurnOutcome`), by kind, and how long each fetch took. */
  turn: Record<string, number> = {};
  turnMs = new Histogram();
  /** How the game screen's live view ended, and the time from the alarm's open to a resolved one. */
  gameView: Record<string, number> = {};
  gameViewMs = new Histogram();
  /** The app's store clock calibrations, by outcome. */
  calibrations: Record<string, number> = {};
  /** How each bot's report ended, the time from its confirm to the landed report, and its attempts. */
  report: Record<string, number> = {};
  reportMs = new Histogram();
  reportAttempts: Record<string, number> = {};
  /** The verdicts filed, by verdict and what the bot's mesh saw of the co-player. */
  votes: Record<string, number> = {};

  /** Adds the counts of `other`, a `PhoneStats` or its JSON. */
  add(other: PhoneStats): void {
    addCounts(this, other);
  }
}
