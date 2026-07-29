import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type {
  AudioSourceDesc,
  ChatMessage,
  ControlMessage,
  LinkType,
  StreamMeters,
  VideoResolutionPreset,
  VideoSourceDesc,
} from "@cable-talk/protocol";
import { CableSession, type SessionPhase } from "./lib/session";
import {
  captureAudioSource,
  captureVideoSource,
  enumerateAudioSources,
  enumerateVideoSources,
  mixAudioStreams,
} from "./lib/media";

interface Identity {
  peer_id: string;
  name: string;
  pairing_code: string | null;
  host_running: boolean;
  host_port: number;
}

interface DiscoveredPeer {
  id: string;
  name: string;
  host: string;
  port: number;
  fullname: string;
}

interface LocalAddress {
  ip: string;
  iface: string;
  is_link_local: boolean;
  is_private: boolean;
  is_thunderbolt: boolean;
  hint: string;
}

interface AudioStrip {
  sourceId: string;
  sendToRemote: boolean;
  gainDb: number;
}

interface VideoRouteState {
  sourceId: string;
  destination: "local-preview" | "remote";
  resolution: VideoResolutionPreset;
  bitrateKbps: number;
  enabled: boolean;
}

const emptyMeters: StreamMeters = {
  rttMs: 0,
  bitrateMbps: 0,
  clockOffsetMs: 0,
  lossPct: 0,
  bufferedAmount: 0,
  linkType: "unknown",
};

export default function App() {
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [identityError, setIdentityError] = useState<string | null>(null);
  const [peers, setPeers] = useState<DiscoveredPeer[]>([]);
  const [addrs, setAddrs] = useState<LocalAddress[]>([]);
  const [joinHost, setJoinHost] = useState("127.0.0.1");
  const [joinPort, setJoinPort] = useState(7842);
  const [joinCode, setJoinCode] = useState("");
  const [phase, setPhase] = useState<SessionPhase>("idle");
  const [chat, setChat] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [logs, setLogs] = useState<string[]>([]);
  const [meters, setMeters] = useState<StreamMeters>(emptyMeters);
  const [audioSources, setAudioSources] = useState<AudioSourceDesc[]>([]);
  const [videoSources, setVideoSources] = useState<VideoSourceDesc[]>([]);
  const [strips, setStrips] = useState<AudioStrip[]>([]);
  const [videoRoute, setVideoRoute] = useState<VideoRouteState>({
    sourceId: "",
    destination: "remote",
    resolution: "720p",
    bitrateKbps: 2500,
    enabled: false,
  });
  const [transfer, setTransfer] = useState<string>("");
  const [timedFlash, setTimedFlash] = useState(false);
  const [timedLabel, setTimedLabel] = useState("");
  const [audioMuted, setAudioMuted] = useState(false);

  const sessionRef = useRef<CableSession | null>(null);
  const localVideoRef = useRef<HTMLVideoElement>(null);
  const remoteVideoRef = useRef<HTMLVideoElement>(null);
  const remoteAudioRef = useRef<HTMLAudioElement>(null);
  const audioStreamsRef = useRef<Map<string, MediaStream>>(new Map());
  const videoStreamRef = useRef<MediaStream | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const connected = phase === "connected";

  function attachRemoteMedia(stream: MediaStream | null) {
    const video = remoteVideoRef.current;
    const audio = remoteAudioRef.current;
    if (video) {
      video.srcObject = stream;
      video.muted = false;
      video.volume = 1;
      void video.play().catch(() => undefined);
    }
    if (audio) {
      // Dedicated audio element — WKWebView often won't play remote audio via <video> alone.
      const audioOnly = stream
        ? new MediaStream(stream.getAudioTracks())
        : null;
      audio.srcObject = audioOnly;
      audio.muted = false;
      audio.volume = 1;
      void audio.play().catch((e) => {
        setLogs((l) => [
          `remote audio blocked (${e}) — click Enable sound`,
          ...l,
        ].slice(0, 80));
      });
    }
    if (stream) {
      setLogs((l) => [
        `remote media a=${stream.getAudioTracks().length} v=${stream.getVideoTracks().length}`,
        ...l,
      ].slice(0, 80));
    }
  }

  async function enableRemoteSound() {
    const audio = remoteAudioRef.current;
    const video = remoteVideoRef.current;
    try {
      if (audio) {
        audio.muted = false;
        await audio.play();
      }
      if (video) {
        video.muted = false;
        await video.play();
      }
      setLogs((l) => ["remote sound enabled", ...l].slice(0, 80));
    } catch (e) {
      setLogs((l) => [`enable sound failed: ${e}`, ...l].slice(0, 80));
    }
  }

  const refreshIdentity = useCallback(async () => {
    try {
      const id = await invoke<Identity>("get_identity");
      setIdentity(id);
      setIdentityError(null);
      // Do NOT copy local pairing_code into the Join field — that makes guests
      // accidentally pair with their own code and get pair-fail.
    } catch (e) {
      const msg = String(e);
      const inBrowser = typeof window !== "undefined" && !("__TAURI_INTERNALS__" in window);
      setIdentityError(
        inBrowser
          ? "Open the CABLE TALK desktop window (npm run tauri:dev) — not the browser at localhost:1420."
          : `Failed to load identity: ${msg}`
      );
    }
  }, []);

  const refreshPeers = useCallback(async () => {
    try {
      await invoke("start_discovery");
      const list = await invoke<DiscoveredPeer[]>("list_discovered_peers");
      setPeers(list);
    } catch (e) {
      setLogs((l) => [`discovery: ${e}`, ...l].slice(0, 80));
    }
  }, []);

  const refreshAddrs = useCallback(async () => {
    const list = await invoke<LocalAddress[]>("get_local_addresses");
    setAddrs(list);
    const hint = await invoke<string>("classify_link_hint");
    setMeters((m) => ({ ...m, linkType: hint as LinkType }));
  }, []);

  useEffect(() => {
    void refreshIdentity();
    void refreshPeers();
    void refreshAddrs();
    const t = window.setInterval(() => {
      void refreshPeers();
      void refreshAddrs();
    }, 3000);
    return () => window.clearInterval(t);
  }, [refreshIdentity, refreshPeers, refreshAddrs]);

  useEffect(() => {
    void (async () => {
      try {
        const a = await enumerateAudioSources();
        const v = await enumerateVideoSources();
        setAudioSources(a);
        setVideoSources(v);
        setStrips(
          a.map((s) => ({
            sourceId: s.id,
            sendToRemote: s.kind === "mic",
            gainDb: 0,
          }))
        );
        if (v[0]) {
          setVideoRoute((r) => ({ ...r, sourceId: v[0].id }));
        }
      } catch (e) {
        setLogs((l) => [`media enum: ${e}`, ...l].slice(0, 80));
      }
    })();
  }, []);

  const linkBadge = useMemo(() => {
    if (addrs.some((a) => a.is_thunderbolt)) return "thunderbolt";
    if (addrs.some((a) => a.is_private && !a.is_link_local)) return "wifi";
    return meters.linkType === "thunderbolt" ? "unknown" : meters.linkType;
  }, [addrs, meters.linkType]);

  async function hostSession() {
    if (!identity) return;
    const port = await invoke<number>("host_session", { port: null });
    await refreshIdentity();
    const session = new CableSession(identity.peer_id, identity.name, "host", {
      onPhase: setPhase,
      onChat: (m) => setChat((c) => [...c, m]),
      onMeters: setMeters,
      onLog: (line) => setLogs((l) => [line, ...l].slice(0, 80)),
      onClock: (offsetMs, rttMs) =>
        setMeters((m) => ({ ...m, clockOffsetMs: offsetMs, rttMs })),
      onRemoteStream: attachRemoteMedia,
      onControl: onControlMessage,
      onDataProgress: (info) =>
        setTransfer(
          `${info.name}: ${Math.round((info.received / Math.max(1, info.total)) * 100)}%${
            info.done ? " done" : ""
          }`
        ),
    });
    sessionRef.current = session;
    session.setLanIps(
      addrs
        .filter((a) => a.is_private)
        .sort((a, b) => Number(a.is_link_local) - Number(b.is_link_local))
        .map((a) => a.ip)
    );
    session.setLinkType(linkBadge === "thunderbolt" ? "thunderbolt" : "wifi");
    await session.connect(`ws://127.0.0.1:${port}`);
    const lan = addrs.find((a) => a.is_private && !a.is_link_local)?.ip ?? "192.168.x.x";
    setLogs((l) => [
      `hosting — Join ${lan}:${port} with code ${identity.pairing_code ?? "?"}`,
      ...l,
    ]);
  }

  async function joinSession(host = joinHost, port = joinPort, code = joinCode) {
    if (!identity) return;
    if (!code.trim()) {
      setLogs((l) => ["enter the HOST pairing code first", ...l].slice(0, 80));
      return;
    }
    const session = new CableSession(identity.peer_id, identity.name, "guest", {
      onPhase: setPhase,
      onChat: (m) => setChat((c) => [...c, m]),
      onMeters: setMeters,
      onLog: (line) => setLogs((l) => [line, ...l].slice(0, 80)),
      onClock: (offsetMs, rttMs) =>
        setMeters((m) => ({ ...m, clockOffsetMs: offsetMs, rttMs })),
      onRemoteStream: attachRemoteMedia,
      onControl: onControlMessage,
      onDataProgress: (info) =>
        setTransfer(
          `${info.name}: ${Math.round((info.received / Math.max(1, info.total)) * 100)}%${
            info.done ? " done" : ""
          }`
        ),
    });
    sessionRef.current = session;
    session.setLanIps(
      addrs
        .filter((a) => a.is_private)
        .sort((a, b) => Number(a.is_link_local) - Number(b.is_link_local))
        .map((a) => a.ip)
    );
    session.setLinkType(linkBadge === "thunderbolt" ? "thunderbolt" : "wifi");
    setLogs((l) => [`joining ${host}:${port}…`, ...l].slice(0, 80));
    await session.connect(`ws://${host}:${port}`, code.trim());
  }

  function onControlMessage(msg: ControlMessage) {
    if (msg.kind === "timed-play") {
      const delay = msg.pts - (sessionRef.current?.cableNow() ?? Date.now());
      const fire = () => {
        setTimedLabel(msg.label);
        setTimedFlash(true);
        window.setTimeout(() => setTimedFlash(false), 800);
      };
      if (delay > 0) window.setTimeout(fire, delay);
      else fire();
    }
  }

  function sendChat() {
    const text = draft.trim();
    if (!text || !sessionRef.current) return;
    sessionRef.current.sendChat(text);
    setDraft("");
  }

  async function stopCapturedAudio() {
    for (const stream of audioStreamsRef.current.values()) {
      stream.getTracks().forEach((t) => t.stop());
    }
    audioStreamsRef.current.clear();
  }

  async function applyAudioPatch() {
    const session = sessionRef.current;
    if (!session) return;
    const enabled = strips.filter((s) => s.sendToRemote);
    const streams: MediaStream[] = [];
    for (const strip of enabled) {
      const src = audioSources.find((a) => a.id === strip.sourceId);
      if (!src) continue;
      let stream = audioStreamsRef.current.get(src.id);
      if (!stream || stream.getAudioTracks().every((t) => t.readyState === "ended")) {
        stream = await captureAudioSource(src);
        audioStreamsRef.current.set(src.id, stream);
      }
      stream.getAudioTracks().forEach((t) => {
        t.enabled = true;
      });
      streams.push(stream);
    }

    // Stop captures that are no longer routed
    for (const [id, stream] of [...audioStreamsRef.current.entries()]) {
      if (!enabled.some((s) => s.sourceId === id)) {
        stream.getTracks().forEach((t) => t.stop());
        audioStreamsRef.current.delete(id);
      }
    }

    if (streams.length === 0) {
      await session.clearOutboundAudio();
      setAudioMuted(false);
      setLogs((l) => ["audio patch cleared (mic off)", ...l].slice(0, 80));
      return;
    }

    const mixed = await mixAudioStreams(streams);
    const existingVideo = videoStreamRef.current?.getVideoTracks() ?? [];
    const out = new MediaStream([
      ...mixed.getAudioTracks(),
      ...existingVideo,
    ]);
    await session.publishStream(out);
    setAudioMuted(false);
    setLogs((l) => [`patched ${streams.length} audio source(s) → remote`, ...l].slice(0, 80));
  }

  function muteAudio(muted: boolean) {
    sessionRef.current?.setOutboundAudioMuted(muted);
    for (const stream of audioStreamsRef.current.values()) {
      stream.getAudioTracks().forEach((t) => {
        t.enabled = !muted;
      });
    }
    setAudioMuted(muted);
    setLogs((l) => [`audio ${muted ? "muted" : "unmuted"}`, ...l].slice(0, 80));
  }

  async function applyVideoRoute(override?: Partial<VideoRouteState>) {
    const session = sessionRef.current;
    const route = { ...videoRoute, ...override };
    if (!session || !route.sourceId) return;
    const src = videoSources.find((v) => v.id === route.sourceId);
    if (!src) return;

    if (!route.enabled) {
      videoStreamRef.current?.getTracks().forEach((t) => t.stop());
      videoStreamRef.current = null;
      if (localVideoRef.current) localVideoRef.current.srcObject = null;
      setVideoRoute((r) => ({ ...r, ...override, enabled: false }));
      setLogs((l) => ["video route disconnected", ...l]);
      return;
    }

    try {
      const stream = await captureVideoSource(src, route.resolution);
      videoStreamRef.current = stream;
      if (localVideoRef.current) {
        localVideoRef.current.srcObject = stream;
        void localVideoRef.current.play().catch(() => undefined);
      }
      setVideoRoute((r) => ({ ...r, ...override, enabled: true }));

      if (route.destination === "remote") {
        const audioTracks =
          session.localStream?.getAudioTracks() ??
          Array.from(audioStreamsRef.current.values()).flatMap((s) => s.getAudioTracks());
        const out = new MediaStream([...stream.getVideoTracks(), ...audioTracks]);
        await session.publishStream(out);
        await session.setVideoBitrate(route.bitrateKbps);
        setLogs((l) => [
          `video ${src.label} → remote @ ${route.resolution} / ${route.bitrateKbps} kbps`,
          ...l,
        ].slice(0, 80));
      } else {
        setLogs((l) => [`video ${src.label} → local preview`, ...l].slice(0, 80));
      }
    } catch (e) {
      setLogs((l) => [`video route failed: ${e}`, ...l].slice(0, 80));
    }
  }

  function fireTimed() {
    sessionRef.current?.scheduleTimed("SYNC MARK", 1500, "demo");
    setLogs((l) => ["scheduled timed-play +1.5s on shared clock", ...l]);
  }

  async function onPickFile(file: File | null) {
    if (!file || !sessionRef.current) return;
    await sessionRef.current.sendFile(file, (sent, total) => {
      setTransfer(`${file.name}: ${Math.round((sent / total) * 100)}%`);
    });
    setTransfer(`${file.name}: sent`);
  }

  function disconnect() {
    sessionRef.current?.close();
    sessionRef.current = null;
    void invoke("stop_host");
    setPhase("idle");
    void refreshIdentity();
  }

  if (!identity) {
    return (
      <div className="hero-connect">
        <div className="hero-card">
          <h1>
            CABLE <span>TALK</span>
          </h1>
          <p>{identityError ?? "Loading identity…"}</p>
          {identityError ? (
            <button type="button" onClick={() => void refreshIdentity()}>
              Retry
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  if (phase === "idle") {
    return (
      <div className="app">
        <header className="topbar">
          <div className="brand">
            CABLE <span>TALK</span>
            <small>mac ↔ windows fabric</small>
          </div>
          <div className="meters">
            <span>
              link <b>{linkBadge}</b>
            </span>
            <span>
              peer <b>{identity.name}</b>
            </span>
          </div>
        </header>
        <div className="hero-connect">
          <div className="hero-card stack">
            <h1>
              CABLE <span>TALK</span>
            </h1>
            <p>
              Pair over Thunderbolt Bridge or LAN. Chat, patch audio buses, route
              video, sync clocks, push binary streams.
            </p>

            <div className="stack">
              <div className="muted">Host pairing code</div>
              <div className="code">{identity.pairing_code ?? "------"}</div>
              <div className="row">
                <button className="primary" onClick={() => void hostSession()}>
                  Host session
                </button>
                <button
                  className="ghost"
                  onClick={async () => {
                    await invoke<string>("rotate_pairing_code");
                    await refreshIdentity();
                  }}
                >
                  Rotate code
                </button>
              </div>
            </div>

            <hr style={{ border: 0, borderTop: "1px solid var(--line)", margin: "0.5rem 0" }} />

            <div className="stack">
              <div className="muted">Join peer</div>
              <div className="row">
                <input
                  value={joinHost}
                  onChange={(e) => setJoinHost(e.target.value)}
                  placeholder="host IP"
                  style={{ flex: 1 }}
                />
                <input
                  value={joinPort}
                  type="number"
                  onChange={(e) => setJoinPort(Number(e.target.value))}
                  style={{ width: 90 }}
                />
              </div>
              <input
                value={joinCode}
                onChange={(e) => setJoinCode(e.target.value.toUpperCase())}
                placeholder="HOST pairing code"
              />
              <button className="primary" onClick={() => void joinSession()}>
                Join
              </button>
            </div>

            <div className="stack">
              <div className="muted">Discovered peers (mDNS)</div>
              <ul className="peer-list">
                {peers.length === 0 && <li className="muted">None yet — host on the other machine</li>}
                {peers.map((p) => (
                  <li key={p.id}>
                    <span>
                      {p.name}
                      <br />
                      <span className="muted">
                        {p.host}:{p.port}
                      </span>
                    </span>
                    <button
                      onClick={() => {
                        setJoinHost(p.host);
                        setJoinPort(p.port);
                      }}
                    >
                      Use IP
                    </button>
                  </li>
                ))}
              </ul>
            </div>

            <div className="stack">
              <div className="muted">Local addresses</div>
              <ul className="peer-list">
                {addrs.map((a) => (
                  <li key={`${a.iface}-${a.ip}`}>
                    <span>
                      {a.ip}{" "}
                      <span className="muted">
                        {a.iface} · {a.hint}
                      </span>
                    </span>
                    {a.is_thunderbolt ? (
                      <span className="status-pill on">Thunderbolt</span>
                    ) : a.is_link_local ? (
                      <span className="status-pill">APIPA</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          CABLE <span>TALK</span>
          <small>
            <span className="live-dot" /> {phase}
          </small>
        </div>
        <div className="meters">
          <span>
            RTT <b>{meters.rttMs.toFixed(1)} ms</b>
          </span>
          <span>
            clock <b>{meters.clockOffsetMs.toFixed(1)} ms</b>
          </span>
          <span>
            rate <b>{meters.bitrateMbps.toFixed(2)} Mbps</b>
          </span>
          <span>
            buf <b>{meters.bufferedAmount}</b>
          </span>
          <span>
            loss <b>{meters.lossPct.toFixed(1)}%</b>
          </span>
          <span>
            link <b>{meters.linkType}</b>
          </span>
          <button className="ghost" onClick={disconnect}>
            Disconnect
          </button>
        </div>
      </header>

      <div className={`workspace ${timedFlash ? "timed-flash" : ""}`}>
        {!connected && (
          <div className="panel stack" style={{ gridColumn: "1 / -1" }}>
            <h2>Waiting for peer</h2>
            <p className="muted">
              Chat, A/V, clock, and file transfer unlock after WebRTC connects.
              On the other machine: Join with this PC&apos;s LAN IP{" "}
              <b>{addrs.find((a) => a.is_private && !a.is_link_local)?.ip ?? "192.168.x.x"}</b>
              , port <b>7842</b>, and the pairing code. Session phase: <b>{phase}</b>.
            </p>
          </div>
        )}
        <aside className="panel stack">
          <h2>Chat</h2>
          <div className="chat-log">
            {chat.map((m) =>
              m.kind === "text" ? (
                <div className="chat-line" key={m.id}>
                  <span className="who">{m.from.slice(0, 6)}</span>
                  {m.text}
                </div>
              ) : null
            )}
          </div>
          <div className="row">
            <input
              style={{ flex: 1 }}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && sendChat()}
              placeholder="message"
              disabled={!connected}
            />
            <button onClick={sendChat} disabled={!connected}>
              Send
            </button>
          </div>

          <h2>Timed clock</h2>
          <p className="muted">
            Shared offset drives PTS envelopes. Fire a mark both sides hit together.
          </p>
          <button onClick={fireTimed} disabled={!connected}>
            Play at T+1.5s
          </button>
          {timedLabel && <div className="status-pill on">{timedLabel}</div>}

          <h2>Data stream</h2>
          <input
            ref={fileInputRef}
            type="file"
            hidden
            onChange={(e) => void onPickFile(e.target.files?.[0] ?? null)}
          />
          <button
            disabled={!connected}
            onClick={() => fileInputRef.current?.click()}
          >
            Send file
          </button>
          {transfer && <div className="muted">{transfer}</div>}
          <div className="meter-bar" title="data bufferedAmount">
            <i
              style={{
                width: `${Math.min(100, (meters.bufferedAmount / (256 * 1024)) * 100)}%`,
              }}
            />
          </div>
        </aside>

        <main className="panel stack">
          <h2>Live preview</h2>
          <div className="av-grid">
            <div className="video-box">
              <video ref={localVideoRef} autoPlay muted playsInline />
              <label>local</label>
            </div>
            <div className="video-box">
              <video ref={remoteVideoRef} autoPlay playsInline />
              <audio ref={remoteAudioRef} autoPlay />
              <label>remote</label>
            </div>
          </div>
          <div className="row">
            <button type="button" disabled={!connected} onClick={() => void enableRemoteSound()}>
              Enable remote sound
            </button>
            <span className="muted">
              Click if Windows audio is silent (macOS autoplay block).
            </span>
          </div>

          <div className="router stack">
            <h2>Video router</h2>
            <p className="muted">
              Route camera / screen / window across the cable. Choose send resolution
              and bitrate.
            </p>
            <div className="row">
              <select
                value={videoRoute.sourceId}
                onChange={(e) =>
                  setVideoRoute((r) => ({ ...r, sourceId: e.target.value }))
                }
                style={{ flex: 1 }}
              >
                {videoSources.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.label} ({v.kind})
                  </option>
                ))}
              </select>
              <select
                value={videoRoute.destination}
                onChange={(e) =>
                  setVideoRoute((r) => ({
                    ...r,
                    destination: e.target.value as VideoRouteState["destination"],
                  }))
                }
              >
                <option value="remote">→ remote</option>
                <option value="local-preview">local preview</option>
              </select>
            </div>
            <div className="row">
              <select
                value={videoRoute.resolution}
                onChange={(e) =>
                  setVideoRoute((r) => ({
                    ...r,
                    resolution: e.target.value as VideoResolutionPreset,
                  }))
                }
              >
                <option value="720p">720p</option>
                <option value="1080p">1080p</option>
                <option value="1440p">1440p</option>
                <option value="source">source</option>
              </select>
              <label className="toggle">
                bitrate
                <input
                  type="number"
                  value={videoRoute.bitrateKbps}
                  onChange={(e) =>
                    setVideoRoute((r) => ({
                      ...r,
                      bitrateKbps: Number(e.target.value),
                    }))
                  }
                  style={{ width: 90 }}
                />
                kbps
              </label>
            </div>
            <div className="row">
              <button
                className="primary"
                disabled={!connected}
                onClick={() => void applyVideoRoute({ enabled: true })}
              >
                Connect route
              </button>
              <button
                disabled={!connected}
                onClick={() => void applyVideoRoute({ enabled: false })}
              >
                Disconnect
              </button>
            </div>
          </div>
        </main>

        <aside className="panel stack">
          <h2>Audio patchbay</h2>
          <p className="muted">
            This panel only <b>sends Mac audio → Windows</b>. Hearing the other
            machine is automatic under Live preview (use{" "}
            <b>Enable remote sound</b> if silent). Bus A/B are silent placeholders
            — leave them unchecked unless you know you need them.
          </p>
          <div className="patchbay">
            {strips.map((strip) => {
              const src = audioSources.find((a) => a.id === strip.sourceId);
              return (
                <div className="strip" key={strip.sourceId}>
                  <div>
                    <div>{src?.label ?? strip.sourceId}</div>
                    <div className="muted">
                      {src?.kind} · {src?.channels ?? 2} ch
                      {src?.kind === "bus" ? " · silent until routed" : ""}
                    </div>
                  </div>
                  <label className="toggle">
                    <input
                      type="checkbox"
                      checked={strip.sendToRemote}
                      onChange={(e) =>
                        setStrips((all) =>
                          all.map((s) =>
                            s.sourceId === strip.sourceId
                              ? { ...s, sendToRemote: e.target.checked }
                              : s
                          )
                        )
                      }
                    />
                    send
                  </label>
                  <span className="muted">→ Windows</span>
                </div>
              );
            })}
          </div>
          <button className="primary" disabled={!connected} onClick={() => void applyAudioPatch()}>
            Apply patch → cable
          </button>
          <div className="row">
            <button
              disabled={!connected}
              onClick={() => muteAudio(!audioMuted)}
            >
              {audioMuted ? "Unmute" : "Mute"}
            </button>
            <button
              disabled={!connected}
              onClick={() => {
                setStrips((all) => all.map((s) => ({ ...s, sendToRemote: false })));
                void (async () => {
                  await stopCapturedAudio();
                  await sessionRef.current?.clearOutboundAudio();
                  setAudioMuted(false);
                  setLogs((l) => ["mic / patch stopped", ...l].slice(0, 80));
                })();
              }}
            >
              Stop audio
            </button>
          </div>
          <p className="muted">
            To send your Mac mic: check <b>Default microphone</b> (or a named mic) →
            Apply. Uncheck send + Apply, or Stop audio, to tear down outbound mic.
          </p>
          <p className="muted">
            Windows sends with their patchbay. On Mac you only need Enable remote
            sound — not Bus A/B.
          </p>

          <h2>Session log</h2>
          <div className="chat-log">
            {logs.map((line, i) => (
              <div className="chat-line muted" key={`${i}-${line}`}>
                {line}
              </div>
            ))}
          </div>
        </aside>
      </div>
    </div>
  );
}
