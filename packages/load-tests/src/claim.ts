import { Enum, type SizedHex, type SS58String } from "polkadot-api";
import { getApprovedCollections, getClaimableCollections, getClaims, type Claim } from "@parity/product-sdk-nfts";
import type { PeopleClient as AppPeopleClient } from "@individuality/people-chain";
import { gameCredits, type GameCredits } from "@individuality/game-outcome";
import { claimsChain, type ClaimsChain } from "@individuality/game-outcome/chain";
import { defaultCollectionFor } from "@jollity/collectables/src/picks";
import { isDispatchError, nonceRefusal, submitLanes, summarizeBurst, type BurstSummary, type Lane, type Submit } from "./burst.js";
import { Histogram, type QuantileSummary } from "./histogram.js";
import { derivePlayer, type Keypair, type Player } from "./keys.js";
import { requireFunder } from "./join.js";
import { submitToBestBlock } from "./root.js";
import type { SigningPool } from "./signing-pool.js";
import { bump } from "./stats.js";
import { APP_NETWORKS, connectAssetHub, connectPeople, type AssetHubApi, type Target } from "./target.js";
import { readInLanes, retry, sleep, withTimeout } from "./time.js";

export interface ClaimResult {
  /** Credits the game awarded the players, as the app counts a game's credits. */
  awarded: number;
  /** Of those, the ones Asset Hub had a root for, and so could be claimed, when the wait ended. */
  claimable: number;
  /** From the end of the report burst until the last credit was claimable, or the wait ended. */
  claimableAfterMs: number;
  collections: number[];
  /** Every claim, each timed from its submission to its block. */
  burst: BurstSummary | null;
  /** Of the claimable credits, the ones Asset Hub marks as claimed once every player is done. */
  claimed: number;
  /** Per player, from its first claim's submission until its last claim finished. */
  playerMs: QuantileSummary | null;
}

/** How long one Asset Hub read of the claim phase may take before the phase stops on it. */
const CHAIN_READ_MS = 60_000;

/** Fees of a player's claims on Asset Hub. */
const ASSET_HUB_FUNDS = 10_000_000_000n;
/** How long the run waits for the game's credits to arrive on Asset Hub. */
const CLAIMABLE_WAIT_MS = 600_000;
const CREDITS_READ_ATTEMPTS = 3;
const CREDITS_READ_MS = 60_000;
const CREDITS_READ_CONNECTIONS = 10;
/** Players the run reads until the game's credits have roots; the others are read once they have. */
const CREDITS_SAMPLE = 10;
/** How long the players' claims go on from the first, failed credits sent again after their pause. */
const CLAIMS_WAIT_MS = 1_800_000;

/** The pause after a failed claim, doubling with each failure in a row up to the most: the stash's `pauseAfter` (src/features/holdings/mint.ts). */
const CLAIM_PAUSE_MS = 60_000;
const MAX_CLAIM_PAUSE_MS = 900_000;

/** A failed claim as the stash sorts it (src/shared/chain/failure.ts): it acts on `fee` and `stuck`, and reads the ledger on all but `notReady`. */
type FailureKind = "notReady" | "alreadyDone" | "fee" | "transient" | "stuck";

/** The kind of a `Submit` failure: a dispatch error by its pallet error, else a pool refusal by its words. */
export function failureKind(failure: string): FailureKind {
  if (!isDispatchError(failure)) return /payment|balance|funds|inability to pay|no.*fee|can't pay|cannot pay/.test(failure.toLowerCase()) ? "fee" : "transient";
  switch (failure.split(".").at(-1)) {
    case "AlreadyClaimed":
      return "alreadyDone";
    case "UnknownAwardBlock":
    case "UnknownCreditTree":
    case "LeafIndexOutOfBounds":
    case "InvalidProof":
      return "notReady";
    case "AddressOccupied":
      return "transient";
    default:
      return "stuck";
  }
}

/** The stash's pause after `failures` failed claims in a row, the last of `kind`: a fee failure pauses the most at once, and a random half is left out. */
export function pauseAfter(failures: number, kind: FailureKind, random: () => number = Math.random): number {
  const pause = kind === "fee" ? MAX_CLAIM_PAUSE_MS : Math.min(CLAIM_PAUSE_MS * 2 ** (failures - 1), MAX_CLAIM_PAUSE_MS);
  return pause / 2 + random() * (pause / 2);
}

export interface ClaimLane<C> {
  /** The player's credits, each claimed once. */
  credits: C[];
  /** The player's next nonce when the lane starts. */
  nonce: number;
  /** The claim of `credit` signed up front, when it was signed at `nonce`. */
  presigned(credit: C, nonce: number): string | undefined;
  sign(credit: C, nonce: number): Promise<string>;
  submit: Submit;
  /** The chain's next nonce of the player, its pending transactions counted. */
  readNonce(): Promise<number>;
  /** Whether Asset Hub's ledger shows `credit` claimed. */
  isClaimed(credit: C): Promise<boolean>;
  /** When the lane sends nothing more. */
  until: number;
  sleep(ms: number): Promise<unknown>;
  now?(): number;
  random?(): number;
}

/**
 * One player's claims as the stash mints its credits (src/features/holdings/mint.ts
 * `mintCredits`, src/entities/credits/claim.ts `submitClaim`): one at a time, the next once the
 * previous is in a block. A claim refused for its nonce goes again once at the nonce read anew.
 * A failed claim whose credit the ledger shows claimed counts as claimed; any other pauses the
 * lane, longer with each failure in a row, and its credit comes back after the credits that
 * haven't failed, the longest failed first. A credit whose claim the chain refuses for good
 * (`stuck`) isn't sent again. Ends when every credit is claimed or stuck, or at `until`.
 */
export async function claimLane<C extends { awardBlock: number; hash: string }>(lane: ClaimLane<C>): Promise<void> {
  const now = lane.now ?? Date.now;
  const failedAt = new Map<C, number>();
  const settled = new Set<C>();
  let failureCount = 0;
  let failuresInRow = 0;
  let nonce = lane.nonce;
  const pickNext = () =>
    lane.credits
      .filter((credit) => !settled.has(credit))
      .sort((first, second) => (failedAt.get(first) ?? 0) - (failedAt.get(second) ?? 0) || first.awardBlock - second.awardBlock || first.hash.localeCompare(second.hash))[0];
  const send = async (credit: C) => lane.submit(lane.presigned(credit, nonce) ?? (await lane.sign(credit, nonce)));
  for (let credit = pickNext(); credit && now() < lane.until; credit = pickNext()) {
    let failure: string | undefined;
    try {
      failure = await send(credit);
      if (failure !== undefined && nonceRefusal(failure)) {
        nonce = await lane.readNonce();
        failure = await send(credit);
      }
    } catch (error) {
      failure = (error as Error).message;
    }
    if (failure === undefined) {
      nonce++;
      settled.add(credit);
      failuresInRow = 0;
      continue;
    }
    // The chain's next nonce counts a claim that ran in its block and one still in the pool.
    if (isDispatchError(failure)) nonce++;
    nonce = await lane.readNonce().catch(() => nonce);
    const kind = failureKind(failure);
    if (kind !== "notReady" && (await lane.isClaimed(credit).catch(() => false))) {
      settled.add(credit);
      failuresInRow = 0;
      continue;
    }
    failuresInRow++;
    failedAt.set(credit, ++failureCount);
    if (kind === "stuck") settled.add(credit);
    await lane.sleep(Math.max(0, Math.min(pauseAfter(failuresInRow, kind, lane.random), lane.until - now())));
  }
}

/** One player's credits of the game, counted as the app counts them, and the claims it can make now. */
interface CreditsRead {
  player: Player;
  credits: GameCredits;
  claims: Array<Claim & { hash: string }>;
  /** Every credit of the game with a place in its award block's tree, claimed or not. */
  leaves: Claim[];
}

/** Whether an award block's leaf ledger, a bit per leaf, marks `leafIndex` claimed. */
const leafClaimed = (ledger: ArrayLike<number> | undefined, leafIndex: number) => (((ledger?.[leafIndex >> 3] ?? 0) >> (leafIndex & 7)) & 1) === 1;

/** Tops every claiming player up to `ASSET_HUB_FUNDS` on Asset Hub: as root on a fork, else from the funder. */
async function fundOnAssetHub(api: AssetHubApi, target: Target, players: Player[]): Promise<void> {
  const accounts = await withTimeout(api.query.System.Account.getValues(players.map((player) => [player.address]), { at: "best" }), CHAIN_READ_MS, "Asset Hub balance read");
  const short = players.filter((_, position) => accounts[position].data.free < ASSET_HUB_FUNDS);
  if (short.length === 0) return;
  // Without a root key the funder pays, and must cover every player before the first transfer.
  const funder = target.sudo ? undefined : requireFunder(target);
  if (funder) {
    const needed = BigInt(short.length) * ASSET_HUB_FUNDS + ASSET_HUB_FUNDS;
    const available = (await withTimeout(api.query.System.Account.getValue(funder.address, { at: "best" }), CHAIN_READ_MS, "funder balance read")).data.free;
    if (available < needed) {
      throw new Error(
        `${funder.address} has ${Number(available) / 1e10} UNIT on ${target.label}'s Asset Hub; send it at least ${Math.ceil(Number(needed - available) / 1e10)} UNIT more`,
      );
    }
  }
  for (let start = 0; start < short.length; start += 500) {
    const chunk = short.slice(start, start + 500);
    const tx = funder
      ? api.tx.Utility.batch_all({
          calls: chunk.map((player) => api.tx.Balances.transfer_keep_alive({ dest: Enum("Id", player.address), value: ASSET_HUB_FUNDS }).decodedCall),
        })
      : api.tx.Sudo.sudo({
          call: api.tx.Utility.batch_all({
            calls: chunk.map((player) => api.tx.Balances.force_set_balance({ who: Enum("Id", player.address), new_free: ASSET_HUB_FUNDS }).decodedCall),
          }).decodedCall,
        });
    const signer: Keypair = funder ?? target.sudo!;
    const included = await submitToBestBlock(tx, signer);
    console.log(`[claim] funded ${Math.min(start + 500, short.length)}/${short.length} on Asset Hub in #${included.block.number}`);
  }
}

/** Every claimable collection the nfts SDK approves for `target`'s network, ascending by id, as the chest offers them. */
async function readChestCollections(chain: ClaimsChain, target: Target): Promise<number[]> {
  const approved = new Set(getApprovedCollections(APP_NETWORKS[target.network]));
  const chestCollections: number[] = [];
  let fromId: number | undefined;
  for (;;) {
    const result = await withTimeout(getClaimableCollections(chain, fromId === undefined ? {} : { fromId }), CHAIN_READ_MS, "claimable collections read");
    if (!result.ok) throw new Error(`claimable collections: ${result.error.message}`);
    chestCollections.push(...result.value.collections.map((collection) => collection.id).filter((id) => approved.has(id)));
    if (result.value.nextId === null) return chestCollections.sort((left, right) => left - right);
    fromId = result.value.nextId;
  }
}

type CreditsGame = { kind: "live"; sinceBlock: number } | { kind: "ended" };

/**
 * `player`'s credits of game `gameIndex`, read as the app's `readGameCredits` reads them and
 * counted as it counts, except that a credit with no root counts only from the game's reports on:
 * an earlier award block whose every credit was claimed loses its tree, and its credits read as
 * rootless too. A live game names the People block of its first report.
 */
function readGameCredits(reader: ClaimsChain, player: Player, gameIndex: number, game: CreditsGame): Promise<CreditsRead> {
  return retry(CREDITS_READ_ATTEMPTS, 0, async () => {
    const read = getClaims(reader, { claimant: { tag: "Account", address: player.address }, individualityAt: "best", signal: AbortSignal.timeout(CREDITS_READ_MS) });
    const result = await withTimeout(read, CREDITS_READ_MS, `claims of ${player.address}`);
    if (!result.ok) throw new Error(`claims of ${player.address}: ${result.error.message}`);
    const runClaims = result.value.claims.filter((claim) => claim.gameIndex !== null || (game.kind === "live" && claim.awardBlock >= game.sinceBlock));
    const claims = runClaims.filter((claim): claim is Claim & { hash: string } => claim.gameIndex === gameIndex && claim.state === "claimable" && claim.hash !== null);
    return { player, credits: gameCredits(runClaims, gameIndex, true), claims, leaves: runClaims.filter((claim) => claim.gameIndex === gameIndex && claim.leafIndex !== null) };
  });
}

/** Lanes of a People and an Asset Hub connection each, for the players' credit reads. */
function openCreditReaders(target: Target) {
  return Array.from({ length: CREDITS_READ_CONNECTIONS }, () => {
    const readerPeople = connectPeople(target);
    const readerAssetHub = connectAssetHub(target);
    return { readerPeople, readerAssetHub, reader: claimsChain(readerPeople.appClient, readerAssetHub.client) };
  });
}

/** What the chain shows of the NFT credits an ended game awarded the bots, read without signing. */
export interface CreditsOutcome {
  /** Credits the game awarded the bots, as the app counts a game's credits. */
  awarded: number;
  /** Of those, the ones with a root on Asset Hub, which a claim can spend. */
  claimable: number;
  /** Of the claimable ones, the ones claimed, by whoever claimed them, when the wait ended. */
  claimed: number;
  /** From the first read until the last credit was claimed, or the wait ended. */
  claimWaitMs: number;
  /** Bots whose credits weren't read, by error. */
  unread: Record<string, number>;
}

/** How long the run waits for the bots' credits to be claimed: by the Jollity worker after the collectables' Continue, or by the stash. */
const CREDIT_CLAIM_WAIT_MS = 900_000;

/**
 * The credits ended game `gameIndex` awarded `players`, then how many of them are claimed, read
 * again until every one is or the wait ends. Claimed credits are read from Asset Hub's leaf
 * ledger: once every leaf of an award block is claimed Asset Hub deletes its tree, and `getClaims`
 * then shows the block's credits as earned in no game.
 */
export async function observeCredits(target: Target, players: Player[], gameIndex: number): Promise<CreditsOutcome> {
  const { client, api } = connectAssetHub(target);
  const readers = openCreditReaders(target);
  const unread: Record<string, number> = {};
  try {
    const reads = (
      await readInLanes(players, readers, ({ reader }, player) =>
        readGameCredits(reader, player, gameIndex, { kind: "ended" }).catch((error: Error) => {
          bump(unread, error.message.replace(player.address, "<bot>"));
          return undefined;
        }),
      )
    ).filter((read) => read !== undefined);
    const awarded = reads.reduce((sum, read) => sum + read.credits.total, 0);
    const leaves = reads.flatMap((read) => read.leaves);
    const blocks = [...new Set(leaves.map((leaf) => leaf.awardBlock))];
    const readClaimed = async () => {
      const ledgers = await withTimeout(api.query.NftClaims.ClaimedLeaves.getValues(blocks.map((block) => [block]), { at: "best" }), CHAIN_READ_MS, "claimed leaves read");
      const ledgerOf = new Map(blocks.map((block, position) => [block, ledgers[position]]));
      return leaves.filter((leaf) => leafClaimed(ledgerOf.get(leaf.awardBlock), leaf.leafIndex!)).length;
    };
    const started = Date.now();
    let claimed = await readClaimed();
    while (claimed < leaves.length && Date.now() - started < CREDIT_CLAIM_WAIT_MS) {
      await sleep(30_000);
      claimed = await readClaimed().catch((error: Error) => {
        console.warn(`[credits] ${error.message}`);
        return claimed;
      });
    }
    console.log(`[credits] game ${gameIndex}: ${claimed} of ${leaves.length} claimable credits claimed, ${awarded} awarded to ${reads.length} bots read`);
    return { awarded, claimable: leaves.length, claimed, claimWaitMs: Date.now() - started, unread };
  } finally {
    client.destroy();
    for (const { readerPeople, readerAssetHub } of readers) {
      readerPeople.client.destroy();
      readerAssetHub.client.destroy();
    }
  }
}

/**
 * Waits for the credits game `gameIndex` awarded the players to arrive on Asset Hub, counted as
 * the app counts them, then has every player claim its own one at a time, each into the
 * collection the chest shows it in and to a fresh purse key, as the stash does after the game.
 * A game that still takes reports names the People block of its first report; an ended game's
 * credits all have roots.
 */
export async function claimCredits(
  target: Target,
  people: AppPeopleClient,
  players: Player[],
  gameIndex: number,
  game: CreditsGame,
  connections: number,
  pool: SigningPool,
): Promise<ClaimResult> {
  const { client, api } = connectAssetHub(target);
  const chain = claimsChain(people, client);
  const readers = openCreditReaders(target);
  const started = Date.now();
  const readCredits = (reader: ClaimsChain, player: Player) => readGameCredits(reader, player, gameIndex, game);
  const readPlayers = (selected: Player[]) => readInLanes(selected, readers, ({ reader }, player) => readCredits(reader, player));
  const countCredits = (reads: CreditsRead[]) => {
    const sum = (pick: (credits: GameCredits) => number) => reads.reduce((total, read) => total + pick(read.credits), 0);
    // Credits claimed before this run, such as by an earlier `load claim`, don't count.
    return { awarded: sum((credits) => credits.total - credits.claimed), claimable: sum((credits) => credits.claimable), pending: sum((credits) => credits.pending) };
  };
  const waiting = (reads: CreditsRead[]) => {
    const { awarded, claimable, pending } = countCredits(reads);
    console.log(`[claim] ${claimable}/${awarded} credits of ${reads.length} players claimable after ${Math.round((Date.now() - started) / 1000)} s`);
    // An ended game's credits all have roots, so none arrive later.
    return ((awarded === 0 && game.kind === "live") || pending > 0) && Date.now() - started <= CLAIMABLE_WAIT_MS;
  };
  try {
    // A game's credits get their roots together, so a few players show when every player's have.
    const sample = players.slice(0, CREDITS_SAMPLE);
    let reads = await readPlayers(sample);
    while (waiting(reads)) {
      await sleep(12_000);
      reads = await readPlayers(sample);
    }
    reads = await readPlayers(players);
    while (waiting(reads)) {
      await sleep(12_000);
      const again = new Map((await readPlayers(reads.filter((read) => read.credits.pending > 0).map((read) => read.player))).map((read) => [read.player, read]));
      reads = reads.map((read) => again.get(read.player) ?? read);
    }
    const { awarded, claimable } = countCredits(reads);
    const claimableAfterMs = Date.now() - started;
    const collections = await readChestCollections(chain, target);
    if (collections.length === 0 || claimable === 0) return { awarded, claimable, claimableAfterMs, collections, burst: null, claimed: 0, playerMs: null };

    // In the stash's order: by award block, then by credit.
    const claimants = reads
      .filter((read) => read.claims.length > 0)
      .map((read) => ({ ...read, claims: [...read.claims].sort((first, second) => first.awardBlock - second.awardBlock || first.hash.localeCompare(second.hash)) }));

    await fundOnAssetHub(api, target, claimants.map((read) => read.player));
    const nonces = await withTimeout(api.query.System.Account.getValues(claimants.map((read) => [read.player.address]), { at: "best" }), CHAIN_READ_MS, "claimant nonce read");
    const claimTx = (player: Player, claim: Claim & { hash: string }) =>
      api.tx.NftClaims.claim({
        claimant: Enum("Account"),
        block: claim.awardBlock,
        credit: claim.hash as SizedHex<32>,
        leaf_index: claim.leafIndex!,
        proof: claim.proof! as SizedHex<32>[],
        collection: defaultCollectionFor(claim.hash, collections)!,
        // A purse key takes one NFT, so every claim mints to a key of its own.
        mint_to: derivePlayer(`${player.address}/nft/${claim.awardBlock}`, claim.leafIndex!).address,
      });
    const signClaim = (player: Player, claim: Claim & { hash: string }, nonce: number) =>
      pool.signOne({ player, chain: "assetHub", signer: "account", tx: claimTx(player, claim), nonce }, "claim");
    const signFailures: Record<string, number> = {};
    // Signed up front: one process signs for every player, which a phone does for itself only. A
    // claim that wasn't is signed when its turn comes.
    const signingStarted = Date.now();
    const presigned = new Map<Claim, { nonce: number; extrinsic: string }>();
    const upFront = claimants.flatMap(({ player, claims }, index) => claims.map((claim, offset) => ({ player, claim, nonce: nonces[index].nonce + offset })));
    for (const [position, outcome] of (await Promise.allSettled(upFront.map(({ player, claim, nonce }) => signClaim(player, claim, nonce)))).entries()) {
      if (outcome.status === "fulfilled") presigned.set(upFront[position].claim, { nonce: upFront[position].nonce, extrinsic: outcome.value });
      else bump(signFailures, `signing: ${(outcome.reason as Error).message}`);
    }
    console.log(`[claim] ${presigned.size}/${upFront.length} claims signed in ${((Date.now() - signingStarted) / 1000).toFixed(1)} s on ${pool.size} threads`);
    // `system_accountNextIndex` counts the pool's pending transactions, which a storage read doesn't.
    // Spread over the reader clients: the burst reads every block on `client`.
    let readerTurn = 0;
    const nextReader = () => readers[readerTurn++ % readers.length].readerAssetHub;
    const readNonce = (address: SS58String): Promise<number> =>
      retry(3, 2_000, () => withTimeout(nextReader().client._request<number, [string]>("system_accountNextIndex", [address]), 15_000, "nonce read"));
    const isClaimed = async (claim: Claim) =>
      leafClaimed(await withTimeout(nextReader().api.query.NftClaims.ClaimedLeaves.getValue(claim.awardBlock, { at: "best" }), 15_000, "claimed leaves read"), claim.leafIndex!);
    const playerMs = new Histogram();
    const until = Date.now() + CLAIMS_WAIT_MS;
    const lanes = claimants.map(
      ({ player, claims }, index): Lane =>
        async (submit) => {
          const started = Date.now();
          await claimLane<Claim & { hash: string }>({
            credits: claims,
            nonce: nonces[index].nonce,
            presigned: (claim, nonce) => (presigned.get(claim)?.nonce === nonce ? presigned.get(claim)!.extrinsic : undefined),
            // One signing job per claim, when its turn comes: signing every player's later claims
            // at once queues more jobs than the threads finish in the time limit.
            sign: (claim, nonce) =>
              withTimeout(signClaim(player, claim, nonce), 120_000, "claim signing").catch((error: Error) => {
                bump(signFailures, `signing: ${error.message}`);
                throw error;
              }),
            submit,
            readNonce: () => readNonce(player.address),
            isClaimed,
            until,
            sleep,
          });
          playerMs.add(Date.now() - started);
        },
    );
    console.log(`[claim] ${claimants.length} players claim ${claimable} credits, each one at a time`);
    // A claim counts once it executed in its block; which credits were claimed is read from Asset Hub after.
    const burst = await submitLanes(lanes, api, client, [target.assetHubRpc!], connections, () => Number.POSITIVE_INFINITY, { progress: "claim" });
    for (const [failure, count] of Object.entries(signFailures)) bump(burst.failures, failure, count);
    // Not `getClaims`: once every leaf of an award block is claimed Asset Hub deletes its tree, and
    // `getClaims` then shows the block's credits as earned in no game. The leaf ledger stays.
    const claimSubmissions = claimants.flatMap(({ claims }) => claims);
    const blocks = [...new Set(claimSubmissions.map((claim) => claim.awardBlock))];
    const ledgers = await withTimeout(api.query.NftClaims.ClaimedLeaves.getValues(blocks.map((block) => [block]), { at: "best" }), CHAIN_READ_MS, "claimed leaves read");
    const ledgerOf = new Map(blocks.map((block, position) => [block, ledgers[position]]));
    const claimed = claimSubmissions.filter((claim) => leafClaimed(ledgerOf.get(claim.awardBlock), claim.leafIndex!)).length;
    console.log(`[claim] ${burst.ok}/${burst.submitted} claims executed in ${burst.durationMs} ms; ${claimed}/${claimable} credits claimed on chain`);
    return { awarded, claimable, claimableAfterMs, collections, burst: summarizeBurst(burst), claimed, playerMs: playerMs.summary() };
  } finally {
    client.destroy();
    for (const { readerPeople, readerAssetHub } of readers) {
      readerPeople.client.destroy();
      readerAssetHub.client.destroy();
    }
  }
}
