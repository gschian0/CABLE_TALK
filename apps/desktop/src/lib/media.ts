import type { AudioSourceDesc, VideoResolutionPreset, VideoSourceDesc } from "@cable-talk/protocol";
import { VIDEO_PRESETS } from "@cable-talk/protocol";

export async function enumerateAudioSources(): Promise<AudioSourceDesc[]> {
  const devices = await navigator.mediaDevices.enumerateDevices();
  const mics = devices
    .filter((d) => d.kind === "audioinput")
    .map((d, i) => ({
      id: `mic:${d.deviceId || i}`,
      label: d.label || `Microphone ${i + 1}`,
      kind: "mic" as const,
      channels: 2,
      deviceId: d.deviceId,
    }));

  // Virtual / system buses — capture via getDisplayMedia (Windows) or documented stub
  const system: AudioSourceDesc[] = [
    {
      id: "system:loopback",
      label: "System / loopback (display capture)",
      kind: "system",
      channels: 2,
    },
    {
      id: "bus:send-a",
      label: "Bus A (routed mix)",
      kind: "bus",
      channels: 2,
    },
    {
      id: "bus:send-b",
      label: "Bus B (routed mix)",
      kind: "bus",
      channels: 2,
    },
  ];

  return [...mics, ...system];
}

export async function enumerateVideoSources(): Promise<VideoSourceDesc[]> {
  const devices = await navigator.mediaDevices.enumerateDevices();
  const cams = devices
    .filter((d) => d.kind === "videoinput")
    .map((d, i) => ({
      id: `camera:${d.deviceId || i}`,
      label: d.label || `Camera ${i + 1}`,
      kind: "camera" as const,
      deviceId: d.deviceId,
    }));

  return [
    ...cams,
    { id: "screen:display", label: "Entire screen", kind: "display" },
    { id: "screen:window", label: "Window capture", kind: "window" },
  ];
}

export async function captureAudioSource(source: AudioSourceDesc): Promise<MediaStream> {
  if (source.kind === "mic") {
    return navigator.mediaDevices.getUserMedia({
      audio: source.deviceId
        ? { deviceId: { exact: source.deviceId }, channelCount: source.channels }
        : { channelCount: source.channels },
      video: false,
    });
  }

  if (source.kind === "system") {
    // Windows: Chromium/WebView2 getDisplayMedia can include systemAudio
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: {
          // Chromium/WebView2: request system/loopback audio with the display surface
          ...( { systemAudio: "include" } as Record<string, string> ),
        } as MediaTrackConstraints,
      });
      // Drop video track for audio-only patch send; caller may keep preview
      return stream;
    } catch (e) {
      throw new Error(
        `System audio capture failed (${e}). On Windows use display capture with system audio. On macOS use BlackHole / ScreenCaptureKit — see README.`
      );
    }
  }

  // Bus: silent oscillator placeholder until user routes into it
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
  const dims =
    resolution === "source" ? undefined : VIDEO_PRESETS[resolution];

  if (source.kind === "camera") {
    return navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        deviceId: source.deviceId ? { exact: source.deviceId } : undefined,
        width: dims ? { ideal: dims.width } : undefined,
        height: dims ? { ideal: dims.height } : undefined,
      },
    });
  }

  const stream = await navigator.mediaDevices.getDisplayMedia({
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
