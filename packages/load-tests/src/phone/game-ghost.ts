// Runs inside `truapi-host signing-host --script`: a lite bot's phone, whose plan at `PHONE_PLAN`
// says which game its alarm opened the app for and when the phone is put away (game.ts).
import { readFileSync, writeFileSync } from "node:fs";
import { toHex } from "@jollity/statement-core";
import { AccountId } from "@polkadot-api/substrate-bindings";
import type { PhonePlan, PhoneResult } from "../host.js";
import { bump, SignallingStats } from "../stats.js";
import { VideoGroups } from "../video/stats.js";
import { playPhone } from "./game.js";
import type { PayoffResult } from "./payoff.js";
import { PhoneStats } from "./stats.js";

const accountId = AccountId();
const plan = JSON.parse(readFileSync(process.env.PHONE_PLAN!, "utf8")) as PhonePlan;
const stats = new SignallingStats();
const phones = new PhoneStats();
const videoGroups = new VideoGroups();
let payoff: PayoffResult | undefined;

/** The phone's result as it stands: the stats objects are filled in place, so a phone cut off still reports what it did. */
function writeResult(): void {
  // Every phone that opened the app subscribes to its room on the app's statement store; none counted means the meter missed it.
  if (phones.bots > 0 && stats.subscribed === 0) phones.unmetered++;
  writeFileSync(plan.resultPath, JSON.stringify({ stats, video: videoGroups, phones, ...(payoff && { payoff }) } satisfies PhoneResult));
}

// A host that never answers can hold the phone past its leave; the result is written before the runner's kill.
const cutOff = setTimeout(() => {
  bump(phones.errors, "cut off at the leave");
  writeResult();
  process.exit(1);
}, Math.max(0, plan.resultBy - Date.now()));
let exitCode = 0;
try {
  payoff = await playPhone({
    gameAt: plan.gameAt,
    leaveAt: plan.leaveAt,
    namespace: plan.namespace,
    stats,
    phones,
    window: plan.window,
    botKeys: new Set(plan.accounts.map((account) => toHex(accountId.enc(account)).toLowerCase())),
    video: { ...plan.video, groups: videoGroups },
  });
} catch (error) {
  bump(phones.errors, (error as Error).message?.slice(0, 120) ?? String(error));
  exitCode = 1;
} finally {
  clearTimeout(cutOff);
  writeResult();
}
// The app's own timers, such as the draw schedule's reads, outlive the phone, which is put away now.
process.exit(exitCode);
