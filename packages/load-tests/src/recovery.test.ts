import type { RtcPayload } from "@jollity/statement-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROFILES } from "./profile.js";
import { backoffMs, LinkRecovery, type LinkSnapshot } from "./recovery.js";
import { StandInLinks } from "./sdp.js";

const connecting: LinkSnapshot = { state: "connecting", haveLocalOffer: false, localDescription: true, remoteDescription: true, hasChannel: true, laneOpen: false };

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

  it("backs off 3, 6, 12, then 20 s", () => {
    expect([0, 1, 2, 3, 4].map(backoffMs)).toEqual([3_000, 6_000, 12_000, 20_000, 20_000]);
  });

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

  it("gives an unanswered offer 30 s before it offers again", () => {
    const { recovery, actions } = supervise(true);
    recovery.heard("peer");
    recovery.offerSent("peer");
    for (let second = 0; second < 33; second++) {
      vi.advanceTimersByTime(1_000);
      recovery.heard("peer");
    }
    expect(actions).toEqual([["offer", 30]]);
  });

  it("leaves a link whose offer it answered to the offering side", () => {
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

/** Two bots' stand-in links to each other, signalling through a 50 ms wire, and the offers each sent. */
function standInPair(failureShare: number) {
  const offers: Record<string, number> = { a: 0, b: 0 };
  const linked: string[] = [];
  const links: Record<string, StandInLinks> = {};
  for (const self of ["a", "b"]) {
    links[self] = new StandInLinks({
      self,
      profile: PROFILES.jollity,
      failureShare,
      recoveries: {},
      wire: {
        signal: (to: string, payload: RtcPayload) => {
          if (payload.rtc.desc?.type === "offer") offers[self]++;
          setTimeout(() => {
            links[to].heard(self);
            links[to].onSignal(self, payload);
          }, 50);
        },
        onLinked: (to: string, up: boolean) => up && linked.push(`${self}->${to}`),
      },
    });
  }
  links.a.open(["b"]);
  links.b.open(["a"]);
  return { links, offers, linked };
}

describe("StandInLinks", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("counts a link up once its connection is modelled to connect, not when the signalling is through", async () => {
    const { links, linked } = standInPair(0);
    vi.advanceTimersByTime(1_500);
    expect(linked).toEqual([]);
    vi.advanceTimersByTime(1_000);
    expect(linked.sort()).toEqual(["a->b", "b->a"]);
    expect(await links.a.close()).toBe(1);
    await links.b.close();
  });

  it("re-offers a pair that never connects for as long as the game lasts", async () => {
    const { links, offers, linked } = standInPair(1);
    vi.advanceTimersByTime(3 * 60_000);
    expect(linked).toEqual([]);
    // The first offer, then one about every 20 s.
    expect(offers.a).toBeGreaterThanOrEqual(9);
    expect(offers.b).toBe(0);
    expect(await links.a.close()).toBe(0);
    await links.b.close();
  });
});
