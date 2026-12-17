/**
 * Honour votes as a product casts them: the host's `honour.vote`, proved with a full person's
 * key by the truapi-host signing host, and the scores product-sdk's reputation reads back. A
 * runtime that stops accepting the `HonourAuth` proof, or tallies a vote differently, fails here.
 *
 * Fork only: the voter becomes a full person through a root call sent with //Alice's sudo key, so
 * it runs only when `testAccountUri` is set. A point stays frozen for a day after a vote, so
 * `clear` can't follow a vote within one run and is not covered.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { PolkadotClient } from "polkadot-api";
import { toHex } from "polkadot-api/utils";
import { generateMnemonic } from "@polkadot-labs/hdkd-helpers";
import { honourSubjectId, readHonourTallies } from "@parity/product-sdk/reputation";
import { createPeopleClient, type PeopleApi } from "../lib/client.js";
import { assertChainHealthy } from "../lib/chain-cascade.js";
import { createTestAccount } from "../lib/signer.js";
import { assertSudoKey, sudoBatch } from "../lib/sudo.js";
import { waitForMemberInclusion } from "../lib/ring.js";
import { castHonourVotes, peopleMemberKey, type HonourDirection, type HonourVote } from "../lib/truapi-host.js";
import { getNetworkConfig } from "../config/networks.js";

/** The pallet's score for a subject nobody voted on. */
const DEFAULT_SCORE = -1;

/** Two votes; one that no block includes fails after the five minutes it is valid. */
const VOTES_TIMEOUT_MS = 720_000;

describe.skipIf(!getNetworkConfig().testAccountUri || !getNetworkConfig().features.identity)(
  "Honour votes (fork)",
  () => {
    const mnemonic = generateMnemonic(128);
    let peopleClient: PolkadotClient | undefined;
    let peopleApi: PeopleApi | undefined;

    beforeAll(async () => {
      assertChainHealthy("people");
      ({ client: peopleClient, api: peopleApi } = createPeopleClient(getNetworkConfig().people.ws));
      const sudo = await createTestAccount();
      // Before the first write, so a wrong sudo key sends no root call.
      await assertSudoKey(peopleApi, sudo.address);
      const member = await peopleMemberKey(mnemonic);
      await sudoBatch(
        peopleApi,
        sudo.signer,
        [peopleApi.tx.People.force_recognize_personhood({ people: [toHex(member)] })],
        "recognize the voter as a person",
      );
      await waitForMemberInclusion(peopleApi, "People", member, { peopleClient });
    }, 600_000);

    afterAll(() => {
      peopleClient?.destroy();
    });

    it(
      "tallies an Up vote and a Down vote that the host casts",
      async () => {
        const api = peopleApi!;
        const client = peopleClient!;
        const runId = Date.now();
        const votes: HonourVote[] = [
          { tag: `pope2e-${runId}-up`, direction: "Up" },
          { tag: `pope2e-${runId}-down`, direction: "Down" },
        ];
        const subjectIds = votes.map(({ tag }) => {
          const id = honourSubjectId({ tag: "Tag", value: tag });
          if (!id.ok) throw id.error;
          return id.value;
        });

        // Events of finalized blocks as they come: the host reports a vote's block before it is
        // final, and this client may no longer read at that block once it is.
        const voteCasts: Array<{ subject: string; direction: string }> = [];
        const honourChanges: Array<{ subject: string; old_value: number; new_value: number }> = [];
        const subscriptions = [
          api.event.Honour.VoteCast.watch().subscribe(({ events }) =>
            voteCasts.push(...events.map(({ payload }) => ({ subject: payload.subject, direction: payload.direction.type }))),
          ),
          api.event.Honour.HonourChanged.watch().subscribe(({ events }) =>
            honourChanges.push(...events.map(({ payload }) => payload)),
          ),
        ];
        try {
          const outcomes = await castHonourVotes(mnemonic, votes, VOTES_TIMEOUT_MS).catch((err: Error) => {
            throw new Error(`${err.message}\nHonour events on chain: ${JSON.stringify({ voteCasts, honourChanges })}`);
          });
          for (const [index, { error, status }] of outcomes.entries()) {
            expect(error).toBeUndefined();
            expect(["InBlock", "Done"]).toContain(status?.tag);
            expect(status?.value).toMatchObject({ action: { tag: "Vote", value: votes[index].direction } });
          }
          await vi.waitFor(
            () => {
              for (const [index, { direction }] of votes.entries()) {
                const subjectId = subjectIds[index];
                expect(voteCasts.filter(({ subject }) => subject === subjectId).map((event) => event.direction)).toEqual([
                  PALLET_DIRECTION[direction],
                ]);
                expect(
                  honourChanges
                    .filter(({ subject }) => subject === subjectId)
                    .map(({ old_value, new_value }) => [old_value, new_value]),
                ).toEqual([[DEFAULT_SCORE, expectedScore(direction)]]);
              }
            },
            { timeout: 120_000, interval: 3_000 },
          );
        } finally {
          for (const subscription of subscriptions) subscription.unsubscribe();
        }

        const tallies = await readHonourTallies({ individuality: api, raw: { individuality: client } }, subjectIds);
        if (!tallies.ok) throw tallies.error;
        expect(tallies.value.map(({ score, hasStoredTally }) => ({ score, hasStoredTally }))).toEqual(
          votes.map(({ direction }) => ({ score: expectedScore(direction), hasStoredTally: true })),
        );
      },
      VOTES_TIMEOUT_MS + 180_000,
    );
  },
);

const PALLET_DIRECTION: Record<HonourDirection, string> = { Up: "Honourable", Down: "Dishonourable" };

const expectedScore = (direction: HonourDirection) => DEFAULT_SCORE + (direction === "Up" ? 1 : -1);
