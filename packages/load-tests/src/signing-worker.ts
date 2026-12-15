// A `SigningPool` thread: signs the jobs the pool posts, over its own connections to the chains.
import { parentPort, workerData } from "node:worker_threads";
import type { PolkadotClient } from "polkadot-api";
import type { CommonSignerTxCreator } from "@polkadot-api/signers-common";
import { ringCollectionId, withScoreParticipant } from "@parity/product-sdk-individuality";
import { blake2b256 } from "@polkadot-labs/hdkd-helpers";
import { localAirdropVrfSigner } from "@parity/product-sdk-individuality/testing";
import { accountSigner, hostSigner, signEntry } from "./burst.js";
import { bindSeat, signSignUp } from "./join.js";
import { playerFromSecret, type Player } from "./keys.js";
import { RingSnapshots } from "./lite.js";
import type { OutcomeOf, SignerKind, SigningJob, SigningReply } from "./signing-pool.js";
import { connectAssetHub, connectPeople, type AssetHubApi, type Endpoints, type PeopleConnection } from "./target.js";
import { withTimeout } from "./time.js";
import { createProofQueue, proveTurnNow } from "./video/turn.js";

const endpoints = workerData as Endpoints;
const proveInTurn = createProofQueue();

/** This thread's connections, opened as jobs first need each chain, and the jobs that started on them. */
interface Connections {
  people?: PeopleConnection;
  assetHub?: { client: PolkadotClient; api: AssetHubApi };
  snapshots?: RingSnapshots;
  jobs: number;
}

/** The connections new jobs use; a timed-out job swaps in fresh ones. */
let current: Connections = { jobs: 0 };

/**
 * How long a job may run before it fails: a node that stops answering a connection, or closes its
 * subscriptions, leaves a read waiting forever. A sign-up waits for its draws and a bind for its
 * block; a proof waits for the proofs before it on this thread.
 */
const JOB_TIMEOUT_MS: Record<SigningJob["kind"], number> = { signUp: 180_000, bind: 180_000, turnProof: 120_000, sign: 60_000 };

const peopleOf = (connections: Connections) => (connections.people ??= connectPeople(endpoints));

function creatorOf(player: Player, kind: SignerKind): CommonSignerTxCreator {
  if (kind === "account") return accountSigner(player);
  return kind === "host" ? hostSigner(player) : withScoreParticipant(hostSigner(player));
}

/** The lite key of `liteEntropy` over the People connection of `connections`. */
function liteProver(connections: Connections, liteEntropy: Uint8Array) {
  const connection = peopleOf(connections);
  connections.snapshots ??= new RingSnapshots(connection.api, connection.client);
  return connections.snapshots.prover(liteEntropy);
}

async function runJob(job: SigningJob, connections: Connections): Promise<OutcomeOf<SigningJob>> {
  if (job.kind === "turnProof") {
    const prover = liteProver(connections, job.liteEntropy);
    return proveInTurn(() => proveTurnNow(prover, { productId: job.productId, genesis: job.genesis, collectionId: ringCollectionId, hash: blake2b256 }));
  }
  const { index, secretKey, liteEntropy } = job.player;
  const player: Player = { ...playerFromSecret(index, secretKey), liteEntropy };
  if (job.kind === "signUp" || job.kind === "bind") {
    const connection = peopleOf(connections);
    const personhood = player.liteEntropy ? liteProver(connections, player.liteEntropy) : undefined;
    if (job.kind === "bind") return bindSeat(connection.engine, player, personhood);
    return signSignUp(connection.engine, player, { personhood, signVrf: job.drawTicket ? localAirdropVrfSigner(secretKey).signVrf : undefined });
  }
  const tx =
    job.chain === "people"
      ? await peopleOf(connections).api.txFromCallData(job.callData)
      : await (connections.assetHub ??= connectAssetHub(endpoints)).api.txFromCallData(job.callData);
  return { extrinsic: await signEntry({ creator: creatorOf(player, job.signer), tx, nonce: job.nonce }) };
}

const reply = (message: SigningReply) => parentPort!.postMessage(message);

parentPort!.on("message", async ({ id, job }: { id: number; job: SigningJob }) => {
  const connections = current;
  connections.jobs++;
  let timedOut = false;
  // Other jobs may still read over the connections the timed-out one hangs on, so they close
  // only once the last of those jobs settles.
  const retire = () => {
    timedOut = true;
    if (current === connections) current = { jobs: 0 };
  };
  try {
    reply({ id, ...(await withTimeout(runJob(job, connections), JOB_TIMEOUT_MS[job.kind], `${job.kind} job`, retire)) });
  } catch (error) {
    const message = (error as Error).message;
    // A timeout is the job's own failure, which its caller counts.
    if (!timedOut) reply({ id, error: message });
    else reply({ id, ...(job.kind === "turnProof" ? { code: "timeout" } : { refusal: message }) });
  } finally {
    connections.jobs--;
    if (connections !== current && connections.jobs === 0) {
      connections.people?.client.destroy();
      connections.assetHub?.client.destroy();
    }
  }
});
