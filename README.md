# CABLE TALK

Mac ↔ Windows P2P sync fabric: chat, multichannel audio patchbay, video routing, shared media clock, and binary data streams over WebRTC. Optimized for a direct Thunderbolt / USB4 cable, with Wi‑Fi LAN as fallback.

## Hardware target

| Machine | Ports | Role |
|---------|-------|------|
| 2019 MacBook Pro | Thunderbolt 3 (USB‑C) | macOS peer |
| HP OmniBook Ultra 14 | 2× Thunderbolt 4 | Windows peer |
| Cable | USB4 / USB‑C 8K capable | Thunderbolt Bridge / link‑local |

## Repo layout

```
CABLE_TALK/
  apps/desktop/          # Tauri v2 + React + TypeScript UI
  crates/cable-core/     # Rust: signaling, mDNS, pairing, clock, framing
  packages/protocol/     # Shared TS protocol types
  README.md
  docs/THUNDERBOLT.md    # Direct-link setup (macOS + Windows)
```

Same codebase builds on Windows and macOS (`git pull` on a Mac cloud agent works).

## Prerequisites

### Windows (OmniBook — primary dev)

- Node.js 20+
- Rust stable (`rustup`) — ensure `%USERPROFILE%\.cargo\bin` is on `PATH`
- [Microsoft C++ Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/) (Desktop development with C++)
- WebView2 (usually preinstalled on Win11)

If `cargo` is installed but not found in a new shell:

```powershell
$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"
```

### macOS (follow-up / cloud agent)

- Xcode CLT
- Node 20+, Rust stable
- For system audio: [BlackHole](https://existential.audio/blackhole/) or ScreenCaptureKit loopback (browser APIs are limited)

## Run (Windows)

```powershell
cd C:\Users\gschi\Documents\CABLE_TALK
npm install
npm run tauri:dev
```

Frontend-only (no native shell):

```powershell
npm run protocol:build
npm run dev
```

Production build:

```powershell
npm run tauri:build
```

## Run (macOS)

```bash
git pull
npm install
npm run tauri:dev
# or
npm run tauri:build
```

## How to connect

1. Plug the USB4/USB‑C cable **or** join the same Wi‑Fi LAN.
2. Prefer Thunderbolt Bridge — see [docs/THUNDERBOLT.md](docs/THUNDERBOLT.md).
3. On one machine: **Host session** and share the pairing code.
4. On the other: enter the host’s link‑local / LAN IP (or pick an mDNS peer) + code → **Join**.
5. After ICE connects: use chat, audio patchbay, video router, timed clock, and file send.

Link‑local addresses look like `169.254.x.x` and are preferred automatically by host ICE candidates (no public STUN/TURN).

## What works

| Feature | Status |
|---------|--------|
| Local WebSocket signaling + pairing code | Yes |
| mDNS `_cabletalk._tcp` discovery | Yes (may need firewall allow) |
| WebRTC DataChannels: chat / control / data | Yes |
| Shared clock offset + timed “play at T” | Yes |
| File transfer w/ chunking + backpressure meter | Yes |
| Audio patchbay (mic + system/loopback + buses) | Yes (platform limits below) |
| Video router (camera/screen, 720p–1440p/source, bitrate) | Yes |
| Thunderbolt / link‑local preference | Documented + address hint UI |

### Platform audio notes

- **Windows**: System/loopback via `getDisplayMedia` with system audio included (WebView2/Chromium). Grant screen+audio when prompted.
- **macOS**: Browser loopback is limited. Use BlackHole as a virtual device, or ScreenCaptureKit in a future native path. UI labels this clearly.

## Dev notes for Mac cloud sync

1. Push/pull this repo; do not force‑push.
2. `apps/desktop` + `crates/cable-core` are cross‑platform.
3. First macOS build needs `xcode-select --install` and Rust.
4. Icons live under `apps/desktop/src-tauri/icons/`.

## Security

- Pairing code required before SDP/ICE relay on the host signaling server.
- Media is DTLS‑SRTP; data channels are DTLS. No cloud account. No TURN in v1 (LAN/cable only).
