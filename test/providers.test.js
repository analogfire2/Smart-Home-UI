'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const net = require('node:net');
const dgram = require('node:dgram');
const { HueProvider } = require('../src/providers/hue');
const { TuyaProvider, sign } = require('../src/providers/tuya');
const { TpLinkProvider, encrypt, decrypt } = require('../src/providers/tplink');

const listen = (server, host = '127.0.0.1') => new Promise(r => server.listen(0, host, () => r(server.address().port)));
const body = req => new Promise(r => { let b = ''; req.on('data', c => (b += c)); req.on('end', () => r(b ? JSON.parse(b) : null)); });

test('hue: lists lights with rooms/type/online and toggles', async () => {
  const puts = [];
  const data = {
    light: [
      { id: 'L1', owner: { rid: 'D1' }, metadata: { name: 'Desk lamp' }, on: { on: true }, dimming: { brightness: 55.4 } },
      { id: 'L2', owner: { rid: 'D2' }, metadata: { name: 'Heater plug' }, on: { on: false } },
    ],
    device: [{ id: 'D1', product_data: { product_archetype: 'sultan_bulb' } }, { id: 'D2', product_data: { product_archetype: 'plug' } }],
    room: [{ children: [{ rid: 'D1', rtype: 'device' }], metadata: { name: 'Den' } }],
    zigbee_connectivity: [{ owner: { rid: 'D2' }, status: 'connectivity_issue' }],
  };
  const srv = http.createServer(async (req, res) => {
    assert.equal(req.headers['hue-application-key'], 'KEY');
    const m = req.url.match(/^\/clip\/v2\/resource\/(\w+)(?:\/(\w+))?$/);
    if (req.method === 'PUT') puts.push([m[1], m[2], await body(req)]);
    res.end(JSON.stringify({ errors: [], data: req.method === 'GET' ? data[m[1]] : [] }));
  });
  const port = await listen(srv);
  try {
    const p = new HueProvider({ id: 'hue', host: '127.0.0.1', port, scheme: 'http', appKey: 'KEY' });
    const list = await p.list();
    assert.deepEqual(list[0], { id: 'hue:L1', provider: 'hue', name: 'Desk lamp', room: 'Den', type: 'light', on: true, level: 55, online: true });
    assert.equal(list[1].type, 'outlet'); assert.equal(list[1].online, false); assert.equal(list[1].room, null);
    await p.setPower('L2', true);
    assert.deepEqual(puts, [['light', 'L2', { on: { on: true } }]]);
  } finally { srv.close(); }
});

test('tuya: signs requests, lists switches (incl. multi-gang) and sends commands', async () => {
  const cmds = [];
  const verify = (req, token) => {
    const u = new URL(req.url, 'http://x'); const h = req.headers;
    const expect = sign({ clientId: 'AID', secret: 'SEC', token, t: h.t, nonce: h.nonce, method: req.method, path: u.pathname + u.search, body: req._body || '' });
    assert.match(h.sign, /^[0-9A-F]{64}$/);
    assert.equal(h.sign, expect);
  };
  const srv = http.createServer(async (req, res) => {
    const raw = await new Promise(r => { let b = ''; req.on('data', c => (b += c)); req.on('end', () => r(b)); });
    req._body = raw;
    res.setHeader('Content-Type', 'application/json');
    if (req.url.startsWith('/v1.0/token')) { verify(req, ''); return res.end(JSON.stringify({ success: true, result: { access_token: 'TOK', expire_time: 7200 } })); }
    assert.equal(req.headers.access_token, 'TOK'); verify(req, 'TOK');
    if (req.url === '/v1.0/users/UID/devices') return res.end(JSON.stringify({ success: true, result: [
      { id: 'd1', name: 'Bedside', category: 'dj', online: true, status: [{ code: 'switch_led', value: true }, { code: 'bright_value_v2', value: 500 }] },
      { id: 'd2', name: 'Wall switch', category: 'kg', online: false, status: [{ code: 'switch_1', value: false }, { code: 'switch_2', value: true }] },
      { id: 'd3', name: 'Sensor', category: 'wsdcg', online: true, status: [{ code: 'va_temperature', value: 21 }] },
    ] }));
    if (req.url === '/v1.0/devices/d2/commands') { cmds.push(JSON.parse(raw)); return res.end(JSON.stringify({ success: true, result: true })); }
    res.end(JSON.stringify({ success: false, code: 404, msg: 'nope' }));
  });
  const port = await listen(srv);
  try {
    const p = new TuyaProvider({ id: 'sl', endpoint: `http://127.0.0.1:${port}`, accessId: 'AID', accessSecret: 'SEC', uid: 'UID' });
    const list = await p.list();
    assert.deepEqual(list.map(d => [d.id, d.name, d.type, d.on, d.online]), [
      ['sl:d1.switch_led', 'Bedside', 'light', true, true],
      ['sl:d2.switch_1', 'Wall switch 1', 'switch', false, false],
      ['sl:d2.switch_2', 'Wall switch 2', 'switch', true, false],
    ]);
    await p.setPower('d2.switch_1', true);
    assert.deepEqual(cmds, [{ commands: [{ code: 'switch_1', value: true }] }]);
    assert.equal(p.defaultPollMs, 30000);
  } finally { srv.close(); }
});

test('tplink: legacy protocol list, toggle plug/strip outlet, discovery', async () => {
  const sent = [];
  const mk = info => (sock) => {
    let buf = Buffer.alloc(0);
    sock.on('data', d => {
      buf = Buffer.concat([buf, d]);
      if (buf.length < 4 || buf.length < 4 + buf.readUInt32BE(0)) return;
      const cmd = JSON.parse(decrypt(buf.subarray(4)));
      buf = Buffer.alloc(0);
      let reply;
      if (cmd.system.get_sysinfo) reply = { system: { get_sysinfo: info } };
      else { sent.push(cmd); reply = { system: { set_relay_state: { err_code: 0 } } }; }
      sock.write(encrypt(JSON.stringify(reply), true));
    });
  };
  const plug = { alias: 'Lamp', deviceId: 'PLUG1', model: 'HS103(US)', relay_state: 0 };
  const strip = { alias: 'Strip', deviceId: 'STRIP1', model: 'HS300(US)', children: [{ id: 'STRIP100', alias: 'TV', state: 1 }, { id: 'STRIP101', alias: 'Console', state: 0 }] };
  const a = net.createServer(mk(plug)), b = net.createServer(mk(strip));
  const port = await listen(a);
  await new Promise(r => b.listen(port, '127.0.0.2', r));
  const udp = dgram.createSocket('udp4');
  udp.on('message', (m, r) => udp.send(encrypt(JSON.stringify({ system: { get_sysinfo: plug } })), r.port, r.address));
  await new Promise(r => udp.bind(port, '127.0.0.1', r));
  try {
    const p = new TpLinkProvider({ id: 'kasa', port, devices: [{ host: '127.0.0.2' }, { host: '127.0.0.9', name: 'Ghost' }], rooms: {} });
    const list = await p.list();
    assert.deepEqual(list.map(d => [d.id, d.name, d.on, d.online]).sort(), [
      ['kasa:127.0.0.9', 'Ghost', false, false], ['kasa:STRIP100', 'TV', true, true], ['kasa:STRIP101', 'Console', false, true]]);

    const d = new TpLinkProvider({ id: 'k2', port, discover: true, discoveryAddress: '127.0.0.1', devices: [{ host: '127.0.0.2' }] });
    const l2 = await d.list();
    assert.ok(l2.some(x => x.id === 'k2:PLUG1' && x.type === 'outlet' && !x.on), 'discovered plug');
    await d.setPower('PLUG1', true);
    await p.setPower('STRIP101', true);
    assert.deepEqual(sent, [
      { system: { set_relay_state: { state: 1 } } },
      { context: { child_ids: ['STRIP101'] }, system: { set_relay_state: { state: 1 } } }]);
  } finally { a.close(); b.close(); udp.close(); }
});
