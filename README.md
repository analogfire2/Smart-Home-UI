# Smart Home UI

A tiny, phone-first web UI for toggling smart home lights and switches, built to run on a Raspberry Pi 3.
Hubitat is the first integration; others plug in through a provider interface.

- Compact tiles; the icon glows when the device is on
- Sort: A–Z / on first / off first. Filter: All / On / Off. Search.
- Group by Hubitat room, with a per-room "all on / all off"
- Live updates over Server-Sent Events, optimistic toggles, settings remembered per phone
- Zero npm dependencies (Node 18+)

## Setup (Pi)

1. In Hubitat: **Apps > Add Built-In App > Maker API**. Select the devices to expose, note the **App ID** and **access token**.
2. On the Pi (Node 18+; `curl -fsSL https://deb.nodesource.com/setup_20.x | sudo bash - && sudo apt install -y nodejs`):
   ```bash
   git clone <this repo> smart-home-ui && cd smart-home-ui
   cp config.example.json config.json   # edit url (or host), appId, accessToken
   npm start
   ```
3. Open `http://<pi-ip>:8080` on your phone (Add to Home Screen for an app-like launch).
4. Autostart: edit paths in `deploy/smart-home-ui.service`, then
   `sudo cp deploy/smart-home-ui.service /etc/systemd/system/ && sudo systemctl enable --now smart-home-ui`.

Optional instant updates: in Maker API set *URL to POST device events to* = `http://<pi-ip>:8080/api/webhook/hubitat`. Without it the server polls every 5 s.

`url` is the hub origin, e.g. `https://hubitat.example.net`. For a plain LAN hub use `"host": "192.168.1.50"` instead (http).

Try the UI without a hub: set `"providers":[{"type":"mock"}]`.

## Other integrations

Add any of these to `providers` in `config.json` (see `config.example.json`). Each is optional; remove the ones you don't use.

**Philips Hue** (local, bridge v2). Press the round link button on the bridge, then run
`node tools/hue-pair.js <bridge-ip>` and paste the printed `appKey`. Rooms come from the bridge.

**TP-Link Kasa** (local, no cloud). Set `"discover": true` to find devices on the LAN, and/or list IPs under `devices`
(give them DHCP reservations). Plugs, switches/dimmers, power strips (one tile per outlet) and bulbs are supported.
Limitation: only Kasa devices on the older local protocol. Devices on newer "KLAP" firmware and Tapo devices need
authenticated access and currently show as offline. Kasa has no rooms; assign them with the `rooms` map.

**Smart Life / Tuya** (cloud API; polls every 30 s to respect Tuya quotas).
1. Create a Cloud project at iot.tuya.com (Smart Home, your data center) and copy the Access ID and Secret.
2. Project > Devices > *Link Tuya App Account*, scan the QR with the Smart Life app, and copy the linked account's **UID**.
3. Make sure the project is subscribed to the *IoT Core* and device control APIs.
Multi-gang switches appear as one tile per gang. Rooms: use the `rooms` map.

**Smart Life / Tuya, local (recommended): the Setup tab.** Controls devices directly over your LAN (no cloud at run time, fast)
using [TinyTuya](https://github.com/jasonacox/tinytuya). One-time prerequisites on the Pi:
```bash
cd ~/smart-home-ui && python3 -m venv .venv && .venv/bin/pip install tinytuya
sudo systemctl restart smart-home-ui
```
Then open the **Setup** tab (PIN `1776` by default; change it with `"setupPin": "xxxx"` in `config.json`; 5 wrong tries lock the
wizard for 5 minutes). It walks through: (1) fetch your devices and their local keys from the Tuya cloud project (Access Secret is
used once, never stored), (2) pick devices, names and rooms, (3) find them on the network (enter your IoT VLAN's range, e.g.
`172.16.21.0/24`; the Pi needs TCP 6668 access to it), (4) toggle each one to confirm, (5) save. Keys live in `data/tuya-devices.json`
(mode 600) and are never sent to the browser. Re-run the wizard if you re-pair a device in the Smart Life app (its key changes).
Tuya devices accept one local connection at a time, so the server connects briefly on each 10 s poll instead of holding it open.

**Rooms and duplicates.** Any provider accepts `"rooms": {"<device name or id>": "Room"}`. If the same physical device
appears in two providers (for example Hue bulbs that Hubitat also exposes), list the copy you don't want under the
top-level `"hide"` array, using the id from `http://<pi-ip>:8080/api/devices`.

## Architecture

```
phone browser ──HTTP/SSE──> server.js ──> provider registry ──> hubitat.js  (Maker API)
                                                              ├─> (tplink / hue / ...)
```
Every provider returns normalized devices (`id, name, room, type, on, online`) and implements `list()` and `setPower()`
(see `src/providers/base.js`). Device ids are namespaced `provider:nativeId`, so several hubs/vendors coexist.
The UI only knows the normalized model. To add an integration: write `src/providers/<name>.js`, register it in `src/providers/index.js`, add an entry to `config.json`.

## Integration research notes

| Target | Best route |
|---|---|
| Hubitat | Maker API (documented REST, token auth, optional event POST). Chosen over the undocumented `/eventsocket` websocket for stability. Rooms: `room` field on newer firmware, else `/hub2/roomsList` (undocumented, so isolated and optional). |
| TP-Link Kasa | Local LAN protocol via the `tplink-smarthome-api` npm package; Tapo uses a different (KLAP) protocol, e.g. `tapo` packages. |
| Philips Hue | Local Hue Bridge CLIP v2 REST API (`/clip/v2/resource/light`, SSE event stream). |
| Alexa | No public local device-control API; see `docs/ALEXA.md`. Practical route: expose Alexa-linked devices through Hubitat or Home Assistant and let this app talk to that. |

Security: no authentication, intended for your LAN only. Don't port-forward it. Keep `config.json` (token) out of git (already ignored).

## Next steps
Dimmer sliders (`level` is already carried), color, scenes, PWA manifest, optional PIN.
