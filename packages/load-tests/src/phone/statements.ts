// The app's statements as the bot's host carries them, counted without touching what the app's
// transport sees.
import { errMessage, TTL_S } from "@jollity/statement-core";
import { bump, type DeliveryCounter, type SignallingStats } from "../stats.js";

/** The time a statement was stamped: `nextSlotExpiry` packs its milliseconds, modulo 2^32,
 *  beside the deadline `TTL_S` seconds later. */
export function stampTime(expiry: bigint): number {
  const low = Number(expiry & 0xffff_ffffn);
  const approximate = (Number(expiry >> 32n) - TTL_S) * 1000;
  return low + Math.round((approximate - low) / 2 ** 32) * 2 ** 32;
}

/** A result of the host's API: awaiting it gives a `Result`. */
type HostResult = PromiseLike<{ isOk(): boolean; isErr(): boolean; error?: unknown }>;

interface HostStatement {
  expiry: bigint;
  channel?: string;
  topics?: string[];
  data?: string;
  proof?: { tag: string; value?: { signer?: string } };
}

interface HostObserver {
  next(page: { statements: HostStatement[] }): void;
  error(reason: unknown): void;
  complete(): void;
}

/** The host client's `statementStore` (truapi `TruApi`), whose methods the SDK and the app call. */
export interface HostStatementStore {
  createProof(request: { statement: HostStatement }): HostResult;
  submit(statement: HostStatement): HostResult;
  subscribe(request: { request: { tag: string; value: string[] } }): { subscribe(observer: HostObserver): unknown };
}

/** What the counts need of a bot's room: its delivery counter, and whom its topics address. */
export interface StatementMeter {
  stats: SignallingStats;
  counter: DeliveryCounter;
  /** Co-players a statement under `topics` is due to; undefined off the room, as for the store calibration's. */
  recipientsOf(topics: string[]): Promise<number | undefined>;
  /** Whether a subscription to `topics` is one of the room's. */
  listensOn(topics: string[]): Promise<boolean>;
  /** Whether a statement from `signer` counts toward delivery: the run's bots', not this bot's own. */
  measured(signer: string | undefined): boolean;
}

const countKey = (error: unknown) => errMessage(error).replace(/\d+/g, "N").slice(0, 160);

/**
 * Counts the room's statements on their way through `store` into `meter` until the returned stop:
 * proofs and submits with their round trip, the accepted ones due to their recipients, and the
 * statements its subscriptions deliver. Statements off the room pass uncounted.
 */
export function meterHostStatements(store: HostStatementStore, meter: StatementMeter): () => void {
  const { stats, counter } = meter;
  const original = { createProof: store.createProof.bind(store), submit: store.submit.bind(store), subscribe: store.subscribe.bind(store) };
  const proofStarts = new Map<bigint, number>();
  let metering = true;
  store.createProof = (request) => {
    const pending = original.createProof(request);
    const { statement } = request;
    void meter.recipientsOf(statement.topics ?? []).then(async (recipients) => {
      if (recipients === undefined || !metering) return;
      proofStarts.set(statement.expiry, Date.now());
      const result = await Promise.resolve(pending).then((value) => value, (error: unknown) => ({ isErr: () => true, error }));
      if (!result.isErr()) return;
      proofStarts.delete(statement.expiry);
      bump(stats.submits, `proof:${countKey(result.error)}`);
    });
    return pending;
  };
  store.submit = (statement) => {
    const pending = original.submit(statement);
    const startedAt = proofStarts.get(statement.expiry) ?? Date.now();
    proofStarts.delete(statement.expiry);
    void meter.recipientsOf(statement.topics ?? []).then(async (recipients) => {
      if (recipients === undefined || !metering) return;
      stats.bytesSubmitted += ((statement.data?.length ?? 2) - 2) / 2;
      const result = await Promise.resolve(pending).then((value) => value, (error: unknown) => ({ isErr: () => true, error }));
      stats.submitRtt.add(Date.now() - startedAt);
      if (result.isErr()) {
        bump(stats.submits, `submit:${countKey(result.error)}`);
        return;
      }
      bump(stats.submits, "new");
      counter.accepted({ channel: statement.channel!.toLowerCase(), expiry: statement.expiry, stampedAt: stampTime(statement.expiry) }, recipients);
    });
    return pending;
  };
  store.subscribe = (request) => {
    const observable = original.subscribe(request);
    const room = meter.listensOn(request.request.value);
    return {
      subscribe(observer: HostObserver) {
        void room.then((listens) => listens && metering && counter.recordSubscribe());
        return observable.subscribe({
          next(page) {
            const now = Date.now();
            void room.then((listens) => {
              if (!listens || !metering) return;
              for (const statement of page.statements) {
                const signer = statement.proof?.tag === "OnChain" ? undefined : statement.proof?.value?.signer?.toLowerCase();
                if (statement.channel === undefined || !meter.measured(signer)) continue;
                const stampedAt = stampTime(statement.expiry);
                counter.receive({ channel: statement.channel.toLowerCase(), expiry: statement.expiry, stampedAt }, stampedAt, now);
              }
            });
            observer.next(page);
          },
          error(reason) {
            void room.then((listens) => listens && metering && counter.recordEnd(countKey(reason)));
            observer.error(reason);
          },
          complete() {
            void room.then((listens) => listens && metering && counter.recordEnd("completed"));
            observer.complete();
          },
        });
      },
    };
  };
  return () => {
    metering = false;
  };
}
