import { isRtcPayload, JOLLITY_WIRE, sha256, toHex, type CreateTransport, type SignalTransport } from "@jollity/statement-core";
import { AccountId } from "@polkadot-api/substrate-bindings";
import type { StatementMeter } from "./phone/statements.js";
import type { SignallingProfile } from "./profile.js";
import { StandInLinks, type LinkWire, type PeerLinks } from "./sdp.js";
import { DeliveryCounter, SignallingStats } from "./stats.js";
import { VideoMesh, type BotVideo } from "./video/mesh.js";

const accountId = AccountId();

export interface BotOptions {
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
  /** The game on the app's own topics, which real players use too. */
  game: AppGame;
  /** Share of co-player pairs whose stand-in links never connect. */
  linkFailureShare: number;
  /** The statement transport the app's own game source built, whose statements `meter()` counts at the host. */
  appTransport: CreateTransport;
}

export interface AppGame {
  /** The app's room key, `g<game index>`. */
  room: string;
  /** The run's bots: deliveries count between them alone. */
  bots: ReadonlySet<string>;
}

/**
 * One player's signalling over a game as the Jollity app runs it: the app's statement transport,
 * driven as the app's mesh drives it for a room of every co-player of every round. Without
 * `video`, descriptions and candidates of Chrome's size stand in for a WebRTC connection's; with
 * it, a `VideoMesh` negotiates real ones.
 */
export class SignallingBot {
  private readonly counter: DeliveryCounter;
  private readonly recipientsByTopic: Promise<Map<string, number>>;
  private readonly listenedTopics: Promise<Set<string>>;
  private readonly botSigners: Set<string>;
  private transport: SignalTransport | undefined;
  private links: PeerLinks | undefined;

  private isBot(peer: string): boolean {
    return this.options.game.bots.has(peer);
  }

  constructor(private readonly options: BotOptions) {
    const { roster, game, namespace, self, stats } = options;
    const botPeers = roster.filter((peer) => this.isBot(peer)).length;
    this.counter = new DeliveryCounter(stats, options.window, self);
    this.botSigners = new Set([...game.bots].map((bot) => toHex(accountId.enc(bot)).toLowerCase()));
    // The app's wire (JOLLITY_WIRE) posts a hello under the player's own topic, which every co-player
    // listens on, and a co-player's frames under that co-player's inbox alone; a real player's
    // deliveries aren't measured.
    const hashTopic = async (suffix: string) => toHex(await sha256(`${namespace}|${JOLLITY_WIRE.labelPrefix}:${game.room}:${suffix}`));
    this.recipientsByTopic = Promise.all([
      hashTopic(`from:${self}`).then((topic) => [topic, botPeers] as const),
      ...roster.map((peer) => hashTopic(`inbox:${peer}`).then((topic) => [topic, this.isBot(peer) ? 1 : 0] as const)),
    ]).then((entries) => new Map(entries));
    this.listenedTopics = Promise.all([hashTopic(`inbox:${self}`), ...roster.map((peer) => hashTopic(`from:${peer}`))]).then((topics) => new Set(topics));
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
      measured: (signer) => signer !== undefined && signer !== own && this.botSigners.has(signer),
    };
  }

  /** Opens the room: from now on the transport signals, and its heartbeat re-sends. */
  open(): void {
    const { self, roster, profile, stats, video, game, appTransport } = this.options;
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
    this.transport = appTransport({
      base: "",
      room: game.room,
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
    this.counter.finish();
  }
}
