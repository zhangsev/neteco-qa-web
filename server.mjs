#!/usr/bin/env node
// SPMS 技术问答 —— 开发 / 预览 / 轻量生产服务器（仅用 Node 标准库，无需 npm install）
//
//   node server.mjs                                 浏览器内模拟（mode=mock），默认 127.0.0.1:5173
//   node server.mjs --mode real --mock-api          真实请求链路 + 服务端模拟 /api/ask 与按 IP 增量 /api/history
//   node server.mjs --mode real --mock-api --trust-proxy   信任本机反向代理传入的 X-Real-IP
//   node server.mjs --mode real --proxy http://127.0.0.1:18080   真实请求，/api/* 转发给 Linux Agent 的问答服务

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
const TRUST_PROXY = !!args['trust-proxy'];
const PROXY_TIMEOUT_MS = Number(args['proxy-timeout'] || 330000);
const MAX_BODY = 2 * 1024 * 1024;
const MAX_CONVERSATIONS = 30;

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

// ---------- S1：只信任本机反向代理传入的 X-Real-IP，永不读取 X-Forwarded-For ----------
export function resolveClientIp(req, { trustProxy = false } = {}) {
  const rawSock = String(req.socket?.remoteAddress || '127.0.0.1');
  const sockIp = rawSock.replace(/^::ffff:/, '');
  const isLoopback = sockIp === '127.0.0.1' || sockIp === '::1';
  if (trustProxy && isLoopback) {
    const xri = req.headers?.['x-real-ip'];
    if (typeof xri === 'string' && xri.trim()) {
      return xri.trim().replace(/^::ffff:/, '');
    }
  }
  return sockIp;
}

// ---------- S2 & S3：增量历史存储、状态单调保护与每 IP 并发 1 限制 ----------
export function canTransitionTurn(existingTurn, incomingTurn, { retry = false } = {}) {
  if (!existingTurn) return true;
  // 已完成的轮次绝不可被 pending 或 error/aborted 覆盖
  if (existingTurn.status === 'done' && incomingTurn.status !== 'done') return false;
  // 已失败/停止的轮次，除非客户端显式带 retry: true，否则不可退回 pending
  if (existingTurn.status === 'error' && incomingTurn.status === 'pending' && !retry) return false;
  return true;
}

export function createMockHistoryEngine() {
  const ipStore = new Map(); // ip -> { active_id, conversations: [] }
  const runningByIp = new Map(); // ip -> { turnId, convId, timer, onCancel }

  function getRecord(ip) {
    if (!ipStore.has(ip)) ipStore.set(ip, { active_id: null, conversations: [] });
    return ipStore.get(ip);
  }

  function getTurn(ip, turnId) {
    if (!turnId) return null;
    const rec = getRecord(ip);
    for (const c of rec.conversations) {
      const t = c.turns.find((x) => x.id === turnId);
      if (t) return { conversation_id: c.id, turn: t };
    }
    return null;
  }

  function trimConversations(rec) {
    rec.conversations.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    if (rec.conversations.length > MAX_CONVERSATIONS) {
      rec.conversations = rec.conversations.slice(0, MAX_CONVERSATIONS);
    }
    if (rec.active_id && !rec.conversations.some((c) => c.id === rec.active_id)) {
      rec.active_id = rec.conversations[0]?.id || null;
    }
  }

  function upsertTurn(ip, convMeta, incomingTurn, { activeId, retry = false, allowPendingWrite = false } = {}) {
    if (!convMeta?.id || !incomingTurn?.id) return { applied: false, turn: null };
    // B2：客户端 PUT /api/history/turn 严禁写入 pending 状态，pending 只允许由 /api/ask 内部写入
    if (incomingTurn.status === 'pending' && !allowPendingWrite) {
      const found = getTurn(ip, incomingTurn.id);
      return { applied: false, ignored_pending: true, turn: found ? found.turn : null };
    }
    const rec = getRecord(ip);
    const now = Date.now();
    let conv = rec.conversations.find((c) => c.id === convMeta.id);
    if (!conv) {
      conv = {
        id: String(convMeta.id),
        title: String(convMeta.title || incomingTurn.question || '新对话').split('\n')[0].slice(0, 40),
        createdAt: Number(convMeta.createdAt) || now,
        updatedAt: Number(convMeta.updatedAt) || now,
        turns: [],
      };
      rec.conversations.unshift(conv);
    } else if (convMeta.title && convMeta.title !== '新对话') {
      conv.title = String(convMeta.title).slice(0, 40);
    }

    const idx = conv.turns.findIndex((t) => t.id === incomingTurn.id);
    if (idx < 0) {
      const created = { startedAt: now, ...incomingTurn };
      conv.turns.push(created);
      conv.updatedAt = Math.max(Number(conv.updatedAt) || 0, Number(convMeta.updatedAt) || now);
      if (activeId) rec.active_id = String(activeId);
      trimConversations(rec);
      return { applied: true, turn: created };
    }

    const existing = conv.turns[idx];
    if (!canTransitionTurn(existing, incomingTurn, { retry })) {
      return { applied: false, turn: existing };
    }
    const merged = { ...existing, ...incomingTurn };
    conv.turns[idx] = merged;
    conv.updatedAt = Math.max(Number(conv.updatedAt) || 0, Number(convMeta.updatedAt) || now);
    if (activeId) rec.active_id = String(activeId);
    trimConversations(rec);
    return { applied: true, turn: merged };
  }

  function setActive(ip, activeId) {
    const rec = getRecord(ip);
    if (activeId && rec.conversations.some((c) => c.id === activeId)) {
      rec.active_id = String(activeId);
    }
  }

  function deleteConversation(ip, convId) {
    const rec = getRecord(ip);
    if (convId) {
      rec.conversations = rec.conversations.filter((c) => c.id !== convId);
      if (rec.active_id === convId) rec.active_id = rec.conversations[0]?.id || null;
    } else {
      rec.conversations = [];
      rec.active_id = null;
    }
  }

  function deleteTurn(ip, convId, turnId) {
    const rec = getRecord(ip);
    const conv = rec.conversations.find((c) => c.id === convId);
    if (!conv) return;
    conv.turns = conv.turns.filter((t) => t.id !== turnId);
    if (conv.turns.length === 0) conv.title = '新对话';
    conv.updatedAt = Date.now();
  }

  function hasRunning(ip) {
    return runningByIp.has(ip);
  }

  function getRunning(ip) {
    return runningByIp.get(ip) || null;
  }

  function registerRunning(ip, convId, turnId, timer, onCancel = null) {
    runningByIp.set(ip, { convId, turnId, timer, onCancel });
  }

  function clearRunning(ip, turnId) {
    const cur = runningByIp.get(ip);
    if (cur && (!turnId || cur.turnId === turnId)) runningByIp.delete(ip);
  }

  function cancelRunning(ip, turnId) {
    const cur = runningByIp.get(ip);
    if (!cur || (turnId && cur.turnId !== turnId)) return false;
    clearTimeout(cur.timer);
    runningByIp.delete(ip);
    if (cur.convId) {
      upsertTurn(ip, { id: cur.convId }, {
        id: cur.turnId,
        status: 'error',
        error: { kind: 'aborted', message: '已停止本次请求。', status: 0, code: 'ABORTED', requestId: '' },
      });
    }
    if (typeof cur.onCancel === 'function') {
      try { cur.onCancel(); } catch { /* 忽略已关闭连接 */ }
    }
    return true;
  }

  return {
    getRecord,
    getTurn,
    upsertTurn,
    setActive,
    deleteConversation,
    deleteTurn,
    hasRunning,
    getRunning,
    registerRunning,
    clearRunning,
    cancelRunning,
  };
}

const historyEngine = createMockHistoryEngine();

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

async function handleMockHistory(req, res, pathname) {
  const ip = resolveClientIp(req, { trustProxy: TRUST_PROXY });
  const rec = historyEngine.getRecord(ip);
  const u = new URL(req.url, 'http://x');

  if (pathname === '/api/history') {
    if (req.method === 'GET') {
      const qTurnId = u.searchParams.get('turn');
      if (qTurnId) {
        const found = historyEngine.getTurn(ip, qTurnId);
        return send(res, 200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' },
          JSON.stringify({ ip, conversation_id: found ? found.conversation_id : null, turn: found ? found.turn : null }));
      }
      return send(res, 200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' },
        JSON.stringify({ ip, active_id: rec.active_id, conversations: rec.conversations }));
    }
    if (req.method === 'DELETE') {
      historyEngine.deleteConversation(ip, u.searchParams.get('id'));
      return send(res, 200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' }, JSON.stringify({ ok: true }));
    }
    return send(res, 405, { Allow: 'GET, DELETE' }, 'method not allowed');
  }

  if (pathname === '/api/history/turn') {
    if (req.method === 'PUT') {
      let body;
      try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); }
      catch { return send(res, 400, { 'Content-Type': MIME['.json'] }, JSON.stringify({ error: 'BAD_JSON' })); }
      if (!body.conversation?.id || !body.turn?.id) {
        return send(res, 400, { 'Content-Type': MIME['.json'] }, JSON.stringify({ error: 'MISSING_IDS' }));
      }
      const r = historyEngine.upsertTurn(ip, body.conversation, body.turn, { activeId: body.active_id, retry: Boolean(body.retry) });
      return send(res, 200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' },
        JSON.stringify({ ok: true, applied: r.applied, ...(r.ignored_pending ? { ignored_pending: true } : {}), turn: r.turn }));
    }
    if (req.method === 'DELETE') {
      const convId = u.searchParams.get('conv') || '';
      const turnId = u.searchParams.get('turn') || '';
      historyEngine.deleteTurn(ip, convId, turnId);
      return send(res, 200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' }, JSON.stringify({ ok: true }));
    }
    return send(res, 405, { Allow: 'PUT, DELETE' }, 'method not allowed');
  }

  if (pathname === '/api/history/active') {
    if (req.method !== 'PUT') return send(res, 405, { Allow: 'PUT' }, 'method not allowed');
    let body;
    try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); }
    catch { return send(res, 400, { 'Content-Type': MIME['.json'] }, JSON.stringify({ error: 'BAD_JSON' })); }
    historyEngine.setActive(ip, body.active_id);
    return send(res, 200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' }, JSON.stringify({ ok: true }));
  }

  if (pathname === '/api/history/cancel') {
    if (req.method !== 'POST') return send(res, 405, { Allow: 'POST' }, 'method not allowed');
    let body;
    try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch { body = {}; }
    const cancelled = historyEngine.cancelRunning(ip, String(body.turn_id || ''));
    return send(res, 200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' }, JSON.stringify({ ok: true, cancelled }));
  }

  return send(res, 404, { 'Content-Type': MIME['.json'] }, JSON.stringify({ error: 'NOT_FOUND' }));
}

async function handleMockApi(req, res) {
  if (req.method !== 'POST') return send(res, 405, { Allow: 'POST', 'Content-Type': 'application/json' }, JSON.stringify({ error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 POST' } }));
  let body;
  try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); }
  catch (e) { return send(res, e.status || 400, { 'Content-Type': 'application/json' }, JSON.stringify({ error: { code: 'BAD_JSON', message: '请求体不是合法 JSON' } })); }

  const ip = resolveClientIp(req, { trustProxy: TRUST_PROXY });
  const running = historyEngine.getRunning(ip);
  if (running) {
    return send(res, 429, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' }, JSON.stringify({
      error: {
        code: 'BUSY_SAME_IP',
        message: '你有一个问题仍在处理中，请等待完成或先停止。',
        conversation_id: running.convId || '',
        turn_id: running.turnId || '',
      },
    }));
  }

  const convId = body.conversation_id ? String(body.conversation_id) : '';
  const turnId = body.turn_id ? String(body.turn_id) : '';
  const startedAt = Date.now();
  if (MOCK_HISTORY && convId && turnId) {
    historyEngine.upsertTurn(
      ip,
      { id: convId, title: String(body.raw_question || body.question || '').split('\n')[0].slice(0, 40), updatedAt: startedAt },
      {
        id: turnId,
        question: String(body.raw_question || body.question || ''),
        context: String(body.context || ''),
        scope: body.scope || null,
        status: 'pending',
        startedAt,
        error: null,
      },
      { activeId: convId, retry: Boolean(body.retry), allowPendingWrite: true },
    );
  }

  const r = mockRespond(body);
  let closed = false;
  res.on('close', () => { closed = true; });
  const trackId = turnId || `anon-${startedAt}`;
  const finishAbortedResponse = () => {
    if (!closed) {
      closed = true;
      send(res, 499, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' },
        JSON.stringify({ error: { code: 'ABORTED', message: '已停止本次请求。' } }));
      log(req, 499, `(mock-api aborted ip=${ip})`);
    }
  };
  const timer = setTimeout(() => {
    historyEngine.clearRunning(ip, trackId);
    if (MOCK_HISTORY && convId && turnId) {
      let parsed = null;
      try { parsed = JSON.parse(r.body); } catch { parsed = null; }
      if (r.status >= 200 && r.status < 300 && parsed && typeof parsed.answer === 'string' && !parsed.is_error) {
        historyEngine.upsertTurn(ip, { id: convId, updatedAt: Date.now() }, {
          id: turnId,
          status: 'done',
          answer: parsed.answer,
          sources: parsed.sources,
          requestId: parsed.request_id || '',
          sessionId: parsed.session_id || '',
          durationMs: parsed.duration_ms ?? (Date.now() - startedAt),
        });
      } else {
        const msg = parsed?.error?.message || parsed?.answer || `HTTP ${r.status}`;
        historyEngine.upsertTurn(ip, { id: convId, updatedAt: Date.now() }, {
          id: turnId,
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
  if (r.status !== 400) historyEngine.registerRunning(ip, convId, trackId, timer, finishAbortedResponse);
}

function handleProxy(req, res) {
  const target = new URL(req.url, PROXY);
  const clientIp = resolveClientIp(req, { trustProxy: TRUST_PROXY });
  const headers = { ...req.headers, host: PROXY.host };
  for (const h of ['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'x-real-ip', 'x-forwarded-for']) {
    delete headers[h];
  }
  headers['x-real-ip'] = clientIp;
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

export const server = http.createServer((req, res) => {
  const p = (req.url || '/').split('?')[0];
  if (p === '/healthz') return send(res, 200, { 'Content-Type': 'text/plain' }, 'ok');
  if (p.startsWith('/api/')) {
    if (MOCK_API && p === '/api/ask') return handleMockApi(req, res);
    if (MOCK_HISTORY && (p === '/api/history' || p.startsWith('/api/history/'))) return handleMockHistory(req, res, p);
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
    console.log(`  root=${ROOT}  mode=${MODE || '(config.js)'}  api=${MOCK_API ? 'server mock (+history)' : PROXY ? 'proxy -> ' + PROXY.origin : 'none'}  trustProxy=${TRUST_PROXY}`);
  });
}
