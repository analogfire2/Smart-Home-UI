'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { create } = require('./providers');
const { createSetup } = require('./setup');
const { TuyaLocalProvider } = require('./providers/tuya_local');

const cfgPath = process.env.CONFIG || path.join(__dirname, '..', 'config.json');
const config = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
const providers = new Map();
const startupErrors = [];
for (const pc of config.providers) {
  try { const p = create(pc); providers.set(p.id, p); }
  catch (e) { console.error(`Skipping provider "${pc.id || pc.type}": ${e.message}`); startupErrors.push(`Skipped provider "${pc.id || pc.type}": ${e.message}`); }
}

const tuyaStore = path.resolve(__dirname, '..', config.tuyaStore || 'data/tuya-devices.json');
const makeLocalProvider = () => new TuyaLocalProvider({ type: 'tuya-local', id: providers.has('smartlife') ? 'smartlife-local' : 'smartlife', file: tuyaStore, python: config.python });
for (const p of providers.values()) if (p.cfg.type === 'tuya-local') p.file = p.file || tuyaStore;
try { // devices set up by the Setup tab are loaded automatically
  if (JSON.parse(fs.readFileSync(tuyaStore, 'utf8')).length && ![...providers.values()].some(p => p.cfg.type === 'tuya-local')) { const p = makeLocalProvider(); providers.set(p.id, p); }
} catch { }

let devices = new Map();      // id -> device
const sseClients = new Set();

// ---- activity log: in-memory ring buffer, mirrored to a JSONL file so it survives restarts/reboots
const LOG_MAX = 500;
const logFile = path.resolve(__dirname, '..', config.logFile || 'data/activity.jsonl');
let logEntries = [];
try {
  for (const l of fs.readFileSync(logFile, 'utf8').split('\n')) { try { if (l) logEntries.push(JSON.parse(l)); } catch { } }
  logEntries = logEntries.slice(-LOG_MAX);
} catch { }
try {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(logFile, logEntries.map(e => JSON.stringify(e) + '\n').join('')); // compacts the file on start
} catch (e) { console.error('log file unavailable:', e.message); }

function logEvent(e) {
  e = { ts: Date.now(), ...e };
  logEntries.push(e); if (logEntries.length > LOG_MAX) logEntries.shift();
  fs.appendFile(logFile, JSON.stringify(e) + '\n', () => { });
  const msg = `event: log\ndata: ${JSON.stringify(e)}\n\n`;
  for (const c of sseClients) c.write(msg);
}
// A command we just sent echoes back via webhook/poll; don't log that echo as a second event.
const recentlyLogged = (device, on, ms = 15000) =>
  logEntries.some(e => e.type === 'state' && e.device === device && e.on === on && Date.now() - e.ts < ms);
const clientIp = req => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].replace('::ffff:', '');

function broadcast(list) {
  const msg = `data: ${JSON.stringify(list)}\n\n`;
  for (const c of sseClients) c.write(msg);
}

const lastErr = new Map();
// A just-sent command is trusted for a few seconds so a slow-to-update hub can't flip the tile back (see settle()).
const pending = new Map(); // device id -> { on, until }
const SETTLE = { nudgeAfter: 1000, readAfter: 1000, retryAfter: 3000, ...(config.settle || {}) };
const health = new Map(); // provider id -> last poll succeeded?
const hidden = new Set(config.hide || []); // device ids to drop (e.g. a Hue bulb also exposed by Hubitat)

/** Poll one provider and diff only its own devices into the shared map. */
async function refresh(p) {
  const own = [...devices.values()].filter(d => d.provider === p.id);
  const first = own.length === 0;
  const fresh = new Map();
  try {
    const rooms = p.cfg.rooms || {}; // optional per-provider room overrides: { "<nativeId or name>": "Room" }
    for (const d of await p.list()) {
      if (hidden.has(d.id)) continue;
      const nid = d.id.slice(p.id.length + 1);
      const pend = pending.get(d.id);
      const on = pend && pend.until > Date.now() ? pend.on : d.on; // keep the commanded state while it settles
      fresh.set(d.id, { ...d, on, room: rooms[nid] ?? rooms[d.name] ?? d.room });
    }
    if (health.get(p.id) === false) logEvent({ type: 'info', text: `${p.id} reconnected` });
    health.set(p.id, true);
  } catch (e) {
    if (health.get(p.id) !== false || lastErr.get(p.id) !== e.message) console.error(`[${p.id}] ${e.message}`); // don't repeat the same error every poll
    lastErr.set(p.id, e.message);
    if (health.get(p.id) !== false) logEvent({ type: 'error', text: `${p.id} unreachable: ${e.message}` });
    health.set(p.id, false);
    for (const d of own) fresh.set(d.id, { ...d, online: false });
  }
  const changed = [];
  for (const [id, d] of fresh) {
    const old = devices.get(id);
    if (JSON.stringify(old) === JSON.stringify(d)) continue;
    changed.push(d);
    if (!old || first) continue;
    const base = { device: id, name: d.name, room: d.room };
    if (old.on !== d.on && !recentlyLogged(id, d.on)) logEvent({ type: 'state', ...base, on: d.on, source: 'external' });
    if (old.online !== d.online && health.get(p.id) !== false) logEvent({ type: 'online', ...base, online: d.online });
  }
  for (const d of own) if (!fresh.has(d.id)) devices.delete(d.id); // device removed at the source
  for (const [id, d] of fresh) devices.set(id, d);
  if (changed.length) broadcast(changed);
}

const inflight = new Map();
const refreshOnce = p => {
  if (!inflight.has(p.id)) inflight.set(p.id, refresh(p).finally(() => inflight.delete(p.id)));
  return inflight.get(p.id);
};

function startPolling(p) {
  // cloud APIs (Smart Life) set a slower default via defaultPollMs; otherwise use the global interval
  const every = p.cfg.pollIntervalMs || p.defaultPollMs || config.pollIntervalMs || 5000;
  const tick = () => refreshOnce(p);
  tick(); // providers start in parallel; a slow or offline one must not delay the rest
  setInterval(tick, every);
}
const startProvider = p => { providers.set(p.id, p); startPolling(p); };
const refreshAll = () => Promise.all([...providers.values()].map(refreshOnce));
const setup = createSetup({ config, providers, startProvider, refreshAll, tuyaStore, makeLocalProvider, logEvent });

const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * After a toggle: wait, nudge the device to report (provider.nudge), read its real state (provider.readState) and
 * adopt it. Retries once. Fixes tiles that stay "on" because the hub's attribute lags or is never pushed.
 */
async function settle(id, on) {
  const dev0 = devices.get(id); if (!dev0) return;
  const p = providers.get(dev0.provider); if (!p?.readState) { pending.delete(id); return; }
  const nid = id.slice(p.id.length + 1);
  try {
    let truth = null;
    for (const [i, wait] of [SETTLE.nudgeAfter, SETTLE.retryAfter].entries()) {
      await sleep(wait);
      if (p.nudge) await p.nudge(nid);
      await sleep(SETTLE.readAfter);
      truth = await p.readState(nid);
      if (!truth || truth.on === on) break;               // matches what we sent (or can't tell): done
      pending.set(id, { on, until: Date.now() + 10000 }); // mismatch: keep guarding, look once more
    }
    const dev = devices.get(id);
    if (dev && truth && truth.on !== dev.on) {            // device disagrees with the tile: the device wins
      dev.on = truth.on; dev.online = truth.online; broadcast([dev]);
      logEvent({ type: 'state', device: id, name: dev.name, room: dev.room, on: truth.on, source: 'verify' });
    }
  } catch (e) { console.error(`[${id}] verify failed: ${e.message}`); }
  finally { pending.delete(id); }
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json' };
const PUB = path.join(__dirname, '..', 'public');
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
const readBody = req => new Promise(r => { let b = ''; req.on('data', c => (b += c)); req.on('end', () => { try { r(JSON.parse(b || '{}')); } catch { r({}); } }); });

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && url.pathname === '/api/devices') return json(res, 200, [...devices.values()]);
    if (await setup(req, res, url, readBody, json)) return;
    if (req.method === 'POST' && url.pathname === '/api/refresh') { // rescan now: re-read rooms, re-run discovery
      for (const p of providers.values()) p.invalidate();
      await Promise.all([...providers.values()].map(refreshOnce));
      return json(res, 200, { devices: devices.size });
    }
    if (req.method === 'GET' && url.pathname === '/api/log') {
      const n = Math.min(Number(url.searchParams.get('limit')) || 200, LOG_MAX);
      return json(res, 200, logEntries.slice(-n).reverse()); // newest first
    }
    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': hi\n\n'); sseClients.add(res);
      req.on('close', () => sseClients.delete(res)); return;
    }
    let m;
    if (req.method === 'POST' && (m = url.pathname.match(/^\/api\/devices\/(.+)\/power$/))) {
      const id = decodeURIComponent(m[1]); const dev = devices.get(id);
      if (!dev) return json(res, 404, { error: 'unknown device' });
      const { on } = await readBody(req);
      try { await providers.get(dev.provider).setPower(id.slice(dev.provider.length + 1), !!on); }
      catch (e) {
        logEvent({ type: 'error', device: id, name: dev.name, room: dev.room, text: `Failed to turn ${on ? 'on' : 'off'}: ${e.message}`, who: clientIp(req) });
        throw e;
      }
      dev.on = !!on; broadcast([dev]);
      pending.set(id, { on: !!on, until: Date.now() + 12000 });
      settle(id, !!on);
      logEvent({ type: 'state', device: id, name: dev.name, room: dev.room, on: !!on, source: 'app', who: clientIp(req) });
      return json(res, 200, dev);
    }
    if (req.method === 'POST' && (m = url.pathname.match(/^\/api\/webhook\/([^/]+)$/))) {
      const p = providers.get(m[1]); const upd = p?.handleWebhook?.(await readBody(req));
      if (upd) {
        for (const d of upd) {
          devices.set(d.id, d);
          if (!recentlyLogged(d.id, d.on)) logEvent({ type: 'state', device: d.id, name: d.name, room: d.room, on: d.on, source: 'push' });
        }
        broadcast(upd);
      }
      return json(res, 200, { ok: true });
    }
    if (req.method === 'GET') {
      const file = path.normalize(path.join(PUB, url.pathname === '/' ? 'index.html' : url.pathname));
      if (file.startsWith(PUB) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
        return fs.createReadStream(file).pipe(res);
      }
    }
    json(res, 404, { error: 'not found' });
  } catch (e) { console.error(e); json(res, 502, { error: e.message }); }
}).listen(config.port || 8080, '0.0.0.0', async () => {
  console.log(`Smart Home UI on :${config.port || 8080}`);
  logEvent({ type: 'info', text: 'Smart Home UI started' });
  for (const text of startupErrors) logEvent({ type: 'error', text: `${text}. Remove it from config.json.` });
  for (const p of providers.values()) startPolling(p);
});
