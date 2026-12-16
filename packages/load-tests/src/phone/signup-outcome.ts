// What a sign-up phone (signup-ghost.ts) is told and what it reports, shared with its runner (signup.ts).

/** What one bot's host runs: written by the runner, read by `signup-ghost.ts`. */
export interface SignUpGhostPlan {
  bot: number;
  /** The longest the person looks at a seat still being prepared before tapping all the same. */
  seatWaitMs: number;
  /** Wall-clock end of the sign-up, after which the phone records what it has and closes. */
  endAt: number;
  resultPath: string;
}

/**
 * How a phone's sign-up ended: registered, a sign-up phase the app ends its attempt loop on
 * (`closed`, `refused`, a reminder the host withheld), or what the person saw instead of a tap.
 */
export type SignUpOutcome =
  | "registered"
  | "already-registered"
  | "unfunded"
  | "refused"
  | "closed"
  | "alarm-required"
  | "reminders-off"
  | "alarms-off"
  | "calendar-off"
  | "chain-lost"
  | "not-open"
  | "timeout"
  | "failed";

/** What a phone writes to `resultPath`; durations in ms from its host's start, its first status and its tap. */
export interface SignUpGhostResult {
  outcome: SignUpOutcome;
  /** The app's seat path at the tap, or "unread". */
  seatPath: string;
  durations: { open?: number; seat?: number; signUp?: number };
  errorClass?: string;
  error?: string;
}

const PHASE_OUTCOMES: Record<string, SignUpOutcome> = {
  closed: "closed",
  refused: "refused",
  "alarm-required": "alarm-required",
  "reminders-off": "reminders-off",
  "alarms-off": "alarms-off",
  "calendar-off": "calendar-off",
};

/** The outcome a sign-up phase (individuality-sign-up `SignupPhase`) ends the attempt on, or undefined while it goes on. */
export function outcomeOfPhase(phase: string): SignUpOutcome | undefined {
  return PHASE_OUTCOMES[phase];
}

/** A short class of `error` to count failures by: its type, else its message without numbers and hex. */
export function errorClassOf(error: unknown): string {
  if (error instanceof Error && error.name !== "Error") return error.name;
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/0x[0-9a-f]+/gi, "0x…")
    .replace(/\d+(\.\d+)?/g, "N")
    .slice(0, 80);
}
