import { getClaims, type Claim } from "@parity/product-sdk-nfts";
import { gameCredits } from "@individuality/game-outcome";
import { claimsChain, type ClaimsChain } from "@individuality/game-outcome/chain";
import type { Player } from "./keys.js";
import { bump } from "./stats.js";
import { connectAssetHub, connectPeople, type Target } from "./target.js";
import { readInLanes, retry, sleep, withTimeout } from "./time.js";

/** How long one Asset Hub read may take before it counts as unanswered. */
const CHAIN_READ_MS = 60_000;
const CREDITS_READ_ATTEMPTS = 3;
const CREDITS_READ_MS = 60_000;
const CREDITS_READ_CONNECTIONS = 10;

/** Whether an award block's leaf ledger, a bit per leaf, marks `leafIndex` claimed. */
const leafClaimed = (ledger: ArrayLike<number> | undefined, leafIndex: number) => (((ledger?.[leafIndex >> 3] ?? 0) >> (leafIndex & 7)) & 1) === 1;

/**
 * `player`'s credits of ended game `gameIndex`, counted as the app's `readGameCredits` counts them,
 * and every one of them with a place in its award block's tree, claimed or not.
 */
function readGameCredits(reader: ClaimsChain, player: Player, gameIndex: number): Promise<{ total: number; leaves: Claim[] }> {
  return retry(CREDITS_READ_ATTEMPTS, 0, async () => {
    const read = getClaims(reader, { claimant: { tag: "Account", address: player.address }, individualityAt: "best", signal: AbortSignal.timeout(CREDITS_READ_MS) });
    const result = await withTimeout(read, CREDITS_READ_MS, `claims of ${player.address}`);
    if (!result.ok) throw new Error(`claims of ${player.address}: ${result.error.message}`);
    const gameClaims = result.value.claims.filter((claim) => claim.gameIndex !== null);
    return { total: gameCredits(gameClaims, gameIndex, true).total, leaves: gameClaims.filter((claim) => claim.gameIndex === gameIndex && claim.leafIndex !== null) };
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
  const readers = Array.from({ length: CREDITS_READ_CONNECTIONS }, () => {
    const readerPeople = connectPeople(target);
    const readerAssetHub = connectAssetHub(target);
    return { readerPeople, readerAssetHub, reader: claimsChain(readerPeople.appClient, readerAssetHub.client) };
  });
  const unread: Record<string, number> = {};
  try {
    const reads = (
      await readInLanes(players, readers, ({ reader }, player) =>
        readGameCredits(reader, player, gameIndex).catch((error: Error) => {
          bump(unread, error.message.replace(player.address, "<bot>"));
          return undefined;
        }),
      )
    ).filter((read) => read !== undefined);
    const awarded = reads.reduce((sum, read) => sum + read.total, 0);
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
