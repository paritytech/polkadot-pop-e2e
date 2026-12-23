import { AccountId } from "@polkadot-api/substrate-bindings";
import { toHex } from "@jollity/statement-core";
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

type SeatRef = { type: "Account"; value: string } | { type: "Person"; value: string };

/**
 * A one-round game of three: this phone, a co-player whose video decodes (in every turn, unless
 * `decodesOnce`: in the first alone), and one whose never does, an account unless `third` says otherwise.
 */
function fakeGame(options: { third?: SeatRef; decodesOnce?: boolean } = {}) {
  const gameDate = Math.ceil(Date.now() / 1000) + 2;
  const view: LiveGameView = {
    gameIndex: 7,
    timing: { gameDate, reportEnds: gameDate + 36 + 120, rounds: 1, maxGroupSize: 3 },
    mySeat: [0],
    seats: [
      ([{ type: "Account", value: me }, { type: "Account", value: seen }, options.third ?? { type: "Account", value: unseen }] satisfies SeatRef[]).map((player, index) => ({ index, player })),
    ] as LiveGameView["seats"],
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
    submitReport: async (report: string[][]) => void reports.push(report),
  } as unknown as GameScreenSource;
  const reports: string[][][] = [];
  const sent: string[] = [];
  const room: PhoneRoom = {
    decodes: (peer) => peer === seen && !(options.decodesOnce && sent.length > 0),
    send: (peer) => sent.push(peer),
    transportStats: () => undefined,
    setPeers: () => {},
    close: async () => {},
    leave: () => {},
  };
  return { view, source, room, sent, reports };
}

const keyOf = (address: string) => toHex(AccountId().enc(address)).toLowerCase();

/** Plays the fake game to its filed verdicts, with `bots` the run's load bots besides this phone. */
async function playToVerdicts(bots: string[], options: Parameters<typeof fakeGame>[0] = {}) {
  const { view, source, room, sent, reports } = fakeGame(options);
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
    botKeys: new Set([me, ...bots].map(keyOf)),
    video: { ice: { stunUrls: [] }, group: "stunOnly" as const, groups: new VideoGroups() },
  };
  const game = new PhoneGame(setup, source, lib, health, leave.signal, Date.now(), async () => room);
  const played = game.play();
  // Through the round's three turns to the confirm stage, which files the verdicts it shows.
  for (let second = 0; second < 60 && reports.length === 0; second++) await vi.advanceTimersByTimeAsync(1_000);
  leave.abort();
  await vi.advanceTimersByTimeAsync(1_000);
  await played;
  return { phones, sent, reports };
}

// The person is what turns decoded video into a verdict: a co-player they saw must be reported
// Person, through the books' own tap, and one they never saw NotPerson.
describe("PhoneGame", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] }));
  afterEach(() => vi.useRealTimers());

  it("taps Person on the co-player whose video it sees and files the unseen bot NotPerson", { timeout: 60_000 }, async () => {
    const { phones, sent, reports } = await playToVerdicts([seen, unseen]);

    expect(phones.votes).toEqual({ "person seen": 1, "notperson unseen": 1 });
    // Two of the three turns have the seen co-player in the audience, and each such tap tells them.
    expect(phones.taps.person).toBe(2);
    expect(sent).toEqual([seen, seen]);
    // The report's one round: a verdict per co-player, in seat order.
    expect(reports[0]).toEqual([["Person", "NotPerson"]]);
  });

  // A real player whose video never reaches the bot keeps attendance: the bot turns their no-video
  // tile to Person, as a person on the confirm screen can, and counts that it did.
  it("files an unseen real player Person, through the confirm screen's override", { timeout: 60_000 }, async () => {
    const { phones, reports } = await playToVerdicts([seen]);

    expect(phones.votes).toEqual({ "person seen": 1, "person unseen, real player flipped": 1 });
    expect(reports[0]).toEqual([["Person", "Person"]]);
  });

  // The tap in one turn and none in the next is a tie, which the app files NotPerson.
  it("files a real player it saw in one turn alone Person", { timeout: 60_000 }, async () => {
    const { phones, reports } = await playToVerdicts([unseen], { decodesOnce: true });

    expect(phones.taps.person).toBe(1);
    expect(phones.votes).toEqual({ "person seen, real player flipped": 1, "notperson unseen": 1 });
    expect(reports[0]).toEqual([["Person", "NotPerson"]]);
  });

  // A full person has no account to hold against the run's bots: a real player, not an error.
  it("plays to its report with a full person in the group", { timeout: 60_000 }, async () => {
    const { phones, reports } = await playToVerdicts([seen], { third: { type: "Person", value: `0x${"ab".repeat(32)}` } });

    expect(phones.errors).toEqual({});
    expect(phones.votes).toEqual({ "person seen": 1, "person unseen, real player flipped": 1 });
    expect(reports[0]).toEqual([["Person", "Person"]]);
  });
});
