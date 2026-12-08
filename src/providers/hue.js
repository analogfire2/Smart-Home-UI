'use strict';
const { Provider } = require('./base');
const { request } = require('./util');

/**
 * Philips Hue via the bridge's local CLIP v2 API (works with Bridge v2 / "Hue Bridge" square).
 *   GET /clip/v2/resource/{light|device|room|zigbee_connectivity}   header: hue-application-key
 *   PUT /clip/v2/resource/light/{id}    {"on":{"on":true}}
 * Get an app key once with:  node tools/hue-pair.js <bridge-ip>
 * Config: { "type":"hue", "id":"hue", "host":"192.168.1.60", "appKey":"..." }
 * (optional "scheme"/"port" exist for testing.) Rooms come from the bridge's rooms.
 */
class HueProvider extends Provider {
  constructor(cfg) {
    super(cfg);
    for (const k of ['host', 'appKey']) if (!cfg[k]) throw new Error(`hue provider: missing "${k}"`);
  }

  async _call(method, resource, body) {
    const r = await request({
      scheme: this.cfg.scheme || 'https', host: this.cfg.host, port: this.cfg.port, method,
      path: `/clip/v2/resource/${resource}`, body, insecure: true,
      headers: { 'hue-application-key': this.cfg.appKey },
    });
    if (r.status < 200 || r.status >= 300) throw new Error(`Hue ${r.status} ${method} ${resource}`);
    if (r.json?.errors?.length) throw new Error(`Hue: ${r.json.errors.map(e => e.description).join('; ')}`);
    return r.json?.data || [];
  }

  async list() {
    const [lights, devices, rooms, conn] = await Promise.all([
      this._call('GET', 'light'),
      this._call('GET', 'device'),
      this._call('GET', 'room'),
      this._call('GET', 'zigbee_connectivity').catch(() => []), // optional
    ]);
    const archetype = new Map(devices.map(d => [d.id, d.product_data?.product_archetype || '']));
    const roomOf = new Map();
    for (const r of rooms) for (const c of r.children || []) roomOf.set(c.rid, r.metadata?.name);
    const status = new Map(conn.map(c => [c.owner?.rid, c.status]));
    return lights.map(l => {
      const owner = l.owner?.rid;
      const arch = archetype.get(owner) || l.metadata?.archetype || '';
      return {
        id: `${this.id}:${l.id}`, provider: this.id,
        name: l.metadata?.name || `Light ${l.id.slice(0, 6)}`,
        room: roomOf.get(owner) || null,
        type: /plug/i.test(arch) ? 'outlet' : 'light',
        on: !!l.on?.on,
        ...(l.dimming?.brightness != null ? { level: Math.round(l.dimming.brightness) } : {}),
        online: !status.has(owner) || status.get(owner) === 'connected',
      };
    });
  }

  async setPower(nativeId, on) { await this._call('PUT', `light/${nativeId}`, { on: { on: !!on } }); }
}
module.exports = { HueProvider };
