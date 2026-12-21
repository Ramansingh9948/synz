/*
  src/dock/client.js — Minimal HTTP client for the dock socket (CLI, bench, tests).
*/

'use strict';

const http = require('http');

function request(socketPath, method, path, { body = null, timeout = 5000, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const req = http.request({
      socketPath,
      method,
      path,
      headers: payload
        ? { ...headers, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
        : headers,
      timeout,
    }, res => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', c => { raw += c; });
      res.on('end', () => {
        let parsed = raw;
        if ((res.headers['content-type'] || '').includes('application/json') && raw) {
          try { parsed = JSON.parse(raw); } catch (_) {}
        }
        resolve({ status: res.statusCode, headers: res.headers, body: parsed });
      });
    });
    req.on('timeout', () => req.destroy(new Error(`dock request timed out: ${method} ${path}`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function ping(socketPath, timeout = 1000) {
  try {
    const res = await request(socketPath, 'GET', '/_ping', { timeout });
    return res.status === 200 && res.body === 'OK';
  } catch (_) {
    return false;
  }
}

module.exports = { request, ping };
