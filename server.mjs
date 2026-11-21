#!/usr/bin/env node
// SPMS 技术问答 —— 开发 / 预览 / 轻量生产服务器（仅用 Node 标准库，无需 npm install）
//
//   node server.mjs                                 浏览器内模拟（mode=mock），默认 127.0.0.1:5173
//   node server.mjs --mode real --mock-api          真实请求链路 + 服务端模拟 /api/ask（验证 fetch、错误码、超时）
//   node server.mjs --mode real --proxy http://127.0.0.1:8090   真实请求，/api/* 转发给 Linux Agent 的问答服务
//   node server.mjs --root dist --host 0.0.0.0 --port 8080 --proxy http://127.0.0.1:8090   无 nginx 时的生产用法
//
// --mode 不传时直接使用 root 目录下的 config.js。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mockRespond } from './public/js/mock.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]);
  return acc;
}, []));

const PORT = Number(args.port || process.env.PORT || 5173);
const HOST = args.host || process.env.HOST || '127.0.0.1';
const ROOT = path.resolve(here, args.root || 'public');
const MODE = args.mode && args.mode !== true ? String(args.mode) : '';
const PROXY = args.proxy && args.proxy !== true ? new URL(String(args.proxy)) : null;
const MOCK_API = !!args['mock-api'];
const PROXY_TIMEOUT_MS = Number(args['proxy-timeout'] || 310000);
const MAX_BODY = 256 * 1024;

if (MODE && !['mock', 'real'].includes(MODE)) { console.error('--mode 只能是 mock 或 real'); process.exit(1); }
if (PROXY && MOCK_API) { console.error('--proxy 与 --mock-api 不能同时使用'); process.exit(1); }

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

function send(res, status, headers, body) {
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
  res.end(body);
}

function log(req, status, extra = '') {
  console.log(`${new Date().toISOString()} ${req.method} ${req.url} ${status}${extra ? ' ' + extra : ''}`);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function handleMockApi(req, res) {
  if (req.method !== 'POST') return send(res, 405, { Allow: 'POST', 'Content-Type': 'application/json' }, JSON.stringify({ error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 POST' } }));
  let body;
  try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); }
  catch (e) { return send(res, e.status || 400, { 'Content-Type': 'application/json' }, JSON.stringify({ error: { code: 'BAD_JSON', message: '请求体不是合法 JSON' } })); }
  const r = mockRespond(body);
  let closed = false;
  res.on('close', () => { closed = true; });
  setTimeout(() => { if (!closed) { send(res, r.status, { ...r.headers, 'Cache-Control': 'no-store' }, r.body); log(req, r.status, '(mock-api)'); } }, r.delayMs);
}

function handleProxy(req, res) {
  const target = new URL(req.url, PROXY);
  const headers = { ...req.headers, host: PROXY.host };
  for (const h of ['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade']) delete headers[h];
  headers['x-forwarded-for'] = req.socket.remoteAddress || '';
  const up = http.request(target, { method: req.method, headers, timeout: PROXY_TIMEOUT_MS }, (upRes) => {
    res.writeHead(upRes.statusCode || 502, { ...SECURITY_HEADERS, ...upRes.headers, 'cache-control': 'no-store' });
    upRes.pipe(res);
    log(req, upRes.statusCode, `-> ${target.origin}`);
  });
  up.on('timeout', () => up.destroy(Object.assign(new Error('upstream timeout'), { code: 'ETIMEDOUT' })));
  up.on('error', (e) => {
    if (res.headersSent) return res.destroy();
    const timeout = e.code === 'ETIMEDOUT';
    send(res, timeout ? 504 : 502, { 'Content-Type': 'application/json; charset=utf-8' },
      JSON.stringify({ error: { code: timeout ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNAVAILABLE', message: timeout ? '问答服务处理超时。' : '无法连接问答服务。' } }));
    log(req, timeout ? 504 : 502, `proxy error ${e.code || e.message}`);
  });
  res.on('close', () => { if (!res.writableEnded) up.destroy(); }); // 浏览器停止 → 中断上游
  req.pipe(up);
}

function serveConfig(res) {
  const file = path.join(ROOT, 'config.js');
  let text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : 'window.NETECO_QA_CONFIG = {};';
  if (MODE) text += `\n// 由 server.mjs --mode ${MODE} 覆盖\nwindow.NETECO_QA_CONFIG = Object.assign({}, window.NETECO_QA_CONFIG, { mode: ${JSON.stringify(MODE)} });\n`;
  send(res, 200, { 'Content-Type': MIME['.js'], 'Cache-Control': 'no-store' }, text);
}

function serveStatic(req, res) {
  let rel;
  try { rel = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { return send(res, 400, {}, 'bad request'); }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.resolve(ROOT, '.' + rel);
  if (!file.startsWith(ROOT + path.sep)) return send(res, 403, {}, 'forbidden');
  if (rel === '/config.js') return serveConfig(res);
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, { 'Content-Type': 'text/plain; charset=utf-8' }, 'not found');
    const ext = path.extname(file).toLowerCase();
    const cache = ext === '.html' ? 'no-cache' : 'public, max-age=300';
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': cache });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

const server = http.createServer((req, res) => {
  const p = (req.url || '/').split('?')[0];
  if (p === '/healthz') return send(res, 200, { 'Content-Type': 'text/plain' }, 'ok');
  if (p.startsWith('/api/')) {
    if (MOCK_API && p === '/api/ask') return handleMockApi(req, res);
    if (PROXY) return handleProxy(req, res);
    return send(res, 404, { 'Content-Type': 'application/json; charset=utf-8' }, JSON.stringify({ error: { code: 'NO_API', message: '开发服务器未配置 /api（使用 --mock-api 或 --proxy）。' } }));
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { Allow: 'GET, HEAD' }, 'method not allowed');
  serveStatic(req, res);
});
server.requestTimeout = 0; // 长时间问答由代理超时控制

server.listen(PORT, HOST, () => {
  console.log(`SPMS 技术问答  http://${HOST}:${PORT}/`);
  console.log(`  root=${ROOT}  mode=${MODE || '(config.js)'}  api=${MOCK_API ? 'server mock' : PROXY ? 'proxy -> ' + PROXY.origin : 'none'}`);
});
