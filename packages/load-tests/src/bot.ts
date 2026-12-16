import {
  calibrateStoreClock,
  calibrationLabels,
  createStoreClock,
  isRtcPayload,
  JOLLITY_WIRE,
  sha256,
  statementTransport,
  toHex,
  type CreateTransport,
  type SignalTransport,
  type StatementStoreLike,
} from "@jollity/statement-core";
import { AccountId } from "@polkadot-api/substrate-bindings";
import { communicationIdentifier, communicationSecret } from "./keys.js";
import { createCountingStore, type CountingStore, type MeasurableStore } from "./measured-store.js";
import type { StatementMeter } from "./phone/statements.js";
import type { SignallingProfile } from "./profile.js";
import { StandInLinks, type LinkWire, type PeerLinks } from "./sdp.js";
import { DeliveryCounter, SignallingStats, bump } from "./stats.js";
import { VideoMesh, type BotVideo } from "./video/mesh.js";

/** The room's key out of a game: one room for the whole run. */
const ROOM = "game";

const accountId = AccountId();

interface BotSetup {
  /** The player's account, which is its id on the wire, and the co-players its room links to. */
  self: string;
  roster: string[];
  namespace: string;
  profile: SignallingProfile;
  stats: SignallingStats;
  /** The measurement window: statements stamped in it count toward delivery. */
  window: { start: number; end: number };
  /** Real peer connections with video in place of descriptions of Chrome's size. */
  video?: BotVideo;
  /** The player's registered communication secret; a bot's derives from its account. */
  secret?: Uint8Array;
  /** A game on the app's own topics, which real players use too. */
  game?: AppGame;
  /** A co-player's communication identifier as registered on chain; without it, a bot's, derived from its account. */
  identifier?: (peer: string) => Promise<Uint8Array | null>;
  /** Share of co-player pairs whose stand-in links never connect. */
  linkFailureShare: number;
}

/**
 * A bot's statements go through the app's statement transport, either configured here as the
 * app's game source configures it, over `store`, or the one the app's own game source built
 * (`appTransport`), whose statements `meter()` counts at the host.
 */
export type BotOptions = BotSetup & ({ store: MeasurableStore } | { appTransport: CreateTransport });

export interface AppGame {
  /** The app's room key, `g<game index>`. */
  room: string;
  /** The run's bots: deliveries count between them alone. */
  bots: ReadonlySet<string>;
}

/**
 * One player's signalling over a game as the Jollity app runs it: the app's statement transport,
 * configured as the app's game source configures it, driven as the app's mesh drives it for a
 * room of every co-player of every round. Without `video`, descriptions and candidates of
 * Chrome's size stand in for a WebRTC connection's; with it, a `VideoMesh` negotiates real ones.
 */
export class SignallingBot {
  private readonly clock = createStoreClock({ base: () => ({ ms: Date.now(), kind: "device" }) });
  private readonly countingStore: CountingStore | undefined;
  private readonly counter: DeliveryCounter;
  private readonly recipientsByTopic: Promise<Map<string, number>>;
  private readonly listenedTopics: Promise<Set<string>>;
  private readonly botSigners: Set<string> | undefined;
  private transport: SignalTransport | undefined;
  private links: PeerLinks | undefined;
  private get room(): string {
    return this.options.game?.room ?? ROOM;
  }

  /** A co-player that is one of the run's bots: every co-player off the app's topics. */
  private isBot(peer: string): boolean {
    return !this.options.game || this.options.game.bots.has(peer);
  }

  constructor(private readonly options: BotOptions) {
    const { roster, game, namespace, self, stats } = options;
    const botPeers = roster.filter((peer) => this.isBot(peer)).length;
    this.counter = new DeliveryCounter(stats, options.window, self);
    this.botSigners = game && new Set([...game.bots].map((bot) => toHex(accountId.enc(bot)).toLowerCase()));
    const botSigners = this.botSigners;
    const measured = botSigners && ((signer: string | undefined) => signer === undefined || botSigners.has(signer.toLowerCase()));
    // The app's wire (JOLLITY_WIRE) posts a hello under the player's own topic, which every co-player
    // listens on, and a co-player's frames under that co-player's inbox alone; a real player's
    // deliveries aren't measured.
    const hashTopic = async (suffix: string) => toHex(await sha256(`${namespace}|${JOLLITY_WIRE.labelPrefix}:${this.room}:${suffix}`));
    this.recipientsByTopic = Promise.all([
      hashTopic(`from:${self}`).then((topic) => [topic, botPeers] as const),
      ...roster.map((peer) => hashTopic(`inbox:${peer}`).then((topic) => [topic, this.isBot(peer) ? 1 : 0] as const)),
    ]).then((entries) => new Map(entries));
    this.listenedTopics = Promise.all([hashTopic(`inbox:${self}`), ...roster.map((peer) => hashTopic(`from:${peer}`))]).then((topics) => new Set(topics));
    const countRecipients = async (topics: string[]) => {
      const recipients = await this.recipientsOf(topics);
      if (recipients === undefined) stats.uncountedStatements++;
      return recipients ?? 0;
    };
    this.countingStore = "store" in options ? createCountingStore(options.store, stats, this.counter, countRecipients, measured) : undefined;
  }

  /** The co-players a statement under `topics` is due to, or undefined for one under none of the room's topics. */
  private async recipientsOf(topics: string[]): Promise<number | undefined> {
    const byTopic = await this.recipientsByTopic;
    const known = topics.find((topic) => byTopic.has(topic));
    return known === undefined ? undefined : byTopic.get(known);
  }

  /** The counts of the room's statements, for a meter on the host that carries the app's transport. */
  meter(): StatementMeter {
    const { stats, self } = this.options;
    const own = toHex(accountId.enc(self)).toLowerCase();
    return {
      stats,
      counter: this.counter,
      recipientsOf: (topics) => this.recipientsOf(topics),
      listensOn: async (topics) => {
        const listened = await this.listenedTopics;
        return topics.some((topic) => listened.has(topic));
      },
      measured: (signer) => signer !== undefined && signer !== own && (this.botSigners?.has(signer) ?? true),
    };
  }

  /** The waiting room's store clock calibration: one statement on the player's own channel. */
  async calibrate(): Promise<void> {
    if (!("store" in this.options)) throw new Error("the app's own transport calibrates through the app");
    const { store, namespace, self, stats } = this.options;
    // Not counted: the calibration statement is on a channel no co-player listens on.
    const calibrationStore: StatementStoreLike = { ...store, subscribe: (filter, onPage) => store.subscribe(filter, onPage, { opened() {}, ended() {}, failed() {} }) };
    const { outcome } = await calibrateStoreClock({ store: calibrationStore, clock: this.clock, labels: calibrationLabels(namespace, self, "jollity:rtc-v2") });
    bump(stats.calibrations, outcome);
  }

  /** Opens the room: from now on the transport signals, and its heartbeat re-sends. */
  open(): void {
    const { self, roster, namespace, profile, stats, video } = this.options;
    const signalling =
      "appTransport" in this.options
        ? this.options.appTransport
        : statementTransport({
            resolveStore: async () => this.countingStore!,
            storeClock: this.clock,
            namespace,
            signerOf: (peer) => {
              try {
                return toHex(accountId.enc(peer));
              } catch {
                return null;
              }
            },
            ...JOLLITY_WIRE,
            keys: {
              secret: async () => this.options.secret ?? communicationSecret(accountId.enc(self)),
              peerIdentifier: async (peer) => (this.options.identifier ? this.options.identifier(peer) : communicationIdentifier(accountId.enc(peer))),
            },
            onSubmit: (event) => bump(stats.submitEvents, event.kind),
            log: (message) => {
              if (!/store live|subscribed/.test(message)) console.warn(`[${self}] ${message}`);
            },
          });
    const botPeers = roster.filter((peer) => this.isBot(peer)).length;
    stats.links += botPeers;
    stats.playerLinks += roster.length - botPeers;
    const wire: LinkWire = {
      signal: (peer, payload) => this.transport?.send(peer, payload),
      onLinked: (peer, linked) => this.transport?.setLinked?.(peer, linked),
    };
    const links = video
      ? new VideoMesh({ ...video, ...wire, self, window: this.options.window, recoveryCounts: stats.recoveries, isBot: (peer) => this.isBot(peer) })
      : new StandInLinks({ self, profile, wire, failureShare: this.options.linkFailureShare, recoveries: stats.recoveries });
    this.links = links;
    this.transport = signalling({
      base: "",
      room: this.room,
      id: self,
      name: self,
      peers: roster,
      handlers: {
        onPeerJoined: (peer, _name, seen) => {
          if (seen) links.heard(peer);
        },
        onPeerLeft: () => {},
        onSignal: (from, data) => {
          links.heard(from);
          if (isRtcPayload(data)) links.onSignal(from, data);
        },
      },
    });
    links.open(roster);
  }

  /** The room's co-players from now on: the wire hears a co-player named after it opened. */
  setPeers(peers: string[]): void {
    this.transport?.setPeers?.(peers);
  }

  /** Whether this bot decodes `peer`'s video now: a keyframe of it arrived on its link. */
  decodes(peer: string): boolean {
    return this.links instanceof VideoMesh && this.links.decodes(peer);
  }

  /** Closes the room: the peer connections close, and the transport sends bye and stops sending. */
  async close(): Promise<void> {
    if (this.links) {
      const linksUp = await this.links.close();
      this.options.stats.linksUp += linksUp;
      if (this.links instanceof VideoMesh) this.options.stats.playerLinksUp += this.links.playerLinksUp;
    }
    this.transport?.close();
  }

  /** Stops counting deliveries, which arrive until then. */
  leave(): void {
    this.countingStore?.close();
    this.counter.finish();
  }
}
