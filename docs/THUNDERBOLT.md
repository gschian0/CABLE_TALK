# Thunderbolt / USB4 direct link

Primary path for lowest jitter: **2019 MacBook Pro (Thunderbolt 3)** ↔ **HP OmniBook Ultra 14 (Thunderbolt 4)** using a USB4 / USB‑C 8K cable.

CABLE TALK does not require a special “Thunderbolt API”. When both OSes expose a network interface over the cable (Thunderbolt Bridge / Thunderbolt networking), WebRTC ICE gathers **host** candidates on that interface — often `169.254.x.x` link‑local — and prefers them automatically (no public STUN/TURN configured).

Wi‑Fi LAN remains the fallback if the bridge is down.

## macOS — Thunderbolt Bridge

1. Connect the cable to a Thunderbolt 3 port on the 2019 MacBook Pro.
2. Open **System Settings → Network**.
3. Look for **Thunderbolt Bridge** (or create one: `…` → Manage Virtual Interfaces → Thunderbolt Bridge, add Thunderbolt interfaces).
4. Ensure the bridge is active. Note the IPv4 address (often self‑assigned `169.254.x.x`, or a manual private subnet you configure).
5. Optional for stable sync:
   - Assign static IPs on both ends of the same `/24` (e.g. Mac `192.168.77.1`, Windows `192.168.77.2`).
   - Turn Wi‑Fi off while measuring A/V jitter so traffic stays on the cable.
6. Allow incoming connections for **CABLE TALK** / Node if the firewall prompts (signaling port **7842/tcp**).

### Verify

```bash
ifconfig | grep -A4 bridge
ping <windows-link-local-or-static-ip>
```

## Windows — Thunderbolt networking (OmniBook)

1. Install / update **Intel Thunderbolt** software and firmware from HP/Intel if prompted when plugging the cable.
2. Approve the Thunderbolt device connection (User Account Control / Thunderbolt security popup) — set to **Always Connect** for your cable/dock peer.
3. Open **Settings → Network & Internet → Advanced network settings** and find a new Ethernet‑like adapter (Thunderbolt / USB4 networking).
4. Confirm it has an IPv4 address (`169.254.x.x` or your static subnet).
5. Windows Defender Firewall: allow **CABLE TALK** private networks, or open TCP **7842** for signaling on private profiles.
6. Optional: disable Wi‑Fi while testing the tether so ICE does not prefer a slower path.

### Verify

```powershell
Get-NetIPAddress -AddressFamily IPv4 | Format-Table InterfaceAlias, IPAddress
ping <mac-link-local-or-static-ip>
```

In the CABLE TALK UI, **Local addresses** should show a row tagged `thunderbolt-or-link-local` when `169.254.*` is present. Session meters show `link: thunderbolt` when a link‑local ICE candidate is seen.

## ICE / app behavior

- Signaling: `ws://<peer-ip>:7842` (host listens on all interfaces).
- ICE servers: empty list (host candidates only) — ideal for Thunderbolt Bridge and same‑LAN.
- If connect fails: confirm ping works on the cable IPs, then join using that IP explicitly (mDNS may not cross all Thunderbolt setups until both stacks advertise).

## Tuning tips

- Prefer the cable IP in the Join field when both Wi‑Fi and Thunderbolt are up.
- For heavy video (1080p/1440p) or multichannel audio, keep Wi‑Fi off on both machines.
- Optional OS tuning (advanced): raise MTU on the Thunderbolt adapters if both sides agree; leave default if unsure.
- Do not use a charge‑only USB‑C cable — it must support USB4/Thunderbolt data.

## Fallback

Same Wi‑Fi SSID / LAN is enough for chat and light A/V. Use the cable when you need tighter clock sync or high bitrate streams.
