import { Histogram } from "./histogram.js";

export function bump(counts: Record<string, number>, key: string, by = 1): void {
  counts[key] = (counts[key] ?? 0) + by;
}

export const total = (counts: Record<string, number>) => Object.values(counts).reduce((sum, count) => sum + count, 0);

/** A subscription silent this long before the window's end counts as stalled. */
export const STALL_MS = 30_000;

/** Counts a subscription that delivered nothing, or stopped `STALL_MS` before `windowEnd`. */
export function countDeliveryGap(stats: SignallingStats, lastDeliveryAt: number, windowEnd: number): void {
  if (lastDeliveryAt === 0) stats.silentSubscriptions++;
  else if (lastDeliveryAt < windowEnd - STALL_MS) stats.stalledSubscriptions++;
}

/**
 * A statement as the counts read it: its channel, its packed expiry, and the time decoded from that
 * expiry. The expiry rises with every statement of a channel; the decoded time can fall, since
 * statement-core's expiry floor carries a burst's expiries past the end of their second.
 */
export interface CountedStatement {
  channel: string;
  expiry: bigint;
  stampedAt: number;
}

/** The later of two expiries kept as decimal strings, which JSON carries where a u64 number would lose digits. */
const laterExpiry = (left: string | undefined, right: string) => (left !== undefined && BigInt(left) >= BigInt(right) ? left : right);

/**
 * Deliveries of the statements accepted in the window. A player has one statement per channel, a
 * newer one replacing the last, so a receiver credits every statement of a channel up to the
 * latest it received there: one replaced before it arrived came with the one that replaced it.
 */
export function creditedDeliveries(stats: Pick<SignallingStats, "acceptedExpiries" | "deliveredUpTo">): number {
  let deliveries = 0;
  for (const channels of Object.values(stats.deliveredUpTo)) {
    for (const [channel, upTo] of Object.entries(channels)) {
      const latest = BigInt(upTo);
      deliveries += (stats.acceptedExpiries[channel] ?? []).filter((expiry) => BigInt(expiry) <= latest).length;
    }
  }
  return deliveries;
}

/**
 * One player's share of a step's delivery counts: the statements it sent, each due to the
 * co-players that listen on its topics, and the ones it received, so every kind of ghost measures loss alike.
 */
export class DeliveryCounter {
  private readonly seen = new Set<string>();
  private lastDeliveryAt = 0;
  private subscribeTime: number | undefined;
  private statements = 0;

  constructor(
    private readonly stats: SignallingStats,
    private readonly window: { start: number; end: number },
    private readonly receiver: string,
  ) {}

  /** A statement of this player's the store accepted; one stamped in the window is due to each of its `recipients`. */
  accepted({ channel, expiry, stampedAt }: CountedStatement, recipients: number): void {
    if (stampedAt < this.window.start || stampedAt >= this.window.end) return;
    this.stats.acceptedInWindow++;
    this.stats.expectedDeliveries += recipients;
    (this.stats.acceptedExpiries[channel] ??= []).push(expiry.toString());
  }

  recordSubscribe(): void {
    this.subscribeTime = Date.now();
    this.stats.subscribed++;
  }

  /** Counts a subscription that ended before its player left, by `reason`, with how long it lasted. */
  recordEnd(reason: string): void {
    bump(this.stats.subscriptionsEnded, reason);
    this.stats.subscriptionLifetimeMs.add(Date.now() - (this.subscribeTime ?? Date.now()));
    if (this.statements === 0) this.stats.emptySubscriptionEnds++;
  }

  /** `statement`, sent at `sentAt`, arrived at this player; one stamped in the window counts once. */
  receive({ channel, expiry, stampedAt }: CountedStatement, sentAt: number, now: number): void {
    this.statements++;
    const channels = (this.stats.deliveredUpTo[this.receiver] ??= {});
    channels[channel] = laterExpiry(channels[channel], expiry.toString());
    // A resubscribed feed may deliver a statement again; one counted twice would hide a lost one.
    const key = `${channel}/${expiry}`;
    if (stampedAt < this.window.start || stampedAt >= this.window.end || this.seen.has(key)) return;
    this.seen.add(key);
    this.stats.deliveredInWindow++;
    this.stats.latency.add(now - sentAt);
    this.lastDeliveryAt = now;
  }

  /** Counts the player's subscription, if it opened one, when it delivered nothing or stopped before the window ended. */
  finish(): void {
    if (this.subscribeTime !== undefined) countDeliveryGap(this.stats, this.lastDeliveryAt, this.window.end);
  }
}

/** What the ghosts of one shard observed during one step. */
export class SignallingStats {
  connections = 0;
  connectFailures: Record<string, number> = {};
  connectionsLost: Record<string, number> = {};
  subscribed = 0;
  subscribeFailures: Record<string, number> = {};
  subscriptionsEnded: Record<string, number> = {};
  /** Time from subscribing to the end of each subscription in `subscriptionsEnded`. */
  subscriptionLifetimeMs = new Histogram();
  /** Subscriptions in `subscriptionsEnded` that ended before delivering any statement. */
  emptySubscriptionEnds = 0;
  /** Subscriptions open through the game that delivered none of its statements. */
  silentSubscriptions = 0;
  /**
   * Subscriptions that delivered some of the game's statements, then none in its last
   * `STALL_MS`: the statement store ends a subscriber that falls behind without telling it.
   */
  stalledSubscriptions = 0;
  /** `statement_submit` answers by status, or the error the proof or submit failed with. */
  submits: Record<string, number> = {};
  /** Accepted statements under a topic no co-player of the bot listens on, which owe no delivery. */
  uncountedStatements = 0;
  /** What the statement transport reported of its submits: retries, waits for a slot, frames
   *  replaced while queued, and submits it gave up on. */
  submitEvents: Record<string, number> = {};
  /** The waiting room's store clock calibrations, by outcome. */
  calibrations: Record<string, number> = {};
  /** Links the ghosts' rooms negotiate, and those up when the game ended. */
  links = 0;
  linksUp = 0;
  /** Links to real players in the app's room, and those up when the game ended: reported, not judged. */
  playerLinks = 0;
  playerLinksUp = 0;
  /** What the links' recovery did, as the app's supervisor would: rebuilds, ICE restarts, yields. */
  recoveries: Record<string, number> = {};
  /** Updates and failures of the app's per-block chain watches, by watch, read through the bots' hosts. */
  chainEvents: Record<string, number> = {};
  /** Co-players' communication identifiers read from the chain, by outcome. */
  identifierReads: Record<string, number> = {};
  /** The app's health probes, transaction builds through the host, by outcome; and how long each took, up to its bound. */
  healthProbes: Record<string, number> = {};
  healthProbeMs = new Histogram();
  /** Statements the node accepted whose stamp time falls in the measurement window. */
  acceptedInWindow = 0;
  /** Deliveries those statements owe: for each, the ghosts that listen on its topics. */
  expectedDeliveries = 0;
  /** Statements of other ghosts stamped in the window that reached this shard's ghosts themselves, not replaced first. */
  deliveredInWindow = 0;
  /** Per channel, the expiries of the statements accepted in the window, as decimal strings. */
  acceptedExpiries: Record<string, string[]> = {};
  /** Per receiver, then per channel, the latest expiry the receiver got there, as a decimal string. */
  deliveredUpTo: Record<string, Record<string, string>> = {};
  bytesSubmitted = 0;
  latency = new Histogram();
  submitRtt = new Histogram();

  /** Adds the counts of `other`, a `SignallingStats` or its JSON. */
  add(other: SignallingStats): void {
    const { acceptedExpiries, deliveredUpTo, ...counts } = other;
    for (const [channel, expiries] of Object.entries(acceptedExpiries)) (this.acceptedExpiries[channel] ??= []).push(...expiries);
    for (const [receiver, channels] of Object.entries(deliveredUpTo)) {
      const latest = (this.deliveredUpTo[receiver] ??= {});
      for (const [channel, expiry] of Object.entries(channels)) latest[channel] = laterExpiry(latest[channel], expiry);
    }
    addCounts(this, counts);
  }
}

/** Adds `counts`, a stats object or its JSON, to `target`'s fields of the same names: numbers, histograms and counts by key. */
export function addCounts(target: object, counts: object): void {
  const own = target as Record<string, number | Histogram | Record<string, number>>;
  for (const [key, value] of Object.entries(counts) as Array<[string, number | { counts: Record<number, number> } | Record<string, number>]>) {
    const field = own[key];
    if (typeof value === "number") own[key] = (field as number) + value;
    else if (field instanceof Histogram) field.merge(new Histogram((value as { counts: Record<number, number> }).counts));
    else for (const [entry, count] of Object.entries(value as Record<string, number>)) bump(field as Record<string, number>, entry, count);
  }
}

/** A section of a machine's result that sums across machines: numbers, counts by key, and histograms as their JSON. */
export type CountSection = Record<string, number | Record<string, number> | { counts: Record<number, number> }>;

export type SummedSection = Record<string, number | Record<string, number> | Histogram>;

/** `sections` summed field by field, whatever fields they carry, each as the kind of its value. */
export function sumSections(sections: CountSection[]): SummedSection {
  const summed: SummedSection = {};
  for (const section of sections) {
    for (const [key, value] of Object.entries(section)) {
      if (typeof value === "number") summed[key] = ((summed[key] as number | undefined) ?? 0) + value;
      else if (typeof value.counts === "object") ((summed[key] ??= new Histogram()) as Histogram).merge(new Histogram(value.counts));
      else for (const [entry, count] of Object.entries(value as Record<string, number>)) bump((summed[key] ??= {}) as Record<string, number>, entry, count);
    }
  }
  return summed;
}
