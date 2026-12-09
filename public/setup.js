/* Setup tab: PIN gate + Smart Life (Tuya) local setup wizard. Keys never reach the browser. */
'use strict';
(() => {
  const root = () => document.querySelector('#setup');
  const esc = t => String(t ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ls = (k, v) => { try { return v === undefined ? localStorage.getItem(k) || '' : localStorage.setItem(k, v); } catch { return ''; } };
  const S = { token: (() => { try { return sessionStorage.getItem('setupToken') || ''; } catch { return ''; } })(), step: 1, devices: [], found: {}, sel: {}, msg: '', busy: false, saved: [], status: null, scan: null, tested: {} };

  async function api(path, body) {
    const r = await fetch('/api/setup/' + path, { method: body === undefined ? 'GET' : 'POST', headers: { 'x-setup-token': S.token, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401 && S.token) { S.token = ''; try { sessionStorage.removeItem('setupToken'); } catch { } }
    if (!r.ok) throw Object.assign(new Error(j.error || r.statusText), { status: r.status });
    return j;
  }
  const busy = async fn => { S.busy = true; S.msg = ''; draw(); try { await fn(); } catch (e) { S.msg = e.message; if (e.status === 401) S.msg = e.message; } S.busy = false; draw(); };
  const err = () => (S.msg ? `<div class="err">${esc(S.msg)}</div>` : '');
  const roomList = () => `<datalist id="rooms">${[...new Set([...devices.values()].map(d => d.room).filter(Boolean))].map(r => `<option value="${esc(r)}">`).join('')}</datalist>`;

  function pinView() {
    return `<h3>Setup</h3><div class="card"><label>Setup PIN</label>
      <input id="pin" type="password" inputmode="numeric" autocomplete="off" placeholder="PIN">
      ${err()}<div class="btns"><button class="primary" data-a="auth" ${S.busy ? 'disabled' : ''}>Unlock</button></div></div>`;
  }

  function savedView() {
    if (!S.saved.length) return '';
    return `<h3>Smart Life devices already set up (${S.saved.length})</h3><div class="card">${S.saved.map(d => `
      <div class="dev"><div class="row2"><b style="flex:1">${esc(d.name)}</b><button data-a="remove" data-id="${esc(d.id)}" data-dp="${esc(d.dp)}">Remove</button></div>
      <div class="note">${esc(d.room || 'No room')} · ${esc(d.ip)} · v${esc(d.version)}</div></div>`).join('')}</div>`;
  }

  function helperView() {
    const h = S.status?.helper;
    if (!h) return '';
    return h.ok ? `<div class="note ok">Local helper ready (TinyTuya ${esc(h.tinytuya)})</div>`
      : `<div class="card"><div class="err">${esc(h.error)}</div><div class="note">On the Pi, run:<br><code>cd ~/smart-home-ui && python3 -m venv .venv && .venv/bin/pip install tinytuya</code><br>then restart the service and reload this page.</div></div>`;
  }

  const stepTitle = n => `<div class="steps">Step ${n} of 5 · Smart Life (Tuya) local setup</div>`;

  function step1() {
    return `${stepTitle(1)}<div class="card"><div class="note">Smart Life needs a one-time lookup of each device's secret key from the Tuya cloud. Your Access Secret is used once and is not stored.
      You need a project at iot.tuya.com (Smart Home) with your Smart Life account linked (Devices &gt; Link Tuya App Account) and the IoT Core API subscribed.</div>
      <label>Data center (must match your project)</label>
      <select id="region">${[['us', 'Western America (us)'], ['us-e', 'Eastern America (us-e)'], ['eu', 'Central Europe (eu)'], ['eu-w', 'Western Europe (eu-w)'], ['in', 'India (in)'], ['cn', 'China (cn)'], ['sg', 'Singapore (sg)']].map(([v, l]) => `<option value="${v}" ${ls('tuyaRegion') === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
      <label>Access ID / Client ID</label><input id="accessId" autocomplete="off" value="${esc(ls('tuyaAccessId'))}">
      <label>Access Secret</label><input id="accessSecret" type="password" autocomplete="off">
      <label>Linked account UID (from the project's Devices &gt; Link Tuya App Account list)</label><input id="uid" autocomplete="off" value="${esc(ls('tuyaUid'))}">
      <label>...or the ID of any one device (Smart Life app &gt; device &gt; settings &gt; Device Information)</label><input id="sample" autocomplete="off">
      ${err()}<div class="btns"><button class="primary" data-a="cloud" ${S.busy ? 'disabled' : ''}>${S.busy ? 'Fetching...' : 'Fetch my devices'}</button></div></div>`;
  }

  function step2() {
    const ok = S.devices.filter(d => d.entries.length && d.hasKey);
    const skipped = S.devices.filter(d => !(d.entries.length && d.hasKey));
    return `${stepTitle(2)}<div class="card"><div class="note">Choose the devices to control. Only on/off devices are supported.</div>
      ${ok.map(d => { const s = S.sel[d.id]; return `<div class="dev"><div class="row2"><input type="checkbox" data-a="pick" data-id="${esc(d.id)}" ${s.on ? 'checked' : ''}>
        <b style="flex:1">${esc(d.name)}</b><span class="tag">${esc(d.category || '?')}</span></div>
        ${d.entries.map((e, i) => `<div class="row2"><input data-a="ename" data-id="${esc(d.id)}" data-i="${i}" value="${esc(s.names[i])}" placeholder="Name"></div>`).join('')}
        <div class="row2"><input list="rooms" data-a="room" data-id="${esc(d.id)}" value="${esc(s.room)}" placeholder="Room (optional)"></div></div>`; }).join('') || '<div class="note">No supported devices found.</div>'}
      ${roomList()}
      ${skipped.length ? `<div class="note">Skipped (no on/off switch or no key): ${skipped.map(d => esc(d.name)).join(', ')}</div>` : ''}
      <div class="btns"><button data-a="back">Back</button><button class="primary" data-a="to3" ${ok.some(d => S.sel[d.id].on) ? '' : 'disabled'}>Next: find on network</button></div></div>`;
  }

  function step3() {
    const picked = S.devices.filter(d => S.sel[d.id]?.on);
    const f = S.scan;
    return `${stepTitle(3)}<div class="card"><div class="note">The Pi must reach your devices on TCP port 6668. If they are on another VLAN, enter that network's range (e.g. <code>172.16.21.0/24</code>, max /22).</div>
      <label>Network range(s), comma separated</label><input id="ranges" value="${esc(ls('tuyaRanges'))}" placeholder="172.16.21.0/24">
      <label>...and/or specific device IPs, comma separated</label><input id="ips" placeholder="172.16.21.4">
      ${err()}
      <div class="btns"><button data-a="back">Back</button><button class="primary" data-a="scan" ${S.busy ? 'disabled' : ''}>${S.busy ? 'Scanning (can take a minute)...' : 'Scan'}</button></div></div>
      ${f ? `<div class="card"><div class="note">Scanned ${f.scanned} addresses; ${f.open.length} with port 6668 open.</div>
        ${picked.map(d => { const m = S.found[d.id]; return `<div class="dev"><div class="row2"><b style="flex:1">${esc(d.name)}</b>${m ? `<span class="ok">${esc(m.ip)} · v${esc(m.version)}</span>` : '<span class="err" style="margin:0">not found</span>'}</div></div>`; }).join('')}
        ${f.unmatched.length ? `<div class="note">Devices answering on these addresses did not match your keys: ${f.unmatched.map(u => esc(u.ip)).join(', ')}</div>` : ''}
        <div class="btns"><button class="primary" data-a="to4" ${picked.some(d => S.found[d.id]) ? '' : 'disabled'}>Next: test</button></div></div>` : ''}`;
  }

  function step4() {
    const found = S.devices.filter(d => S.sel[d.id]?.on && S.found[d.id]);
    return `${stepTitle(4)}<div class="card"><div class="note">Tap Toggle and confirm the right light or plug switches. The device's state flips each time.</div>
      ${found.map(d => S.found[d.id].entries.map((e, i) => `<div class="dev"><div class="row2"><b style="flex:1">${esc(S.sel[d.id].names[i])}</b>
        <span class="note" id="t-${esc(d.id)}-${i}">${esc(S.tested[d.id + '.' + e.dp] || '')}</span>
        <button data-a="test" data-id="${esc(d.id)}" data-dp="${esc(e.dp)}">Toggle</button></div></div>`).join('')).join('')}
      ${err()}<div class="btns"><button data-a="to3">Back</button><button class="primary" data-a="save" ${S.busy ? 'disabled' : ''}>Save and finish</button></div></div>`;
  }

  function step5() {
    return `${stepTitle(5)}<div class="card"><div class="ok">Saved ${S.result.saved} device${S.result.saved === 1 ? '' : 's'}.</div>
      <div class="note">They are now on the Devices tab and polled every 10 seconds over your LAN. If you re-pair a device in the Smart Life app, its key changes: run this wizard again.</div>
      <div class="btns"><button class="primary" data-a="done">Go to Devices</button><button data-a="again">Add more</button></div></div>`;
  }

  function draw() {
    const el = root(); if (!el) return;
    if (!S.token) { el.innerHTML = pinView(); return; }
    const body = [step1, step2, step3, step4, step5][S.step - 1]();
    el.innerHTML = `${helperView()}${S.step === 1 ? savedView() : ''}${body}`;
  }

  const val = id => (document.querySelector('#' + id)?.value || '').trim();
  const split = s => s.split(/[,\s]+/).filter(Boolean);

  const actions = {
    auth: () => { const pin = val('pin'); return busy(async () => { const r = await api('auth', { pin }); S.token = r.token; try { sessionStorage.setItem('setupToken', r.token); } catch { } await loadSetup(); }); },
    cloud: () => {
      const b = { region: val('region'), accessId: val('accessId'), accessSecret: val('accessSecret'), uid: val('uid'), sampleDeviceId: val('sample') };
      ls('tuyaRegion', b.region); ls('tuyaAccessId', b.accessId); ls('tuyaUid', b.uid);
      return busy(async () => {
        const r = await api('tuya/cloud', b); S.devices = r.devices; S.sel = {}; S.found = {}; S.scan = null;
        for (const d of r.devices) S.sel[d.id] = { on: d.entries.length > 0 && d.hasKey, room: '', names: d.entries.map(e => d.name + e.suffix) };
        S.step = 2;
      });
    },
    pick: t => { S.sel[t.dataset.id].on = t.checked; draw(); },
    ename: t => { S.sel[t.dataset.id].names[+t.dataset.i] = t.value; },
    room: t => { S.sel[t.dataset.id].room = t.value; },
    back: () => { S.step = Math.max(1, S.step - 1); S.msg = ''; draw(); },
    to3: () => { S.step = 3; S.msg = ''; draw(); },
    scan: () => {
      ls('tuyaRanges', val('ranges'));
      const ranges = split(val('ranges')), ips = split(val('ips')); // read before busy() redraws the form
      return busy(async () => {
        const only = S.devices.filter(d => S.sel[d.id]?.on).map(d => d.id);
        const r = await api('tuya/scan', { ranges, ips, only });
        S.scan = r; S.found = {}; for (const m of r.matches) S.found[m.id] = m;
      });
    },
    to4: () => { S.step = 4; S.msg = ''; draw(); },
    test: t => busy(async () => { const r = await api('tuya/test', { id: t.dataset.id, dp: t.dataset.dp }); S.tested[t.dataset.id + '.' + t.dataset.dp] = r.on ? 'now ON' : 'now OFF'; }),
    save: () => busy(async () => {
      const devs = S.devices.filter(d => S.sel[d.id]?.on && S.found[d.id]).map(d => ({
        id: d.id, room: S.sel[d.id].room, entries: S.found[d.id].entries.map((e, i) => ({ code: e.code, dp: e.dp, name: S.sel[d.id].names[i] })) }));
      S.result = await api('tuya/save', { devices: devs }); S.step = 5;
      if (window.load) window.load();
    }),
    done: () => { showView('devices'); S.step = 1; S.devices = []; draw(); },
    again: () => { S.step = 1; S.devices = []; loadSetup().then(draw); },
    remove: t => busy(async () => { await api('tuya/remove', { id: t.dataset.id, dp: t.dataset.dp }); await loadSetup(); if (window.load) window.load(); }),
  };

  async function loadSetup() {
    try { S.status = await api('status'); S.saved = (await api('tuya/saved')).devices; } catch (e) { if (e.status !== 401) S.msg = e.message; }
  }

  document.addEventListener('click', e => { const t = e.target.closest('#setup [data-a]'); if (t && actions[t.dataset.a] && t.tagName === 'BUTTON') actions[t.dataset.a](t); });
  document.addEventListener('change', e => { const t = e.target.closest('#setup [data-a]'); if (t && actions[t.dataset.a] && t.tagName === 'INPUT') actions[t.dataset.a](t); });
  document.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.id === 'pin') actions.auth(); });

  window.initSetup = async () => { draw(); if (S.token) { await loadSetup(); draw(); } };
  if (location.hash === '#setup') window.initSetup(); // page was opened/reloaded directly on the Setup tab
})();
