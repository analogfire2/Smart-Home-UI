'use strict';
const crypto = require('crypto');
const { Provider } = require('./base');

/**
 * Smart Life / Tuya Smart via the Tuya Cloud OpenAPI (signed REST, no extra dependencies).
 * One-time setup:
 *   1. iot.tuya.com -> Cloud -> Create project (Smart Home, pick your data center), copy Access ID / Secret.
 *   2. Project -> Devices -> Link Tuya App Account -> scan the QR in the Smart Life app.
 *      The linked account's UID is shown in that list (this is the "uid" below).
 *   3. Project -> Service API: make sure "IoT Core" and "Smart Home Scene Linkage"/device control APIs are authorized.
 * Config: { "type":"tuya", "id":"smartlife", "region":"us", "accessId":"...", "accessSecret":"...", "uid":"..." }
 * region: us | us-e | eu | eu-w | cn | in | sg, or set "endpoint" to a full base URL.
 * Cloud calls are rate/quota limited, so this provider polls slowly (30 s default, override with pollIntervalMs).
 */
const ENDPOINTS = {
  us: 'https://openapi.tuyaus.com', 'us-e': 'https://openapi-ueaz.tuyaus.com',
  eu: 'https://openapi.tuyaeu.com', 'eu-w': 'https://openapi-weaz.tuyaeu.com',
  cn: 'https://openapi.tuyacn.com', in: 'https://openapi.tuyain.com', sg: 'https://openapi-sg.iotbing.com',
};
const SWITCH_CODE = /^(switch_led|switch(_\d+)?)$/;
const LIGHT_CATS = new Set(['dj', 'dd', 'xdd', 'fwd', 'dc', 'fsd', 'tgq', 'tyndj']);
const OUTLET_CATS = new Set(['cz', 'pc']);
const EMPTY_SHA = crypto.createHash('sha256').update('').digest('hex');

/** Tuya request signature v1.0: HMAC-SHA256(clientId + token + t + nonce + stringToSign), upper-case hex. */
function sign({ clientId, secret, token = '', t, nonce, method, path, body = '' }) {
  const [p, q] = path.split('?');
  const query = q ? '?' + q.split('&').sort().join('&') : '';
  const sha = body ? crypto.createHash('sha256').update(body).digest('hex') : EMPTY_SHA;
  const stringToSign = [method, sha, '', p + query].join('\n');
  return crypto.createHmac('sha256', secret).update(clientId + token + t + nonce + stringToSign).digest('hex').toUpperCase();
}

/** Switch-like entries of a Tuya cloud device record: [{code, on, type, suffix}] (one per gang). */
function switchEntries(d) {
  const codes = (d.status || []).filter(s => SWITCH_CODE.test(s.code) && typeof s.value === 'boolean');
  const type = LIGHT_CATS.has(d.category) || codes.some(c => c.code === 'switch_led') ? 'light'
    : OUTLET_CATS.has(d.category) ? 'outlet' : 'switch';
  return codes.map(c => ({
    code: c.code, on: c.value, type,
    suffix: codes.length > 1 ? ` ${c.code.match(/\d+$/)?.[0] || ''}`.trimEnd() : '',
  }));
}
/** Tuya standard instruction set: switch_N -> DP N, switch -> DP 1, switch_led -> DP 20 (confirmed against the device during Setup). */
const codeToDp = code => code === 'switch_led' ? '20' : code === 'switch' ? '1' : code.replace('switch_', '');

class TuyaProvider extends Provider {
  constructor(cfg) {
    super(cfg);
    this.defaultPollMs = 30000;
    for (const k of ['accessId', 'accessSecret', 'uid']) if (!cfg[k]) throw new Error(`tuya provider: missing "${k}"`);
    this.base = (cfg.endpoint || ENDPOINTS[cfg.region || 'us'] || '').replace(/\/+$/, '');
    if (!this.base) throw new Error(`tuya provider: unknown region "${cfg.region}"`);
    this.token = null; this.tokenExp = 0;
  }

  async _raw(method, path, body, withToken) {
    const t = String(Date.now()), nonce = crypto.randomUUID();
    const payload = body === undefined ? '' : JSON.stringify(body);
    const token = withToken ? this.token : '';
    const headers = {
      client_id: this.cfg.accessId, t, nonce, sign_method: 'HMAC-SHA256',
      sign: sign({ clientId: this.cfg.accessId, secret: this.cfg.accessSecret, token, t, nonce, method, path, body: payload }),
      ...(withToken ? { access_token: token } : {}),
      ...(payload ? { 'Content-Type': 'application/json' } : {}),
    };
    const res = await fetch(this.base + path, { method, headers, body: payload || undefined, signal: AbortSignal.timeout(10000) });
    return res.json();
  }

  async _ensureToken(force) {
    if (!force && this.token && Date.now() < this.tokenExp - 60000) return;
    this.token = null;
    const r = await this._raw('GET', '/v1.0/token?grant_type=1', undefined, false);
    if (!r.success) throw new Error(`Tuya token: ${r.msg || r.code}`);
    this.token = r.result.access_token;
    this.tokenExp = Date.now() + r.result.expire_time * 1000;
  }

  async _call(method, path, body) {
    await this._ensureToken();
    let r = await this._raw(method, path, body, true);
    if (!r.success && (r.code === 1010 || r.code === 1011)) { // token invalid/expired: refresh once
      await this._ensureToken(true);
      r = await this._raw(method, path, body, true);
    }
    if (!r.success) throw new Error(`Tuya ${r.code}: ${r.msg}`);
    return r.result;
  }

  /** Raw cloud device records (include local_key); used by the Setup wizard. */
  async rawDevices() {
    const result = await this._call('GET', `/v1.0/users/${encodeURIComponent(this.cfg.uid)}/devices`);
    return Array.isArray(result) ? result : result?.devices || result?.list || [];
  }

  async list() {
    const out = [];
    for (const d of await this.rawDevices()) {
      for (const e of switchEntries(d)) {
        out.push({
          id: `${this.id}:${d.id}.${e.code}`, provider: this.id,
          name: (d.name || d.product_name || d.id) + e.suffix,
          room: null, type: e.type, on: e.on, online: d.online !== false,
        });
      }
    }
    return out;
  }

  async setPower(nativeId, on) {
    const i = nativeId.indexOf('.');
    await this._call('POST', `/v1.0/devices/${nativeId.slice(0, i)}/commands`, { commands: [{ code: nativeId.slice(i + 1), value: !!on }] });
  }
}
module.exports = { TuyaProvider, sign, switchEntries, codeToDp };
