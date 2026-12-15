// The prize draw's page as the Jollity app reads it once its game ends: the game's draws polled
// until one can be drawn as a wheel, then every ticket's name read from DotNS, the player's own
// ticket and the winners first, NAME_READS_AT_ONCE at a time, for as long as the player stays on
// the page.
//
// The pattern is jollity-app's at individuality-apps 01868b21, kept in step by hand:
// `lib/draw/draw-load.ts` (POLL_MS, MAX_READS), `lib/draw/wheel/names.ts` (NAME_READS_AT_ONCE,
// `nameCache` and `rowLabels`, copied below without the row's labels), `lib/draw/wheel/mount.ts`
// (the slots' order, you and the winners first) and `lib/draw/draw-name-lookup.ts` (one lookup
// per ticket, counted by outcome). The lookup itself is @individuality/name-link's `dotnsNames`,
// imported, not copied.
import type { NameLookup } from "@individuality/name-link";
import type { PalletDraw } from "@jollity/protocol";
import { Histogram } from "./histogram.js";
import { bump } from "./stats.js";
import { sleep, withTimeout } from "./time.js";

/** The page's wait for a draw still in flight (jollity-app `lib/draw/draw-load.ts` POLL_MS, MAX_READS). */
export const DRAW_POLL_MS = 3_000;
export const DRAW_MAX_READS = 60;
/** How long a page may wait for its wheel: every poll of a draw that is still in flight. */
export const DRAW_WAIT_MS = DRAW_POLL_MS * DRAW_MAX_READS;

/** At most this many name reads in flight (jollity-app `lib/draw/wheel/names.ts`). */
export const NAME_READS_AT_ONCE = 6;

/** The name on a ticket (its slot, hex), null for none. */
export type NameOf = (ticket: string) => Promise<string | null>;

/** A draw as the page reads it: the fields of the engine's `PalletDraw` that draw the wheel. */
export type WatchedDraw = Pick<PalletDraw, "tickets" | "target" | "holders" | "ticket" | "winningTickets">;

/** What the watchers of one shard saw, in the `SignallingStats` that carries it across shards. */
export interface DrawWatchStats {
  /** The pages' waits for a wheel, by outcome. */
  drawWatch: Record<string, number>;
  /** Name lookups by outcome: name-link's reason, `no-holder`, or `read-failed: <error>`. */
  drawNames: Record<string, number>;
  /** How long each name lookup took, whatever its outcome. */
  drawNameMs: Histogram;
}

/** A slot as the wheel compares it: lowercase hex without the prefix (jollity-app `lib/draw/wheel/rule.ts`). */
export const slotHex = (hex: string): string => hex.replace(/^0x/i, "").toLowerCase();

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

/** The first of `draws` the page draws as a wheel: one with tickets and a target. */
export function wheelOf(draws: readonly WatchedDraw[]): WatchedDraw | undefined {
  return draws.find((draw) => !!draw.tickets?.length && !!draw.target);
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
 * Reads the game's draws as the page does while one is in flight, every DRAW_POLL_MS up to
 * DRAW_MAX_READS reads, until one can be drawn; counts the wait's outcome in `counts`. Unlike the
 * page it stops at `until`, a read in flight too: a bot that outstays its host's deadline is
 * killed, and loses its messages' result with it.
 */
export async function waitForWheel(read: () => Promise<WatchedDraw[]>, counts: Record<string, number>, until: number): Promise<WatchedDraw | undefined> {
  let failure: string | undefined;
  let reads = 0;
  while (reads < DRAW_MAX_READS && Date.now() < until) {
    reads++;
    try {
      const draw = wheelOf(await withTimeout(read(), until - Date.now(), "draw read"));
      if (draw) {
        bump(counts, "wheel");
        return draw;
      }
      failure = undefined;
    } catch (error) {
      failure = String((error as Error)?.message ?? error).slice(0, 80);
    }
    if (reads < DRAW_MAX_READS && Date.now() < until) await sleep(Math.min(DRAW_POLL_MS, until - Date.now()));
  }
  const why = failure ? `, last read failed: ${failure}` : reads < DRAW_MAX_READS ? ` by the watch's end, after ${reads} reads` : ` after ${DRAW_MAX_READS} reads`;
  bump(counts, `no wheel${why}`);
  return undefined;
}

/**
 * Reads the names on `draw`'s tickets through `lookup` for `watchMs`, as the page does while its
 * player stays, and counts every lookup by outcome and time in `stats`. Reads in flight when
 * the time is up still land and count; no new one starts.
 */
export async function watchNames(draw: WatchedDraw, lookup: (holder: string) => Promise<NameLookup>, watchMs: number, stats: DrawWatchStats): Promise<void> {
  const holders = new Map(Object.entries(draw.holders ?? {}).map(([slot, holder]) => [slotHex(slot), holder]));
  // Every read is counted and timed, a ticket without a holder too, as the app's `counted` does.
  const nameOf = nameCache(async (ticket) => {
    const startedAt = Date.now();
    const holder = holders.get(slotHex(ticket));
    try {
      if (!holder) {
        bump(stats.drawNames, "no-holder");
        return null;
      }
      const { name, reason } = await lookup(holder);
      bump(stats.drawNames, reason);
      return name;
    } catch (error) {
      bump(stats.drawNames, `read-failed: ${String((error as Error)?.message ?? error).slice(0, 80)}`);
      return null;
    } finally {
      stats.drawNameMs.add(Date.now() - startedAt);
    }
  });
  const { slots, first } = wheelSlots(draw);
  const row = rowLabels(slots, nameOf, () => {}, first);
  await sleep(watchMs);
  row.stop();
}
