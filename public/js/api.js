// 问答接口适配层：模拟与真实请求共用同一套请求/解析/归一化逻辑，仅传输层不同。
// 浏览器和 Node（单元测试、开发服务器）都可加载本文件，不依赖 DOM。

import { mockTransport } from './mock.js';

export const SAFE_URL_RE = /^(https?:\/\/|mailto:|\/(?!\/)|#)/i;

export function isSafeUrl(u) {
  if (typeof u !== 'string') return false;
  const s = u.trim();
  // 去掉控制字符和空白后再判断，防止 "java\tscript:" 一类绕过
  const compact = s.replace(/[\u0000- \u007f-\u009f]/g, '');
  if (!compact) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(compact) && !/^(https?|mailto):/i.test(compact)) return false;
  return SAFE_URL_RE.test(s);
}

export class AskError extends Error {
  constructor({
    kind,
    message,
    status = 0,
    requestId = '',
    sessionId = '',
    clientRequestId = '',
    code = '',
    activeConversationId = '',
    activeTurnId = '',
  }) {
    super(message);
    this.name = 'AskError';
    this.kind = kind; // network | timeout | aborted | http | bad_response | invalid_input
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.sessionId = sessionId;
    this.clientRequestId = clientRequestId;
    this.activeConversationId = activeConversationId;
    this.activeTurnId = activeTurnId;
  }
}

export function newClientRequestId() {
  // crypto.randomUUID 只在安全上下文 (HTTPS/localhost) 可用；内网 http 访问时退化为 getRandomValues
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') {
    try { return 'web-' + c.randomUUID(); } catch { /* 非安全上下文 */ }
  }
  const b = new Uint8Array(16);
  if (c && c.getRandomValues) c.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  return 'web-' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

// ---------- 来源归一化 ----------

const pick = (o, keys) => {
  for (const k of keys) {
    const v = k.split('.').reduce((a, p) => (a == null ? undefined : a[p]), o);
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
};

const toLine = (v) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

function parseLineRange(v) {
  if (v == null) return {};
  if (typeof v === 'number') return { start: toLine(v) };
  if (Array.isArray(v)) return { start: toLine(v[0]), end: toLine(v[1]) };
  if (typeof v === 'object') return { start: toLine(v.start ?? v.from), end: toLine(v.end ?? v.to) };
  const m = String(v).match(/L?(\d+)(?:\s*[-~–]\s*L?(\d+))?/i);
  return m ? { start: toLine(m[1]), end: toLine(m[2]) } : {};
}

function parseLocationString(s) {
  // 支持 "repo:path/to/File.java:120-168"、"path/to/file.py#L10-L20"、"path:42"
  const out = {};
  let rest = s.trim();
  const hash = rest.match(/^(.*)#L(\d+)(?:-L?(\d+))?$/i);
  if (hash) { rest = hash[1]; out.lineStart = toLine(hash[2]); out.lineEnd = toLine(hash[3]); }
  const tail = rest.match(/^(.*?):(\d+)(?:-(\d+))?$/);
  if (!hash && tail) { rest = tail[1]; out.lineStart = toLine(tail[2]); out.lineEnd = toLine(tail[3]); }
  const repo = rest.match(/^([\w.-]+):(.+)$/);
  if (repo && !/^[a-z]:[\\/]/i.test(rest)) { out.repo = repo[1]; rest = repo[2]; }
  out.path = rest;
  return out;
}

export function isCodeSource(s) {
  if (!s) return false;
  const k = String(s.kind || '').toLowerCase();
  if (k === 'code' || k === 'source') return true;
  if (k === 'kb' || k === 'wiki' || k === 'doc' || k === 'docs' || k === 'web' || k === 'issue') return false;
  if (s.repo && s.path && !/\.md$/i.test(s.path)) return true;
  return /\.(java|py|sql|xml|ya?ml|json|js|ts|go|rs|c|cpp|h|sh|properties|conf|gradle)$/i.test(s.path || '');
}

function buildGitUrl(template, s) {
  if (!template || typeof template !== 'string' || !s.repo || !s.path) return '';
  const cleanPath = String(s.path).replace(/^\/+/, '');
  const branch = s.branch || 'master';
  let u = template
    .replaceAll('{repo}', encodeURIComponent(s.repo))
    .replaceAll('{branch}', encodeURIComponent(branch))
    .replaceAll('{path}', cleanPath.split('/').map(encodeURIComponent).join('/'));
  if (u.includes('{start}') || u.includes('{end}')) {
    if (s.lineStart) {
      u = u.replaceAll('{start}', String(s.lineStart)).replaceAll('{end}', String(s.lineEnd || s.lineStart));
    } else {
      u = u.replace(/#L?\{start\}(?:-L?\{end\})?/gi, '').replaceAll('{start}', '').replaceAll('{end}', '');
    }
  }
  return isSafeUrl(u) ? u : '';
}

export function normalizeSource(item, index = 0, options = {}) {
  let src = {};
  if (typeof item === 'string') {
    const s = item.trim();
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) || /^javascript:/i.test(s)) src = { url: s };
    else src = parseLocationString(s);
  } else if (item && typeof item === 'object') {
    const range = parseLineRange(pick(item, ['lines', 'line_range', 'range']));
    src = {
      title: pick(item, ['title', 'name', 'label', 'doc_title']),
      kind: pick(item, ['type', 'kind', 'source_type', 'category']),
      repo: pick(item, ['repo', 'repository', 'repo_name', 'project', 'kb', 'knowledge_base']),
      branch: pick(item, ['branch', 'ref', 'commit', 'revision']),
      path: pick(item, ['path', 'file', 'file_path', 'filepath', 'filename', 'location.path', 'page']),
      lineStart: toLine(pick(item, ['line_start', 'start_line', 'startLine', 'lineStart', 'line', 'location.line_start'])) ?? range.start,
      lineEnd: toLine(pick(item, ['line_end', 'end_line', 'endLine', 'lineEnd', 'location.line_end'])) ?? range.end,
      url: pick(item, ['url', 'link', 'href', 'uri']),
      snippet: pick(item, ['snippet', 'excerpt', 'content', 'text']),
    };
  }
  const out = {
    id: `s${index + 1}`,
    index: index + 1,
    title: src.title != null ? String(src.title) : '',
    kind: src.kind != null ? String(src.kind) : '',
    repo: src.repo != null ? String(src.repo) : '',
    branch: src.branch != null ? String(src.branch) : '',
    path: src.path != null ? String(src.path) : '',
    lineStart: src.lineStart,
    lineEnd: src.lineEnd && src.lineStart && src.lineEnd >= src.lineStart ? src.lineEnd : undefined,
    url: '',
    urlRejected: false,
    snippet: typeof src.snippet === 'string' ? src.snippet.slice(0, 2000) : '',
  };
  if (src.url != null && String(src.url).trim()) {
    if (isSafeUrl(String(src.url))) out.url = String(src.url).trim();
    else out.urlRejected = true;
  } else if (options.gitUrlTemplate && isCodeSource(out)) {
    out.url = buildGitUrl(options.gitUrlTemplate, out);
  }
  if (!out.title) out.title = out.path ? out.path.split(/[\\/]/).pop() : (out.url || '未命名来源');
  out.incomplete = !out.path && !out.url;
  return out;
}

export function normalizeSources(raw, options = {}) {
  if (raw === undefined || raw === null) return null; // 后端未返回 sources 字段
  const arr = Array.isArray(raw) ? raw : (typeof raw === 'object' ? Object.values(raw) : [raw]);
  return arr.filter((x) => x !== null && x !== undefined && x !== '').map((x, i) => normalizeSource(x, i, options));
}

export function formatLocation(s) {
  if (!s.path) return '';
  if (!s.lineStart) return s.path;
  return s.lineEnd && s.lineEnd !== s.lineStart ? `${s.path}:${s.lineStart}-${s.lineEnd}` : `${s.path}:${s.lineStart}`;
}

export function composeQuestion(q, ctx = '', scopeHint = '') {
  const extra = [scopeHint ? `模块：${scopeHint}` : '', String(ctx || '').trim()].filter(Boolean).join('\n');
  return extra ? `${q}\n\n---\n补充信息：\n${extra}` : q;
}

export function buildCarryContext(turn) {
  if (!turn) return '';
  const lines = [`上一轮问题：${turn.question}`];
  const validSources = Array.isArray(turn.sources)
    ? turn.sources.filter((s) => s && !s.incomplete && (s.repo || s.path || s.url)).slice(0, 6)
    : [];
  if (validSources.length) {
    const srcLines = validSources.map((s) => {
      const loc = formatLocation(s);
      const repoLoc = s.repo && loc ? `${s.repo}:${loc}` : (s.repo || loc || s.url);
      const tag = isCodeSource(s) ? 'code' : (s.kind || 'kb');
      return `- [${tag}] ${repoLoc}`;
    });
    lines.push('上一轮定位出处（可优先在这些仓库/文件中继续检索）：\n' + srcLines.join('\n'));
  }
  const plain = String(turn.answer || '')
    .replace(/```[\s\S]*?```/g, '[代码略]')
    .replace(/[#>*`|]/g, '')
    .replace(/\n{2,}/g, '\n')
    .trim();
  if (plain) {
    const brief = plain.length > 550 ? plain.slice(0, 550) + '…' : plain;
    lines.push(`上一轮回答要点：${brief}`);
  }
  return lines.join('\n');
}

// ---------- 请求与解析 ----------

function realTransport(apiUrl) {
  return async (body, { signal, clientRequestId }) => {
    const res = await fetch(apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Client-Request-ID': clientRequestId },
      body: JSON.stringify(body),
      credentials: 'same-origin',
      cache: 'no-store',
      signal,
    });
    return { status: res.status, headers: res.headers, text: await res.text() };
  };
}

function errorMessageFor(status, serverMsg) {
  if (serverMsg) return serverMsg;
  if (status === 400) return '请求内容无效，请检查问题后重试。';
  if (status === 401 || status === 403) return '没有访问问答服务的权限。';
  if (status === 404) return '问答服务地址不存在（/api/ask 未部署或反向代理未配置）。';
  if (status === 413) return '问题内容过长，请精简后重试。';
  if (status === 429) return '当前提问较多，服务繁忙，请稍后重试。';
  if (status === 502 || status === 503) return '问答服务暂不可用，请稍后重试。';
  if (status === 504) return '问答服务处理超时，可以精简问题后重试。';
  return `问答服务返回错误（HTTP ${status}）。`;
}

export function parseAskResponse({ status, headers, text }, clientRequestId, options = {}) {
  const headerId = headers && typeof headers.get === 'function' ? (headers.get('X-Request-ID') || '') : '';
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  const requestId = String((json && (json.request_id || json.requestId)) || headerId || '');
  const sessionId = String((json && (json.session_id || json.sessionId)) || '');
  const rawDur = json && (json.duration_ms ?? json.durationMs);
  const durationMs = rawDur !== undefined && rawDur !== null && Number.isFinite(Number(rawDur)) && Number(rawDur) >= 0
    ? Number(rawDur)
    : undefined;

  if (status < 200 || status >= 300) {
    let serverMsg = '';
    let code = '';
    let activeConversationId = '';
    let activeTurnId = '';
    if (json) {
      const e = json.error;
      if (e && typeof e === 'object') {
        serverMsg = e.message || '';
        code = e.code || '';
        activeConversationId = String(e.conversation_id || e.conversationId || '');
        activeTurnId = String(e.turn_id || e.turnId || '');
      } else if (typeof e === 'string') {
        serverMsg = e;
      }
      serverMsg = serverMsg || json.message || (typeof json.detail === 'string' ? json.detail : '');
      code = code || json.code || '';
      activeConversationId = activeConversationId || String(json.conversation_id || json.conversationId || '');
      activeTurnId = activeTurnId || String(json.turn_id || json.turnId || '');
    }
    const isAborted = String(code).toUpperCase() === 'ABORTED' || status === 499;
    throw new AskError({
      kind: isAborted ? 'aborted' : 'http',
      status: isAborted ? 0 : status,
      code: String(code),
      message: isAborted ? (String(serverMsg).slice(0, 500) || '已停止本次请求。') : errorMessageFor(status, String(serverMsg).slice(0, 500)),
      requestId, sessionId, clientRequestId,
      activeConversationId, activeTurnId,
    });
  }
  if (json && json.is_error === true) {
    const e = json.error;
    const errCode = (e && typeof e === 'object' ? e.code : '') || json.code || 'AGENT_ERROR';
    const errMsg = (e && typeof e === 'object' ? e.message : (typeof e === 'string' ? e : ''))
      || (typeof json.answer === 'string' && json.answer.trim())
      || json.message
      || '问答服务执行异常，请重试。';
    throw new AskError({
      kind: 'http', status: status || 200, code: String(errCode),
      message: String(errMsg).slice(0, 500),
      requestId, sessionId, clientRequestId,
    });
  }
  if (!json || typeof json !== 'object' || typeof json.answer !== 'string') {
    throw new AskError({ kind: 'bad_response', status, message: '问答服务返回的数据格式不正确（缺少 answer）。', requestId, sessionId, clientRequestId });
  }
  return {
    requestId,
    sessionId,
    durationMs,
    clientRequestId,
    answer: json.answer,
    sources: normalizeSources(json.sources, options),
  };
}

export function createAskClient(config = {}) {
  const mode = config.mode === 'real' ? 'real' : 'mock';
  const apiUrl = config.apiUrl || '/api/ask';
  const timeoutMs = Number(config.timeoutMs) > 0 ? Number(config.timeoutMs) : 300000;
  const maxChars = Number(config.maxQuestionChars) > 0 ? Number(config.maxQuestionChars) : 8000;
  const gitUrlTemplate = typeof config.gitUrlTemplate === 'string' ? config.gitUrlTemplate.trim() : '';
  const transport = mode === 'real' ? realTransport(apiUrl) : mockTransport;

  async function ask(question, { signal, meta } = {}) {
    const clientRequestId = newClientRequestId();
    const q = String(question || '').trim();
    if (!q) throw new AskError({ kind: 'invalid_input', message: '请输入问题。', clientRequestId });
    if (q.length > maxChars) throw new AskError({ kind: 'invalid_input', message: `问题过长（${q.length} 字），上限 ${maxChars} 字。`, clientRequestId });

    const payload = meta && typeof meta === 'object' ? { question: q, ...meta } : { question: q };
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);
    const onAbort = () => ctrl.abort();
    if (signal) { if (signal.aborted) ctrl.abort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    try {
      let raw;
      try {
        raw = await transport(payload, { signal: ctrl.signal, clientRequestId });
      } catch (e) {
        if (timedOut) throw new AskError({ kind: 'timeout', message: `等待超过 ${Math.round(timeoutMs / 1000)} 秒仍未返回，请求已中止。`, clientRequestId });
        if (ctrl.signal.aborted) throw new AskError({ kind: 'aborted', message: '已停止本次请求。', clientRequestId });
        throw new AskError({ kind: 'network', message: '无法连接问答服务，请检查网络或稍后重试。', clientRequestId });
      }
      return parseAskResponse(raw, clientRequestId, { gitUrlTemplate });
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  return { mode, apiUrl, timeoutMs, maxChars, gitUrlTemplate, ask };
}
