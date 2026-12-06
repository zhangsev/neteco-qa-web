#!/usr/bin/env node
// SPMS 技术问答 —— 开发 / 预览 / 轻量生产服务器（仅用 Node 标准库，无需 npm install）
//
//   node server.mjs                                 浏览器内模拟（mode=mock），默认 127.0.0.1:5173
//   node server.mjs --mode real --mock-api          真实请求链路 + 服务端模拟 /api/ask 与按 IP 的 /api/history
//   node server.mjs --mode real --proxy http://127.0.0.1:18080   真实请求，/api/* 转发给 Linux Agent 的问答服务
//   node server.mjs --root dist --host 0.0.0.0 --port 8080 --proxy http://127.0.0.1:18080   无 nginx 时的生产用法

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
const MOCK_HISTORY = MOCK_API && !args['no-history-api'];
const PROXY_TIMEOUT_MS = Number(args['proxy-timeout'] || 330000);
const MAX_BODY = 2 * 1024 * 1024;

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

// ---------- 模拟按客户端固定 IP 持久化的内存态存储 ----------
const ipStore = new Map(); // ip -> { active_id, conversations: [] }
const runningMockTimers = new Map(); // `${ip}:${turnId}` -> timeoutHandle

export function resolveClientIp(req) {
  const xri = req.headers['x-real-ip'];
  if (typeof xri === 'string' && xri.trim()) return xri.trim().replace(/^::ffff:/, '');
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim().replace(/^::ffff:/, '');
  return String(req.socket?.remoteAddress || '127.0.0.1').replace(/^::ffff:/, '');
}

function getIpRecord(ip) {
  if (!ipStore.has(ip)) ipStore.set(ip, { active_id: null, conversations: [] });
  return ipStore.get(ip);
}

function upsertMockTurn(ip, convId, turnId, patch) {
  if (!convId || !turnId) return;
  const rec = getIpRecord(ip);
  let conv = rec.conversations.find((c) => c.id === convId);
  const now = Date.now();
  if (!conv) {
    conv = { id: convId, title: String(patch.question || '新对话').split('\n')[0].slice(0, 40), createdAt: now, updatedAt: now, turns: [] };
    rec.conversations.unshift(conv);
  }
  let turn = conv.turns.find((t) => t.id === turnId);
  if (!turn) {
    turn = { id: turnId, startedAt: now, ...patch };
    conv.turns.push(turn);
  } else {
    Object.assign(turn, patch);
  }
  conv.updatedAt = now;
  rec.active_id = convId;
}

function mergeClientConversations(ip, activeId, incoming) {
  const rec = getIpRecord(ip);
  const serverTurns = new Map();
  for (const c of rec.conversations) {
    for (const t of (c.turns || [])) serverTurns.set(t.id, t);
  }
  const merged = (Array.isArray(incoming) ? incoming : []).slice(0, 30).map((c) => {
    const turns = (Array.isArray(c.turns) ? c.turns : []).map((ct) => {
      const st = serverTurns.get(ct.id);
      // 防止前端旧快照覆盖服务端已完成或正在运行的轮次
      if (st && ct.status === 'pending' && st.status !== 'pending') return st;
      return ct;
    });
    return { ...c, turns };
  });
  rec.conversations = merged;
  rec.active_id = activeId || merged[0]?.id || null;
}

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

async function handleMockHistory(req, res) {
  const ip = resolveClientIp(req);
  const rec = getIpRecord(ip);
  const u = new URL(req.url, 'http://x');

  if (req.method === 'GET') {
    return send(res, 200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' },
      JSON.stringify({ ip, active_id: rec.active_id, conversations: rec.conversations }));
  }
  if (req.method === 'PUT') {
    let body;
    try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); }
    catch { return send(res, 400, { 'Content-Type': MIME['.json'] }, JSON.stringify({ error: 'BAD_JSON' })); }
    mergeClientConversations(ip, body.active_id, body.conversations);
    return send(res, 200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' }, JSON.stringify({ ok: true, ip }));
  }
  if (req.method === 'DELETE') {
    const id = u.searchParams.get('id');
    if (id) {
      rec.conversations = rec.conversations.filter((c) => c.id !== id);
      if (rec.active_id === id) rec.active_id = rec.conversations[0]?.id || null;
    } else {
      rec.conversations = [];
      rec.active_id = null;
    }
    return send(res, 200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' }, JSON.stringify({ ok: true }));
  }
  return send(res, 405, { Allow: 'GET, PUT, DELETE' }, 'method not allowed');
}

async function handleMockCancel(req, res) {
  if (req.method !== 'POST') return send(res, 405, { Allow: 'POST' }, 'method not allowed');
  const ip = resolveClientIp(req);
  let body;
  try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch { body = {}; }
  const turnId = String(body.turn_id || '');
  const key = `${ip}:${turnId}`;
  const handle = runningMockTimers.get(key);
  if (handle) {
    clearTimeout(handle.timer);
    runningMockTimers.delete(key);
    upsertMockTurn(ip, handle.convId, turnId, {
      status: 'error',
      error: { kind: 'aborted', message: '已停止本次请求。', status: 0, code: 'ABORTED', requestId: '' },
    });
  }
  return send(res, 200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' }, JSON.stringify({ ok: true }));
}

async function handleMockApi(req, res) {
  if (req.method !== 'POST') return send(res, 405, { Allow: 'POST', 'Content-Type': 'application/json' }, JSON.stringify({ error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 POST' } }));
  let body;
  try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); }
  catch (e) { return send(res, e.status || 400, { 'Content-Type': 'application/json' }, JSON.stringify({ error: { code: 'BAD_JSON', message: '请求体不是合法 JSON' } })); }

  const ip = resolveClientIp(req);
  const convId = body.conversation_id ? String(body.conversation_id) : '';
  const turnId = body.turn_id ? String(body.turn_id) : '';
  const startedAt = Date.now();
  if (MOCK_HISTORY && convId && turnId) {
    upsertMockTurn(ip, convId, turnId, {
      question: String(body.raw_question || body.question || ''),
      context: String(body.context || ''),
      scope: body.scope || null,
      status: 'pending',
      startedAt,
      error: null,
    });
  }

  const r = mockRespond(body);
  let closed = false;
  res.on('close', () => { closed = true; });
  const key = `${ip}:${turnId}`;
  const timer = setTimeout(() => {
    runningMockTimers.delete(key);
    // 即使浏览器在等待期间按了 F5 断开连接，服务端仍把已完成结果写入该 IP 的历史记录
    if (MOCK_HISTORY && convId && turnId) {
      let parsed = null;
      try { parsed = JSON.parse(r.body); } catch { parsed = null; }
      if (r.status >= 200 && r.status < 300 && parsed && typeof parsed.answer === 'string' && !parsed.is_error) {
        upsertMockTurn(ip, convId, turnId, {
          status: 'done',
          answer: parsed.answer,
          sources: parsed.sources,
          requestId: parsed.request_id || '',
          sessionId: parsed.session_id || '',
          durationMs: parsed.duration_ms ?? (Date.now() - startedAt),
        });
      } else {
        const msg = parsed?.error?.message || parsed?.answer || `HTTP ${r.status}`;
        upsertMockTurn(ip, convId, turnId, {
          status: 'error',
          error: { kind: 'http', status: r.status, code: parsed?.error?.code || 'AGENT_ERROR', message: msg, requestId: parsed?.request_id || '', sessionId: parsed?.session_id || '' },
        });
      }
    }
    if (!closed) {
      send(res, r.status, { ...r.headers, 'Cache-Control': 'no-store' }, r.body);
      log(req, r.status, `(mock-api ip=${ip})`);
    }
  }, r.delayMs);
  if (MOCK_HISTORY && convId && turnId) runningMockTimers.set(key, { timer, convId });
}

function handleProxy(req, res) {
  const target = new URL(req.url, PROXY);
  const clientIp = resolveClientIp(req);
  const headers = { ...req.headers, host: PROXY.host };
  for (const h of ['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade']) delete headers[h];
  headers['x-real-ip'] = clientIp;
  headers['x-forwarded-for'] = req.headers['x-forwarded-for'] ? `${req.headers['x-forwarded-for']}, ${clientIp}` : clientIp;
  const up = http.request(target, { method: req.method, headers, timeout: PROXY_TIMEOUT_MS }, (upRes) => {
    res.writeHead(upRes.statusCode || 502, { ...SECURITY_HEADERS, ...upRes.headers, 'cache-control': 'no-store' });
    upRes.pipe(res);
    log(req, upRes.statusCode, `-> ${target.origin} (ip=${clientIp})`);
  });
  up.on('timeout', () => up.destroy(Object.assign(new Error('upstream timeout'), { code: 'ETIMEDOUT' })));
  up.on('error', (e) => {
    if (res.headersSent) return res.destroy();
    const timeout = e.code === 'ETIMEDOUT';
    send(res, timeout ? 504 : 502, { 'Content-Type': 'application/json; charset=utf-8' },
      JSON.stringify({ error: { code: timeout ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNAVAILABLE', message: timeout ? '问答服务处理超时。' : '无法连接问答服务。' } }));
    log(req, timeout ? 504 : 502, `proxy error ${e.code || e.message}`);
  });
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
    if (MOCK_HISTORY && p === '/api/history') return handleMockHistory(req, res);
    if (MOCK_HISTORY && p === '/api/history/cancel') return handleMockCancel(req, res);
    if (PROXY) return handleProxy(req, res);
    return send(res, 404, { 'Content-Type': 'application/json; charset=utf-8' }, JSON.stringify({ error: { code: 'NO_API', message: '开发服务器未配置 /api（使用 --mock-api 或 --proxy）。' } }));
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { Allow: 'GET, HEAD' }, 'method not allowed');
  serveStatic(req, res);
});
server.requestTimeout = 0;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  server.listen(PORT, HOST, () => {
    console.log(`SPMS 技术问答  http://${HOST}:${PORT}/`);
    console.log(`  root=${ROOT}  mode=${MODE || '(config.js)'}  api=${MOCK_API ? 'server mock (+history)' : PROXY ? 'proxy -> ' + PROXY.origin : 'none'}`);
  });
}
