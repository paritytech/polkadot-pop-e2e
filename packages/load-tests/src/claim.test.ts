import { describe, expect, it } from "vitest";
import { claimLane, pauseAfter, type ClaimLane } from "./claim.js";

interface Credit {
  awardBlock: number;
  hash: string;
}

const [first, second, third]: Credit[] = ["0xaa", "0xbb", "0xcc"].map((hash) => ({ awardBlock: 10, hash }));
const STALE = "submit: RPC error 1010: Invalid Transaction (Transaction is outdated)";

/**
 * Asset Hub for one player whose next nonce is `chainNonce`: a claim below it is refused as
 * stale, one that `fails` names fails, and any other lands and takes its nonce.
 */
function fakeChain(chainNonce: number, fails: (extrinsic: string) => string | undefined) {
  const sent: string[] = [];
  const pauses: number[] = [];
  let clock = 0;
  const lane = (credits: Credit[], nonce: number, until: number): ClaimLane<Credit> => ({
    credits,
    nonce,
    // Signed up front at consecutive nonces from the lane's first.
    presigned: (credit, at) => (credits.indexOf(credit) + nonce === at ? `presigned ${credit.hash} at ${at}` : undefined),
    sign: async (credit, at) => `signed ${credit.hash} at ${at}`,
    submit: async (extrinsic) => {
      sent.push(extrinsic);
      const at = Number(extrinsic.split(" at ")[1]);
      if (at < chainNonce) return STALE;
      const failure = fails(extrinsic);
      // A claim that ran in its block spent its nonce, even if it failed there.
      if (failure === undefined || failure.startsWith("Module.")) chainNonce = at + 1;
      return failure;
    },
    readNonce: async () => chainNonce,
    isClaimed: async () => false,
    until,
    sleep: async (ms) => {
      if (pauses.length === 20) throw new Error("the lane pauses without end");
      pauses.push(ms);
      clock += ms;
    },
    now: () => clock,
    random: () => 1,
  });
  return { sent, pauses, lane };
}

// The stash mints one credit at a time and leaves a failed credit for after the others
// (scarcity-stash src/features/holdings/mint.ts), so a dropped claim doesn't stay unclaimed.
describe("claimLane", () => {
  it("resends a claim refused for its nonce at the nonce read anew, and sends a failed credit again after the others", async () => {
    // Another sender took nonce 5, and the second credit's first claim times out.
    const chain = fakeChain(6, (extrinsic) => (extrinsic === "signed 0xbb at 7" ? "timeout" : undefined));
    await claimLane(chain.lane([first, second, third], 5, Number.POSITIVE_INFINITY));
    expect(chain.sent).toEqual(["presigned 0xaa at 5", "signed 0xaa at 6", "signed 0xbb at 7", "presigned 0xcc at 7", "signed 0xbb at 8"]);
    expect(chain.pauses).toEqual([60_000]);
  });

  it("pauses longer after each failure in a row and sends nothing after its deadline", async () => {
    const chain = fakeChain(0, () => "pool: dropped");
    await claimLane(chain.lane([first], 0, 600_000));
    expect(chain.sent).toHaveLength(4);
    expect(chain.pauses).toEqual([60_000, 120_000, 240_000, 180_000]);
  });

  it("doesn't send again a credit the chain refuses for good, nor one the ledger shows claimed", async () => {
    const chain = fakeChain(0, (extrinsic) =>
      extrinsic.includes("0xaa") ? "Module.NftClaims.CollectionNotRegistered" : extrinsic.includes("0xbb") ? "Module.NftClaims.AlreadyClaimed" : undefined,
    );
    const lane = chain.lane([first, second, third], 0, Number.POSITIVE_INFINITY);
    await claimLane({ ...lane, isClaimed: async (credit) => credit === second });
    expect(chain.sent).toEqual(["presigned 0xaa at 0", "presigned 0xbb at 1", "presigned 0xcc at 2"]);
    expect(chain.pauses).toEqual([60_000]);
  });
});

describe("pauseAfter", () => {
  it("pauses as the stash does: 60 s doubling to 15 min, a fee failure 15 min at once, a random half left out", () => {
    expect(pauseAfter(1, "transient", () => 1)).toBe(60_000);
    expect(pauseAfter(1, "transient", () => 0)).toBe(30_000);
    expect(pauseAfter(3, "transient", () => 1)).toBe(240_000);
    expect(pauseAfter(10, "transient", () => 1)).toBe(900_000);
    expect(pauseAfter(1, "fee", () => 0)).toBe(450_000);
  });
});
