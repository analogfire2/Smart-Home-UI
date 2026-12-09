'use strict';
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { TuyaProvider, switchEntries, codeToDp } = require('./providers/tuya');
const { getBridge } = require('./providers/tuya_bridge_client');

const TOKEN_TTL = 30 * 60 * 1000;
const MAX_FAILS = 5, LOCK_MS = 5 * 60 * 1000;
const MAX_SCAN_HOSTS = 1024;

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

/** All IPv4 addresses in a CIDR (or a single IP). */
function expandCidr(s) {
  const m = String(s).trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/);
  if (!m) throw new HttpError(400, `Not an IPv4 address or range: ${s}`);
  const o = m.slice(1, 5).map(Number); const bits = m[5] === undefined ? 32 : Number(m[5]);
  if (o.some(n => n > 255) || bits > 32) throw new HttpError(400, `Invalid address: ${s}`);
  if (bits < 22) throw new HttpError(400, `Range too large (${s}); use /22 or smaller`);
  const base = ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0;
  const size = 2 ** (32 - bits), start = (base & (~(size - 1) >>> 0)) >>> 0;
  const ips = [];
  for (let i = 0; i < size; i++) {
    if (size > 2 && (i === 0 || i === size - 1)) continue; // network / broadcast
    const n = (start + i) >>> 0; ips.push([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.'));
  }
  return ips;
}

const portOpen = (host, port, ms = 1200) => new Promise(resolve => {
  const s = net.connect({ host, port });
  const done = ok => { s.destroy(); resolve(ok); };
  s.setTimeout(ms, () => done(false)); s.on('connect', () => done(true)); s.on('error', () => done(false));
});

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
  }));
  return out;
}

/** Pick the DP that holds the on/off state: the standard mapping if it is boolean on the device, else a guess. */
function chooseDp(code, dps) {
  const want = codeToDp(code);
  if (typeof dps[want] === 'boolean') return want;
  return ['1', '20', '2', '3', '4', '5', '6'].find(k => typeof dps[k] === 'boolean') || want;
}

function createSetup({ config, providers, startProvider, refreshAll, tuyaStore, makeLocalProvider, logEvent }) {
  const PIN = String(config.setupPin ?? '1776');
  const tokens = new Map();  // token -> { exp, devices: Map, found: Map }
  const fails = new Map();   // ip -> { n, until }

  const equal = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
  const session = req => {
    const s = tokens.get(req.headers['x-setup-token']);
    if (!s || s.exp < Date.now()) throw new HttpError(401, 'Enter the setup PIN');
    s.exp = Date.now() + TOKEN_TTL; return s;
  };
  const readStore = () => { try { return JSON.parse(fs.readFileSync(tuyaStore, 'utf8')); } catch { return []; } };
  const writeStore = recs => {
    fs.mkdirSync(path.dirname(tuyaStore), { recursive: true });
    const tmp = tuyaStore + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(recs, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, tuyaStore); fs.chmodSync(tuyaStore, 0o600);
  };
  const ensureProvider = () => { if (![...providers.values()].some(p => p.cfg.type === 'tuya-local')) startProvider(makeLocalProvider()); };

  const routes = {
    'POST /api/setup/auth': async (req, res, body, ip) => {
      const f = fails.get(ip);
      if (f && f.until > Date.now()) throw new HttpError(429, `Too many attempts. Try again in ${Math.ceil((f.until - Date.now()) / 60000)} min.`);
      if (!equal(body.pin ?? '', PIN)) {
        const expired = f && f.until && f.until <= Date.now(); // a finished lockout starts the count over
        const n = (expired ? 0 : f?.n || 0) + 1;
        fails.set(ip, { n, until: n >= MAX_FAILS ? Date.now() + LOCK_MS : 0 });
        logEvent({ type: 'error', text: 'Wrong setup PIN', who: ip });
        throw new HttpError(401, 'Wrong PIN');
      }
      fails.delete(ip);
      const token = crypto.randomBytes(24).toString('hex');
      tokens.set(token, { exp: Date.now() + TOKEN_TTL, devices: new Map(), found: new Map() });
      return { token };
    },

    'GET /api/setup/status': async req => {
      session(req);
      let helper;
      try { const r = await getBridge(config.python).call('ping', {}, 8000); helper = { ok: true, tinytuya: r.tinytuya }; }
      catch (e) { helper = { ok: false, error: e.message }; }
      return { helper, saved: readStore().length };
    },

    // Step 1: fetch device list + local keys from the Tuya cloud (credentials are used once, never stored)
    'POST /api/setup/tuya/cloud': async (req, res, body) => {
      const s = session(req);
      const t = new TuyaProvider({ id: 'setup', region: body.region || 'us', endpoint: body.endpoint,
        accessId: String(body.accessId || '').trim(), accessSecret: String(body.accessSecret || '').trim(), uid: String(body.uid || 'pending').trim() || 'pending' });
      if (!t.cfg.accessId || !t.cfg.accessSecret) throw new HttpError(400, 'Access ID and Secret are required');
      let uid = String(body.uid || '').trim();
      try {
        if (!uid && body.sampleDeviceId) uid = (await t._call('GET', `/v1.0/devices/${encodeURIComponent(String(body.sampleDeviceId).trim())}`)).uid;
        if (!uid) throw new HttpError(400, 'Enter the linked account UID, or the ID of any one device from the app');
        t.cfg.uid = uid;
        var raw = await t.rawDevices();
      } catch (e) {
        if (e instanceof HttpError) throw e;
        const hint = /clientId is invalid|sign invalid/i.test(e.message) ? ' (check the Access ID/Secret and that the region matches your project\'s data center)' : '';
        throw new HttpError(502, e.message + hint);
      }
      s.devices.clear(); s.found.clear();
      const view = [];
      for (const d of raw) {
        const entries = switchEntries(d).map(e => ({ code: e.code, dp: codeToDp(e.code), type: e.type, suffix: e.suffix }));
        s.devices.set(d.id, { id: d.id, name: d.name || d.product_name || d.id, category: d.category, key: d.local_key, entries });
        view.push({ id: d.id, name: d.name || d.product_name || d.id, category: d.category, product: d.product_name, online: d.online !== false,
          hasKey: !!d.local_key, entries: entries.map(e => ({ code: e.code, suffix: e.suffix, type: e.type })) }); // keys never leave the server
      }
      return { devices: view };
    },

    // Step 3: find devices on the LAN (port 6668 sweep) and identify them with their local keys
    'POST /api/setup/tuya/scan': async (req, res, body) => {
      const s = session(req);
      const cands = [...s.devices.values()].filter(d => d.key && d.entries.length && (!body.only || body.only.includes(d.id)));
      if (!cands.length) throw new HttpError(400, 'Fetch your devices from the cloud first (step 1)');
      const port = Number(body.port) || 6668;
      const ips = new Set();
      for (const r of body.ranges || []) expandCidr(r).forEach(i => ips.add(i));
      if (ips.size > MAX_SCAN_HOSTS) throw new HttpError(400, `Too many addresses (${ips.size}); max ${MAX_SCAN_HOSTS}`);
      const open = (await mapLimit([...ips], 64, async ip => (await portOpen(ip, port)) && ip)).filter(Boolean);
      const direct = (body.ips || []).map(i => expandCidr(i)[0]);
      const targets = [...new Set([...open, ...direct])];
      const candidates = cands.map(d => ({ id: d.id, key: d.key }));
      const matches = [], unmatched = [];
      await mapLimit(targets, 3, async ip => {
        let r; try { r = await getBridge(config.python).call('probe', { ip, candidates, port }, 90000); } catch (e) { r = { error: e.message }; }
        if (r.match) {
          const d = s.devices.get(r.match.id);
          const entries = d.entries.map(e => ({ code: e.code, dp: chooseDp(e.code, r.match.dps) }));
          s.found.set(d.id, { ip, version: r.match.version, entries });
          matches.push({ id: d.id, ip, version: r.match.version, entries });
        } else unmatched.push({ ip, reason: r.error });
      });
      return { scanned: ips.size, open, matches, unmatched };
    },

    // Step 4: toggle a found device so the user can confirm it is the right one
    'POST /api/setup/tuya/test': async (req, res, body) => {
      const s = session(req);
      const d = s.devices.get(body.id), f = s.found.get(body.id);
      if (!d || !f) throw new HttpError(400, 'Device not found on the network yet');
      const dp = String(body.dp || f.entries[0].dp);
      const dev = { id: d.id, ip: f.ip, key: d.key, version: f.version };
      const bridge = getBridge(config.python);
      const before = (await bridge.call('status', { devices: [dev] })).results[d.id];
      if (!before.dps) throw new HttpError(502, before.error || 'No response from device');
      const value = body.on === undefined ? !before.dps[dp] : !!body.on;
      const r = await bridge.call('set', { device: dev, dp, value }, 15000);
      if (r.error) throw new HttpError(502, r.error);
      return { dp, on: value };
    },

    // Step 5: persist selected devices (keys stay in a 0600 file on the Pi) and go live
    'POST /api/setup/tuya/save': async (req, res, body) => {
      const s = session(req);
      const recs = readStore();
      let n = 0;
      for (const sel of body.devices || []) {
        const d = s.devices.get(sel.id), f = s.found.get(sel.id);
        if (!d || !f) continue;
        for (const e of sel.entries || []) {
          const src = d.entries.find(x => x.code === e.code); if (!src) continue;
          const rec = { id: d.id, dp: String(e.dp), code: e.code, name: String(e.name || d.name).slice(0, 80), room: String(sel.room || '').trim() || null,
            type: src.type, key: d.key, ip: f.ip, version: f.version, category: d.category };
          const i = recs.findIndex(r => r.id === rec.id && String(r.dp) === rec.dp);
          if (i >= 0) recs[i] = rec; else recs.push(rec);
          n++;
        }
      }
      if (!n) throw new HttpError(400, 'Nothing to save: find devices on the network first');
      writeStore(recs); ensureProvider(); await refreshAll();
      logEvent({ type: 'info', text: `Setup: saved ${n} Smart Life device${n === 1 ? '' : 's'}` });
      return { saved: n, total: recs.length };
    },

    'GET /api/setup/tuya/saved': async req => {
      session(req);
      return { devices: readStore().map(({ key, ...r }) => r) }; // never return keys
    },

    'POST /api/setup/tuya/remove': async (req, res, body) => {
      session(req);
      const recs = readStore().filter(r => !(r.id === body.id && String(r.dp) === String(body.dp)));
      writeStore(recs); await refreshAll();
      return { total: recs.length };
    },
  };

  /** Returns true if the request was a /api/setup/* call and has been answered. */
  return async function handle(req, res, url, readBody, send) {
    if (!url.pathname.startsWith('/api/setup/')) return false;
    const fn = routes[`${req.method} ${url.pathname}`];
    if (!fn) { send(res, 404, { error: 'not found' }); return true; }
    try {
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].replace('::ffff:', '');
      send(res, 200, await fn(req, res, req.method === 'POST' ? await readBody(req) : {}, ip));
    } catch (e) { send(res, e.status || 502, { error: e.message }); }
    return true;
  };
}
module.exports = { createSetup, expandCidr, chooseDp };
