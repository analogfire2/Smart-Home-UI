'use strict';
const http = require('http');
const https = require('https');

/**
 * Small HTTP(S) JSON helper. `insecure` skips certificate verification, needed for
 * the Hue bridge, which presents a certificate from Signify's private CA. LAN use only.
 */
function request({ scheme = 'https', host, port, method = 'GET', path, headers = {}, body, insecure = false, timeout = 8000 }) {
  return new Promise((resolve, reject) => {
    const lib = scheme === 'http' ? http : https;
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = lib.request({
      host, port, method, path, timeout,
      headers: { Accept: 'application/json', ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers },
      ...(scheme === 'https' && insecure ? { rejectUnauthorized: false } : {}),
    }, res => {
      let data = '';
      res.on('data', c => (data += c));
      res.on('end', () => {
        let json = null;
        try { json = data ? JSON.parse(data) : null; } catch { /* non-JSON body */ }
        resolve({ status: res.statusCode, json, text: data });
      });
    });
    req.on('timeout', () => req.destroy(new Error(`timeout ${method} ${path}`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}
module.exports = { request };
