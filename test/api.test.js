'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { HubitatProvider } = require('../src/providers/hubitat');

test('hubitat normalizes devices', () => {
  const p = new HubitatProvider({ id: 'h', host: 'x', appId: '1', accessToken: 't' });
  p.roomByDevice.set('5', 'Den');
  const d = p._normalize({ id: '5', label: 'Lamp', capabilities: ['Switch', 'SwitchLevel'], attributes: { switch: 'on', level: 40 } });
  assert.deepEqual(d, { id: 'h:5', provider: 'h', name: 'Lamp', room: 'Den', type: 'light', on: true, level: 40, online: true });
  assert.equal(p._normalize({ id: '6', capabilities: ['Sensor'] }), null);
  // Matter-style device: no Switch capability string, but switch attribute + on/off commands
  const m = p._normalize({ id: '399', name: 'GE Cync Plug', label: 'Dining Room Corner Lamp', type: 'Generic Matter Switch', room: 'Kitchen',
    capabilities: ['Refresh'], attributes: [{ name: 'switch', currentValue: 'off' }], commands: [{ command: 'on' }, { command: 'off' }] });
  assert.deepEqual([m.name, m.room, m.type, m.on], ['Dining Room Corner Lamp', 'Kitchen', 'light', false]);
  assert.equal(p._normalize({ id: '7', capabilities: ['Refresh'], commands: ['refresh'] }), null);
});

test('hubitat builds base url from url or host', () => {
  const a = new HubitatProvider({ url: 'https://h.example.net/', appId: '9', accessToken: 't' });
  assert.equal(a.base, 'https://h.example.net/apps/api/9');
  const b = new HubitatProvider({ host: '10.0.0.2', appId: '9', accessToken: 't' });
  assert.equal(b.base, 'http://10.0.0.2/apps/api/9');
});

test('server serves and toggles mock devices', async () => {
  const cfg = path.join(os.tmpdir(), `shui-${process.pid}.json`);
  fs.writeFileSync(cfg, JSON.stringify({ port: 18080, logFile: path.join(os.tmpdir(), `shui-log-${process.pid}.jsonl`), providers: [{ type: 'mock' }] }));
  const srv = spawn('node', ['src/server.js'], { env: { ...process.env, CONFIG: cfg }, stdio: 'ignore' });
  try {
    await new Promise(r => setTimeout(r, 800));
    const list = await (await fetch('http://localhost:18080/api/devices')).json();
    assert.equal(list.length, 24);
    const d = list[0];
    const r = await (await fetch(`http://localhost:18080/api/devices/${encodeURIComponent(d.id)}/power`, { method: 'POST', body: JSON.stringify({ on: !d.on }) })).json();
    assert.equal(r.on, !d.on);
    assert.equal((await fetch('http://localhost:18080/')).status, 200);
    const log = await (await fetch('http://localhost:18080/api/log')).json();
    assert.equal(log[0].type, 'state');           // newest first
    assert.equal(log[0].source, 'app');
    assert.equal(log[0].on, !d.on);
    assert.ok(log.some(e => e.type === 'info'));  // startup entry
  } finally { srv.kill(); fs.unlinkSync(cfg); }
});

test('config hide + per-provider rooms are applied', async () => {
  const cfg = path.join(os.tmpdir(), `shui2-${process.pid}.json`);
  fs.writeFileSync(cfg, JSON.stringify({ port: 18083, logFile: path.join(os.tmpdir(), `shui2-log-${process.pid}.jsonl`),
    hide: ['mock:0'], providers: [{ type: 'mock', rooms: { 1: 'Garage', 'Lamp 2': 'Attic' } }] }));
  const srv = spawn('node', ['src/server.js'], { env: { ...process.env, CONFIG: cfg }, stdio: 'ignore' });
  try {
    await new Promise(r => setTimeout(r, 800));
    const list = await (await fetch('http://localhost:18083/api/devices')).json();
    assert.equal(list.length, 23);
    assert.ok(!list.some(d => d.id === 'mock:0'));
    assert.equal(list.find(d => d.id === 'mock:1').room, 'Garage');
  } finally { srv.kill(); fs.unlinkSync(cfg); }
});

test('POST /api/refresh rescans and reports device count', async () => {
  const cfg = path.join(os.tmpdir(), `shui3-${process.pid}.json`);
  fs.writeFileSync(cfg, JSON.stringify({ port: 18084, logFile: path.join(os.tmpdir(), `shui3-log-${process.pid}.jsonl`), providers: [{ type: 'mock' }] }));
  const srv = spawn('node', ['src/server.js'], { env: { ...process.env, CONFIG: cfg }, stdio: 'ignore' });
  try {
    await new Promise(r => setTimeout(r, 800));
    const r = await (await fetch('http://localhost:18084/api/refresh', { method: 'POST' })).json();
    assert.equal(r.devices, 24);
  } finally { srv.kill(); fs.unlinkSync(cfg); }
});

test('unknown provider types are skipped (e.g. a removed integration) instead of crashing', async () => {
  const cfg = path.join(os.tmpdir(), `shui4-${process.pid}.json`);
  fs.writeFileSync(cfg, JSON.stringify({ port: 18088, logFile: path.join(os.tmpdir(), `shui4-log-${process.pid}.jsonl`),
    providers: [{ type: 'tplink', id: 'kasa', discover: true }, { type: 'mock' }] }));
  const srv = spawn('node', ['src/server.js'], { env: { ...process.env, CONFIG: cfg }, stdio: 'ignore' });
  try {
    await new Promise(r => setTimeout(r, 800));
    assert.equal((await (await fetch('http://localhost:18088/api/devices')).json()).length, 24);
    const log = await (await fetch('http://localhost:18088/api/log')).json();
    assert.ok(log.some(e => e.type === 'error' && /kasa/.test(e.text)));
  } finally { srv.kill(); fs.unlinkSync(cfg); }
});
