import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import type { RtcPayload } from "@jollity/statement-core";
import type { SignallingProfile } from "./profile.js";
import { LinkRecovery, type LinkSnapshot } from "./recovery.js";

/** How a bot's links connect to the statement transport. */
export interface LinkWire {
  /** Sends a description or candidate to `peer` over the transport. */
  signal(peer: string, payload: RtcPayload): void;
  /** The link to `peer` came up, or went down. */
  onLinked(peer: string, linked: boolean): void;
}

/** A bot's links to its co-players: `VideoMesh`, or `StandInLinks` without video. */
export interface PeerLinks {
  open(peers: string[]): void;
  /** A hello or a signal from `peer` arrived: the co-player is in the room. */
  heard(peer: string): void;
  onSignal(from: string, payload: RtcPayload): void;
  /** Closes every link; resolves to how many were up until they closed. */
  close(): Promise<number>;
}

/** The app's mesh gathers candidates up to this long before a description goes out. */
const GATHER_MS = 750;

/** ICE checks and the DTLS handshake once both descriptions and the candidates are in: the
 *  app's logs put a healed ICE restart at 0.7 s at the median. */
const CONNECT_MS = 700;

/**
 * Whether a link between `self` and `peer` connects: false for a `failureShare` of the pairs,
 * the same pairs on both sides and on every attempt, as a pair of networks that can't reach
 * each other.
 */
export function pairConnects(self: string, peer: string, failureShare: number): boolean {
  const [first, second] = [self, peer].sort();
  return createHash("sha256").update(`${first}/${second}`).digest().readUInt32BE(0) / 2 ** 32 >= failureShare;
}

const ufragOf = (text: string | undefined) => /(?:a=ice-ufrag:|ufrag )(\S+)/.exec(text ?? "")?.[1];

/** One stand-in connection to a co-player; a rebuild replaces it with a fresh one. */
interface StandInConnection {
  credentials: IceCredentials;
  /** This side offers on it. */
  offers: boolean;
  described: boolean;
  remoteSdp?: string;
  candidateUfrags: Set<string>;
  /** Both descriptions and the candidates are in, so ICE checks run. */
  checking: boolean;
  connected: boolean;
  timers: NodeJS.Timeout[];
}

export interface StandInOptions {
  self: string;
  profile: SignallingProfile;
  wire: LinkWire;
  /** Share of co-player pairs whose links never connect. */
  failureShare: number;
  /** Where the link recovery counts its actions. */
  recoveries: Record<string, number>;
}

/**
 * Links negotiated as the app's mesh negotiates them, with descriptions and candidates of Chrome's
 * size in place of a WebRTC connection's. A link is up `CONNECT_MS` after its description went
 * out and the co-player's description and candidates came in, unless `pairConnects` says the
 * pair never connects. A link not up is re-offered as the app's supervisor re-offers it
 * (`LinkRecovery`); a stand-in link that is up stays up.
 */
export class StandInLinks implements PeerLinks {
  private readonly links = new Map<string, StandInConnection>();
  private readonly recovery: LinkRecovery;
  private closed = false;

  constructor(private readonly options: StandInOptions) {
    this.recovery = new LinkRecovery(
      {
        snapshot: (peer) => this.snapshot(peer),
        replace: (peer, offer) => this.replace(peer, offer),
        // Never chosen: a stand-in link doesn't disconnect.
        restartIce: () => {},
      },
      options.recoveries,
    );
  }

  open(peers: string[]): void {
    const { self } = this.options;
    // The lower id offers and the other answers, as the app's mesh decides.
    for (const peer of peers) this.replace(peer, self < peer);
    this.recovery.open(peers.map((peer) => ({ peer, initiator: self < peer })));
  }

  heard(peer: string): void {
    this.recovery.heard(peer);
  }

  onSignal(from: string, { rtc }: RtcPayload): void {
    let link = this.links.get(from);
    if (!link || this.closed) return;
    const { desc, cand, gen } = rtc;
    // The transport delivers a description again with every re-send until the link is up.
    if (desc?.type === "offer" && desc.sdp && desc.sdp !== link.remoteSdp) {
      if (link.remoteSdp !== undefined) {
        // The co-player rebuilt its connection: a fresh one takes its offer.
        link = this.replace(from, false);
        this.recovery.replacedByPeer(from);
      } else if (link.offers) {
        // Offers crossed: the lower id ignores the other's, the other takes it in place of its own.
        if (this.options.self < from) return;
        link = this.replace(from, false);
      }
      link.remoteSdp = desc.sdp;
      this.recovery.descriptionApplied(from);
      this.describe(from, link, "answer", gen);
    } else if (desc?.type === "answer" && desc.sdp && link.offers && link.described && link.remoteSdp === undefined) {
      link.remoteSdp = desc.sdp;
      this.recovery.descriptionApplied(from);
    }
    const ufrag = ufragOf(cand?.candidate);
    if (ufrag) link.candidateUfrags.add(ufrag);
    this.check(from, link);
  }

  async close(): Promise<number> {
    this.closed = true;
    this.recovery.close();
    for (const link of this.links.values()) link.timers.forEach((timer) => clearTimeout(timer));
    return [...this.links.values()].filter((link) => link.connected).length;
  }

  private snapshot(peer: string): LinkSnapshot | undefined {
    const link = this.links.get(peer);
    if (!link) return undefined;
    return {
      state: link.connected ? "connected" : "connecting",
      haveLocalOffer: link.offers && link.remoteSdp === undefined,
      localDescription: link.offers || link.described,
      remoteDescription: link.remoteSdp !== undefined,
      hasChannel: link.offers,
      laneOpen: link.connected,
    };
  }

  /** A fresh connection to `peer` in place of the current one; with `offer`, this side offers on it. */
  private replace(peer: string, offer: boolean): StandInConnection {
    const previous = this.links.get(peer);
    previous?.timers.forEach((timer) => clearTimeout(timer));
    if (previous?.connected) this.options.wire.onLinked(peer, false);
    const link: StandInConnection = { credentials: iceCredentials(), offers: offer, described: false, candidateUfrags: new Set(), checking: false, connected: false, timers: [] };
    this.links.set(peer, link);
    if (offer) this.describe(peer, link, "offer");
    return link;
  }

  /** The app's mesh sends a description once gathering is done, then trickles candidates. */
  private describe(peer: string, link: StandInConnection, type: "offer" | "answer", gen?: string): void {
    const { wire, profile } = this.options;
    link.timers.push(
      setTimeout(() => {
        wire.signal(peer, { rtc: { desc: sessionDescription(type, link.credentials, profile.descriptionBytes), gen } });
        for (const cand of iceCandidates(link.credentials, profile.candidates)) wire.signal(peer, { rtc: { cand } });
        link.described = true;
        if (type === "offer") this.recovery.offerSent(peer);
        this.check(peer, link);
      }, GATHER_MS),
    );
  }

  private check(peer: string, link: StandInConnection): void {
    if (link.checking || !link.described || !link.candidateUfrags.has(ufragOf(link.remoteSdp) ?? "")) return;
    link.checking = true;
    if (!pairConnects(this.options.self, peer, this.options.failureShare)) return;
    link.timers.push(
      setTimeout(() => {
        link.connected = true;
        this.options.wire.onLinked(peer, true);
        this.recovery.observe(peer, "connected");
      }, CONNECT_MS),
    );
  }
}

const ICE_CHARACTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const iceToken = (length: number) => Array.from({ length }, () => ICE_CHARACTERS[randomInt(ICE_CHARACTERS.length)]).join("");
const publicAddress = () => `${randomInt(1, 224)}.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`;

/** One side of a link's ICE credentials: its descriptions and candidates carry the same ufrag. */
export interface IceCredentials {
  ufrag: string;
  password: string;
}

export const iceCredentials = (): IceCredentials => ({ ufrag: iceToken(4), password: iceToken(24) });

/**
 * A data-channel-only description as Chrome writes it, of at least `bytes`: what is short of
 * them after the session lines is host candidates gathered before the description went out.
 */
export function sessionDescription(type: "offer" | "answer", credentials: IceCredentials, bytes: number): RTCSessionDescriptionInit {
  const fingerprint = Array.from(randomBytes(32), (byte) => byte.toString(16).padStart(2, "0").toUpperCase()).join(":");
  const head = [
    "v=0",
    `o=- ${randomBytes(8).readBigUInt64BE() >> 1n} 2 IN IP4 127.0.0.1`,
    "s=-",
    "t=0 0",
    "a=group:BUNDLE 0",
    "a=extmap-allow-mixed",
    "a=msid-semantic: WMS",
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
    "c=IN IP4 0.0.0.0",
  ];
  const tail = [
    `a=ice-ufrag:${credentials.ufrag}`,
    `a=ice-pwd:${credentials.password}`,
    "a=ice-options:trickle",
    `a=fingerprint:sha-256 ${fingerprint}`,
    `a=setup:${type === "offer" ? "actpass" : "active"}`,
    "a=mid:0",
    "a=sctp-port:5000",
    "a=max-message-size:262144",
  ];
  const lines = [...head, ...tail];
  const length = () => lines.reduce((sum, line) => sum + line.length + 2, 0);
  while (length() < bytes) {
    lines.splice(head.length, 0, `a=candidate:${randomInt(2 ** 32)} 1 udp 2122260223 ${randomUUID()}.local ${randomInt(1024, 65536)} typ host generation 0 network-id 1`);
  }
  return { type, sdp: `${lines.join("\r\n")}\r\n` };
}

/** `count` candidates gathered after the description went out, as Chrome trickles them: server
 *  reflexive and relayed ones, the mix a phone behind a NAT finds. */
export function iceCandidates(credentials: IceCredentials, count: number): RTCIceCandidateInit[] {
  return Array.from({ length: count }, (_, index) => {
    const relayed = index % 2 === 1;
    const kind = relayed ? `relay raddr ${publicAddress()} rport ${randomInt(1024, 65536)}` : `srflx raddr 0.0.0.0 rport 0`;
    return {
      candidate: `candidate:${randomInt(2 ** 32)} 1 udp ${relayed ? 41885439 : 1686052607} ${publicAddress()} ${randomInt(1024, 65536)} typ ${kind} generation 0 ufrag ${credentials.ufrag} network-id ${1 + (index % 3)} network-cost 10`,
      sdpMid: "0",
      sdpMLineIndex: 0,
      usernameFragment: credentials.ufrag,
    };
  });
}
