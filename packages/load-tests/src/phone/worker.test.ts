import { describe, expect, it } from "vitest";
import { countChatTranscript, countWorkerConsole, countWorkerLog, freshLogLines, WorkerStats } from "./worker.js";

const entry = (text: string, kind: "info" | "success" | "error" = "info") => ({ time: 0, kind, text });

describe("countWorkerLog", () => {
  it("counts the mints by how they ended, masking the numbers of a failure", () => {
    const stats = new WorkerStats();
    countWorkerLog(stats, [
      entry("Minted the collectible of game 41 into the jollity purse."),
      entry("Minted the collectible of game 41 into the jollity purse."),
      entry("The collectible of game 41 was already claimed."),
      entry("Minting failed: the claim did not land in time after 120 s", "error"),
      entry("Minting waits: the host has no purses."),
      entry("Minting gives up on the collectible of game 41 until the worker restarts: it failed 3 times.", "error"),
    ]);
    expect(stats.mints).toEqual({
      landed: 2,
      "already claimed": 1,
      "failed: the claim did not land in time after N s": 1,
      "waits: the host has no purses": 1,
      "gave up": 1,
    });
    expect(stats.errors).toEqual({});
  });

  it("counts only the chat's claims as the worker's, apart from prizes it saw claimed on chain", () => {
    const stats = new WorkerStats();
    countWorkerLog(stats, [
      entry("The prize of game 7 was claimed from the chat."),
      entry("The prize of game 7 was claimed.", "success"),
      entry("The claim of the prize of game 7 ended failed: no chain", "error"),
    ]);
    expect(stats.prizeClaims).toEqual({ "claimed from the chat": 1, failed: 1 });
    expect(stats.seenClaimedOnChain).toBe(1);
  });

  it("counts TURN passes and heartbeats, and other errors by message", () => {
    const stats = new WorkerStats();
    countWorkerLog(stats, [
      entry("TURN pass kept for 30 min"),
      entry("heartbeat #1"),
      entry("heartbeat #5"),
      entry("The collectibles of game 12 could not be counted: timeout.", "error"),
      entry("The worker is online, and registerRoom answered Created."),
    ]);
    expect(stats.turnPass).toEqual({ stored: 1 });
    expect(stats.poll).toEqual({ heartbeat: 2 });
    expect(stats.errors).toEqual({ "The collectibles of game N could not be counted: timeout.": 1 });
  });
});

describe("freshLogLines", () => {
  const line = (time: number) => ({ time, kind: "info" as const, text: `heartbeat #${time}` });
  const log = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, offset) => line(from + offset));

  it("returns each line once across reads, and no gap while the oldest line was read before", () => {
    const seen = new Set<string>();
    expect(freshLogLines(seen, log(1, 60))).toEqual({ fresh: log(1, 60), gap: false });
    expect(freshLogLines(seen, log(1, 100))).toEqual({ fresh: log(61, 100), gap: false });
  });

  it("flags a gap when the oldest line is new, or a first read finds the log full", () => {
    const seen = new Set<string>();
    freshLogLines(seen, log(1, 60));
    expect(freshLogLines(seen, log(71, 170))).toEqual({ fresh: log(71, 170), gap: true });
    expect(freshLogLines(new Set(), log(1, 100)).gap).toBe(true);
  });
});

describe("countWorkerConsole", () => {
  it("counts the poll's failures and the worker's errors, and skips lines without its tag", () => {
    const stats = new WorkerStats();
    countWorkerConsole(stats, "log", ["[jollity-chat]", "the game read failed"]);
    countWorkerConsole(stats, "error", ["[jollity-chat]", "tick failed", new Error("boom")]);
    countWorkerConsole(stats, "error", ["[jollity-chat]", "registerBot", new Error("Denied")]);
    countWorkerConsole(stats, "log", ["[jollity-chat]", "posted the card for the game at 1797493348"]);
    countWorkerConsole(stats, "error", ["[game] report failed"]);
    expect(stats.poll).toEqual({ "game read failed": 1, "tick failed": 1 });
    expect(stats.errors).toEqual({ "[jollity-chat] registerBot": 1 });
  });
});

describe("countChatTranscript", () => {
  const custom = (type: string, data: string) => Buffer.from(`\x06${String.fromCharCode(type.length << 2)}${type}\x7c${data}`, "latin1").toString("hex");

  it("counts posted cards by type and text lines, besides the bots and rooms registered", () => {
    const stats = new WorkerStats();
    countChatTranscript(
      stats,
      [
        JSON.stringify({ kind: "bot", id: "weekly-game-bot", name: "Weekly Game" }),
        JSON.stringify({ kind: "room", id: "jollity", name: "Polkadot" }),
        JSON.stringify({ kind: "message", messageId: "m1", variant: "Custom", payload: custom("jollity.intro", '{"image":"chat-intro/cast.png"}') }),
        JSON.stringify({ kind: "message", messageId: "m9", variant: "Custom", payload: custom("jollity.gamecard", '{"gamePlayTime":1797493348}') }),
        JSON.stringify({ kind: "message", messageId: "m10", variant: "Text", payload: "0048596f75206d697373656420312067616d652e" }),
        "",
      ].join("\n"),
    );
    expect(stats.chat).toEqual({ bot: 1, room: 1, "jollity.intro": 1, "jollity.gamecard": 1, text: 1 });
  });
});
