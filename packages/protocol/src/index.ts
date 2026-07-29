/** Shared CABLE_TALK protocol types and schemas */

export const PROTOCOL_VERSION = 1;
export const SERVICE_TYPE = "_cabletalk._tcp.local";
export const DEFAULT_SIGNALING_PORT = 7842;

export type PeerRole = "host" | "guest";

export type LinkType = "thunderbolt" | "ethernet" | "wifi" | "unknown";

export interface PeerInfo {
  id: string;
  name: string;
  host: string;
  port: number;
  role?: PeerRole;
}

export interface PairingOffer {
  code: string;
  hostName: string;
  peerId: string;
  port: number;
}

/** Signaling messages (WebSocket JSON) */
export type SignalingMessage =
  | { type: "hello"; peerId: string; name: string; role: PeerRole }
  | { type: "ready"; peerId: string }
  | { type: "offer"; sdp: string; from: string }
  | { type: "answer"; sdp: string; from: string }
  | { type: "ice"; candidate: string; sdpMid: string | null; sdpMLineIndex: number | null; from: string }
  | { type: "pair"; code: string; from: string }
  | { type: "pair-ok"; from: string }
  | { type: "pair-fail"; reason: string }
  | { type: "bye"; from: string }
  | { type: "error"; message: string };

/** DataChannel names */
export const CHANNELS = {
  chat: "chat",
  data: "data",
  control: "control",
} as const;

export type ChannelName = (typeof CHANNELS)[keyof typeof CHANNELS];

/** Chat messages on reliable ordered DataChannel */
export type ChatMessage =
  | { kind: "text"; id: string; from: string; text: string; ts: number }
  | { kind: "typing"; from: string; typing: boolean }
  | { kind: "presence"; from: string; name: string; online: boolean };

/** Control channel: clock sync + stream metadata + session */
export type ControlMessage =
  | ClockSyncMessage
  | TimedContentMessage
  | StreamMetaMessage
  | SessionControlMessage
  | RouteAnnounceMessage;

export type ClockSyncMessage =
  | { kind: "clock-ping"; t0: number; seq: number }
  | { kind: "clock-pong"; t0: number; t1: number; seq: number }
  | { kind: "clock-follow"; offsetMs: number; rttMs: number; seq: number };

export type TimedContentMessage =
  | { kind: "timed-play"; pts: number; label: string; payload?: string }
  | { kind: "timed-mark"; pts: number; label: string }
  | { kind: "timed-cancel"; label: string };

export type StreamMetaMessage =
  | {
      kind: "stream-meta";
      streamId: string;
      media: "audio" | "video" | "data";
      label: string;
      channels?: number;
      sampleRate?: number;
      width?: number;
      height?: number;
      bitrateKbps?: number;
    }
  | { kind: "stream-close"; streamId: string };

export type SessionControlMessage =
  | { kind: "session-start"; sessionId: string; t0: number }
  | { kind: "mute"; track: "audio" | "video"; muted: boolean }
  | { kind: "link-hint"; linkType: LinkType };

export type RouteAnnounceMessage = {
  kind: "route-announce";
  routes: Array<{
    id: string;
    source: string;
    destination: "remote" | "local-preview";
    media: "audio" | "video";
    enabled: boolean;
  }>;
};

/** Timed envelope for data/media events */
export interface ContentEnvelope<T = unknown> {
  pts: number;
  seq: number;
  type: string;
  payload: T;
}

/** Binary data channel framing (JSON header + binary chunks) */
export type DataChannelHeader =
  | {
      kind: "file-start";
      transferId: string;
      name: string;
      size: number;
      mime: string;
      chunkSize: number;
      checksum?: string;
    }
  | {
      kind: "file-chunk";
      transferId: string;
      index: number;
      offset: number;
      byteLength: number;
    }
  | {
      kind: "file-end";
      transferId: string;
      checksum: string;
    }
  | {
      kind: "stream-start";
      streamId: string;
      label: string;
      reliable: boolean;
    }
  | {
      kind: "stream-end";
      streamId: string;
    }
  | {
      kind: "backpressure";
      bufferedAmount: number;
      highWater: number;
    };

export interface StreamMeters {
  rttMs: number;
  bitrateMbps: number;
  clockOffsetMs: number;
  lossPct: number;
  bufferedAmount: number;
  linkType: LinkType;
}

export type VideoResolutionPreset = "720p" | "1080p" | "1440p" | "source";

export const VIDEO_PRESETS: Record<
  Exclude<VideoResolutionPreset, "source">,
  { width: number; height: number }
> = {
  "720p": { width: 1280, height: 720 },
  "1080p": { width: 1920, height: 1080 },
  "1440p": { width: 2560, height: 1440 },
};

export interface AudioSourceDesc {
  id: string;
  label: string;
  kind: "mic" | "system" | "app" | "bus";
  channels: number;
  deviceId?: string;
}

export interface VideoSourceDesc {
  id: string;
  label: string;
  kind: "camera" | "screen" | "window" | "display";
  deviceId?: string;
}

export interface AudioRoute {
  id: string;
  sourceId: string;
  channelMask: number; // bit mask of channels to send
  sendToRemote: boolean;
  gainDb: number;
}

export interface VideoRoute {
  id: string;
  sourceId: string;
  destination: "local-preview" | "remote";
  resolution: VideoResolutionPreset;
  bitrateKbps: number;
  enabled: boolean;
}

export function createEnvelope<T>(
  type: string,
  payload: T,
  pts: number,
  seq: number
): ContentEnvelope<T> {
  return { pts, seq, type, payload };
}

export function parseJsonMessage<T>(raw: string): T {
  return JSON.parse(raw) as T;
}
