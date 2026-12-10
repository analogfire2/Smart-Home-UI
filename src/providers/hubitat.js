'use strict';
const { Provider } = require('./base');

/**
 * Hubitat via the built-in "Maker API" app (Apps > Add Built-In App > Maker API).
 *   GET  http://HUB/apps/api/APPID/devices/all?access_token=TOKEN
 *   GET  http://HUB/apps/api/APPID/devices/ID/on|off?access_token=TOKEN
 * Rooms: newer Maker API builds include a "room" field per device. If absent we
 * fall back to the hub's /hub2/roomsList endpoint (undocumented but stable).
 * Optional push: set Maker API "URL to POST device events to" to
 *   http://<pi>:8080/api/webhook/<providerId>   for instant updates.
 */
class HubitatProvider extends Provider {
  constructor(cfg) {
    super(cfg);
    for (const k of ['appId', 'accessToken'])
      if (!cfg[k]) throw new Error(`hubitat provider: missing "${k}"`);
    // "url" = full origin e.g. https://hubitat.example.net ; "host" = LAN IP/name (plain http)
    const origin = cfg.url || (cfg.host && `http://${cfg.host}`);
    if (!origin) throw new Error('hubitat provider: set "url" or "host"');
    this.origin = origin.replace(/\/+$/, '');
    this.base = `${this.origin}/apps/api/${cfg.appId}`;
    this.roomByDevice = new Map();
    this.roomsAt = 0;
    this.refreshable = new Set(); // device ids that have a 'refresh' command
    this.cache = new Map(); // nativeId -> device
  }

  async _get(path, params = '') {
    const sep = path.includes('?') ? '&' : '?';
    const res = await fetch(`${this.base}${path}${sep}access_token=${this.cfg.accessToken}${params}`,
      { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`Hubitat ${res.status} ${path}`);
    return res.json();
  }

  async _loadRooms() {
    try {
      const res = await fetch(`${this.origin}/hub2/roomsList`, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) return;
      const rooms = await res.json();
      this.roomByDevice.clear(); this.roomsAt = Date.now();
      for (const r of rooms) for (const id of r.deviceIds || []) this.roomByDevice.set(String(id), r.name);
    } catch { /* rooms are optional */ }
  }

  _normalize(d) {
    const caps = (d.capabilities || []).filter(c => typeof c === 'string');
    const attrs = d.attributes || {};
    const attr = n => (Array.isArray(attrs) ? attrs.find(a => a.name === n)?.currentValue : attrs[n]);
    const cmds = (d.commands || []).map(c => (typeof c === 'string' ? c : c.command));
    // Accept anything switch-like: the Switch capability, a "switch" attribute, or on/off commands.
    // (Matter and other newer drivers don't always list capabilities the same way as Zigbee.)
    const switchy = caps.includes('Switch') || attr('switch') != null || (cmds.includes('on') && cmds.includes('off'));
    if (!switchy) return null;
    const lvl = attr('level');
    const text = `${d.label || ''} ${d.name || ''} ${d.type || ''}`;
    const isLight = caps.includes('Light') || caps.includes('SwitchLevel') || caps.includes('ColorControl') || /light|lamp/i.test(text);
    const isOutlet = caps.includes('Outlet') || /outlet|plug/i.test(text);
    const room = d.room || this.roomByDevice.get(String(d.id)) || null;
    return {
      id: `${this.id}:${d.id}`, provider: this.id,
      name: d.label || d.name || `Device ${d.id}`,
      room, type: isLight ? 'light' : isOutlet ? 'outlet' : 'switch',
      on: attr('switch') === 'on', ...(lvl != null && !isNaN(lvl) ? { level: Number(lvl) } : {}),
      online: attr('healthStatus') !== 'offline',
    };
  }

  async list() {
    if (!this.roomByDevice.size || Date.now() - this.roomsAt > 5 * 60 * 1000) await this._loadRooms(); // pick up new devices/rooms
    const all = await this._get('/devices/all');
    this.cache.clear();
    this.refreshable.clear();
    for (const d of all) {
      const n = this._normalize(d);
      if (!n) continue;
      this.cache.set(String(d.id), n);
      if ((d.commands || []).some(c => (typeof c === 'string' ? c : c.command) === 'refresh')) this.refreshable.add(String(d.id));
    }
    return [...this.cache.values()];
  }

  invalidate() { this.roomsAt = 0; }

  async setPower(nativeId, on) {
    await this._get(`/devices/${nativeId}/${on ? 'on' : 'off'}`);
  }

  /**
   * After a command: ask the driver to re-read the device (some Matter / LAN drivers don't push their new state),
   * then read what the hub now believes. Both are best-effort.
   */
  async nudge(nativeId) {
    if (this.refreshable.has(String(nativeId))) await this._get(`/devices/${nativeId}/refresh`).catch(() => { });
  }
  async readState(nativeId) {
    const n = this._normalize(await this._get(`/devices/${nativeId}`));
    return n ? { on: n.on, online: n.online } : null;
  }

  /** Maker API event POST: {content:{name,value,deviceId,...}} */
  handleWebhook(body) {
    const c = body?.content || body;
    if (!c || c.name !== 'switch') return null;
    const dev = this.cache.get(String(c.deviceId));
    if (!dev) return null;
    dev.on = c.value === 'on';
    return [dev];
  }
}
module.exports = { HubitatProvider };
