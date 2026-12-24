import { describe, expect, it } from "vitest";
import { lightDebugFilter, phaseUsage, phoneProcesses, type ProcessTable } from "./host.js";

const table: ProcessTable = new Map([
  [10, { parent: 1, cpuSeconds: 3, rssKb: 30_720 }], // truapi-host
  [11, { parent: 10, cpuSeconds: 2, rssKb: 102_400 }], // the worker's script
  [12, { parent: 11, cpuSeconds: 9, rssKb: 204_800 }], // the app's script
  [13, { parent: 11, cpuSeconds: 1, rssKb: 51_200 }], // the worker's log reader
  [20, { parent: 1, cpuSeconds: 50, rssKb: 512_000 }], // another phone's host
]);

describe("phoneProcesses", () => {
  it("parts a phone's processes by depth below its host, leaving other phones out", () => {
    expect(phoneProcesses(table, 10).map(({ pid, part }) => [pid, part])).toEqual([
      [10, "host"],
      [11, "worker"],
      [12, "app"],
      [13, "app"],
    ]);
  });
});

describe("phaseUsage", () => {
  it("keeps the CPU of a process that left during the phase, counts all of one that started in it, and takes the peak RSS", () => {
    const start = phoneProcesses(table, 10).filter(({ pid }) => pid !== 13);
    const middle = phoneProcesses(new Map([...table, [12, { parent: 11, cpuSeconds: 19, rssKb: 204_800 }]]), 10);
    // The app and the reader have left.
    const end = phoneProcesses(new Map([...table].filter(([pid]) => pid !== 12 && pid !== 13)), 10);
    const usage = phaseUsage([start, middle, end], 100, 1);
    expect(usage.parts.app).toEqual({ cpuPercentPerBot: 11, rssMbPerBot: 250 });
    expect(usage.parts.worker).toEqual({ cpuPercentPerBot: 0, rssMbPerBot: 100 });
    expect(usage).toMatchObject({ cpuPercentPerBot: 11, rssMbPerBot: 380 });
  });
});

describe("lightDebugFilter", () => {
  it("adds smoldot's network at debug to truapi's own filter at info when no level is set", () => {
    expect(lightDebugFilter(undefined)).toBe("warn,truapi=info,truapi_host=info,network=debug");
    expect(lightDebugFilter(" ")).toBe("warn,truapi=info,truapi_host=info,network=debug");
  });

  it("keeps truapi's level from TRUAPI_HOST_LOG, which RUST_LOG would otherwise override", () => {
    expect(lightDebugFilter("debug")).toBe("warn,truapi=debug,truapi_host=debug,network=debug");
  });
});
