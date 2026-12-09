'use strict';
const fs = require('fs');
const { Provider } = require('./base');
const { getBridge } = require('./tuya_bridge_client');

/**
 * Smart Life / Tuya over the LAN via TinyTuya (see tools/tuya_bridge.py). Devices, IPs and local keys are
 * created by the Setup tab and kept in data/tuya-devices.json (mode 600). No cloud calls at run time.
 * Config (optional, the Setup tab adds it automatically): { "type":"tuya-local", "id":"smartlife" }
 */
class TuyaLocalProvider extends Provider {
  constructor(cfg) {
    super(cfg);
    this.defaultPollMs = 10000;
    this.file = cfg.file;
    this.last = new Map();
  }

  records() { try { return JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { return []; } }
  _bridge() { return getBridge(this.cfg.python); }

  async list() {
    const recs = this.records();
    if (!recs.length) return [];
    const uniq = new Map(recs.map(r => [r.id, { id: r.id, ip: r.ip, key: r.key, version: r.version }]));
    const { results } = await this._bridge().call('status', { devices: [...uniq.values()] }, 30000);
    return recs.map(r => {
      const res = results?.[r.id] || {};
      const id = `${this.id}:${r.id}.${r.dp}`;
      let on = this.last.get(id) ?? false, online = false;
      if (res.dps && typeof res.dps[r.dp] === 'boolean') { on = res.dps[r.dp]; online = true; this.last.set(id, on); }
      return { id, provider: this.id, name: r.name, room: r.room || null, type: r.type || 'switch', on, online };
    });
  }

  async setPower(nativeId, on) {
    const i = nativeId.indexOf('.');
    const devId = nativeId.slice(0, i), dp = nativeId.slice(i + 1);
    const r = this.records().find(x => x.id === devId && String(x.dp) === dp);
    if (!r) throw new Error('unknown Tuya device (re-run Setup)');
    const res = await this._bridge().call('set', { device: { id: r.id, ip: r.ip, key: r.key, version: r.version }, dp, value: !!on }, 15000);
    if (res.error) throw new Error(`Tuya: ${res.error}`);
  }
}
module.exports = { TuyaLocalProvider };
