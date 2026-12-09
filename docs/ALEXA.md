# Merging Alexa devices (research notes)

## Can we read/control Alexa devices at all?
- **Official Alexa Smart Home Skill API**: wrong direction. It lets Alexa control devices *we* host; it gives no way to list or control devices that other skills (Hubitat, Hue, Kasa...) expose to an account.
- **Unofficial Alexa web/app API**: the only way to enumerate and toggle an account's smart home entities. Used by `alexa-remote2` (npm, powers ioBroker/Node-RED) and Home Assistant's `alexa_media_player`. It needs an Amazon login cookie (via `alexa-cookie2` proxy login incl. 2FA/captcha), and community reports say sessions expire and need periodic re-login. Not supported by Amazon; can break without notice.
- **Home Assistant as a middleman** doesn't change this: it relies on the same unofficial login for Alexa.

## Recommendation
1. **Prefer direct local providers over Alexa.** Hue (local CLIP v2), Smart Life/Tuya (LAN) and Hubitat are stable and fast. Use Alexa only for devices that exist nowhere else (Echo-built-in Zigbee/Matter devices, cloud-only brands).
2. **Treat Alexa as a last-resort provider** (`type: "alexa"`, read-mostly), built on `alexa-remote2`, with the auth cookie stored outside git (`data/`), and a visible "Alexa login expired" error in the Log page.
3. Hubitat devices exposed to Alexa are **already in the UI**, so the Alexa copies are pure duplicates.

## De-duplication design (provider-agnostic)
Identity is resolved in layers; the first that matches wins:
1. **Origin filter (automatic):** drop Alexa entities that came from the Hubitat skill. Needs a one-time discovery dump of the user's Alexa entities to confirm which field identifies the source skill/manufacturer. Not verified yet.
2. **Explicit links (config):** `"links": [{"keep":"hubitat:12","drop":"alexa:amzn1.alexa.endpoint.xxx"}]`, always honored.
3. **Suggestions, never silent merges:** same normalized name + room => shown in a "possible duplicates" list for one-click confirm (which writes a link).

A merged device keeps `sources[]` in priority order (e.g. hubitat, then alexa); state and commands go to the highest-priority healthy source, falling back to the next. The Log page records which source handled a command.

## Next step
Build the Alexa provider in `dump` mode first (log the raw entity list), then finalize layer 1 from real data.
