// Runs inside `truapi-host signing-host --script`: a lite bot's phone, whose plan at `PHONE_PLAN`
// says which game its alarm opened the app for and when the phone is put away (game.ts).
import { readFileSync, writeFileSync } from "node:fs";
import { toHex } from "@jollity/statement-core";
import { AccountId } from "@polkadot-api/substrate-bindings";
import type { PhonePlan, PhoneResult } from "../host.js";
import { SignallingStats } from "../stats.js";
import { VideoGroups } from "../video/stats.js";
import { playPhone } from "./game.js";
import { PhoneStats } from "./stats.js";

const accountId = AccountId();
const plan = JSON.parse(readFileSync(process.env.PHONE_PLAN!, "utf8")) as PhonePlan;
const stats = new SignallingStats();
const phones = new PhoneStats();
const videoGroups = plan.video && new VideoGroups();
const payoff = await playPhone({
  gameAt: plan.gameAt,
  leaveAt: plan.leaveAt,
  namespace: plan.namespace,
  profile: plan.profile,
  stats,
  phones,
  window: plan.window,
  linkFailureShare: plan.linkFailureShare,
  botKeys: new Set(plan.accounts.map((account) => toHex(accountId.enc(account)).toLowerCase())),
  ...(plan.video && videoGroups && { video: { ...plan.video, groups: videoGroups } }),
});
writeFileSync(plan.resultPath, JSON.stringify({ stats, ...(videoGroups && { video: videoGroups }), phones, ...(payoff && { payoff }) } satisfies PhoneResult));
// The app's own timers, such as the draw schedule's reads, outlive the phone, which is put away now.
process.exit(0);
