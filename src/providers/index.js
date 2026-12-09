'use strict';
/** Registry: add a new integration by dropping a file here and listing it. */
const registry = {
  hubitat: require('./hubitat').HubitatProvider,
  mock: require('./mock').MockProvider,
  hue: require('./hue').HueProvider,           // Hue Bridge local CLIP v2 API
  tplink: require('./tplink').TpLinkProvider,  // Kasa, local legacy protocol
  tuya: require('./tuya').TuyaProvider,        // Smart Life / Tuya Cloud OpenAPI
  'tuya-local': require('./tuya_local').TuyaLocalProvider, // Smart Life / Tuya over the LAN (TinyTuya), set up in the Setup tab
  // alexa: no official API; see docs/ALEXA.md
};
function create(cfg) {
  const P = registry[cfg.type];
  if (!P) throw new Error(`Unknown provider type "${cfg.type}"`);
  return new P(cfg);
}
module.exports = { create };
