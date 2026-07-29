import type { AudioSourceDesc, VideoResolutionPreset, VideoSourceDesc } from "@cable-talk/protocol";
import { VIDEO_PRESETS } from "@cable-talk/protocol";

function requireMediaDevices(): MediaDevices {
  const md = navigator.mediaDevices;
  if (!md?.getUserMedia) {
    throw new Error(
      "Camera/mic APIs unavailable. On macOS, allow Camera & Microphone for CABLE TALK in System Settings → Privacy & Security, then restart the app."
    );
  }
  return md;
}

export async function enumerateAudioSources(): Promise<AudioSourceDesc[]> {
  const md = navigator.mediaDevices;
  let mics: AudioSourceDesc[] = [];
  if (md?.enumerateDevices) {
    try {
      const devices = await md.enumerateDevices();
      mics = devices
        .filter((d) => d.kind === "audioinput")
        .map((d, i) => ({
          id: `mic:${d.deviceId || i}`,
          label: d.label || `Microphone ${i + 1}`,
          kind: "mic" as const,
          channels: 2,
          deviceId: d.deviceId || undefined,
        }));
    } catch {
      /* permission / WebView limits — fall through to default */
    }
  }
  if (mics.length === 0) {
    mics = [
      {
        id: "mic:default",
        label: "Default microphone",
        kind: "mic",
        channels: 2,
      },
    ];
  }

  const system: AudioSourceDesc[] = [
    {
      id: "system:loopback",
      label: "System / loopback (display capture)",
      kind: "system",
      channels: 2,
    },
    {
      id: "bus:send-a",
      label: "Bus A (silent placeholder)",
      kind: "bus",
      channels: 2,
    },
    {
      id: "bus:send-b",
      label: "Bus B (silent placeholder)",
      kind: "bus",
      channels: 2,
    },
  ];

  return [...mics, ...system];
}

export async function enumerateVideoSources(): Promise<VideoSourceDesc[]> {
  const md = navigator.mediaDevices;
  let cams: VideoSourceDesc[] = [];
  if (md?.enumerateDevices) {
    try {
      const devices = await md.enumerateDevices();
      cams = devices
        .filter((d) => d.kind === "videoinput")
        .map((d, i) => ({
          id: `camera:${d.deviceId || i}`,
          label: d.label || `Camera ${i + 1}`,
          kind: "camera" as const,
          deviceId: d.deviceId || undefined,
        }));
    } catch {
      /* fall through */
    }
  }
  // Always offer a default camera so Connect route can prompt for permission.
  if (cams.length === 0) {
    cams = [{ id: "camera:default", label: "Default camera", kind: "camera" }];
  }

  return [
    ...cams,
    { id: "screen:display", label: "Entire screen", kind: "display" },
    { id: "screen:window", label: "Window capture", kind: "window" },
  ];
}

export async function captureAudioSource(source: AudioSourceDesc): Promise<MediaStream> {
  const md = requireMediaDevices();
  if (source.kind === "mic") {
    return md.getUserMedia({
      audio: source.deviceId
        ? { deviceId: { ideal: source.deviceId }, channelCount: source.channels }
        : { channelCount: source.channels },
      video: false,
    });
  }

  if (source.kind === "system") {
    try {
      if (!md.getDisplayMedia) {
        throw new Error("getDisplayMedia is not supported in this WebView");
      }
      const stream = await md.getDisplayMedia({
        video: true,
        audio: {
          ...( { systemAudio: "include" } as Record<string, string> ),
        } as MediaTrackConstraints,
      });
      return stream;
    } catch (e) {
      throw new Error(
        `System audio capture failed (${e}). On Windows use display capture with system audio. On macOS use BlackHole / ScreenCaptureKit — see README.`
      );
    }
  }

  const ctx = new AudioContext();
  const dest = ctx.createMediaStreamDestination();
  const gain = ctx.createGain();
  gain.gain.value = 0;
  gain.connect(dest);
  return dest.stream;
}

export async function captureVideoSource(
  source: VideoSourceDesc,
  resolution: VideoResolutionPreset
): Promise<MediaStream> {
  const md = requireMediaDevices();
  const dims =
    resolution === "source" ? undefined : VIDEO_PRESETS[resolution];

  if (source.kind === "camera") {
    try {
      return await md.getUserMedia({
        audio: false,
        video: {
          ...(source.deviceId ? { deviceId: { ideal: source.deviceId } } : {}),
          ...(dims
            ? {
                width: { ideal: dims.width },
                height: { ideal: dims.height },
              }
            : {}),
        },
      });
    } catch (e) {
      // Retry unconstrained — exact resolution / device often fails on Mac WebView.
      try {
        return await md.getUserMedia({ audio: false, video: true });
      } catch (e2) {
        throw new Error(
          `Camera failed (${e2}). Allow Camera for CABLE TALK in System Settings → Privacy & Security → Camera, then restart.`
        );
      }
    }
  }

  if (!md.getDisplayMedia) {
    throw new Error(
      "Screen capture is not available in macOS WKWebView. Use a camera source, or capture from the Windows peer."
    );
  }

  const stream = await md.getDisplayMedia({
    video: dims
      ? { width: dims.width, height: dims.height }
      : true,
    audio: false,
  });
  return stream;
}

/** Mix multiple audio streams into one outbound track (simple patch sum). */
export async function mixAudioStreams(streams: MediaStream[]): Promise<MediaStream> {
  const ctx = new AudioContext();
  const dest = ctx.createMediaStreamDestination();
  for (const s of streams) {
    const src = ctx.createMediaStreamSource(s);
    src.connect(dest);
  }
  return dest.stream;
}
