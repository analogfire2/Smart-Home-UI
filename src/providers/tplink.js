'use strict';
const net = require('net');
const dgram = require('dgram');
const { Provider } = require('./base');

/**
 * TP-Link Kasa over the local "legacy" protocol (TCP/UDP 9999, XOR autokey), no dependencies.
 * Covers Kasa plugs, switches/dimmers, power strips (each outlet is a tile) and bulbs on older firmware.
 * NOT covered: devices on newer "KLAP" firmware and Tapo devices (they need authenticated HTTP).
 * Those show as offline here; see README for the plan.
 * Config: { "type":"tplink", "id":"kasa", "devices":[{"host":"192.168.1.70","name":"optional","room":"optional"}],
 *           "discover": true }
 * Kasa has no rooms; set them with the provider-level "rooms" map ({ "<alias>": "Kitchen" }).
 */
const encrypt = (str, prefix) => {
  const b = Buffer.from(str); const out = Buffer.alloc(b.length); let key = 171;
  for (let i = 0; i < b.length; i++) { key ^= b[i]; out[i] = key; }
  if (!prefix) return out;
  const len = Buffer.alloc(4); len.writeUInt32BE(out.length);
  return Buffer.concat([len, out]);
};
const decrypt = buf => {
  const out = Buffer.alloc(buf.length); let key = 171;
  for (let i = 0; i < buf.length; i++) { out[i] = buf[i] ^ key; key = buf[i]; }
  return out.toString();
};

function send(host, port, cmd, timeout = 4000) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port });
    let buf = Buffer.alloc(0);
    sock.setTimeout(timeout, () => sock.destroy(new Error('timeout')));
    sock.on('connect', () => sock.write(encrypt(JSON.stringify(cmd), true)));
    sock.on('data', d => {
      buf = Buffer.concat([buf, d]);
      if (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
        sock.end();
        try { resolve(JSON.parse(decrypt(buf.subarray(4, 4 + buf.readUInt32BE(0))))); } catch (e) { reject(e); }
      }
    });
    sock.on('error', reject);
  });
}

const SYSINFO = { system: { get_sysinfo: {} } };

class TpLinkProvider extends Provider {
  constructor(cfg) {
    super(cfg);
    if (!cfg.discover && !(cfg.devices || []).length) throw new Error('tplink provider: set "devices" and/or "discover": true');
    this.port = cfg.port || 9999;
    this.hosts = new Map((cfg.devices || []).map(d => [d.host, d]));
    this.known = new Map();   // nativeId -> { host, child?, device }
    this.cache = new Map();   // host -> last devices
    this.lastDiscovery = 0;
  }

  discover(ms = 2000) {
    return new Promise(resolve => {
      const sock = dgram.createSocket('udp4'); const found = [];
      sock.on('message', (msg, r) => { try { if (JSON.parse(decrypt(msg))?.system?.get_sysinfo) found.push(r.address); } catch { } });
      sock.on('error', () => { try { sock.close(); } catch { } resolve(found); });
      sock.bind(() => {
        sock.setBroadcast(true);
        sock.send(encrypt(JSON.stringify(SYSINFO)), this.port, this.cfg.discoveryAddress || '255.255.255.255');
        setTimeout(() => { try { sock.close(); } catch { } resolve(found); }, ms);
      });
    });
  }

  _normalize(host, info, over = {}) {
    const type = over.type || (/bulb/i.test(info.mic_type || info.type || '') ? 'light' : /^(HS2|KS2|ES2)/i.test(info.model || '') ? 'switch' : 'outlet');
    const base = { provider: this.id, room: over.room || null, type, online: true };
    if (Array.isArray(info.children) && info.children.length) {
      return info.children.map(c => {
        this.known.set(c.id, { host, child: c.id });
        return { ...base, id: `${this.id}:${c.id}`, name: c.alias || `${info.alias} outlet`, on: c.state === 1 };
      });
    }
    this.known.set(info.deviceId, { host });
    const on = info.light_state ? info.light_state.on_off === 1 : info.relay_state === 1;
    return [{ ...base, id: `${this.id}:${info.deviceId}`, name: over.name || info.alias || host, on }];
  }

  async list() {
    if (this.cfg.discover && Date.now() - this.lastDiscovery > (this.hosts.size ? 10 * 60 * 1000 : 30 * 1000)) { // retry quickly while nothing is found
      this.lastDiscovery = Date.now();
      for (const h of await this.discover()) if (!this.hosts.has(h)) this.hosts.set(h, {});
    }
    const hosts = [...this.hosts.entries()];
    if (!hosts.length) throw new Error('no Kasa devices found by discovery; add their IPs under "devices"');
    const results = await Promise.allSettled(hosts.map(([h]) => send(h, this.port, SYSINFO)));
    const out = [];
    results.forEach((r, i) => {
      const [host, over] = hosts[i];
      if (r.status === 'fulfilled' && r.value?.system?.get_sysinfo) {
        this.cache.set(host, this._normalize(host, r.value.system.get_sysinfo, over));
      } else if (!this.cache.has(host)) {
        // never reached it: show a placeholder so it is visible as offline
        out.push({ id: `${this.id}:${host}`, provider: this.id, name: over.name || host, room: over.room || null, type: over.type || 'outlet', on: false, online: false });
      } else {
        this.cache.set(host, this.cache.get(host).map(d => ({ ...d, online: false })));
      }
      if (this.cache.has(host)) out.push(...this.cache.get(host));
    });
    if (hosts.length && results.every(r => r.status === 'rejected')) throw new Error(`no Kasa device reachable (${results[0].reason.message})`);
    return out;
  }

  invalidate() { this.lastDiscovery = 0; }

  async setPower(nativeId, on) {
    const k = this.known.get(nativeId);
    if (!k) throw new Error('unknown or unreachable Kasa device');
    const state = on ? 1 : 0;
    const info = [...(this.cache.get(k.host) || [])].find(d => d.id === `${this.id}:${nativeId}`);
    const cmd = k.child
      ? { context: { child_ids: [k.child] }, system: { set_relay_state: { state } } }
      : info?.type === 'light'
        ? { 'smartlife.iot.smartbulb.lightingservice': { transition_light_state: { on_off: state } } }
        : { system: { set_relay_state: { state } } };
    const r = await send(k.host, this.port, cmd);
    const err = Object.values(r).flatMap(v => Object.values(v || {})).find(v => v?.err_code);
    if (err) throw new Error(`Kasa error ${err.err_code}`);
  }
}
module.exports = { TpLinkProvider, encrypt, decrypt };
