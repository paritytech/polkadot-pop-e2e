import { AccountId, Binary, type PolkadotClient, type Transaction } from "polkadot-api";
import { mergeUint8 } from "@polkadot-api/utils";
import { ss58Address } from "@polkadot-labs/hdkd-helpers";
import { claimPrizeTx, fromPapi, gameAirdropEventId } from "@parity/product-sdk-individuality";
import { claimWithRetry, type ClaimStatus } from "@individuality/prize";
import type { GameEngine, PalletDraw, PalletEligibility } from "@jollity/protocol/src/engine";
import { dispatchResultOf, submitLanes, type Lane } from "./burst.js";
import type { QuantileSummary } from "./histogram.js";
import type { Player } from "./keys.js";
import type { SigningPool } from "./signing-pool.js";
import { bump } from "./stats.js";
import type { PeopleApi, Target } from "./target.js";
import { readAll, sleep, withTimeout } from "./time.js";

/** How long one People read of the draw may take before it counts as unanswered. */
const DRAW_READ_MS = 60_000;
/** How long a claim may wait for a signing thread and its signature. */
const CLAIM_SIGN_MS = 120_000;

type ScheduledAirdrop = Parameters<PeopleApi["tx"]["Game"]["schedule_games"]>[0]["games_schedules"][number]["airdrops"][number];

/** The account the Game pallet pays its draws' prizes from: `PalletId(*b"pop/gads")`. */
export const GAME_AIRDROP_SOURCE = ss58Address(mergeUint8([new TextEncoder().encode("modlpop/gads"), new Uint8Array(20)]));

/**
 * The prize draw of a game the run schedules: the chain's first supported prize asset at the
 * least amount the pot takes, 5 winners out of everyone who entered, drawn a minute after play
 * and claimable for 3 days, as live games draw.
 */
export async function buildDraw(api: PeopleApi): Promise<ScheduledAirdrop> {
  const [asset] = await withTimeout(api.query.Airdrop.SupportedAssets.getEntries({ at: "best" }), DRAW_READ_MS, "prize asset read");
  if (!asset) throw new Error("the chain pays no prize asset: Airdrop.SupportedAssets is empty");
  return { draw_offset: 60, claim_window: 259_200, prize: { asset_id: asset.keyArgs[0], asset_amount: asset.value, max_winners: 5, winner_cap: 1_000_000 } };
}

export interface DrawResult {
  /** The game's prize draws. */
  draws: number;
  /** Bots' tickets over every draw. */
  tickets: number;
  /** The winning bots' game accounts, once per draw won. */
  winners: string[];
  /** Wins the app offers no claim for, by the app's reason the chain would refuse one. */
  ineligible: Record<string, number>;
  /** Wins whose prize was claimed. */
  claimCount: number;
  /** Offered claims that didn't land, by the app's outcome and its detail, and wins whose draw wasn't read. */
  claimFailures: Record<string, number>;
  /** From submitting a claim to its block. */
  claimMs: QuantileSummary;
  /** The prize assets the winners own after their claims, in base units. */
  prizeBalance: string;
}

/** The airdrop event states before its winners are final. */
const DRAWING: Record<string, true> = { Scheduled: true, Registering: true, AwaitingEntropy: true, DrawWinners: true };

const slotKey = (slot: string) => slot.replace(/^0x/i, "").toLowerCase();

const accountId = AccountId();

/** Why the app's draw read says a claim would be refused, as jollity-app's `claimClosedReason` (lib/draw/prize-claim.ts) words it. */
function claimClosedReason(draw: PalletDraw, eligibility: PalletEligibility, gameIndex: number): string {
  if (draw.status !== "Claiming" && !draw.status.startsWith("Clearing")) return "ClaimingWindowClosed";
  if (!draw.won) return "NoSuchWinner";
  const reason = eligibility.reason ?? "";
  if (/below the personhood threshold|not recognized/.test(reason)) return "NotMember";
  const lastAttended = Number(/most recent attended game is #(\d+)/.exec(reason)?.[1]);
  if (Number.isFinite(lastAttended) && lastAttended < gameIndex) return "NotAttended";
  if (/most recent attended game/.test(reason)) return "PlayedSince";
  if (/no attended game|not a scored participant/.test(reason)) return "AttendanceNotRecorded";
  return "NotEligibleForAirdrop";
}

/**
 * Once every prize draw of game `gameIndex` has its winners, counts the bots' tickets and wins,
 * and each winner claims its prize as the app's automatic claim does: offered only when the
 * app's draw read shows it claimable, then through the app's `claimWithRetry`, which reads the
 * claim's status before each send. Each send signs the SDK's `claimPrizeTx` anew, as the score
 * participant, at the chain's nonce, as the app signs it. Call it after the game's player
 * processing, which makes the winners eligible.
 */
export async function claimDrawPrizes(
  engine: GameEngine,
  pool: SigningPool,
  client: PolkadotClient,
  api: PeopleApi,
  target: Target,
  players: Player[],
  gameIndex: number,
  connections: number,
): Promise<DrawResult> {
  const until = Date.now() + 600_000;
  let draws: PalletDraw[];
  for (;;) {
    draws = await withTimeout(engine.draws(players[0].address, gameIndex), DRAW_READ_MS, "draw read").catch((error: Error) => {
      console.warn(`[draw] ${error.message}`);
      return [];
    });
    if (draws.length > 0 && draws.every((draw) => !DRAWING[draw.status])) break;
    if (Date.now() > until) throw new Error(`game ${gameIndex}'s draws have no winners within 10 min: ${draws.map((draw) => draw.status).join(", ") || "no draw"}`);
    await sleep(5_000);
  }
  const bots = new Map(players.map((player) => [Binary.toHex(player.publicKey), player]));
  const botOf = (holder: string | undefined) => (holder === undefined ? undefined : bots.get(Binary.toHex(accountId.enc(holder))));
  // The descriptors are previewnet's, whose `Recognized` carries `{ id, newly_recognized }`; the
  // app's SDK, pinned here, reads paseo-next-v2's `Recognized(id)`, which these runs play on.
  const chain = fromPapi(client, api) as unknown as Parameters<typeof claimPrizeTx>[0];
  const base = await withTimeout(api.constants.Game.airdrop_event_id_base(), DRAW_READ_MS, "airdrop event base read");
  // The status the app's claim reads before each send (jollity-app lib/game-source.ts `claimPrize`).
  const statusOf = async (bot: Player, airdropIndex: number): Promise<ClaimStatus> => {
    const own = await withTimeout(engine.draws(bot.address, gameIndex), DRAW_READ_MS, "draw read");
    const eligibility = await withTimeout(engine.eligibility(bot.address, gameIndex), DRAW_READ_MS, "eligibility read");
    const draw = own.find((candidate) => candidate.airdropIndex === airdropIndex);
    if (!draw) return { closed: "UnknownEvent" };
    const claimable = eligibility.eligible && draw.won && draw.claimed !== true && draw.status === "Claiming";
    return draw.claimed === true ? "claimed" : claimable ? "claimable" : { closed: claimClosedReason(draw, eligibility, gameIndex) };
  };
  const winners: string[] = [];
  const ineligible: Record<string, number> = {};
  const claimFailures: Record<string, number> = {};
  const lanes: Lane[] = [];
  const drawWins: Array<{ draw: PalletDraw; slots: string[] }> = [];
  let tickets = 0;
  for (const draw of draws) {
    const holders = new Map(Object.entries(draw.holders ?? {}).map(([slot, holder]) => [slotKey(slot), holder]));
    tickets += [...holders.values()].filter((holder) => botOf(holder)).length;
    const wins = draw.winningTickets.flatMap((slot) => {
      const bot = botOf(holders.get(slotKey(slot)));
      return bot ? [{ bot, slot: slotKey(slot) }] : [];
    });
    drawWins.push({ draw, slots: wins.map(({ slot }) => slot) });
    winners.push(...wins.map(({ bot }) => bot.address));
    const statuses = await readAll(wins, ({ bot }) =>
      statusOf(bot, draw.airdropIndex).catch((error: Error) => {
        bump(claimFailures, `status read: ${error.message}`);
        return undefined;
      }),
    );
    for (const [position, { bot }] of wins.entries()) {
      const status = statuses[position];
      if (typeof status === "object") bump(ineligible, status.closed);
      if (status !== "claimable") continue;
      const label = `prize claim ${draw.airdropIndex}`;
      const tx = claimPrizeTx(chain, { gameIndex, airdropIndex: draw.airdropIndex, beneficiary: bot.address }) as Transaction;
      lanes.push(async (submit) => {
        const outcome = await claimWithRetry({
          status: () => statusOf(bot, draw.airdropIndex),
          send: async () => {
            const extrinsic = await withTimeout(pool.signOne({ player: bot, chain: "people", signer: "participant", tx }, label), CLAIM_SIGN_MS, `${label} signing`);
            return dispatchResultOf(await submit(extrinsic));
          },
          // A bot has no signing sheet to close.
          declined: () => false,
          sleep: async (ms) => void (await sleep(ms)),
        });
        if (outcome.kind !== "claimed") bump(claimFailures, `${outcome.kind}: ${outcome.detail}`);
      });
    }
  }
  console.log(`[draw] game ${gameIndex}: ${winners.length} bot wins, ${lanes.length} claims offered`);
  const burst = await submitLanes(lanes, api, client, target.rpc, connections, () => Number.MAX_SAFE_INTEGER);
  let claimCount = 0;
  for (const { draw, slots } of drawWins) {
    // A claim removes its winner from `Airdrop.Winners`.
    const eventId = gameAirdropEventId({ base, gameIndex, airdropIndex: draw.airdropIndex });
    const winnerEntries = await withTimeout(api.query.Airdrop.Winners.getEntries(eventId, { at: "best" }), DRAW_READ_MS, "winners read");
    const remainingWinners = new Set(winnerEntries.map(({ value }) => slotKey(value)));
    claimCount += slots.filter((slot) => !remainingWinners.has(slot)).length;
    console.log(`[draw] game ${gameIndex} draw ${draw.airdropIndex}: ${draw.status}, ${slots.length} bots won of ${draw.winningTickets.length} winners`);
  }
  const balances = await readAll([...new Set(winners)], (winner) => withTimeout(engine.prizeBalances(winner), DRAW_READ_MS, "prize balance read"));
  return {
    draws: draws.length,
    tickets,
    winners,
    ineligible,
    claimCount,
    claimFailures,
    claimMs: burst.inclusionMs.summary(),
    prizeBalance: balances.flat().reduce((sum, balance) => sum + BigInt(balance.amount), 0n).toString(),
  };
}

/** What the chain shows of the bots' part in a game's prize draws, read without signing. */
export interface DrawOutcome {
  draws: number;
  /** Bots' tickets over every draw. */
  tickets: number;
  /** Winning tickets the bots hold. */
  wins: number;
  /** Of those, the prizes claimed, by whoever claimed them, when the wait ended. */
  claimed: number;
  /** From the draws having their winners until the last bot prize was claimed, or the wait ended. */
  claimWaitMs: number;
}

/** How long the run waits for a game's draws to have winners, and then for the bots to claim their prizes. */
const DRAWN_WAIT_MS = 600_000;
const PRIZE_CLAIM_WAIT_MS = 600_000;

/**
 * Once every prize draw of game `gameIndex` has its winners, counts the bots' tickets and wins,
 * then the prizes claimed, read again until every bot prize is claimed or the wait ends. Claims
 * come from the bots' own hosts, as a phone's app claims a prize it won.
 */
export async function observeDraws(engine: GameEngine, api: PeopleApi, players: Player[], gameIndex: number): Promise<DrawOutcome> {
  const until = Date.now() + DRAWN_WAIT_MS;
  let draws: PalletDraw[];
  for (;;) {
    draws = await withTimeout(engine.draws(players[0].address, gameIndex), DRAW_READ_MS, "draw read").catch((error: Error) => {
      console.warn(`[draw] ${error.message}`);
      return [];
    });
    if (draws.length > 0 && draws.every((draw) => !DRAWING[draw.status])) break;
    if (Date.now() > until) throw new Error(`game ${gameIndex}'s draws have no winners within ${DRAWN_WAIT_MS / 60_000} min: ${draws.map((draw) => draw.status).join(", ") || "no draw"}`);
    await sleep(5_000);
  }
  const bots = new Set(players.map((player) => Binary.toHex(player.publicKey)));
  const isBot = (holder: string | undefined) => holder !== undefined && bots.has(Binary.toHex(accountId.enc(holder)));
  const base = await withTimeout(api.constants.Game.airdrop_event_id_base(), DRAW_READ_MS, "airdrop event base read");
  let tickets = 0;
  const botWins = draws.map((draw) => {
    const holders = new Map(Object.entries(draw.holders ?? {}).map(([slot, holder]) => [slotKey(slot), holder]));
    tickets += [...holders.values()].filter(isBot).length;
    const slots = draw.winningTickets.map(slotKey).filter((slot) => isBot(holders.get(slot)));
    return { eventId: gameAirdropEventId({ base, gameIndex, airdropIndex: draw.airdropIndex }), slots };
  });
  const wins = botWins.reduce((sum, { slots }) => sum + slots.length, 0);
  // A claim removes its winner from `Airdrop.Winners`.
  const readClaimed = async () => {
    let claimed = 0;
    for (const { eventId, slots } of botWins.filter(({ slots }) => slots.length > 0)) {
      const winnerEntries = await withTimeout(api.query.Airdrop.Winners.getEntries(eventId, { at: "best" }), DRAW_READ_MS, "winners read");
      const remainingWinners = new Set(winnerEntries.map(({ value }) => slotKey(value)));
      claimed += slots.filter((slot) => !remainingWinners.has(slot)).length;
    }
    return claimed;
  };
  const started = Date.now();
  let claimed = await readClaimed();
  while (claimed < wins && Date.now() - started < PRIZE_CLAIM_WAIT_MS) {
    await sleep(15_000);
    claimed = await readClaimed().catch((error: Error) => {
      console.warn(`[draw] ${error.message}`);
      return claimed;
    });
  }
  console.log(`[draw] game ${gameIndex}: ${draws.length} draws, ${tickets} bot tickets, ${claimed} of ${wins} bot prizes claimed`);
  return { draws: draws.length, tickets, wins, claimed, claimWaitMs: Date.now() - started };
}
