import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LinkRecovery, type LinkSnapshot } from "./recovery.js";

const connecting: LinkSnapshot = {
  state: "connecting",
  haveLocalOffer: false,
  localDescription: true,
  remoteDescription: true,
  hasChannel: true,
  laneOpen: false,
  mediaSeen: true,
  srflxOrRelaySeen: true,
  gatheringComplete: true,
  turnConfigured: false,
  relayOnly: false,
};

/** One link's recovery against a connection whose state the test sets, with the actions it took and when, in seconds. */
function supervise(initiator: boolean) {
  const actions: Array<[string, number]> = [];
  const start = Date.now();
  let snapshot = connecting;
  const recovery = new LinkRecovery(
    {
      snapshot: () => snapshot,
      replace: (_peer, offer) => actions.push([offer ? "offer" : "wait", (Date.now() - start) / 1000]),
      restartIce: () => actions.push(["restart", (Date.now() - start) / 1000]),
    },
    {},
  );
  recovery.open([{ peer: "peer", initiator }]);
  return { recovery, actions, set: (next: Partial<LinkSnapshot>) => (snapshot = { ...snapshot, ...next }) };
}

// A link the app can't bring up is offered again and again, and every offer is a new statement
// to the whole roster: the bots must re-offer on the app's clock for the load to grow as it does.
describe("LinkRecovery", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("re-offers a link not up 18 s after the co-player was heard, then on the backoff", () => {
    const { recovery, actions } = supervise(true);
    recovery.heard("peer");
    recovery.offerSent("peer");
    // The co-player answers every fresh offer a second later; the connection never comes up.
    vi.advanceTimersByTime(1_000);
    recovery.descriptionApplied("peer");
    for (let second = 1; second < 120; second++) {
      vi.advanceTimersByTime(1_000);
      recovery.heard("peer");
      if (actions.at(-1)?.[1] === second - 1) recovery.descriptionApplied("peer");
    }
    expect(actions).toEqual([
      ["offer", 18],
      ["offer", 36],
      ["offer", 54],
      ["offer", 75],
      ["offer", 96],
      ["offer", 117],
    ]);
  });

  it("waits 30 s on an unanswered offer before it offers again", () => {
    const { recovery, actions } = supervise(true);
    recovery.heard("peer");
    recovery.offerSent("peer");
    for (let second = 0; second < 33; second++) {
      vi.advanceTimersByTime(1_000);
      recovery.heard("peer");
    }
    expect(actions).toEqual([["offer", 30]]);
  });

  it("leaves a link to the offering side once it accepted that side's offer", () => {
    const { recovery, actions } = supervise(false);
    recovery.heard("peer");
    recovery.descriptionApplied("peer");
    for (let second = 0; second < 60; second++) {
      vi.advanceTimersByTime(1_000);
      recovery.heard("peer");
    }
    expect(actions).toEqual([]);
  });

  it("restarts ICE once 2 s after a disconnect, then rebuilds at the next sweep", () => {
    const { recovery, actions, set } = supervise(true);
    recovery.heard("peer");
    set({ state: "connected", laneOpen: true });
    recovery.observe("peer", "connected");
    vi.advanceTimersByTime(3_500);
    set({ state: "disconnected" });
    recovery.observe("peer", "disconnected");
    for (let second = 0; second < 10; second++) {
      vi.advanceTimersByTime(1_000);
      recovery.heard("peer");
    }
    expect(actions).toEqual([
      ["restart", 6],
      ["offer", 9],
    ]);
  });

  it("rebuilds a connected link with no channel or video 23 s after it came up, once a round", () => {
    const { recovery, actions, set } = supervise(true);
    recovery.heard("peer");
    set({ state: "connected", laneOpen: false, mediaSeen: false });
    recovery.observe("peer", "connected");
    vi.advanceTimersByTime(60_000);
    expect(actions).toEqual([["offer", 24]]);
    recovery.newRound();
    set({ state: "connecting" });
    recovery.observe("peer", "connecting");
    set({ state: "connected" });
    recovery.observe("peer", "connected");
    vi.advanceTimersByTime(30_000);
    expect(actions).toEqual([
      ["offer", 24],
      ["offer", 84],
    ]);
  });

  it("leaves a connected link alone once video arrives on it", () => {
    const { recovery, actions, set } = supervise(true);
    recovery.heard("peer");
    set({ state: "connected", laneOpen: false, mediaSeen: true });
    recovery.observe("peer", "connected");
    vi.advanceTimersByTime(60_000);
    expect(actions).toEqual([]);
  });

  it("rebuilds a TURN connection whose gathering stalled 5 s after both descriptions, once a round", () => {
    const { recovery, actions, set } = supervise(true);
    set({ srflxOrRelaySeen: false, gatheringComplete: false, turnConfigured: true, relayOnly: false });
    recovery.heard("peer");
    recovery.offerSent("peer");
    recovery.localDescribed("peer");
    vi.advanceTimersByTime(1_000);
    recovery.descriptionApplied("peer");
    for (let second = 1; second < 30; second++) {
      vi.advanceTimersByTime(1_000);
      recovery.heard("peer");
      // The fresh connection's descriptions come at once.
      if (actions.at(-1)?.[1] === second - 1) {
        recovery.localDescribed("peer");
        recovery.descriptionApplied("peer");
      }
    }
    // The second connection waits for the 18 s connect deadline, as the round's early rebuild is spent.
    expect(actions).toEqual([
      ["offer", 6],
      ["offer", 24],
    ]);
  });

  it("waits out a stalled gathering without TURN, relay-only, or one that found a srflx candidate", () => {
    for (const stall of [{ turnConfigured: false }, { relayOnly: true }, { srflxOrRelaySeen: true }]) {
      const { recovery, actions, set } = supervise(true);
      set({ srflxOrRelaySeen: false, gatheringComplete: false, turnConfigured: true, relayOnly: false, ...stall });
      recovery.heard("peer");
      recovery.localDescribed("peer");
      recovery.descriptionApplied("peer");
      for (let second = 0; second < 15; second++) {
        vi.advanceTimersByTime(1_000);
        recovery.heard("peer");
      }
      expect(actions).toEqual([]);
      recovery.close();
    }
  });
});
