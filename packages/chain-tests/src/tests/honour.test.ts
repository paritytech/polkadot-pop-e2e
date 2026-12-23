/**
 * Honour votes and clears as a product sends them: the host's `honour.vote` and `honour.clear`,
 * proved with a full person's key by the truapi-host signing host, and the scores product-sdk's
 * reputation reads back. A runtime that stops accepting the `HonourAuth` proof, or tallies a vote
 * or a clear differently, fails here.
 *
 * Fork only: the voter becomes a full person through a root call sent with //Alice's sudo key, so
 * it runs only when `testAccountUri` is set. A point stays frozen for a day after a vote, so a
 * root write moves the vote back by that freeze before the clear.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { PolkadotClient } from "polkadot-api";
import { fromHex } from "polkadot-api/utils";
import { decAnyMetadata, unifyMetadata } from "@polkadot-api/substrate-bindings";
import { getDynamicBuilder, getLookupFn } from "@polkadot-api/metadata-builders";
import type { HonourDirection } from "@parity/truapi";
import { honourSubjectId, readHonourTallies } from "@parity/product-sdk/reputation";
import { createPeopleClient, type PeopleApi } from "../lib/client.js";
import { assertChainHealthy } from "../lib/chain-cascade.js";
import { ensureFullPerson } from "../lib/full-person.js";
import { createTestAccount } from "../lib/signer.js";
import { sudoBatch } from "../lib/sudo.js";
import { sendHonourRequests, type HonourRequest } from "../lib/truapi-host.js";
import { getNetworkConfig } from "../config/networks.js";

/** The pallet's score for a subject nobody voted on. */
const DEFAULT_SCORE = -1;

/** Two requests; one that no block includes fails after the five minutes it is valid. */
const REQUESTS_TIMEOUT_MS = 720_000;

interface SubjectDirection {
  subject: string;
  direction: string;
}

interface HonourEvents {
  voteCasts: SubjectDirection[];
  voteClears: SubjectDirection[];
  honourChanges: Array<{ subject: string; old_value: number; new_value: number }>;
}

describe.skipIf(!getNetworkConfig().testAccountUri || !getNetworkConfig().features.identity)(
  "Honour votes (fork)",
  () => {
    const runId = Date.now();
    const votes: Array<{ tag: string; direction: HonourDirection }> = [
      { tag: `pope2e-${runId}-up`, direction: "Up" },
      { tag: `pope2e-${runId}-down`, direction: "Down" },
    ];
    const subjectIds = votes.map(({ tag }) => {
      const id = honourSubjectId({ tag: "Tag", value: tag });
      if (!id.ok) throw id.error;
      return id.value;
    });
    let mnemonic: string;
    let peopleClient: PolkadotClient | undefined;
    let peopleApi: PeopleApi | undefined;

    beforeAll(async () => {
      assertChainHealthy("people");
      ({ client: peopleClient, api: peopleApi } = createPeopleClient(getNetworkConfig().people.ws));
      mnemonic = await ensureFullPerson();
    }, 600_000);

    afterAll(() => {
      peopleClient?.destroy();
    });

    /**
     * Sends `requests` through the host, checks the host took each one, and waits until `check`
     * passes on the Honour events of finalized blocks: the host reports a request's block before
     * it is final, and this client may no longer read at that block once it is.
     */
    async function sendAndCheckEvents(requests: HonourRequest[], check: (events: HonourEvents) => void) {
      const api = peopleApi!;
      const events: HonourEvents = { voteCasts: [], voteClears: [], honourChanges: [] };
      const subscriptions = [
        api.event.Honour.VoteCast.watch().subscribe(({ events: castEvents }) =>
          events.voteCasts.push(...castEvents.map(subjectDirection)),
        ),
        api.event.Honour.VoteCleared.watch().subscribe(({ events: clearEvents }) =>
          events.voteClears.push(...clearEvents.map(subjectDirection)),
        ),
        api.event.Honour.HonourChanged.watch().subscribe(({ events: changeEvents }) =>
          events.honourChanges.push(...changeEvents.map(({ payload }) => payload)),
        ),
      ];
      try {
        const outcomes = await sendHonourRequests(mnemonic, requests, REQUESTS_TIMEOUT_MS).catch((err: Error) => {
          throw new Error(`${err.message}\nHonour events on chain: ${JSON.stringify(events)}`);
        });
        for (const [index, { error, status }] of outcomes.entries()) {
          expect(error).toBeUndefined();
          expect(["InBlock", "Done"]).toContain(status?.tag);
          expect(status?.value).toMatchObject({ action: requests[index].action });
        }
        await vi.waitFor(() => check(events), { timeout: 120_000, interval: 3_000 });
      } finally {
        for (const subscription of subscriptions) subscription.unsubscribe();
      }
    }

    async function readScores() {
      const tallies = await readHonourTallies({ individuality: peopleApi!, raw: { individuality: peopleClient! } }, subjectIds);
      if (!tallies.ok) throw tallies.error;
      return tallies.value.map(({ score, hasStoredTally }) => ({ score, hasStoredTally }));
    }

    it(
      "tallies an Up vote and a Down vote that the host casts",
      async () => {
        const requests: HonourRequest[] = votes.map(({ tag, direction }) => ({
          tag,
          action: { tag: "Vote", value: direction },
        }));
        await sendAndCheckEvents(requests, (events) => {
          for (const [index, { direction }] of votes.entries()) {
            const subject = subjectIds[index];
            expect(directionsOn(events.voteCasts, subject)).toEqual([PALLET_DIRECTION[direction]]);
            expect(scoreChanges(events, subject)).toEqual([[DEFAULT_SCORE, expectedScore(direction)]]);
          }
        });

        expect(await readScores()).toEqual(
          votes.map(({ direction }) => ({ score: expectedScore(direction), hasStoredTally: true })),
        );
      },
      REQUESTS_TIMEOUT_MS + 180_000,
    );

    it(
      "clears the Up vote once its point thaws",
      async () => {
        const [{ tag, direction }] = votes;
        const [subject] = subjectIds;
        await thawVote(peopleApi!, peopleClient!, subject);

        await sendAndCheckEvents([{ tag, action: { tag: "Clear" } }], (events) => {
          expect(directionsOn(events.voteClears, subject)).toEqual([PALLET_DIRECTION[direction]]);
          expect(scoreChanges(events, subject)).toEqual([[expectedScore(direction), DEFAULT_SCORE]]);
        });

        expect((await readScores())[0]).toEqual({ score: DEFAULT_SCORE, hasStoredTally: false });
      },
      REQUESTS_TIMEOUT_MS + 180_000,
    );
  },
);

const PALLET_DIRECTION: Record<HonourDirection, string> = { Up: "Honourable", Down: "Dishonourable" };

const expectedScore = (direction: HonourDirection) => DEFAULT_SCORE + (direction === "Up" ? 1 : -1);

const directionsOn = (events: SubjectDirection[], subject: string) =>
  events.filter((event) => event.subject === subject).map((event) => event.direction);

const scoreChanges = (events: HonourEvents, subject: string) =>
  events.honourChanges.filter((change) => change.subject === subject).map(({ old_value, new_value }) => [old_value, new_value]);

const subjectDirection = ({ payload }: { payload: { subject: string; direction: { type: string } } }): SubjectDirection => ({
  subject: payload.subject,
  direction: payload.direction.type,
});

/**
 * Moves the last use of the point that contains the vote on `subject` back by the pallet's point
 * freeze, through a root `System.set_storage`, so the host and the runtime both see it thawed.
 */
async function thawVote(api: PeopleApi, client: PolkadotClient, subject: string): Promise<void> {
  const points = await api.query.Honour.Points.getEntries();
  const point = points.find(({ value }) => value.type === "Active" && value.value.subject === subject);
  if (point?.value.type !== "Active") throw new Error(`Honour.Points doesn't contain an active point with a vote on ${subject}`);
  const freeze = await api.constants.Honour.PointFreezeDuration();
  const { hash } = await client.getFinalizedBlock();
  const metadata = unifyMetadata(decAnyMetadata(await client.getMetadata(hash)));
  const codec = getDynamicBuilder(getLookupFn(metadata)).buildStorage("Honour", "Points").value;
  const newPoint = { ...point.value, value: { ...point.value.value, last_used_at: point.value.value.last_used_at - freeze } };
  const key = fromHex(await api.query.Honour.Points.getKey(...point.keyArgs));
  const sudo = await createTestAccount();
  await sudoBatch(api, sudo.signer, [api.tx.System.set_storage({ items: [[key, codec.enc(newPoint)]] })], "thaw the vote's point");
}
