import { packExpiry, TTL_S } from "@jollity/statement-core";
import { describe, expect, it } from "vitest";
import { DeliveryCounter, SignallingStats } from "../stats.js";
import { meterHostStatements, stampTime, type HostStatementStore } from "./statements.js";

const ok = { isOk: () => true, isErr: () => false };
const ROOM = "0x01";
const INBOX = "0x02";
const CALIBRATION = "0x03";

/** An expiry as the transport stamps one now. */
const expiryNow = (offsetMs = 0) => {
  const now = Date.now() + offsetMs;
  return (BigInt(Math.floor(now / 1000) + TTL_S) << 32n) | BigInt(now % 2 ** 32);
};

function meteredStore() {
  const observers: Array<{ next(page: unknown): void }> = [];
  const store: HostStatementStore = {
    createProof: () => Promise.resolve(ok),
    submit: () => Promise.resolve(ok),
    subscribe: () => ({
      subscribe(observer) {
        observers.push({ next: (page) => observer.next(page as never) });
        return {};
      },
    }),
  };
  const stats = new SignallingStats();
  meterHostStatements(store, {
    stats,
    counter: new DeliveryCounter(stats, { start: 0, end: Number.MAX_SAFE_INTEGER }, "me"),
    recipientsOf: async (topics) => (topics.includes(ROOM) ? 2 : undefined),
    listensOn: async (topics) => topics.includes(INBOX),
    measured: (signer) => signer === "0xb0",
  });
  // The meter counts once the store's answer and the room's topics are in: after the pending microtasks.
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  return { store, stats, observers, settle };
}

// A receiver measures a statement's latency from the time its expiry was stamped at, which is
// the only send time the statement contains.
describe("stampTime", () => {
  it("reads the stamp time back from a packed expiry", () => {
    for (const ms of [1_790_000_000_123, 1_790_000_029_999, 4_294_967_296 * 417 + 5]) expect(stampTime(packExpiry(ms))).toBe(ms);
  });
});

// The app's transport sends through the host's store, so a lite bot's deliveries are counted there:
// the room's statements alone, never the store calibration's, nor the bot's own coming back.
describe("meterHostStatements", () => {
  it("counts a room statement the store accepted as due to its recipients, and a calibration statement not at all", async () => {
    const { store, stats, settle } = meteredStore();
    const room = { expiry: expiryNow(), channel: "0xAA", topics: [ROOM], data: "0x0000" };
    const calibration = { expiry: expiryNow(1), channel: "0xBB", topics: [CALIBRATION], data: "0x00" };
    for (const statement of [room, calibration]) {
      await store.createProof({ statement });
      await store.submit(statement);
    }
    await settle();
    expect(stats.submits).toEqual({ new: 1 });
    expect(stats.acceptedInWindow).toBe(1);
    expect(stats.expectedDeliveries).toBe(2);
    expect(stats.acceptedExpiries).toEqual({ "0xaa": [room.expiry.toString()] });
    expect(stats.bytesSubmitted).toBe(2);
  });

  it("counts each bot's statement a room subscription delivers once, and nothing from the bot itself or off the room", async () => {
    const { store, stats, observers, settle } = meteredStore();
    store.subscribe({ request: { tag: "MatchAny", value: [INBOX] } }).subscribe({ next() {}, error() {}, complete() {} });
    store.subscribe({ request: { tag: "MatchAny", value: [CALIBRATION] } }).subscribe({ next() {}, error() {}, complete() {} });
    await settle();
    const fromBot = { expiry: expiryNow(), channel: "0xCC", proof: { tag: "Sr25519", value: { signer: "0xB0" } } };
    const own = { expiry: expiryNow(), channel: "0xDD", proof: { tag: "Sr25519", value: { signer: "0xme" } } };
    observers[0].next({ statements: [fromBot, own] });
    observers[0].next({ statements: [fromBot] });
    observers[1].next({ statements: [fromBot] });
    await settle();
    expect(stats.subscribed).toBe(1);
    expect(stats.deliveredInWindow).toBe(1);
    expect(stats.deliveredUpTo).toEqual({ me: { "0xcc": fromBot.expiry.toString() } });
  });
});
