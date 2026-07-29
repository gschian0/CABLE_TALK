import {
  CHANNELS,
  type ChatMessage,
  type ControlMessage,
  type DataChannelHeader,
  type LinkType,
  type PeerRole,
  type SignalingMessage,
  type StreamMeters,
  createEnvelope,
} from "@cable-talk/protocol";

export type SessionPhase =
  | "idle"
  | "connecting"
  | "pairing"
  | "connected"
  | "failed";

export interface SessionCallbacks {
  onPhase?: (phase: SessionPhase) => void;
  onChat?: (msg: ChatMessage) => void;
  onControl?: (msg: ControlMessage) => void;
  onMeters?: (meters: StreamMeters) => void;
  onRemoteStream?: (stream: MediaStream | null) => void;
  onDataProgress?: (info: {
    transferId: string;
    name: string;
    received: number;
    total: number;
    done?: boolean;
  }) => void;
  onLog?: (line: string) => void;
  onClock?: (offsetMs: number, rttMs: number) => void;
}

const ICE_SERVERS: RTCIceServer[] = [
  // Helps when WebView hides LAN IPs behind *.local mDNS hostnames.
  { urls: "stun:stun.cloudflare.com:3478" },
];

function lanIp(lanIps: string[]): string | undefined {
  return lanIps.find((ip) => !ip.startsWith("169.254.")) ?? lanIps[0];
}

/** WKWebView/Chromium often emit UUID.local host candidates — rewrite to a real LAN IP. */
function rewriteMdnsHost(text: string, lanIps: string[]): string {
  const ip = lanIp(lanIps);
  if (!ip) return text;
  return text.replace(/\b[0-9a-f-]{36}\.local\b/gi, ip);
}

export class CableSession {
  peerId: string;
  name: string;
  role: PeerRole;
  phase: SessionPhase = "idle";
  pc: RTCPeerConnection | null = null;
  ws: WebSocket | null = null;
  chatDc: RTCDataChannel | null = null;
  controlDc: RTCDataChannel | null = null;
  dataDc: RTCDataChannel | null = null;
  localStream: MediaStream | null = null;
  private cbs: SessionCallbacks;
  private clockSeq = 0;
  private pendingPings = new Map<number, number>();
  private offsetMs = 0;
  private rttMs = 0;
  private metersTimer: number | null = null;
  private bytesWindow = 0;
  private lastByteTs = performance.now();
  private linkType: LinkType = "unknown";
  private incomingFiles = new Map<
    string,
    { name: string; size: number; chunks: Uint8Array[]; received: number }
  >();
  private envelopeSeq = 0;
  private paired = false;
  private offering = false;
  private initialOfferSent = false;
  private lanIps: string[] = [];
  private pendingIce: RTCIceCandidateInit[] = [];
  private remoteStream: MediaStream | null = null;

  constructor(peerId: string, name: string, role: PeerRole, cbs: SessionCallbacks = {}) {
    this.peerId = peerId;
    this.name = name;
    this.role = role;
    this.cbs = cbs;
  }

  setLanIps(ips: string[]) {
    this.lanIps = ips.filter((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip));
  }

  private setPhase(p: SessionPhase) {
    this.phase = p;
    this.cbs.onPhase?.(p);
  }

  private log(line: string) {
    this.cbs.onLog?.(line);
  }

  setLinkType(t: LinkType) {
    this.linkType = t;
    this.sendControl({ kind: "link-hint", linkType: t });
  }

  async connect(signalingUrl: string, pairingCode?: string) {
    this.setPhase("connecting");
    this.ws = new WebSocket(signalingUrl);

    await new Promise<void>((resolve, reject) => {
      if (!this.ws) return reject(new Error("no ws"));
      this.ws.onopen = () => resolve();
      this.ws.onerror = () => reject(new Error("signaling websocket failed"));
    });

    this.ws.onmessage = (ev) => this.onSignaling(String(ev.data));
    this.sendSignal({
      type: "hello",
      peerId: this.peerId,
      name: this.name,
      role: this.role,
    });

    if (pairingCode) {
      this.setPhase("pairing");
      this.sendSignal({ type: "pair", code: pairingCode, from: this.peerId });
    } else if (this.role === "host") {
      this.paired = true;
    }

    this.pc = new RTCPeerConnection({
      iceServers: ICE_SERVERS,
      iceTransportPolicy: "all",
      bundlePolicy: "max-bundle",
    });

    this.pc.onicecandidate = (ev) => {
      if (!ev.candidate) return;
      const c = ev.candidate;
      const candidate = rewriteMdnsHost(c.candidate, this.lanIps);
      this.log(`ICE ${c.type ?? "?"} ${c.address ?? ""}:${c.port ?? ""}`);
      this.sendSignal({
        type: "ice",
        candidate,
        sdpMid: c.sdpMid,
        sdpMLineIndex: c.sdpMLineIndex,
        from: this.peerId,
      });
    };

    this.pc.oniceconnectionstatechange = () => {
      this.log(`ice: ${this.pc?.iceConnectionState}`);
    };

    this.pc.onconnectionstatechange = () => {
      const s = this.pc?.connectionState;
      this.log(`pc state: ${s}`);
      if (s === "connected") {
        this.setPhase("connected");
        void this.inferLinkFromSelectedPair();
        this.startMeters();
        this.startClockSync();
      }
      if (s === "failed" || s === "disconnected") {
        this.setPhase(s === "failed" ? "failed" : this.phase);
      }
    };

    this.pc.ontrack = (ev) => {
      // Accumulate tracks — replacing srcObject per ontrack drops earlier audio/video.
      if (!this.remoteStream) this.remoteStream = new MediaStream();
      const stream = this.remoteStream;
      if (!stream.getTracks().some((t) => t.id === ev.track.id)) {
        stream.addTrack(ev.track);
      }
      // Also pull any sibling tracks from the browser's bundled stream.
      for (const t of ev.streams[0]?.getTracks() ?? []) {
        if (!stream.getTracks().some((x) => x.id === t.id)) stream.addTrack(t);
      }
      ev.track.onunmute = () => {
        this.cbs.onRemoteStream?.(stream);
      };
      this.log(
        `remote track ${ev.track.kind} (${ev.track.label || ev.track.id}) — ` +
          `a=${stream.getAudioTracks().length} v=${stream.getVideoTracks().length}`
      );
      this.cbs.onRemoteStream?.(stream);
    };

    if (this.role === "host") {
      this.createChannels();
      // Host waits for guest pair-ok / ready then creates offer after guest hello
    } else {
      this.pc.ondatachannel = (ev) => this.attachChannel(ev.channel);
    }
  }

  private createChannels() {
    if (!this.pc) return;
    this.chatDc = this.pc.createDataChannel(CHANNELS.chat, { ordered: true });
    this.controlDc = this.pc.createDataChannel(CHANNELS.control, { ordered: true });
    this.dataDc = this.pc.createDataChannel(CHANNELS.data, {
      ordered: true,
      maxRetransmits: 10,
    });
    this.attachChannel(this.chatDc);
    this.attachChannel(this.controlDc);
    this.attachChannel(this.dataDc);
  }

  private attachChannel(dc: RTCDataChannel) {
    dc.binaryType = "arraybuffer";
    if (dc.label === CHANNELS.chat) this.chatDc = dc;
    if (dc.label === CHANNELS.control) this.controlDc = dc;
    if (dc.label === CHANNELS.data) this.dataDc = dc;

    dc.onopen = () => this.log(`dc open: ${dc.label}`);
    dc.onmessage = (ev) => this.onDcMessage(dc.label, ev.data);
  }

  private async onSignaling(raw: string) {
    let msg: SignalingMessage & { type: string; peers?: string[] };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    // Normalize kebab from Rust server
    const type = (msg as { type: string }).type;

    if (type === "pair-ok" || type === "pairOk") {
      this.paired = true;
      this.log("paired");
      // Offer only after pair succeeds — avoids premature SDP and double-offer races.
      if (this.role === "host" && this.pc) {
        await this.makeOffer(false);
      }
      return;
    }
    if (type === "pair-fail" || type === "pairFail") {
      this.setPhase("failed");
      this.log("pairing failed — use the HOST machine's code, not this machine's");
      return;
    }
    if (type === "ready") {
      // Host waits for pair-ok before offering.
      return;
    }
    if (type === "peers") {
      const peers = (msg as { peers?: string[] }).peers ?? [];
      this.log(`peers: ${peers.length}`);
      // Do not offer on peers alone — wait for pair-ok so guest can relay SDP/ICE.
      return;
    }
    if (type === "offer") {
      const m = msg as Extract<SignalingMessage, { type: "offer" }>;
      if (m.from === this.peerId) return;
      this.log("got offer");
      try {
        await this.pc?.setRemoteDescription({
          type: "offer",
          sdp: rewriteMdnsHost(m.sdp, this.lanIps),
        });
        await this.flushPendingIce();
        const answer = await this.pc!.createAnswer();
        await this.pc!.setLocalDescription(answer);
        this.sendSignal({
          type: "answer",
          sdp: rewriteMdnsHost(answer.sdp!, this.lanIps),
          from: this.peerId,
        });
        this.log("sent answer");
      } catch (e) {
        this.log(`offer failed: ${e}`);
      }
      return;
    }
    if (type === "answer") {
      const m = msg as Extract<SignalingMessage, { type: "answer" }>;
      if (m.from === this.peerId) return;
      try {
        await this.pc?.setRemoteDescription({
          type: "answer",
          sdp: rewriteMdnsHost(m.sdp, this.lanIps),
        });
        await this.flushPendingIce();
        this.log("answer applied");
      } catch (e) {
        this.log(`answer apply failed: ${e}`);
      }
      return;
    }
    if (type === "ice") {
      const m = msg as Extract<SignalingMessage, { type: "ice" }>;
      const init: RTCIceCandidateInit = {
        candidate: rewriteMdnsHost(m.candidate, this.lanIps),
        sdpMid: m.sdpMid,
        sdpMLineIndex: m.sdpMLineIndex,
      };
      if (!this.pc?.remoteDescription) {
        this.pendingIce.push(init);
        return;
      }
      try {
        await this.pc.addIceCandidate(init);
      } catch (e) {
        this.log(`ICE add failed: ${e}`);
      }
    }
  }

  private async flushPendingIce() {
    if (!this.pc?.remoteDescription) return;
    const queued = this.pendingIce.splice(0);
    for (const init of queued) {
      try {
        await this.pc.addIceCandidate(init);
      } catch (e) {
        this.log(`ICE flush failed: ${e}`);
      }
    }
  }

  private async makeOffer(force = false) {
    if (!this.pc) return;
    if (this.offering) return;
    if (!force && this.initialOfferSent) return;
    if (!force && this.pc.localDescription) return;
    this.offering = true;
    try {
      if (!this.chatDc && this.role === "host") this.createChannels();
      const offer = await this.pc.createOffer();
      await this.pc.setLocalDescription(offer);
      this.sendSignal({
        type: "offer",
        sdp: rewriteMdnsHost(offer.sdp!, this.lanIps),
        from: this.peerId,
      });
      this.initialOfferSent = true;
      this.log(force ? "sent offer (renegotiate)" : "sent offer (guest paired)");
    } finally {
      this.offering = false;
    }
  }

  private sendSignal(msg: SignalingMessage) {
    this.ws?.send(JSON.stringify(msg));
  }

  private onDcMessage(label: string, data: unknown) {
    if (label === CHANNELS.chat && typeof data === "string") {
      const msg = JSON.parse(data) as ChatMessage;
      this.cbs.onChat?.(msg);
      return;
    }
    if (label === CHANNELS.control && typeof data === "string") {
      const msg = JSON.parse(data) as ControlMessage;
      this.handleControl(msg);
      this.cbs.onControl?.(msg);
      return;
    }
    if (label === CHANNELS.data) {
      this.handleData(data);
    }
  }

  private handleControl(msg: ControlMessage) {
    if (msg.kind === "clock-ping") {
      this.sendControl({
        kind: "clock-pong",
        t0: msg.t0,
        t1: Date.now(),
        seq: msg.seq,
      });
    } else if (msg.kind === "clock-pong") {
      const t2 = Date.now();
      const rtt = Math.max(0, t2 - msg.t0);
      const offset = msg.t1 - (msg.t0 + t2) / 2;
      this.rttMs = rtt;
      this.offsetMs = offset;
      this.pendingPings.delete(msg.seq);
      this.cbs.onClock?.(offset, rtt);
      this.sendControl({ kind: "clock-follow", offsetMs: offset, rttMs: rtt, seq: msg.seq });
    } else if (msg.kind === "clock-follow") {
      // Peer shares their view; average lightly
      this.offsetMs = (this.offsetMs + -msg.offsetMs) / 2;
      this.rttMs = msg.rttMs;
      this.cbs.onClock?.(this.offsetMs, this.rttMs);
    } else if (msg.kind === "link-hint") {
      this.linkType = msg.linkType;
    }
  }

  private handleData(data: unknown) {
    if (typeof data === "string") {
      const header = JSON.parse(data) as DataChannelHeader;
      if (header.kind === "file-start") {
        this.incomingFiles.set(header.transferId, {
          name: header.name,
          size: header.size,
          chunks: [],
          received: 0,
        });
        this.cbs.onDataProgress?.({
          transferId: header.transferId,
          name: header.name,
          received: 0,
          total: header.size,
        });
      } else if (header.kind === "file-end") {
        const f = this.incomingFiles.get(header.transferId);
        if (f) {
          this.cbs.onDataProgress?.({
            transferId: header.transferId,
            name: f.name,
            received: f.size,
            total: f.size,
            done: true,
          });
          // Assemble download
          const blob = new Blob(f.chunks as BlobPart[]);
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = f.name;
          a.click();
          URL.revokeObjectURL(url);
          this.incomingFiles.delete(header.transferId);
        }
      } else if (header.kind === "backpressure") {
        this.log(`peer backpressure ${header.bufferedAmount}/${header.highWater}`);
      }
      return;
    }

    if (data instanceof ArrayBuffer) {
      this.bytesWindow += data.byteLength;
      // First 4 bytes magic? Or we send JSON length prefix from sender as separate messages.
      // Chunk protocol: previous file-chunk header JSON then binary — we use interleaved:
      // For simplicity sender sends JSON file-chunk then binary blob in next message.
      // Here treat raw binary as next chunk for the sole open transfer.
      for (const [id, f] of this.incomingFiles) {
        f.chunks.push(new Uint8Array(data));
        f.received += data.byteLength;
        this.cbs.onDataProgress?.({
          transferId: id,
          name: f.name,
          received: f.received,
          total: f.size,
        });
        break;
      }
    }
  }

  sendChat(text: string) {
    const msg: ChatMessage = {
      kind: "text",
      id: crypto.randomUUID(),
      from: this.peerId,
      text,
      ts: Date.now(),
    };
    this.chatDc?.send(JSON.stringify(msg));
    this.cbs.onChat?.(msg);
  }

  sendControl(msg: ControlMessage) {
    if (this.controlDc?.readyState === "open") {
      this.controlDc.send(JSON.stringify(msg));
    }
  }

  cableNow() {
    return Date.now() + this.offsetMs;
  }

  scheduleTimed(label: string, delayMs: number, payload?: string) {
    const pts = this.cableNow() + delayMs;
    const env = createEnvelope("timed-play", payload ?? label, pts, ++this.envelopeSeq);
    this.sendControl({ kind: "timed-play", pts: env.pts, label, payload });
    return env;
  }

  private startClockSync() {
    const tick = () => {
      if (this.controlDc?.readyState !== "open") return;
      const seq = ++this.clockSeq;
      const t0 = Date.now();
      this.pendingPings.set(seq, t0);
      this.sendControl({ kind: "clock-ping", t0, seq });
    };
    tick();
    window.setInterval(tick, 2000);
  }

  private async inferLinkFromSelectedPair() {
    if (!this.pc) return;
    try {
      const stats = await this.pc.getStats();
      let local = "";
      let remote = "";
      const candidates = new Map<string, string>();
      stats.forEach((r) => {
        if (r.type === "local-candidate" || r.type === "remote-candidate") {
          const addr = String((r as RTCIceCandidateStats).address ?? "");
          candidates.set(r.id, addr);
        }
        if (r.type === "candidate-pair" && (r as RTCIceCandidatePairStats).state === "succeeded") {
          const pair = r as RTCIceCandidatePairStats;
          local = candidates.get(pair.localCandidateId) ?? local;
          remote = candidates.get(pair.remoteCandidateId) ?? remote;
        }
      });
      const path = `${local} ${remote}`;
      // Only keep thunderbolt if the host/UI already classified a TB iface.
      // APIPA 169.254 on Wi-Fi must not flip the badge.
      if (this.linkType === "thunderbolt") {
        this.log(`link path (TB preferred): ${path}`);
        return;
      }
      if (/192\.168\.|10\.|172\.(1[6-9]|2\d|3[0-1])\./.test(path)) {
        this.linkType = "wifi";
      }
      this.log(`link path: ${path} → ${this.linkType}`);
      this.sendControl({ kind: "link-hint", linkType: this.linkType });
    } catch (e) {
      this.log(`link infer failed: ${e}`);
    }
  }

  private startMeters() {
    if (this.metersTimer) window.clearInterval(this.metersTimer);
    this.metersTimer = window.setInterval(async () => {
      const now = performance.now();
      const dt = (now - this.lastByteTs) / 1000;
      const mbps = dt > 0 ? (this.bytesWindow * 8) / dt / 1e6 : 0;
      this.bytesWindow = 0;
      this.lastByteTs = now;

      let loss = 0;
      if (this.pc) {
        try {
          const stats = await this.pc.getStats();
          stats.forEach((r) => {
            if (r.type === "inbound-rtp" && "packetsLost" in r) {
              const lost = Number(r.packetsLost ?? 0);
              const received = Number((r as RTCInboundRtpStreamStats).packetsReceived ?? 1);
              loss = (lost / Math.max(1, lost + received)) * 100;
            }
          });
        } catch {
          /* ignore */
        }
      }

      this.cbs.onMeters?.({
        rttMs: this.rttMs,
        bitrateMbps: mbps,
        clockOffsetMs: this.offsetMs,
        lossPct: loss,
        bufferedAmount: this.dataDc?.bufferedAmount ?? 0,
        linkType: this.linkType,
      });
    }, 500);
  }

  async publishStream(stream: MediaStream) {
    if (!this.pc) return;
    this.localStream = stream;
    let needRenegotiate = false;
    for (const track of stream.getTracks()) {
      const sender =
        this.pc.getSenders().find((s) => s.track?.kind === track.kind) ??
        this.pc
          .getTransceivers()
          .find((t) => (t.sender.track?.kind ?? t.receiver.track?.kind) === track.kind)
          ?.sender;
      if (sender) {
        await sender.replaceTrack(track);
        // Ensure direction allows sending after we attach a track.
        const transceiver = this.pc.getTransceivers().find((t) => t.sender === sender);
        if (transceiver && transceiver.direction === "recvonly") {
          transceiver.direction = "sendrecv";
          needRenegotiate = true;
        }
        this.log(`replaced ${track.kind} track`);
      } else {
        this.pc.addTrack(track, stream);
        needRenegotiate = true;
        this.log(`added ${track.kind} track (will renegotiate)`);
      }
    }
    // Drop outbound audio if the new mix has none (mute / clear patch).
    if (stream.getAudioTracks().length === 0) {
      for (const sender of this.pc.getSenders()) {
        if ((sender.track?.kind ?? this.pc.getTransceivers().find((t) => t.sender === sender)?.receiver.track.kind) === "audio") {
          await sender.replaceTrack(null);
        }
      }
    }
    if (needRenegotiate && this.pc.signalingState === "stable") {
      await this.makeOffer(true);
    }
  }

  /** Soft mute: keep capture, stop sending audio to peer. */
  setOutboundAudioMuted(muted: boolean) {
    for (const sender of this.pc?.getSenders() ?? []) {
      if (sender.track?.kind === "audio") {
        sender.track.enabled = !muted;
      }
    }
    this.localStream?.getAudioTracks().forEach((t) => {
      t.enabled = !muted;
    });
  }

  /** Hard clear: remove audio from the peer connection. */
  async clearOutboundAudio() {
    if (!this.pc) return;
    for (const sender of this.pc.getSenders()) {
      if (sender.track?.kind === "audio") {
        await sender.replaceTrack(null);
      }
    }
    this.localStream?.getAudioTracks().forEach((t) => {
      t.stop();
      this.localStream?.removeTrack(t);
    });
  }

  async setVideoBitrate(kbps: number) {
    if (!this.pc) return;
    for (const sender of this.pc.getSenders()) {
      if (sender.track?.kind !== "video") continue;
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      params.encodings[0].maxBitrate = kbps * 1000;
      await sender.setParameters(params);
    }
  }

  async sendFile(file: File, onProgress?: (sent: number, total: number) => void) {
    const dc = this.dataDc;
    if (!dc || dc.readyState !== "open") throw new Error("data channel not open");
    const transferId = crypto.randomUUID();
    const chunkSize = 16 * 1024;
    const highWater = 256 * 1024;

    const start: DataChannelHeader = {
      kind: "file-start",
      transferId,
      name: file.name,
      size: file.size,
      mime: file.type || "application/octet-stream",
      chunkSize,
    };
    dc.send(JSON.stringify(start));

    let offset = 0;
    let index = 0;
    while (offset < file.size) {
      while (dc.bufferedAmount > highWater) {
        const bp: DataChannelHeader = {
          kind: "backpressure",
          bufferedAmount: dc.bufferedAmount,
          highWater,
        };
        dc.send(JSON.stringify(bp));
        await new Promise((r) => setTimeout(r, 20));
      }
      const slice = file.slice(offset, offset + chunkSize);
      const buf = await slice.arrayBuffer();
      const header: DataChannelHeader = {
        kind: "file-chunk",
        transferId,
        index,
        offset,
        byteLength: buf.byteLength,
      };
      dc.send(JSON.stringify(header));
      dc.send(buf);
      this.bytesWindow += buf.byteLength;
      offset += buf.byteLength;
      index++;
      onProgress?.(offset, file.size);
    }

    // Simple checksum placeholder (size-based tag)
    const end: DataChannelHeader = {
      kind: "file-end",
      transferId,
      checksum: `size:${file.size}`,
    };
    dc.send(JSON.stringify(end));
  }

  close() {
    if (this.metersTimer) window.clearInterval(this.metersTimer);
    this.chatDc?.close();
    this.controlDc?.close();
    this.dataDc?.close();
    this.pc?.close();
    this.ws?.close();
    this.localStream?.getTracks().forEach((t) => t.stop());
    this.remoteStream = null;
    this.cbs.onRemoteStream?.(null);
    this.setPhase("idle");
  }
}
