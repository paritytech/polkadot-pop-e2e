// The prize draw's page as the Jollity app reads it once its game ends: the game's draws read
// until one is drawn, then every ticket's name read from DotNS, the player's own ticket and the
// winners first, NAME_READS_AT_ONCE at a time, for as long as the player stays on the page.
//
// The pattern is jollity-app's at individuality-apps 01868b21, kept in step by hand:
// `lib/draw/draw-load.ts` (POLL_MS, MAX_READS, DOUBT_RETRY_MS, `doubtOf`, the choice of draw),
// `lib/game-source.ts` (`drawPhase`; each read is the draws, then the player's eligibility),
// `lib/draw/wheel/names.ts` (NAME_READS_AT_ONCE, `nameCache` and `rowLabels`, copied below
// without the row's labels), `lib/draw/wheel/mount.ts` (the slots' order, you and the winners
// first), `lib/draw/draw-name-lookup.ts` (one lookup per ticket, counted by outcome) and
// `lib/player-names.ts` (`nameReadError`). The lookup itself is @individuality/name-link's
// `dotnsNames`, imported, not copied.
//
// Unlike the page, a watch ends by a deadline, `watchSpanMs` after its player leaves: a bot that
// outstays its host's deadline is killed, and its messages' result with it.
import type { NameLookup } from "@individuality/name-link";
import { chainVerdict, classifyHostFailure } from "@individuality/people-chain";
import type { PalletDraw } from "@jollity/protocol";
import { Histogram } from "./histogram.js";
import { bump } from "./stats.js";
import { sleep } from "./time.js";

/** How often the page reads a draw that is not drawn yet, and how many times it reads before it stops (`lib/draw/draw-load.ts`). */
export const DRAW_POLL_MS = 3_000;
export const DRAW_MAX_READS = 60;
/** The page's waits before reading a drawn answer that looks wrong again (`lib/draw/draw-load.ts`). */
export const DOUBT_RETRY_MS = [1_000, 2_000, 4_000];
/** The longest a watcher waits for its draw: the page's polls and its doubtful re-reads, without the reads' own time. */
export const DRAW_WAIT_MS = DRAW_POLL_MS * DRAW_MAX_READS + DOUBT_RETRY_MS.reduce((sum, ms) => sum + ms, 0);
/** How long the name reads in flight when the watch ends may take to land before they count as unanswered. */
export const NAMES_LAND_MS = 10_000;
/** How long after leaving its room a watcher of `watchMs` is done, whatever the chain does. */
export const watchSpanMs = (watchMs: number) => DRAW_WAIT_MS + watchMs + NAMES_LAND_MS;

/** At most this many name reads in flight (jollity-app `lib/draw/wheel/names.ts`). */
export const NAME_READS_AT_ONCE = 6;

/** The outcome of a read the watch stopped waiting for. */
export const UNANSWERED = "no answer by the watch's end";

/** The name on a ticket (its slot, hex), null for none. */
export type NameOf = (ticket: string) => Promise<string | null>;

/** A draw as the page reads it: the fields of the engine's `PalletDraw` it chooses, doubts and draws the wheel from. */
export type WatchedDraw = Pick<PalletDraw, "status" | "totalEntries" | "tickets" | "target" | "holders" | "ticket" | "winningTickets">;

/** What the watchers of one shard saw, in the `SignallingStats` that carries it across shards. */
export interface DrawWatchStats {
  /** The pages' loads of their draw, by outcome. */
  drawWatch: Record<string, number>;
  /** Name lookups by outcome: name-link's reason, `no-holder`, `read-failed: <why>`, or UNANSWERED. */
  drawNames: Record<string, number>;
  /** How long each name lookup took, whatever its outcome; an unanswered one until the watch gave up on it. */
  drawNameMs: Histogram;
}

/**
 * Whether player `player`, of `players` dealt `ghostsPerHost` to a host, is among the first
 * `watchers` to watch. The first ghost of every host comes before any host's second, so the
 * watchers spread over hosts, and with them over the machines and processes that run the hosts.
 */
export function watchesDraw(player: number, players: number, ghostsPerHost: number, watchers: number): boolean {
  if (watchers >= players) return true;
  const hosts = Math.ceil(players / ghostsPerHost);
  return (player % ghostsPerHost) * hosts + Math.floor(player / ghostsPerHost) < watchers;
}

class WatchTimeout extends Error {
  constructor() {
    super(UNANSWERED);
  }
}

/** `promise`, or a WatchTimeout after `ms`: a step of the watch bounded by its end, failing with UNANSWERED (`readError`). */
export function withinWatch<T>(promise: Promise<T>, ms: number): Promise<T> {
  return bounded(promise, ms);
}

/** `promise`, or a WatchTimeout after `ms`. */
function bounded<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new WatchTimeout()), Math.max(0, ms));
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Why a read failed, as one fixed word, so the counts sum across bots: UNANSWERED for one the
 * watch stopped waiting for, else the app's `nameReadError` (`lib/player-names.ts`).
 */
export function readError(error: unknown): string {
  if (error instanceof WatchTimeout) return UNANSWERED;
  const failureClass = classifyHostFailure(error);
  switch (failureClass) {
    case "block-not-pinned":
      return "not-pinned";
    case "timeout":
      return "timeout";
    case "network":
    case "host-interrupted":
      return "disconnected";
  }
  if (chainVerdict(failureClass) === "lost") return "chain-lost";
  if (/decode|codec|unexpected end|out of range/i.test(String((error as Error)?.message ?? error))) return "decode";
  return "other";
}

/** A slot as the wheel compares it: lowercase hex without the prefix (jollity-app `lib/draw/wheel/rule.ts`). */
export const slotHex = (hex: string): string => hex.replace(/^0x/i, "").toLowerCase();

/** A draw's status as the page reads it (jollity-app `lib/game-source.ts` `drawPhase`). */
export function drawPhase(status: string): "waiting" | "drawn" | "over" {
  if (status === "gone" || status === "Finalizing") return "over";
  if (status === "Claiming" || status.startsWith("Clearing")) return "drawn";
  return "waiting";
}

/** What looks wrong with a drawn read, or null (jollity-app `lib/draw/draw-load.ts` `doubtOf`, for a player expected to hold a ticket). */
export function doubtOf(draws: readonly WatchedDraw[], draw: WatchedDraw | undefined): string | null {
  if (draws.length === 0 || !draw) return "no draw came back";
  const total = draw.totalEntries;
  const listed = draw.tickets?.length ?? 0;
  if (listed < total) return `the entry list came back short (${listed} of ${total})`;
  if (!draw.ticket && listed !== total) return "no ticket for this player in the entries";
  return null;
}

/** One read per ticket for the page's life, shared by every caller; a read that failed or found no name is asked again next time. */
export function nameCache(lookup: NameOf): NameOf {
  const names = new Map<string, Promise<string | null>>();
  return (ticket) => {
    let found = names.get(ticket);
    if (!found) {
      found = lookup(ticket).catch(() => null);
      names.set(ticket, found);
      void found.then((name) => {
        if (name === null) names.delete(ticket);
      });
    }
    return found;
  };
}

/**
 * Reads every ticket's name, `first` (indices into `slots`) ahead of the rest, NAME_READS_AT_ONCE
 * at a time, and tells `onName` each time one lands. The app's row also moves the names it shows
 * to the front as it is built (`prefer`); a bot draws no row, so it reads in this order alone.
 */
export function rowLabels(slots: readonly string[], nameOf: NameOf, onName: (index: number) => void, first: readonly number[] = []): { stop(): void } {
  let live = true;
  const order = [...new Set([...first, ...slots.keys()])].filter((index) => !!slots[index]);
  let next = 0;
  const pump = (): void => {
    if (!live || next >= order.length) return;
    const index = order[next++]!;
    void nameOf(slots[index]!)
      .catch(() => null)
      .then((name) => {
        if (live && name?.trim()) onName(index);
        pump();
      });
  };
  for (let i = 0; i < NAME_READS_AT_ONCE; i++) pump();
  return {
    stop: () => {
      live = false;
    },
  };
}

/** The wheel's slots, the player's own first unless they watch without one, and the indices read first: index 0 and the winners. */
export function wheelSlots(draw: WatchedDraw): { slots: string[]; first: number[] } {
  const mine = draw.ticket ? slotHex(draw.ticket) : undefined;
  const all = (draw.tickets ?? []).map(slotHex);
  const slots = mine === undefined ? all : [mine, ...all.filter((slot) => slot !== mine)];
  const winners = new Set(draw.winningTickets.map(slotHex));
  return { slots, first: slots.flatMap((slot, index) => (index === 0 || winners.has(slot) ? [index] : [])) };
}

/**
 * Loads the game's draw as the page does (jollity-app `lib/draw/draw-load.ts`): the first draw
 * not over, read every DRAW_POLL_MS while it is still waiting, a drawn answer that looks wrong
 * read again after each of DOUBT_RETRY_MS, and one failed read the end of it. Returns the draw
 * when it can be drawn as a wheel, and counts the load's outcome in `counts`. Unlike the page it
 * stops at `until`, a read in flight too.
 */
export async function loadDraw(read: () => Promise<WatchedDraw[]>, counts: Record<string, number>, until: number): Promise<WatchedDraw | undefined> {
  const done = (outcome: string, draw?: WatchedDraw) => {
    bump(counts, outcome);
    return draw;
  };
  let doubts = 0;
  for (let reads = 0; ; reads++) {
    if (Date.now() >= until) return done("no wheel by the watch's end");
    let draws: WatchedDraw[];
    try {
      draws = await bounded(read(), until - Date.now());
    } catch (error) {
      return done(`draw read failed: ${readError(error)}`);
    }
    const draw = draws.find((candidate) => drawPhase(candidate.status) !== "over") ?? draws[0];
    if (draw && drawPhase(draw.status) === "waiting") {
      // the page then waits for good, and the player leaves it
      if (reads >= DRAW_MAX_READS) return done(`still waiting after ${DRAW_MAX_READS + 1} reads`);
      await sleep(Math.min(DRAW_POLL_MS, Math.max(0, until - Date.now())));
      continue;
    }
    const doubt = doubtOf(draws, draw);
    if (doubt && doubts < DOUBT_RETRY_MS.length) {
      await sleep(Math.min(DOUBT_RETRY_MS[doubts++]!, Math.max(0, until - Date.now())));
      continue;
    }
    if (!draw) return done("no draw");
    // the page shows a drawn draw without its entries or cut as a plain result, and reads no names
    if (!draw.tickets?.length || !draw.target) return done("drawn, no wheel");
    return done(doubt ? "wheel, still doubtful" : "wheel", draw);
  }
}

/**
 * Reads the names on `draw`'s tickets through `lookup` for `watchMs`, as the page does while its
 * player stays, and counts every lookup by outcome and time in `stats`. No read starts after
 * `watchMs`; the ones in flight then get `landMs` to land and count, and the rest count as
 * UNANSWERED, so the caller can close its clients without losing or faking an outcome.
 */
export async function watchNames(
  draw: WatchedDraw,
  lookup: (holder: string) => Promise<NameLookup>,
  { watchMs, landMs }: { watchMs: number; landMs: number },
  stats: DrawWatchStats,
): Promise<void> {
  const holders = new Map(Object.entries(draw.holders ?? {}).map(([slot, holder]) => [slotHex(slot), holder]));
  let closed = false;
  const count = (outcome: string, startedAt: number) => {
    if (closed) return;
    bump(stats.drawNames, outcome);
    stats.drawNameMs.add(Date.now() - startedAt);
  };
  // the reads under way, with when each started; a settled read leaves before allSettled sees it
  const inFlight = new Map<Promise<NameLookup>, number>();
  const nameOf = nameCache(async (ticket) => {
    const startedAt = Date.now();
    const holder = holders.get(slotHex(ticket));
    if (!holder) {
      count("no-holder", startedAt);
      return null;
    }
    const reading = lookup(holder);
    inFlight.set(reading, startedAt);
    try {
      const { name, reason } = await reading;
      count(reason, startedAt);
      return name;
    } catch (error) {
      count(`read-failed: ${readError(error)}`, startedAt);
      return null;
    } finally {
      inFlight.delete(reading);
    }
  });
  const { slots, first } = wheelSlots(draw);
  const row = rowLabels(slots, nameOf, () => {}, first);
  await sleep(watchMs);
  row.stop();
  if (inFlight.size > 0) await bounded(Promise.allSettled([...inFlight.keys()]), landMs).catch(() => {});
  for (const startedAt of inFlight.values()) count(UNANSWERED, startedAt);
  closed = true;
}
