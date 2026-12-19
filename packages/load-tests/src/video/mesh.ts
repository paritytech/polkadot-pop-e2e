import {
  decodeChannelMessage,
  decodePeerConnectionSignal,
  encodeChannelMessage,
  encodePeerConnectionSignal,
  USE_CASE_RENEGOTIATION,
  type PeerConnectionSignalValue,
  type RtcPayload,
} from "@jollity/statement-core";
import { RTCPeerConnection, type RTCDataChannel, type RTCRtpTransceiver } from "werift";
import { appModule } from "../phone/app.js";
import { LinkRecovery, type ConnectionState } from "../recovery.js";
import { bump } from "../stats.js";
import { sleep } from "../time.js";
import { Camera } from "./camera.js";
import type { Clip, VideoCodec } from "./clip.js";
import { peerConfig, type IceSetup } from "./ice.js";
import { ReceiveStream } from "./receive.js";
import { RELAY_MISSING, type VideoStats } from "./stats.js";

/** The app's keyframe request frame on the "data" channel. */
const { USE_CASE_KEYFRAME_REQUEST } = await appModule<{ USE_CASE_KEYFRAME_REQUEST: string }>("lib/webrtc/keyframe-frame");
const PLI_CHECK_MS = 250;

/** The co-players at a bot's table in one round, and when the camera turns to them. */
export interface VideoRound {
  activeFrom: number;
  group: string[];
}

/** A bot's video: its rounds' groups, its camera's clip, its ICE servers, and the counts it adds to. */
export interface BotVideo {
  /** In order; the first round's group gets the camera from the room's opening. */
  rounds: VideoRound[];
  clip: Clip;
  /** The same picture in VP8, for links to players that negotiate VP8 alone or first. */
  vp8Clip: Clip;
  ice: IceSetup;
  stats: VideoStats;
  /** Where the links and streams to real players count, apart from the bots'. */
  playerStats: VideoStats;
}

/** How a bot's links connect to the statement transport. */
export interface LinkWire {
  /** Sends a description or candidate to `peer` over the transport. */
  signal(peer: string, payload: RtcPayload): void;
  /** The link to `peer` came up, or went down. */
  onLinked(peer: string, linked: boolean): void;
}

export interface VideoMeshOptions extends BotVideo, LinkWire {
  self: string;
  window: { start: number; end: number };
  /** Where the link recovery counts its actions. */
  recoveryCounts: Record<string, number>;
  /** Whether a co-player is one of the run's bots. */
  isBot: (peer: string) => boolean;
}

interface Link {
  peer: string;
  pc: RTCPeerConnection;
  /** The bots' counts, or the real players' for a link to one. */
  stats: VideoStats;
  /** The lower id offers first, on the statement transport and then on the lane, and ignores an offer that crosses its own, as the app's mesh decides. */
  initiator: boolean;
  /** This connection's statement offer and lane video offer are this side's: the initiator's, or either side's after a rebuild. */
  offers: boolean;
  createTime: number;
  channel?: RTCDataChannel;
  transceiver?: RTCRtpTransceiver;
  receive: ReceiveStream;
  standby: boolean;
  descriptionSent: boolean;
  /** The co-player's description over the statement transport, from when it starts to apply. */
  remoteSdp?: string;
  /** The co-player's offers, answered one at a time. */
  answering: Promise<void>;
  /** The co-player's video SSRC, which a PLI addresses. */
  remoteSsrc?: number;
  pendingCandidates: RTCIceCandidateInit[];
  up: boolean;
  videoNegotiated: boolean;
  /** Candidates by type this side gathered and the co-player sent, in descriptions and trickled. */
  localCandidates: Record<string, number>;
  remoteCandidates: Record<string, number>;
}

/** The `o=` line's session id: one per peer connection, kept through its renegotiations and ICE restarts. */
const sessionOf = (sdp: string) => /^o=\S+ (\S+)/m.exec(sdp)?.[1];

const connectionStateOf = (state: RTCPeerConnection["connectionState"]): ConnectionState =>
  state === "connected" || state === "disconnected" || state === "failed" ? state : "connecting";

/** Once `pc` has no negotiation under way, or after `ms`. */
async function waitForStable(pc: RTCPeerConnection, ms: number): Promise<void> {
  for (const until = Date.now() + ms; pc.signalingState !== "stable" && Date.now() < until; ) await sleep(100);
}

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 80);

function countCandidate(counts: Record<string, number>, candidate: string | undefined): void {
  const type = / typ (\w+)/.exec(candidate ?? "")?.[1];
  if (type) bump(counts, type);
}

function countSdpCandidates(counts: Record<string, number>, sdp: string): void {
  for (const line of sdp.split("\r\n")) if (line.startsWith("a=candidate:")) countCandidate(counts, line);
}

const describeCandidates = (counts: Record<string, number>) =>
  Object.entries(counts)
    .map(([type, count]) => `${type} ${count}`)
    .join(" ") || "none";

/** A link's path as the app's mesh counts it (`LinkPath`): relay when either end of its selected pair is a relay candidate. */
export function linkPath(pair: { local: { type: string | null }; remote: { type: string | null } } | null | undefined): "direct" | "relay" | "unknown" {
  if (!pair) return "unknown";
  return pair.local.type === "relay" || pair.remote.type === "relay" ? "relay" : "direct";
}

/**
 * One bot's peer connections, set up as the app's mesh (jollity-app `lib/webrtc/mesh.ts`) sets
 * them up: a data-channel-only offer and answer over the statement transport, then the video
 * negotiated over the "data" channel's renegotiation lane. The camera goes to the current
 * round's group; links to a later round's co-players stay on standby (`replaceTrack(null)`), and
 * links with no round left close when the next round's group takes the camera.
 */
export class VideoMesh {
  private readonly links = new Map<string, Link>();
  private readonly camera: Camera;
  /** The camera of links that send VP8, started with the first of them: links to real players only. */
  private vp8Camera: Camera | undefined;
  private readonly recovery: LinkRecovery;
  private readonly timers: NodeJS.Timeout[] = [];
  private linksUp = 0;
  private linksUpToPlayers = 0;
  private readonly botLinkPaths = new Set<string>();
  private framelessBotStreamPeriods = 0;
  private closed = false;

  constructor(private readonly options: VideoMeshOptions) {
    this.camera = new Camera(options.clip, options.stats);
    this.recovery = new LinkRecovery(
      {
        snapshot: (peer) => {
          const link = this.links.get(peer);
          if (!link) return undefined;
          const { pc, channel } = link;
          return {
            state: connectionStateOf(pc.connectionState),
            haveLocalOffer: pc.signalingState === "have-local-offer",
            localDescription: pc.localDescription !== undefined,
            remoteDescription: pc.remoteDescription !== undefined,
            hasChannel: channel !== undefined,
            laneOpen: channel?.readyState === "open",
            mediaSeen: link.receive.receiving,
            srflxOrRelaySeen: (link.localCandidates.srflx ?? 0) + (link.localCandidates.relay ?? 0) > 0,
            gatheringComplete: pc.iceGatheringState === "complete",
            turnConfigured: this.options.ice.turn.length > 0,
            relayOnly: this.options.ice.relay,
          };
        },
        replace: (peer, offer) => {
          const link = this.links.get(peer);
          if (link) this.replaceLink(link, offer);
        },
        restartIce: (peer) => {
          const link = this.links.get(peer);
          if (link) void this.restartIce(link);
        },
      },
      options.recoveryCounts,
    );
  }

  /** Links to every co-player of every round, as the app does during the pre-game countdown. */
  open(peers: string[]): void {
    const { rounds, stats, self } = this.options;
    stats.bots++;
    for (const peer of peers) this.statsOf(peer).links++;
    this.camera.start();
    const now = Date.now();
    for (const peer of peers) this.createLink(peer, !rounds[0]?.group.includes(peer), self < peer, now);
    this.recovery.open(peers.map((peer) => ({ peer, initiator: self < peer })));
    for (const round of rounds.slice(1)) this.timers.push(setTimeout(() => this.startRound(round), Math.max(0, round.activeFrom - Date.now())));
    this.timers.push(setInterval(() => this.links.forEach((link) => link.receive.check(Date.now())), PLI_CHECK_MS));
  }

  heard(peer: string): void {
    this.recovery.heard(peer);
  }

  /** Whether `peer`'s video decodes on its link: a keyframe of it arrived since its camera came on. */
  decodes(peer: string): boolean {
    return this.links.get(peer)?.receive.decodable ?? false;
  }

  /** A frame to `peer` on its data channel, such as a tap's gesture; the tap comes only on decoded video, so the channel is open (lib/webrtc/mesh.ts `send`). */
  send(peer: string, bytes: Uint8Array): void {
    const channel = this.links.get(peer)?.channel;
    if (channel?.readyState === "open") channel.send(Buffer.from(bytes));
  }

  /** A description or candidate from `from` over the statement transport. */
  onSignal(from: string, { rtc }: RtcPayload): void {
    let link = this.links.get(from);
    if (!link) return;
    const { desc, cand, gen } = rtc;
    if (desc?.type === "offer" && desc.sdp) {
      // An offer from another connection of the co-player's (it rebuilt its link or reloaded):
      // this one is done, and a fresh one takes the offer, as the app's mesh rebuilds.
      if (link.remoteSdp !== undefined && sessionOf(link.remoteSdp) !== sessionOf(desc.sdp)) {
        link = this.replaceLink(link, false);
        this.recovery.replacedByPeer(from);
      }
      const answered = link;
      answered.answering = answered.answering.then(() => this.answer(answered, desc.sdp!, gen));
    } else if (desc?.type === "answer" && desc.sdp) void this.applyAnswer(link, desc.sdp);
    if (cand) {
      countCandidate(link.remoteCandidates, cand.candidate);
      void this.addCandidate(link, cand);
    }
  }

  /** Closes every link and stops the camera; returns the links that were up until they closed. */
  async close(): Promise<number> {
    this.closed = true;
    this.recovery.close();
    this.timers.forEach((timer) => clearTimeout(timer));
    this.camera.stop();
    this.vp8Camera?.stop();
    await Promise.all([...this.links.values()].map((link) => this.closeLink(link, "end")));
    const { stats, playerStats, ice } = this.options;
    stats.linksUp += this.linksUp;
    playerStats.linksUp += this.linksUpToPlayers;
    if (this.framelessBotStreamPeriods === 0) stats.botsWithVideo++;
    if (ice.turn.length > 0) bump(stats.turnBotPaths, ["relay", "direct", "unknown"].find((path) => this.botLinkPaths.has(path)) ?? "no link up");
    return this.linksUp;
  }

  /** Links to real players up until they closed. */
  get playerLinksUp(): number {
    return this.linksUpToPlayers;
  }

  private isBot(peer: string): boolean {
    return this.options.isBot(peer);
  }

  private statsOf(peer: string): VideoStats {
    return this.isBot(peer) ? this.options.stats : this.options.playerStats;
  }

  /** A link to `peer`; with `offers`, it opens the data channel and makes the first offer. */
  private createLink(peer: string, standby: boolean, initiator: boolean, now: number, offers = initiator): Link {
    const { window } = this.options;
    const stats = this.statsOf(peer);
    const pc = new RTCPeerConnection(peerConfig(this.options.ice));
    const link: Link = {
      peer,
      pc,
      stats,
      initiator,
      offers,
      createTime: now,
      receive: new ReceiveStream(stats, window, () => this.sendPli(link)),
      standby,
      descriptionSent: false,
      answering: Promise.resolve(),
      pendingCandidates: [],
      up: false,
      videoNegotiated: false,
      localCandidates: {},
      remoteCandidates: {},
    };
    this.links.set(peer, link);
    if (!standby) link.receive.activate(now);
    pc.onIceCandidate.subscribe((candidate) => {
      // Candidates gathered before the description went out are in its SDP.
      if (!candidate || !link.descriptionSent || this.closed) return;
      countCandidate(link.localCandidates, candidate.candidate);
      if (link.channel?.readyState === "open") {
        this.sendLane(link, { tag: "IceCandidates", value: [{ sdp: candidate.candidate, sdpMLineIndex: candidate.sdpMLineIndex ?? 0, sdpMid: candidate.sdpMid }] });
      } else this.options.signal(peer, { rtc: { cand: candidate.toJSON() } });
    });
    pc.connectionStateChange.subscribe((state) => {
      if (state === "failed") bump(stats.failures, `connection failed: local ${describeCandidates(link.localCandidates)}, remote ${describeCandidates(link.remoteCandidates)}`);
      if (this.links.get(peer) !== link || state === "closed") return;
      // The app marks a peer linked exactly while its connection reads connected.
      this.options.onLinked(peer, state === "connected");
      this.recovery.observe(peer, connectionStateOf(state));
    });
    // 701: a STUN or TURN server that didn't answer; 401 or 403 from a TURN server that rejected the credentials.
    pc.onIceCandidateError.subscribe((event) => bump(stats.candidateErrors, `${event.errorCode} ${event.errorText ?? ""}`.trim()));
    pc.onDataChannel.subscribe((channel) => this.attachChannel(link, channel));
    // Where the app's answerer adds its track before the lane offer arrives, this one takes the
    // offer's transceiver, during setRemoteDescription so its track's first packets are counted.
    // The answer carries the same sendrecv video either way.
    pc.onRemoteTransceiverAdded.subscribe((transceiver) => {
      transceiver.setDirection("sendrecv");
      this.watchVideo(link, transceiver);
    });
    if (offers) {
      // The channel exists before the offer, so the offer's only m-line is the application one.
      this.attachChannel(link, pc.createDataChannel("data"));
      void this.offer(link);
    }
    return link;
  }

  /** A fresh connection to `link`'s co-player in place of `link`'s, which closes; with `offer`, this side offers on it, else it waits for the co-player's offer. */
  private replaceLink(link: Link, offer: boolean): Link {
    if (link.pc.connectionState === "connected") this.options.onLinked(link.peer, false);
    void this.closeLink(link, "rebuild");
    return this.createLink(link.peer, link.standby, link.initiator, Date.now(), offer);
  }

  /** An ICE restart offered down the open lane, as the app's supervisor restarts a disconnected link once. */
  private async restartIce(link: Link): Promise<void> {
    try {
      link.pc.restartIce();
      await link.pc.setLocalDescription(await link.pc.createOffer());
      this.sendLane(link, { tag: "Offer", value: link.pc.localDescription!.sdp });
    } catch (error) {
      bump(link.stats.failures, `ICE restart: ${describe(error)}`);
    }
  }

  private async offer(link: Link): Promise<void> {
    try {
      await link.pc.setLocalDescription(await link.pc.createOffer());
      this.recovery.localDescribed(link.peer);
      if (this.closed) return;
      this.options.signal(link.peer, { rtc: { desc: { type: "offer", sdp: link.pc.localDescription!.sdp } } });
      link.descriptionSent = true;
      this.recovery.offerSent(link.peer);
      countSdpCandidates(link.localCandidates, link.pc.localDescription!.sdp);
    } catch (error) {
      bump(link.stats.failures, `offer: ${describe(error)}`);
    }
  }

  /**
   * Answers the co-player's offer `sdp` as the app's mesh answers one: a re-send changes nothing,
   * and a renegotiation or ICE restart on the same connection is answered on it. An offer that
   * meets one of this side's own is ignored by the initiator, the app's impolite side; the other
   * side waits for its own negotiation to end first.
   */
  private async answer(link: Link, sdp: string, gen: string | undefined): Promise<void> {
    // The transport delivers an offer again with every re-send until the link is up.
    if (this.closed || this.links.get(link.peer) !== link || link.remoteSdp === sdp) return;
    if (link.pc.signalingState !== "stable") {
      if (link.initiator) {
        bump(link.stats.failures, "offer ignored in glare");
        return;
      }
      await waitForStable(link.pc, 5_000);
    }
    link.remoteSdp = sdp;
    countSdpCandidates(link.remoteCandidates, sdp);
    try {
      await link.pc.setRemoteDescription({ type: "offer", sdp });
      this.recovery.descriptionApplied(link.peer);
      await this.flushCandidates(link);
      await link.pc.setLocalDescription(await link.pc.createAnswer());
      this.recovery.localDescribed(link.peer);
      if (this.closed) return;
      this.options.signal(link.peer, { rtc: { desc: { type: "answer", sdp: link.pc.localDescription!.sdp }, gen } });
      link.descriptionSent = true;
      countSdpCandidates(link.localCandidates, link.pc.localDescription!.sdp);
    } catch (error) {
      bump(link.stats.failures, `answer: ${describe(error)}`);
    }
  }

  private async applyAnswer(link: Link, sdp: string): Promise<void> {
    if (!link.offers || link.remoteSdp !== undefined || link.pc.signalingState !== "have-local-offer") return;
    link.remoteSdp = sdp;
    countSdpCandidates(link.remoteCandidates, sdp);
    try {
      await link.pc.setRemoteDescription({ type: "answer", sdp });
      this.recovery.descriptionApplied(link.peer);
      await this.flushCandidates(link);
    } catch (error) {
      bump(link.stats.failures, `apply answer: ${describe(error)}`);
    }
  }

  private async addCandidate(link: Link, candidate: RTCIceCandidateInit): Promise<void> {
    if (!link.pc.remoteDescription) {
      link.pendingCandidates.push(candidate);
      return;
    }
    await link.pc.addIceCandidate(candidate).catch((error) => bump(link.stats.failures, `candidate: ${describe(error)}`));
  }

  private async flushCandidates(link: Link): Promise<void> {
    const pending = link.pendingCandidates.splice(0);
    for (const candidate of pending) await this.addCandidate(link, candidate);
  }

  private attachChannel(link: Link, channel: RTCDataChannel): void {
    if (link.channel && link.channel !== channel) return;
    link.channel = channel;
    channel.onMessage.subscribe((data) => {
      if (typeof data !== "string") this.onFrame(link, data);
    });
    if (channel.readyState === "open") this.onChannelOpen(link);
    else channel.stateChanged.subscribe((state) => state === "open" && this.onChannelOpen(link));
  }

  private onChannelOpen(link: Link): void {
    if (link.up || this.closed) return;
    const { stats } = link;
    link.up = true;
    stats.connectMs.add(Date.now() - link.createTime);
    const pair = link.pc.iceTransports[0]?.getSelectedCandidatePair();
    bump(stats.candidateTypes, pair?.local.type ?? "unknown");
    const path = linkPath(pair);
    bump(stats.linkPaths, path);
    if (this.isBot(link.peer)) this.botLinkPaths.add(path);
    // Media starts once the channel is open, and only the side that offered offers it down the lane.
    if (link.offers) void this.offerVideo(link);
  }

  private async offerVideo(link: Link): Promise<void> {
    try {
      // The camera of the codec the answer settles goes on once it is applied (`attachCamera`).
      const transceiver = link.pc.addTransceiver("video", { direction: "sendrecv" });
      this.watchVideo(link, transceiver);
      await link.pc.setLocalDescription(await link.pc.createOffer());
      this.sendLane(link, { tag: "Offer", value: link.pc.localDescription!.sdp });
    } catch (error) {
      bump(link.stats.failures, `video offer: ${describe(error)}`);
    }
  }

  private onFrame(link: Link, data: Buffer): void {
    let frame: { id: string; data: Uint8Array };
    try {
      // scale-ts reads a view's backing buffer from offset 0: a Buffer from werift's pool decodes wrong.
      frame = decodeChannelMessage(new Uint8Array(data));
    } catch {
      return;
    }
    if (frame.id === USE_CASE_KEYFRAME_REQUEST) {
      link.stats.keyframeRequestsReceived++;
      (this.cameraFor(link) ?? this.camera).requestKeyframe();
    } else if (frame.id === USE_CASE_RENEGOTIATION) void this.onLane(link, decodePeerConnectionSignal(frame.data));
  }

  private async onLane(link: Link, signal: PeerConnectionSignalValue): Promise<void> {
    const { pc } = link;
    try {
      if (signal.tag === "Offer") {
        await pc.setRemoteDescription({ type: "offer", sdp: signal.value });
        await pc.setLocalDescription(await pc.createAnswer());
        await this.attachCamera(link);
        this.sendLane(link, { tag: "Answer", value: pc.localDescription!.sdp });
        this.recordVideoNegotiation(link);
      } else if (signal.tag === "Answer") {
        await pc.setRemoteDescription({ type: "answer", sdp: signal.value });
        await this.attachCamera(link);
        this.recordVideoNegotiation(link);
      } else {
        for (const candidate of signal.value) {
          countCandidate(link.remoteCandidates, candidate.sdp);
          await pc.addIceCandidate({ candidate: candidate.sdp, sdpMLineIndex: candidate.sdpMLineIndex, sdpMid: candidate.sdpMid });
        }
      }
    } catch (error) {
      bump(link.stats.failures, `lane ${signal.tag}: ${describe(error)}`);
    }
  }

  /** The codec `link` sends, once a description settled it. */
  private sendCodecOf(link: Link): VideoCodec | undefined {
    const name = link.transceiver?.sender.codec?.name.toLowerCase();
    return name === undefined ? undefined : name === "vp8" ? "vp8" : "h264";
  }

  /**
   * The camera of the codec `link` sends, once a description settled it. Two bots both list H.264
   * first, so only a real player's link can send VP8; its camera counts with the real players'.
   */
  private cameraFor(link: Link): Camera | undefined {
    const codec = this.sendCodecOf(link);
    if (codec !== "vp8") return codec && this.camera;
    if (!this.vp8Camera) {
      this.vp8Camera = new Camera(this.options.vp8Clip, this.options.playerStats);
      if (!this.closed) this.vp8Camera.start();
    }
    return this.vp8Camera;
  }

  /**
   * Puts the camera of the link's codec on its sender, unless it is on standby. A track goes on only
   * once the codecs are settled: werift fixes a track's codecs from the first sender it joins, and
   * a sender's codec only from the applied answer.
   */
  private async attachCamera(link: Link): Promise<void> {
    const camera = this.cameraFor(link);
    const sender = link.transceiver?.sender;
    if (link.standby || !camera || !sender || sender.track === camera.track) return;
    await sender.replaceTrack(camera.track);
  }

  /** The first video negotiation of a link; an ICE restart's renegotiation doesn't count again. */
  private recordVideoNegotiation(link: Link): void {
    if (link.videoNegotiated) return;
    link.videoNegotiated = true;
    link.stats.linksWithVideo++;
    bump(link.stats.sendCodecs, link.transceiver?.sender.codec?.name ?? "none");
    link.receive.markNegotiated(Date.now());
  }

  private watchVideo(link: Link, transceiver: RTCRtpTransceiver): void {
    link.transceiver = transceiver;
    const { stats } = link;
    transceiver.sender.onPictureLossIndication.subscribe(() => {
      stats.pliReceived++;
      (this.cameraFor(link) ?? this.camera).requestKeyframe();
    });
    // The co-player's codec by payload type, looked up again only when the payload type changes.
    let payloadType = -1;
    let codec: VideoCodec = "h264";
    transceiver.onTrack.subscribe((track) => {
      track.onReceiveRtp.subscribe((rtp) => {
        link.remoteSsrc = rtp.header.ssrc;
        if (rtp.header.payloadType !== payloadType) {
          payloadType = rtp.header.payloadType;
          const mimeType = transceiver.codecs.find((negotiated) => negotiated.payloadType === payloadType)?.mimeType;
          codec = mimeType?.toLowerCase() === "video/vp8" ? "vp8" : "h264";
        }
        link.receive.record(rtp.header.sequenceNumber, rtp.header.marker, rtp.payload, Date.now(), codec);
      });
    });
  }

  private sendPli(link: Link): void {
    if (link.remoteSsrc !== undefined) link.transceiver?.receiver.sendRtcpPLI(link.remoteSsrc).catch(() => {});
  }

  private sendLane(link: Link, signal: PeerConnectionSignalValue): void {
    if (link.channel?.readyState !== "open") return;
    link.channel.send(Buffer.from(encodeChannelMessage({ id: USE_CASE_RENEGOTIATION, data: encodePeerConnectionSignal(signal) })));
  }

  /** The next round's group gets the camera: standby ends for it, and links with no round left close. */
  private startRound(round: VideoRound): void {
    if (this.closed) return;
    this.recovery.newRound();
    const now = Date.now();
    const later = this.options.rounds.filter((next) => next.activeFrom > round.activeFrom).flatMap((next) => next.group);
    for (const link of [...this.links.values()]) {
      const active = round.group.includes(link.peer);
      if (!active && !later.includes(link.peer)) {
        void this.closeLink(link, "round");
        continue;
      }
      if (active === !link.standby) continue;
      link.standby = !active;
      if (active) link.receive.activate(now);
      else link.receive.deactivate(now);
      // A link whose video isn't negotiated yet gets its camera when it is (`attachCamera`).
      link.transceiver?.sender.replaceTrack(active ? (this.cameraFor(link)?.track ?? null) : null).catch((error) => bump(link.stats.failures, `standby: ${describe(error)}`));
    }
  }

  /**
   * Closes `link`, at the end of play, at a round switch, or for a fresh connection to the same
   * co-player. A round switch closes the peer connection alone, as the app's `dropPeer` does, and
   * leaves the transport's linked flag set; a rebuild's fresh link counts on its own.
   */
  private async closeLink(link: Link, when: "end" | "round" | "rebuild"): Promise<void> {
    if (this.links.get(link.peer) !== link) return;
    this.links.delete(link.peer);
    link.receive.finish(Date.now());
    const { stats } = link;
    for (const [type, count] of Object.entries(link.localCandidates)) bump(stats.localCandidates, type, count);
    for (const [type, count] of Object.entries(link.remoteCandidates)) bump(stats.remoteCandidates, type, count);
    // TURN servers that gave this link no relay candidate, such as with the server's relay ports all
    // allocated (508); counted from the candidates, since onIceCandidateError doesn't always fire.
    // A link closed while still gathering, as at a round switch, may have its relay still on the way.
    const turnUrls = this.options.ice.turn.filter((server) => /^turns?:/.test(String(server.urls))).length;
    const relaysMissing = link.pc.iceGatheringState === "complete" ? turnUrls - (link.localCandidates.relay ?? 0) : 0;
    if (relaysMissing > 0) bump(stats.candidateErrors, RELAY_MISSING, relaysMissing);
    if (this.isBot(link.peer)) {
      // A rebuild hands the camera-on period under way to the fresh link, which counts it.
      const handedOver = when === "rebuild" && !link.standby && !link.receive.decodable ? 1 : 0;
      this.framelessBotStreamPeriods += link.receive.framelessPeriods - handedOver;
    }
    if (link.up && when !== "rebuild") {
      // A co-player with no round left closes its side at the same moment, so a link closed by
      // the round switch may already read closed here: only a failed connection counts as down.
      if (link.pc.connectionState !== "failed") {
        if (this.isBot(link.peer)) this.linksUp++;
        else this.linksUpToPlayers++;
      }
      if (when === "end") this.options.onLinked(link.peer, false);
    }
    await link.pc.close().catch(() => {});
  }
}
