'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const SCRIPT = path.join(__dirname, '..', '..', 'tools', 'tuya_bridge.py');
const HINT = 'Install the helper: python3 -m venv .venv && .venv/bin/pip install tinytuya';

function pythonPath(cfgPython) {
  if (process.env.TUYA_PYTHON) return process.env.TUYA_PYTHON;
  if (cfgPython) return cfgPython;
  const venv = path.join(__dirname, '..', '..', '.venv', 'bin', 'python');
  return fs.existsSync(venv) ? venv : 'python3';
}

/** Long-running TinyTuya helper process with request/response matching. Restarts itself after a crash. */
class Bridge {
  constructor(python) { this.python = python; this.proc = null; this.pending = new Map(); this.seq = 0; this.stderr = ''; }

  _start() {
    if (this.proc) return;
    const p = spawn(this.python, [SCRIPT], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = p; this.stderr = '';
    readline.createInterface({ input: p.stdout }).on('line', line => {
      let msg; try { msg = JSON.parse(line); } catch { return; }
      const w = this.pending.get(msg.id);
      if (w) { this.pending.delete(msg.id); clearTimeout(w.timer); w.resolve(msg); }
    });
    p.stderr.on('data', d => { this.stderr = (this.stderr + d).slice(-2000); });
    const fail = reason => {
      if (this.proc === p) this.proc = null;
      for (const [id, w] of this.pending) { clearTimeout(w.timer); w.reject(new Error(reason)); this.pending.delete(id); }
    };
    p.on('error', e => fail(e.code === 'ENOENT' ? `Python not found ("${this.python}"). ${HINT}` : e.message));
    p.on('exit', () => {
      const tail = this.stderr.trim().split('\n').pop() || 'exited';
      fail(/No module named 'tinytuya'|ModuleNotFoundError/.test(this.stderr) ? `TinyTuya is not installed. ${HINT}` : `Tuya helper stopped: ${tail}`);
    });
  }

  call(cmd, payload = {}, timeoutMs = 20000) {
    this._start();
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Tuya helper timed out (${cmd})`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.proc.stdin.write(JSON.stringify({ id, cmd, ...payload }) + '\n'); }
      catch (e) { this.pending.delete(id); clearTimeout(timer); reject(e); }
    }).then(r => { if (r.error && !r.results && cmd !== 'probe' && cmd !== 'set') throw new Error(r.error); return r; });
  }
}

let shared = null;
const getBridge = cfgPython => (shared ||= new Bridge(pythonPath(cfgPython)));
module.exports = { Bridge, getBridge, HINT };
