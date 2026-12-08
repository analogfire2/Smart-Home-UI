#!/usr/bin/env node
'use strict';
// One-time pairing: press the round link button on the Hue bridge, then run:
//   node tools/hue-pair.js <bridge-ip>
// Prints the "appKey" to paste into config.json. (Find the bridge IP in your router, or https://discovery.meethue.com)
const { request } = require('../src/providers/util');
const host = process.argv[2];
if (!host) { console.error('usage: node tools/hue-pair.js <bridge-ip>'); process.exit(1); }
(async () => {
  console.log('Press the link button on the bridge now. Trying for 60s...');
  for (let i = 0; i < 30; i++) {
    try {
      const r = await request({ host, method: 'POST', path: '/api', insecure: true, body: { devicetype: 'smart-home-ui#pi' } });
      const ok = r.json?.[0]?.success?.username;
      if (ok) { console.log(`\nSuccess. Use in config.json:\n  "appKey": "${ok}"`); return; }
    } catch (e) { console.error('connect error:', e.message); }
    await new Promise(r => setTimeout(r, 2000));
  }
  console.error('Timed out: link button not pressed, or wrong IP.'); process.exit(1);
})();
