import { AccountId } from "@polkadot-api/substrate-bindings";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { playerFromSecret } from "../keys.js";
import { SignallingStats } from "../stats.js";
import { VideoGroups } from "../video/stats.js";
import { installBrowser } from "./browser.js";
import { loadAppLib, PhoneGame, type AppLib, type PhoneRoom } from "./game.js";
import type { GameScreenSource, LiveGameView } from "./live-game.js";
import { PhoneStats } from "./stats.js";

const [me, seen, unseen] = [1, 2, 3].map((index) => playerFromSecret(index, new Uint8Array(64).fill(index)).address);

let app: AppLib;
beforeAll(async () => {
  // The app's network, as each phone's host is started with it.
  vi.stubEnv("NEXT_PUBLIC_NETWORK_NAME", "paseo");
  installBrowser();
  app = await loadAppLib();
}, 60_000);

/** A one-round game of three: this phone, a co-player whose video decodes, and one whose never does. */
function fakeGame() {
  const gameDate = Math.ceil(Date.now() / 1000) + 2;
  const view: LiveGameView = {
    gameIndex: 7,
    timing: { gameDate, reportEnds: gameDate + 36 + 120, rounds: 1, maxGroupSize: 3 },
    mySeat: [0],
    seats: [[me, seen, unseen].map((value, index) => ({ index, player: { type: "Account" as const, value } }))],
    reportSent: false,
  };
  const source = {
    kind: "host",
    player: me,
    playerAccountId: AccountId().enc(me),
    nowSeconds: () => Date.now() / 1000,
    gameView: async () => view,
    clockState: () => ({ ready: true }),
    signalling: (() => ({})) as unknown as GameScreenSource["signalling"],
    reportStatus: async () => ({ gameIndex: 7, closed: false, report: "not-sent" as const }),
    submitReport: async () => {},
  } as unknown as GameScreenSource;
  const sent: string[] = [];
  const room: PhoneRoom = {
    decodes: (peer) => peer === seen,
    send: (peer) => sent.push(peer),
    transportStats: () => undefined,
    setPeers: () => {},
    close: async () => {},
    leave: () => {},
  };
  return { view, source, room, sent };
}

// The person is what turns decoded video into a verdict: a co-player they saw must be reported
// Person, through the books' own tap, and one they never saw NotPerson.
describe("PhoneGame", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] }));
  afterEach(() => vi.useRealTimers());

  it("taps Person on the co-player whose video it sees and files the unseen one NotPerson", { timeout: 60_000 }, async () => {
    const { view, source, room, sent } = fakeGame();
    const phones = new PhoneStats();
    const leave = new AbortController();
    const lib: AppLib = {
      ...app,
      votes: { loadVotes: async () => ({ ok: true, value: null }), saveVotes: async () => {}, clearVotes: async () => {} },
      ice: { ...app.ice, fetchIceServers: async () => [{ urls: "stun:stun.invalid" }] },
      drawLoad: { loadDraw: () => ({ release() {} }) },
    };
    lib.joined.markJoined(view.timing.gameDate, true);
    const health = { phase: "pre-game" as const, turnWhere: "handover" as const, lost: false, probe: async () => undefined, noteHealthy: async () => {}, startRound() {}, stopRoundRechecks() {} };
    const setup = {
      gameAt: view.timing.gameDate,
      leaveAt: Number.MAX_SAFE_INTEGER,
      namespace: "test",
      stats: new SignallingStats(),
      phones,
      window: { start: 0, end: Number.MAX_SAFE_INTEGER },
      botKeys: new Set<string>(),
      video: { ice: { stunUrls: [] }, group: "stunOnly" as const, groups: new VideoGroups() },
    };
    const game = new PhoneGame(setup, source, lib, health, leave.signal, Date.now(), async () => room);
    const played = game.play();
    // Through the round's three turns to the confirm stage, which files the verdicts it shows.
    for (let second = 0; second < 60 && Object.keys(phones.votes).length === 0; second++) await vi.advanceTimersByTimeAsync(1_000);
    leave.abort();
    await vi.advanceTimersByTimeAsync(1_000);
    await played;

    expect(phones.votes).toEqual({ "person seen": 1, "notperson unseen": 1 });
    // Two of the three turns have the seen co-player in the audience, and each such tap tells them.
    expect(phones.taps.person).toBe(2);
    expect(sent).toEqual([seen, seen]);
  });
});
