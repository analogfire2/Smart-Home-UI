'use strict';
const ICONS = {
  light: '<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3z"/>',
  switch: '<rect x="6" y="3" width="12" height="18" rx="3"/><path d="M12 7v4"/>',
  outlet: '<rect x="4" y="4" width="16" height="16" rx="4"/><path d="M9 9v2M15 9v2M10 16h4"/>',
  other: '<circle cx="12" cy="12" r="8"/>',
};
const $ = s => document.querySelector(s);
const devices = new Map();
const store = (k, v) => { try { return v === undefined ? localStorage.getItem(k) : localStorage.setItem(k, v); } catch { } };
const pinned = new Set(); // tiles toggled while filtered stay visible until the filter is clicked again
const state = { filter: store('filter') || 'all', sort: store('sort') || 'name', group: store('group') || 'room', q: '' };

for (const k of ['sort', 'group']) { $('#' + k).value = state[k]; $('#' + k).onchange = e => { state[k] = e.target.value; store(k, state[k]); render(); }; }
$('#q').oninput = e => { state.q = e.target.value.toLowerCase(); render(); };
document.querySelectorAll('#filter button').forEach(b => b.onclick = () => { pinned.clear(); state.filter = b.dataset.v; store('filter', state.filter); render(); });

function cmp(a, b) {
  const byName = a.name.localeCompare(b.name, undefined, { numeric: true });
  if (state.sort === 'on') return (b.on - a.on) || byName;
  if (state.sort === 'off') return (a.on - b.on) || byName;
  return byName;
}
const sizeCls = n => n.length > 26 ? 'xs' : n.length > 14 ? 'sm' : '';
const esc = t => String(t ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const tile = d => `<div class="tile ${d.on ? 'on' : ''} ${d.online ? '' : 'off-line'} ${sizeCls(d.name)}" data-id="${esc(d.id)}" title="${esc(d.name)}">
  <svg viewBox="0 0 24 24">${ICONS[d.type] || ICONS.other}</svg><span>${esc(d.name)}</span></div>`;

function render() {
  document.querySelectorAll('#filter button').forEach(b => b.classList.toggle('act', b.dataset.v === state.filter));
  let list = [...devices.values()].filter(d =>
    (state.filter === 'all' || (state.filter === 'on') === d.on || pinned.has(d.id)) && (!state.q || (d.name + (d.room || '')).toLowerCase().includes(state.q)));
  $('#count').textContent = `${list.filter(d => d.on).length}/${list.length} on`;
  list.sort(cmp);
  let html = '';
  if (state.group === 'room') {
    const g = {};
    for (const d of list) (g[d.room || 'No room'] ||= []).push(d);
    for (const room of Object.keys(g).sort((a, b) => a === 'No room' ? 1 : b === 'No room' ? -1 : a.localeCompare(b))) {
      const on = g[room].filter(d => d.on).length;
      html += `<h2>${room.replace(/</g, '&lt;')} <button data-room="${room.replace(/"/g, '&quot;')}">${on}/${g[room].length} on · ${on ? 'all off' : 'all on'}</button></h2><div class="grid">${g[room].map(tile).join('')}</div>`;
    }
  } else html = `<div class="grid">${list.map(tile).join('')}</div>`;
  $('#main').innerHTML = html;
}

async function power(d, on) {
  if (state.filter !== 'all') pinned.add(d.id);
  d.on = on; render();   // optimistic
  try {
    const r = await fetch(`/api/devices/${encodeURIComponent(d.id)}/power`, { method: 'POST', body: JSON.stringify({ on }) });
    if (!r.ok) throw new Error((await r.json()).error);
    setTimeout(load, 2500); setTimeout(load, 6500); // reconcile with the server even if the live connection was dropped
  } catch (e) { d.on = !on; render(); toast('Failed: ' + e.message); }
}
$('#main').onclick = e => {
  const t = e.target.closest('.tile'), rb = e.target.closest('[data-room]');
  if (t) { const d = devices.get(t.dataset.id); power(d, !d.on); }
  else if (rb) {
    const ds = [...devices.values()].filter(d => (d.room || 'No room') === rb.dataset.room);
    const on = !ds.some(d => d.on); ds.forEach(d => power(d, on));
  }
};
function toast(m, err = true) { const t = $('#toast'); t.textContent = m; t.style.background = err ? '' : '#2f6f3e'; t.hidden = false; setTimeout(() => (t.hidden = true), 3000); }

const merge = list => { for (const d of list) devices.set(d.id, d); render(); };
async function load() {
  try {
    const list = await (await fetch('/api/devices')).json();
    devices.clear();            // full resync, so devices removed at the source disappear too
    merge(list);
  } catch { toast('Server unreachable'); }
}
load();
const es = new EventSource('/api/events');
es.onmessage = e => merge(JSON.parse(e.data));
es.onopen = load; // resync after reconnect

// ---------- activity log view ----------
let logs = [];          // newest first
let view = 'devices';
const SOURCES = { app: 'from this app', external: 'changed outside this app', push: 'hub event', verify: 'corrected: device reported a different state' };
function renderLog() {
  if (!logs.length) { $('#log').innerHTML = '<div class="empty">No activity yet.</div>'; return; }
  let html = '', day = '';
  for (const e of logs) {
    const dt = new Date(e.ts), d = dt.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
    if (d !== day) { day = d; html += `<div class="day">${esc(d)}</div>`; }
    const time = dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    let cls = '', dot = '', msg = '', sub = '';
    if (e.type === 'state') {
      dot = e.on ? 'on' : ''; msg = `<b>${esc(e.name)}</b> turned ${e.on ? 'on' : 'off'}`;
      sub = [e.room, SOURCES[e.source] + (e.who ? ` (${e.who})` : '')].filter(Boolean).join(' · ');
    } else if (e.type === 'online') {
      msg = `<b>${esc(e.name)}</b> went ${e.online ? 'online' : 'offline'}`; sub = e.room || '';
    } else if (e.type === 'error') {
      cls = 'err'; dot = 'err'; msg = e.name ? `<b>${esc(e.name)}</b>: ${esc(e.text)}` : esc(e.text); sub = e.who || '';
    } else msg = esc(e.text);
    html += `<div class="row ${cls}"><time>${esc(time)}</time><span class="dot ${dot}"></span><div class="msg">${msg}${sub ? `<span class="sub">${esc(sub)}</span>` : ''}</div></div>`;
  }
  $('#log').innerHTML = html;
}
async function loadLog() { try { logs = await (await fetch('/api/log?limit=300')).json(); if (view === 'log') renderLog(); } catch { } }
function showView(v) {
  view = v;
  $('#main').hidden = $('#controls').hidden = v !== 'devices';
  $('#log').hidden = v !== 'log';
  $('#setup').hidden = v !== 'setup';
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('act', b.dataset.view === v));
  history.replaceState(null, '', v === 'devices' ? location.pathname : '#' + v);
  if (v === 'log') { renderLog(); loadLog(); }
  if (v === 'setup' && window.initSetup) initSetup();
}
document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => showView(b.dataset.view));
es.addEventListener('log', e => { logs.unshift(JSON.parse(e.data)); if (logs.length > 500) logs.pop(); if (view === 'log') renderLog(); });
es.addEventListener('open', loadLog);
loadLog();
if (location.hash === '#log') showView('log');
else if (location.hash === '#setup') showView('setup');

// ---------- manual rescan ----------
$('#refresh').onclick = async () => {
  const b = $('#refresh'); b.classList.add('spin');
  try {
    const r = await (await fetch('/api/refresh', { method: 'POST' })).json();
    const before = devices.size; await load();
    toast(`${r.devices} devices` + (devices.size > before ? ` (+${devices.size - before} new)` : ''), false);
  } catch { toast('Rescan failed'); }
  b.classList.remove('spin');
};

// Phones suspend background tabs and silently drop the live connection: resync when the page is shown again.
document.addEventListener('visibilitychange', () => { if (!document.hidden) { load(); loadLog(); } });
window.addEventListener('pageshow', e => { if (e.persisted) { load(); loadLog(); } });
