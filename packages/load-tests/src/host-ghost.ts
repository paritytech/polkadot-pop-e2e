// Runs inside `truapi-host signing-host --script`: `truapi` and `host` are the host's globals,
// and the plan file at `GHOST_PLAN` lists which ghosts this host plays and when.
import { readFileSync, writeFileSync } from "node:fs";
import {
  formatHostError,
  type HexString,
  type ProductAccountId,
  type SignedStatement,
  type Statement,
  type StatementProof,
  type TruApi,
} from "@parity/product-sdk-host";
import type { WireStatement } from "@jollity/statement-core";
import { AccountId } from "@polkadot-api/substrate-bindings";
import { SignallingBot } from "./bot.js";
import type { ChainSeats } from "./chain-seats.js";
import { NAMES_LAND_MS, loadDraw, readError, watchNames, watchSpanMs, withinWatch } from "./draw-watch.js";
import type { DrawWatchPlan, HostGhostPlan, HostGhostResult } from "./host.js";
import { communicationIdentifier } from "./keys.js";
import type { MeasurableStore } from "./measured-store.js";
import { HealthProbes, openNameReader, openPhoneChain, watchLikeApp, type NameReader, type PhoneChain } from "./phone-chain.js";
import { roomOpensAt } from "./profile.js";
import { tablesOf, timeRounds } from "./seating.js";
import { SignallingStats, bump } from "./stats.js";
import { sleep, sleepUntil } from "./time.js";
import { botVideo } from "./video/run.js";
import { VideoGroups } from "./video/stats.js";

declare const truapi: Pick<TruApi, "statementStore">;
declare const host: { productAccount(index: number): ProductAccountId };

const accountId = AccountId();

/** `wire` as the host takes a statement: its fields are hex the transport already wrote. */
const hostStatement = (wire: WireStatement): Statement => ({
  expiry: wire.expiry,
  channel: wire.channel as HexString,
  topics: wire.topics as HexString[],
  data: wire.data as HexString,
});

/** The account that signed a statement, absent from an on-chain proof. */
const signerOf = (statement: SignedStatement) => (statement.proof.tag === "OnChain" ? undefined : statement.proof.value.signer.toLowerCase());

/** How long the app waits before opening a subscription the host ended, by attempt. */
const RESUBSCRIBE_MS = [1000, 2000, 4000, 8000, 16000];

/**
 * The host's statement store for product account `productAccountId`, as the app's
 * `playerStatementStore` adapts it: proved as the player, and a subscription the host ends
 * opened again.
 */
function hostStatementStore(productAccountId: ProductAccountId): MeasurableStore {
  return {
    async createProofAuthorized(wire) {
      const result = await truapi.statementStore.createProof({ productAccountId, statement: hostStatement(wire) });
      if (result.isErr()) throw new Error(`statement proof rejected: ${formatHostError(result.error)}`);
      return result.value.proof;
    },
    async submit(wire) {
      // The proof is the one `createProofAuthorized` returned for this statement.
      const result = await truapi.statementStore.submit({ ...hostStatement(wire), proof: wire.proof as StatementProof });
      if (result.isErr()) throw new Error(`statement submit failed: ${formatHostError(result.error)}`);
    },
    subscribe(filter, onPage, events) {
      let attempt = 0;
      let closed = false;
      let retry: NodeJS.Timeout | undefined;
      let current: { unsubscribe(): void } | undefined;
      const open = () => {
        let ended = false;
        const end = (reason: string) => {
          if (closed || ended) return;
          ended = true;
          events.ended(reason);
          retry = setTimeout(open, RESUBSCRIBE_MS[Math.min(attempt++, RESUBSCRIBE_MS.length - 1)]);
        };
        events.opened();
        current = truapi.statementStore.subscribe({ request: { tag: "MatchAny", value: filter.matchAny as HexString[] } }).subscribe({
          next(page) {
            attempt = 0;
            onPage({
              statements: page.statements.map((statement) => ({ data: statement.data, signer: signerOf(statement), channel: statement.channel, expiry: statement.expiry })),
            });
          },
          error: (error) => end(formatHostError(error)),
          complete: () => end("completed"),
        });
      };
      open();
      return {
        unsubscribe() {
          closed = true;
          clearTimeout(retry);
          current?.unsubscribe();
        },
      };
    },
  };
}

const plan = JSON.parse(readFileSync(process.env.GHOST_PLAN!, "utf8")) as HostGhostPlan;
const { profile, accounts } = plan;
const stats = new SignallingStats();
const video = plan.video && { ...plan.video, stats: new VideoGroups() };
const bots = new Set(accounts);

/** The chain's seats once the runner writes them to `path`, or none by `until`. */
async function waitForSeats(path: string, until: number): Promise<ChainSeats | undefined> {
  while (Date.now() < until) {
    try {
      return JSON.parse(readFileSync(path, "utf8")) as ChainSeats;
    } catch {
      await sleep(1_000);
    }
  }
  return undefined;
}

const chainSeats = plan.game && waitForSeats(plan.game.seatsPath, plan.stopAt);
/** Co-players' identifiers as the runner read them from the chain. */
const seatIdentifiers = chainSeats?.then(
  (seats) => new Map(Object.entries(seats?.identifiers ?? {}).map(([peer, hex]) => [peer, Uint8Array.from(Buffer.from(hex.slice(2), "hex"))])),
);

/** The app's chain traffic of one player, or none if its host gives no chain or account. */
async function openChain(account: ProductAccountId): Promise<PhoneChain | undefined> {
  try {
    return await openPhoneChain(account);
  } catch (error) {
    bump(stats.chainEvents, `not opened: ${(error as Error).message.slice(0, 120)}`);
    return undefined;
  }
}

/** A co-player's identifier as the app's transport reads it from the chain, counted. */
const chainIdentifier = (chain: PhoneChain) => async (peer: string) => {
  try {
    const identifier = await chain.engine.communicationIdentifier(peer);
    bump(stats.identifierReads, identifier ? "found" : "missing");
    return identifier;
  } catch (error) {
    bump(stats.identifierReads, "failed");
    throw error;
  }
};

/** The app's health probes of a player over the game: on the home screen until the room opens, one at the handover, then through each round. */
function startProbes(chain: PhoneChain): HealthProbes {
  const probes = new HealthProbes(chain.probe, (outcome, ms) => {
    bump(stats.healthProbes, outcome);
    stats.healthProbeMs.add(ms);
  });
  probes.preGame(plan.gameStart);
  probes.handover(plan.gameStart);
  for (let round = 0; round < profile.rounds; round++) {
    const start = plan.gameStart + profile.preconnectMs + round * (profile.roundMs + profile.breakMs);
    probes.round(start, start + profile.roundMs);
  }
  return probes;
}

async function play(ghost: number): Promise<void> {
  const index = plan.firstPlayer + ghost;
  const self = accounts[index];
  const seats = chainSeats && (await chainSeats);
  if (chainSeats && !seats) return;
  const room = plan.game?.room;
  const identifiers = await seatIdentifiers;
  // In a game, the chain's groups; else the run's own tables. Off the app's topics, only bots answer.
  const seated = seats ? seats.rounds[self] : tablesOf(index, accounts.length, profile).map((group) => group.map((other) => accounts[other]));
  if (!seated) return;
  const groups = seats && !room ? seated.map((group) => group.filter((peer) => bots.has(peer))) : seated;
  const roster = [...new Set(groups.flat())];
  const account = host.productAccount(plan.firstAccount + ghost);
  await sleepUntil(plan.joinAt[ghost]);
  const chain = plan.phone.chainReads ? await openChain(account) : undefined;
  const stopWatches = chain && watchLikeApp(chain.engine, self, stats);
  const probes = chain && startProbes(chain);
  // An identifier the runner didn't read is a bot's, which derives from its account.
  const seatIdentifier = async (peer: string) => identifiers?.get(peer) ?? communicationIdentifier(accountId.enc(peer));
  const identifier = seats && chain ? chainIdentifier(chain) : room !== undefined ? seatIdentifier : undefined;
  const bot = new SignallingBot({
    self,
    roster,
    namespace: plan.namespace,
    profile,
    store: hostStatementStore(account),
    stats,
    window: plan.window,
    linkFailureShare: plan.phone.linkFailureShare,
    game: room === undefined ? undefined : { room, bots },
    identifier,
    video: video && botVideo(video.ice, video.bots[ghost], video.stats, timeRounds(groups, profile, plan.gameStart)),
  });
  void bot.calibrate();
  await sleepUntil(roomOpensAt(plan.phase, plan.gameStart));
  bot.open();
  await sleepUntil(plan.stopAt);
  probes?.stop();
  await bot.close();
  await sleepUntil(plan.leaveAt);
  stopWatches?.();
  bot.leave();
  // The watch must never cost the process its result, which is written once every ghost is done.
  try {
    if (plan.drawWatch?.ghosts.includes(ghost)) {
      if (chain) await watchDraw(plan.drawWatch, chain, self);
      else bump(stats.drawWatch, "no chain through the host");
    }
  } catch (error) {
    bump(stats.drawWatch, `watch failed: ${readError(error)}`);
  } finally {
    chain?.engine.destroy();
  }
}

/**
 * The draw's page once the game is over, as the app opens it: its load of the draw, then every
 * ticket's name read through the host for `watch.watchMs`, the player's own and the winners'
 * first. Over by `watchSpanMs` after the player left, whatever the chain does, which is inside
 * the host's deadline.
 */
async function watchDraw(watch: DrawWatchPlan, chain: PhoneChain, self: string): Promise<void> {
  const end = plan.leaveAt + watchSpanMs(watch.watchMs);
  const namesEnd = end - NAMES_LAND_MS;
  // each of the page's reads is the game's draws, then the player's eligibility to claim
  const read = async () => {
    const draws = await chain.engine.draws(self, watch.gameIndex);
    await chain.engine.eligibility(self, watch.gameIndex);
    return draws;
  };
  const draw = await loadDraw(read, stats.drawWatch, namesEnd - watch.watchMs);
  if (!draw) return;
  const opening = openNameReader(chain.people);
  let reader: NameReader;
  try {
    reader = await withinWatch(opening, namesEnd - Date.now());
  } catch (error) {
    bump(stats.drawWatch, `no DotNS reader: ${readError(error)}`);
    // A reader that opens after all must not keep the script alive.
    void opening.then((late) => late.destroy(), () => {});
    return;
  }
  try {
    const watchMs = Math.max(0, Math.min(watch.watchMs, namesEnd - Date.now()));
    await watchNames(draw, (holder) => reader.names.lookup(holder), { watchMs, landMs: NAMES_LAND_MS }, stats);
  } finally {
    reader.destroy();
  }
}

await Promise.all(Array.from({ length: plan.ghosts }, (_, ghost) => play(ghost)));
writeFileSync(plan.resultPath, JSON.stringify({ stats, ...(video && { video: video.stats }) } satisfies HostGhostResult));
