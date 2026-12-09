'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawn } = require('node:child_process');
const { expandCidr, chooseDp } = require('../src/setup');

const FIX = path.join(__dirname, 'fixtures', 'fake_tinytuya');
const tmp = n => path.join(os.tmpdir(), `shui-${process.pid}-${n}`);
const listen = server => new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('expandCidr and chooseDp', () => {
  assert.equal(expandCidr('10.0.0.0/24').length, 254);
  assert.deepEqual(expandCidr('10.1.2.3'), ['10.1.2.3']);
  assert.throws(() => expandCidr('10.0.0.0/16'), /too large/);
  assert.throws(() => expandCidr('nope'), /Not an IPv4/);
  assert.equal(chooseDp('switch_1', { 1: true }), '1');
  assert.equal(chooseDp('switch_led', { 20: false }), '20');
  assert.equal(chooseDp('switch_led', { 1: true }), '1'); // standard DP missing: fall back to a boolean one
});

test('setup wizard end to end (fake cloud, fake TinyTuya, real bridge protocol)', async () => {
  // fake Tuya cloud
  const cloud = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url.startsWith('/v1.0/token')) return res.end(JSON.stringify({ success: true, result: { access_token: 'T', expire_time: 7200 } }));
    if (req.url === '/v1.0/users/UID/devices') return res.end(JSON.stringify({ success: true, result: [
      { id: 'dev1', name: 'Teckin Plug', category: 'cz', online: true, local_key: 'SECRETKEY-1', status: [{ code: 'switch_1', value: true }] },
      { id: 'dev2', name: 'Temp sensor', category: 'wsdcg', online: true, local_key: 'K2', status: [{ code: 'va_temperature', value: 21 }] },
    ] }));
    res.end(JSON.stringify({ success: false, code: 404, msg: 'nope' }));
  });
  const cloudPort = await listen(cloud);
  // a listening TCP port stands in for the device's 6668
  const dev = net.createServer(s => s.destroy());
  const devPort = await listen(dev);
  const fake = tmp('fake.json'), store = tmp('store.json'), cfg = tmp('cfg.json');
  fs.writeFileSync(fake, JSON.stringify([{ id: 'dev1', key: 'SECRETKEY-1', ip: '127.0.0.1', version: 3.3, dps: { 1: true } }]));
  fs.writeFileSync(cfg, JSON.stringify({ port: 18087, tuyaStore: store, logFile: tmp('log.jsonl'), providers: [{ type: 'mock' }] }));
  const srv = spawn('node', ['src/server.js'], { env: { ...process.env, CONFIG: cfg, TUYA_PYTHON: 'python3', PYTHONPATH: FIX, FAKE_TUYA: fake }, stdio: 'ignore' });
  const U = 'http://localhost:18087';
  let token = '';
  const call = async (p, body, method) => {
    const r = await fetch(U + p, { method: method || (body === undefined ? 'GET' : 'POST'), headers: { 'x-setup-token': token, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { }
    return { status: r.status, text, json };
  };
  try {
    await sleep(900);
    assert.equal((await call('/api/setup/status')).status, 401);               // PIN required
    assert.equal((await call('/api/setup/auth', { pin: '0000' })).status, 401);
    const auth = await call('/api/setup/auth', { pin: '1776' });
    assert.equal(auth.status, 200); token = auth.json.token;

    assert.equal((await call('/api/setup/status')).json.helper.ok, true);

    const c = await call('/api/setup/tuya/cloud', { region: 'us', endpoint: `http://127.0.0.1:${cloudPort}`, accessId: 'A', accessSecret: 'S', uid: 'UID' });
    assert.equal(c.status, 200);
    assert.ok(!c.text.includes('SECRETKEY'), 'local keys must never be sent to the browser');
    assert.equal(c.json.devices.length, 2);
    assert.equal(c.json.devices[1].entries.length, 0);                          // sensor has no switch

    const scan = await call('/api/setup/tuya/scan', { ranges: ['127.0.0.1/32'], port: devPort });
    assert.equal(scan.status, 200);
    assert.deepEqual(scan.json.matches.map(m => [m.id, m.ip, m.version, m.entries[0].dp]), [['dev1', '127.0.0.1', 3.3, '1']]);

    const t = await call('/api/setup/tuya/test', { id: 'dev1', dp: '1' });
    assert.deepEqual(t.json, { dp: '1', on: false });                           // toggled from true

    const save = await call('/api/setup/tuya/save', { devices: [{ id: 'dev1', room: 'Garage', entries: [{ code: 'switch_1', dp: '1', name: 'Garage Plug' }] }] });
    assert.equal(save.json.saved, 1);
    assert.equal((fs.statSync(store).mode & 0o777).toString(8), '600');         // keys file is private

    await sleep(500);
    const list = await (await fetch(U + '/api/devices')).json();
    const d = list.find(x => x.id === 'smartlife:dev1.1');
    assert.ok(d, 'saved device appears without restart');
    assert.deepEqual([d.name, d.room, d.type, d.on, d.online], ['Garage Plug', 'Garage', 'outlet', false, true]);

    // toggle through the normal API -> bridge set
    const pw = await fetch(`${U}/api/devices/${encodeURIComponent(d.id)}/power`, { method: 'POST', body: JSON.stringify({ on: true }) });
    assert.equal(pw.status, 200);
    await call('/api/refresh', {});
    assert.equal((await (await fetch(U + '/api/devices')).json()).find(x => x.id === d.id).on, true);

    const saved = await call('/api/setup/tuya/saved');
    assert.ok(!saved.text.includes('SECRETKEY'));
    assert.equal(saved.json.devices.length, 1);
    await call('/api/setup/tuya/remove', { id: 'dev1', dp: '1' });
    assert.equal((await call('/api/setup/tuya/saved')).json.devices.length, 0);

    // lockout after repeated wrong PINs
    for (let i = 0; i < 5; i++) await call('/api/setup/auth', { pin: 'bad' });
    assert.equal((await call('/api/setup/auth', { pin: '1776' })).status, 429);
  } finally {
    srv.kill(); cloud.close(); dev.close();
    for (const f of [fake, store, cfg]) try { fs.unlinkSync(f); } catch { }
  }
});
