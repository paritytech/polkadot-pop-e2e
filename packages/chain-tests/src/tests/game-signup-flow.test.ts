/**
 * Game sign-up on a fork: a fresh, funded account signs up for a game this suite schedules,
 * through product-sdk's `registerForGame`, and `readGameSeat` reads back that it is in.
 *
 * That holds up to v0.3.6. Runtimes after it carry individuality-community#284: no play
 * deposit, and `sign_up_with_account` takes an active player only, so the same account has no
 * route in. There `registerForGame` ends `ineligible` and signs nothing. Each test skips on
 * the runtimes of the other; drop the first once previewnet and paseo-next-v2 run v0.3.7.
 *
 * Fork only: the setup sends root calls with //Alice's sudo key, so it runs only when
 * `testAccountUri` is set.
 */
import { createECDH } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { PolkadotClient } from "polkadot-api";
import type { CommonSignerTxCreator } from "@polkadot-api/signers-common";
import { fromPapi, readGameSeat, registerForGame } from "@parity/product-sdk-individuality";
import { hostSubmitSignUp } from "@parity/product-sdk-individuality/host";
import { localAirdropVrfSigner } from "@parity/product-sdk-individuality/testing";
import { createPeopleClient, type PeopleApi } from "../lib/client.js";
import { assertChainHealthy } from "../lib/chain-cascade.js";
import { createTestAccount } from "../lib/signer.js";
import { createFreshSr25519Account, fundAccount, READ_AT, type FreshAccount } from "../lib/fork-account.js";
import {
  assertSudoKey,
  prepareGameWithDraw,
  readPhases,
  restorePhases,
  type GameInfo,
  type GamePhases,
} from "../lib/game-fork.js";
import { getNetworkConfig } from "../config/networks.js";

/**
 * v0.3.6's spec_version, the last People runtime with the play deposit. Every build after it
 * is stamped higher: PR builds and nightlies at 3006xxx, v0.3.7 at 3007000.
 */
const V0_3_6_SPEC_VERSION = 3_006_000;
/** Three of v0.3.6's play deposits, so a refusal after it cannot be a matter of balance. */
const FUNDING_WITHOUT_DEPOSIT = 60_000_000_000n;

describe.skipIf(!getNetworkConfig().testAccountUri || !getNetworkConfig().features.game)(
  "Game sign-up flow (fork)",
  () => {
    const tld = getNetworkConfig().tld;
    let peopleClient: PolkadotClient | undefined;
    let peopleApi: PeopleApi | undefined;
    let sudoSigner: CommonSignerTxCreator | undefined;
    let originalPhases: GamePhases | undefined;
    let game: GameInfo | undefined;
    let player: FreshAccount | undefined;
    let specVersion: number | undefined;

    beforeAll(async () => {
      assertChainHealthy("people");
      ({ client: peopleClient, api: peopleApi } = createPeopleClient(getNetworkConfig().people.ws));
      const sudo = await createTestAccount();
      sudoSigner = sudo.signer;

      // Before the first write, so a wrong sudo key sends no root call.
      await assertSudoKey(peopleApi, sudo.address);
      // Read before any write, so afterAll can restore the phases if the setup fails part way.
      originalPhases = await readPhases(peopleApi);
      game = await prepareGameWithDraw(peopleApi, sudoSigner);

      specVersion = (await peopleApi.constants.System.Version()).spec_version;
      console.log(`[game-signup-flow] people spec_version ${specVersion}`);

      player = createFreshSr25519Account();
      // Three play deposits: one for the sign-up, the rest for its fee. After v0.3.6 the
      // runtime has no `Game.PlayDepositAmount` to read.
      const funding =
        specVersion > V0_3_6_SPEC_VERSION
          ? FUNDING_WITHOUT_DEPOSIT
          : 3n * (await peopleApi.query.Game.PlayDepositAmount.getValue(READ_AT));
      await fundAccount(peopleApi, sudoSigner, player.address, funding);
      console.log(`[game-signup-flow] ${player.address} funded ${funding} for game ${game.index}`);
    }, 900_000);

    afterAll(async () => {
      try {
        if (peopleApi && sudoSigner && originalPhases) {
          await restorePhases(peopleApi, sudoSigner, originalPhases);
        }
      } finally {
        peopleClient?.destroy();
      }
    }, 600_000);

    it(
      "signs a fresh account up for the running game, with its draw entered",
      async (ctx) => {
        if (!peopleApi || !peopleClient || !player || !game || specVersion === undefined) {
          throw new Error("setup did not finish");
        }
        if (specVersion > V0_3_6_SPEC_VERSION) {
          return ctx.skip(`spec_version ${specVersion} is after v0.3.6: no deposit route`);
        }
        const chain = fromPapi(peopleClient, peopleApi);

        // The uncompressed P-256 key that co-players reach this player with.
        const ecdh = createECDH("prime256v1");
        ecdh.generateKeys();
        const identifierKey = new Uint8Array(ecdh.getPublicKey(undefined, "uncompressed"));

        const outcome = await registerForGame(
          chain,
          {
            account: { address: player.address, publicKey: player.publicKey },
            signer: player.signer,
            submit: hostSubmitSignUp,
            signVrf: localAirdropVrfSigner(player.secret).signVrf,
          },
          { tld, identifierKey, drawWait: { maxMs: 90_000 } },
        );
        if (!outcome.ok) throw outcome.error;

        const value = outcome.value;
        console.log(`[game-signup-flow] outcome ${value.kind}: ${JSON.stringify(value.report)}`);
        if (value.kind !== "registered") {
          throw new Error(`sign-up ended as ${value.kind}, not registered`);
        }
        expect(value.route).toBe("deposit");
        expect(value.draws.scheduled, `draws scheduled for game ${game.index}`).toBe(
          game.airdropsScheduled,
        );
        expect(
          value.draws.entered,
          `draws entered ${value.draws.entered} of ${value.draws.scheduled}: ` +
            `kind=${value.draws.kind ?? "none"}, skipped=${value.draws.skipped ?? "none"}`,
        ).toBe(value.draws.scheduled);

        const seat = await readGameSeat(chain, { account: player.address, litePerson: false, tld });
        if (!seat.ok) throw seat.error;
        expect(seat.value.registered).toBe(true);
      },
      300_000,
    );

    it(
      "ends a fresh, funded account ineligible after individuality release v0.3.6, signing nothing",
      async (ctx) => {
        if (!peopleApi || !peopleClient || !player || !game || specVersion === undefined) {
          throw new Error("setup did not finish");
        }
        if (specVersion <= V0_3_6_SPEC_VERSION) {
          return ctx.skip(`spec_version ${specVersion} is v0.3.6 or older: the deposit route seats it`);
        }
        const chain = fromPapi(peopleClient, peopleApi);

        // The uncompressed P-256 key that co-players reach this player with.
        const ecdh = createECDH("prime256v1");
        ecdh.generateKeys();
        const identifierKey = new Uint8Array(ecdh.getPublicKey(undefined, "uncompressed"));

        let submitted = 0;
        const outcome = await registerForGame(
          chain,
          {
            account: { address: player.address, publicKey: player.publicKey },
            signer: player.signer,
            submit: (...args: Parameters<typeof hostSubmitSignUp>) => {
              submitted += 1;
              return hostSubmitSignUp(...args);
            },
            signVrf: localAirdropVrfSigner(player.secret).signVrf,
          },
          { tld, identifierKey },
        );
        if (!outcome.ok) throw outcome.error;

        const value = outcome.value;
        console.log(`[game-signup-flow] outcome ${value.kind}: ${JSON.stringify(value.report)}`);
        expect(value.kind).toBe("ineligible");
        expect(submitted).toBe(0);

        const seat = await readGameSeat(chain, { account: player.address, litePerson: false, tld });
        if (!seat.ok) throw seat.error;
        expect(seat.value).toMatchObject({ path: "ineligible", required: null, registered: false });
      },
      300_000,
    );
  },
);
