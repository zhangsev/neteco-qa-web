import { createAskClient, formatLocation, isSafeUrl } from './api.js';
import { MOCK_COMMANDS } from './mock.js';
import { renderMarkdown } from './markdown.js';
import { createStore } from './store.js';

const config = window.NETECO_QA_CONFIG || {};
const client = createAskClient(config);
const store = createStore();

const $ = (id) => document.getElementById(id);
const els = {
  app: $('app'), sidebar: $('sidebar'), scrim: $('scrim'), menuBtn: $('menuBtn'),
  newChat: $('newChat'), newChatMini: $('newChatMini'), history: $('historyList'), clearAll: $('clearAll'),
  storageNote: $('storageNote'), modeBadge: $('modeBadge'), mockBanner: $('mockBanner'), thread: $('thread'),
  form: $('askForm'), question: $('question'), context: $('context'), ctxBox: $('ctxBox'), ctxCount: $('ctxCount'),
  ctxLinks: $('ctxLinks'), carryPrev: $('carryPrev'), charCount: $('charCount'), stopBtn: $('stopBtn'), sendBtn: $('sendBtn'),
};

let inflight = null; // { convId, turnId, ctrl }
const mdCache = new Map();

// ---------- 小工具 ----------
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

const KIND_LABEL = { code: '代码', source: '代码', doc: '文档', docs: '文档', kb: '知识库', wiki: '知识库', web: '网页', issue: '问题单' };

function fmtTime(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

function composeQuestion(q, ctx) {
  return ctx ? `${q}\n\n---\n补充信息：\n${ctx}` : q;
}

function extractLinks(text) {
  const out = [];
  for (const m of String(text || '').matchAll(/https?:\/\/[^\s<>"'，。；）)]+/gi)) {
    if (isSafeUrl(m[0]) && !out.includes(m[0])) out.push(m[0]);
  }
  return out.slice(0, 10);
}

async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
  } catch { /* 回退 */ }
  // 内网通过 http://IP 访问不是安全上下文，Clipboard API 不可用，退回 execCommand
  const ta = h('textarea', { class: 'clip-helper', readonly: true });
  ta.value = text;
  document.body.append(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove();
  return ok;
}

async function copyWithFeedback(btn, text, label) {
  const ok = await copyText(text);
  btn.textContent = ok ? '已复制' : '复制失败';
  btn.classList.toggle('ok', ok);
  setTimeout(() => { btn.textContent = label; btn.classList.remove('ok'); }, 1500);
}

let toastTimer;
function toast(msg) {
  let t = document.querySelector('.toast');
  if (!t) { t = h('div', { class: 'toast', role: 'status' }); document.body.append(t); }
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
}

// ---------- 侧边栏 ----------
function setSidebar(open) {
  els.app.classList.toggle('sidebar-open', open);
  els.scrim.hidden = !open;
  els.menuBtn.setAttribute('aria-expanded', String(open));
}

function renderHistory() {
  const active = store.active;
  els.history.replaceChildren();
  const list = store.conversations.filter((c) => c.turns.length > 0 || c === active);
  if (!list.length) { els.history.append(h('p', { class: 'history-empty' }, '还没有对话')); return; }
  for (const c of list) {
    const last = c.turns[c.turns.length - 1];
    const status = last ? last.status : '';
    const item = h('div', { class: 'history-item' + (c === active ? ' active' : '') },
      h('button', { type: 'button', class: 'history-open', title: c.title, onclick: () => { store.setActive(c.id); setSidebar(false); render(true); } },
        h('span', { class: 'history-title' }, c.title || '新对话'),
        h('span', { class: 'history-meta' },
          status === 'pending' ? h('span', { class: 'dot dot-pending' }, '等待中') : status === 'error' ? h('span', { class: 'dot dot-error' }, '失败') : '',
          `${c.turns.length} 轮 · ${fmtTime(c.updatedAt)}`)),
      h('button', { type: 'button', class: 'history-del', 'aria-label': `删除对话：${c.title}`, title: '删除对话', onclick: () => {
        if (inflight && inflight.convId === c.id) { toast('该对话有请求正在进行，请先停止。'); return; }
        store.remove(c.id); render(true);
      } }, '×'));
    els.history.append(item);
  }
}

// ---------- 对话区 ----------
const EXAMPLES = [
  { tag: '告警排查', q: 'SPMS 告警没有上报到北向接口，应该从哪里开始排查？' },
  { tag: '设备接入', q: '设备接入失败时，SNMP 和 Modbus 的超时参数分别在哪个配置文件？' },
  { tag: '源码导读', q: '解释一下性能数据采集任务的调度流程，并给出关键类的位置。' },
];

function renderWelcome() {
  return h('div', { class: 'welcome' },
    h('div', { class: 'welcome-badge' }, h('span', { class: 'pulse', 'aria-hidden': 'true' }), '内网部署 · 知识库与源码联合检索'),
    h('h2', {}, h('span', { class: 'wt-main' }, 'SPMS 技术问答'), h('span', { class: 'wt-ask' }, '有什么 SPMS 问题？')),
    h('p', {}, '回答由内网服务器上的 CodeAgentCLI 结合 SPMS 知识库和源码生成。请对照引用出处核实关键结论。'),
    h('div', { class: 'examples' }, EXAMPLES.map(({ tag, q }) => h('button', { type: 'button', class: 'example', onclick: () => {
      if (inflight) return;
      els.question.value = q; autosize(els.question); updateComposer(); els.question.focus();
    } }, h('span', { class: 'example-tag' }, tag), h('span', { class: 'example-q' }, q), h('span', { class: 'example-go', 'aria-hidden': 'true' }, '→')))),
    h('div', { class: 'welcome-tips' },
      h('span', {}, h('kbd', {}, 'Enter'), ' 发送'), h('span', {}, h('kbd', {}, 'Shift'), '+', h('kbd', {}, 'Enter'), ' 换行'),
      h('span', {}, '追问请写明上下文')));
}

function renderUserTurn(t) {
  const links = extractLinks(t.context);
  return h('div', { class: 'msg msg-user' },
    h('div', { class: 'bubble' },
      h('div', { class: 'q-text' }, t.question),
      t.context ? h('details', { class: 'q-ctx' },
        h('summary', {}, `补充信息（${t.context.length} 字${links.length ? `，${links.length} 个链接` : ''}）`),
        h('pre', {}, t.context)) : null,
      links.length ? h('div', { class: 'link-chips' }, links.map((u) => h('a', { href: u, target: '_blank', rel: 'noopener noreferrer', class: 'chip', title: u }, u.replace(/^https?:\/\//, '')))) : null));
}

function renderSources(sources) {
  if (sources === null || sources === undefined) {
    return h('div', { class: 'sources sources-none' }, '后端未返回出处信息，请自行核实回答内容。');
  }
  if (!sources.length) return h('div', { class: 'sources sources-none' }, '本回答没有附带出处，请自行核实。');
  return h('div', { class: 'sources' },
    h('div', { class: 'sources-title' }, `参考来源（${sources.length}）`),
    h('ol', { class: 'source-list' }, sources.map((s) => {
      const loc = formatLocation(s);
      const kind = s.kind ? (KIND_LABEL[s.kind.toLowerCase()] || s.kind) : '';
      const title = s.url ? h('a', { href: s.url, target: '_blank', rel: 'noopener noreferrer' }, s.title) : h('span', {}, s.title);
      const repo = s.repo ? s.repo + (s.branch ? `@${s.branch}` : '') : '';
      return h('li', { class: 'source' },
        h('div', { class: 'source-head' }, kind ? h('span', { class: 'kind' }, kind) : null, title),
        repo || loc ? h('div', { class: 'source-meta' }, repo ? h('span', { class: 'repo' }, repo) : null, loc ? h('code', { class: 'loc' }, loc) : null,
          loc ? h('button', { type: 'button', class: 'mini-btn', onclick: (e) => copyWithFeedback(e.currentTarget, (s.repo ? s.repo + ':' : '') + loc, '复制路径') }, '复制路径') : null) : null,
        s.url && !loc ? h('div', { class: 'source-meta' }, h('span', { class: 'url' }, s.url)) : null,
        s.snippet ? h('details', { class: 'snippet' }, h('summary', {}, '摘录'), h('pre', {}, s.snippet)) : null,
        s.urlRejected ? h('div', { class: 'source-warn' }, '链接使用了不安全的协议，已移除。') : null,
        s.incomplete && !s.urlRejected ? h('div', { class: 'source-warn' }, '出处不完整：后端未提供文件路径或链接。') : null);
    })));
}

function answerToClipboard(t) {
  let text = t.answer || '';
  if (t.sources && t.sources.length) {
    text += '\n\n参考来源：\n' + t.sources.map((s, i) => {
      const parts = [s.title, s.repo && `${s.repo}${s.branch ? '@' + s.branch : ''}`, formatLocation(s), s.url].filter(Boolean);
      return `${i + 1}. ${[...new Set(parts)].join(' | ')}`;
    }).join('\n');
  }
  return text;
}

function wrapTables(root) {
  for (const table of root.querySelectorAll('table')) {
    if (table.parentElement.classList.contains('table-wrap')) continue;
    const w = h('div', { class: 'table-wrap' });
    table.replaceWith(w);
    w.append(table);
  }
}

function renderAssistantTurn(conv, t) {
  if (t.status === 'pending') {
    const secs = Math.floor((Date.now() - t.startedAt) / 1000);
    return h('div', { class: 'msg msg-bot pending', dataset: { turn: t.id } },
      h('div', { class: 'avatar', 'aria-hidden': 'true' }, 'S'),
      h('div', { class: 'bot-body' },
        h('div', { class: 'waiting' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }),
          h('span', {}, '正在检索知识库与源码并生成回答…'),
          h('span', { class: 'elapsed' }, `已等待 ${secs} 秒`)),
        h('div', { class: 'waiting-hint' }, '复杂问题可能需要一两分钟，请勿重复提交。'),
        h('div', { class: 'skeleton', 'aria-hidden': 'true' }, h('span'), h('span'), h('span')),
        h('div', { class: 'src-wait' }, '来源会在回答完成后显示')));
  }
  if (t.status === 'error') {
    const e = t.error || {};
    const aborted = e.kind === 'aborted';
    const idLine = e.requestId
      ? h('div', { class: 'err-id' }, '请求 ID：', h('code', {}, e.requestId),
        h('button', { type: 'button', class: 'mini-btn', onclick: (ev) => copyWithFeedback(ev.currentTarget, e.requestId, '复制') }, '复制'))
      : h('div', { class: 'err-id muted' }, '服务端未返回请求 ID', e.clientRequestId ? ['，客户端追踪 ID：', h('code', {}, e.clientRequestId)] : '');
    return h('div', { class: 'msg msg-bot' },
      h('div', { class: 'avatar', 'aria-hidden': 'true' }, 'S'),
      h('div', { class: 'bot-body' },
        h('div', { class: 'error-card' + (aborted ? ' aborted' : ''), role: 'alert' },
          h('div', { class: 'err-title' }, aborted ? '请求已停止' : '回答失败'),
          h('div', { class: 'err-msg' }, e.message || '未知错误'),
          e.status ? h('div', { class: 'err-meta' }, `HTTP ${e.status}${e.code ? ` · ${e.code}` : ''}`) : null,
          idLine,
          h('div', { class: 'err-actions' },
            h('button', { type: 'button', class: 'btn btn-primary btn-sm retry-btn', disabled: !!inflight, onclick: () => runTurn(conv.id, t.id) }, '重试'),
            h('button', { type: 'button', class: 'btn btn-ghost btn-sm', disabled: !!inflight, onclick: () => editTurn(conv.id, t.id) }, '修改问题')))));
  }
  // done
  if (!mdCache.has(t.id)) mdCache.set(t.id, renderMarkdown(t.answer));
  const md = h('div', { class: 'markdown' });
  md.innerHTML = mdCache.get(t.id); // 已经过 renderMarkdown 的转义与 DOMPurify 清洗
  wrapTables(md);
  return h('div', { class: 'msg msg-bot' },
    h('div', { class: 'avatar', 'aria-hidden': 'true' }, 'S'),
    h('div', { class: 'bot-body' },
      h('div', { class: 'answer-status' }, '已检索知识库与源码', t.durationMs ? ` · 用时 ${Math.round(t.durationMs / 1000)} 秒` : ''),
      md,
      renderSources(t.sources),
      h('div', { class: 'answer-foot' },
        h('button', { type: 'button', class: 'mini-btn', onclick: (e) => copyWithFeedback(e.currentTarget, answerToClipboard(t), '复制答案') }, '复制答案'),
        h('span', { class: 'foot-meta' },
          t.durationMs ? `用时 ${(t.durationMs / 1000).toFixed(1)} 秒` : '',
          t.requestId ? ' · 请求 ID ' : '', t.requestId ? h('code', {}, t.requestId) : ''))));
}

function renderThread(scrollToEnd) {
  const conv = store.active;
  const prevBottom = els.thread.scrollHeight - els.thread.scrollTop - els.thread.clientHeight;
  els.thread.replaceChildren();
  if (!conv || conv.turns.length === 0) { els.thread.append(renderWelcome()); return; }
  const inner = h('div', { class: 'thread-inner' });
  conv.turns.forEach((t, i) => {
    if (i > 0) inner.append(h('div', { class: 'turn-sep' }, `第 ${i + 1} 轮 · 独立提问`));
    inner.append(renderUserTurn(t), renderAssistantTurn(conv, t));
  });
  els.thread.append(inner);
  if (scrollToEnd || prevBottom < 80) els.thread.scrollTop = els.thread.scrollHeight;
}

// ---------- 输入区 ----------
function autosize(ta) {
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight, ta === els.question ? 200 : 160) + 'px';
}

function updateComposer() {
  const busy = !!inflight;
  els.question.readOnly = busy;
  els.context.readOnly = busy;
  els.form.classList.toggle('busy', busy);
  els.sendBtn.disabled = busy || !els.question.value.trim();
  els.sendBtn.textContent = busy ? '等待回答…' : '发送';
  els.stopBtn.hidden = !busy;
  const total = composeQuestion(els.question.value.trim(), els.context.value.trim()).length;
  els.charCount.textContent = total > client.maxChars * 0.8 ? `${total} / ${client.maxChars}` : '';
  els.charCount.classList.toggle('over', total > client.maxChars);
  const ctx = els.context.value.trim();
  const links = extractLinks(ctx);
  els.ctxCount.textContent = ctx ? `· ${ctx.length} 字${links.length ? ` · ${links.length} 个链接` : ''}` : '';
  els.ctxLinks.replaceChildren(...links.map((u) => h('span', { class: 'chip', title: u }, u.replace(/^https?:\/\//, ''))));
  const conv = store.active;
  const last = conv && conv.turns[conv.turns.length - 1];
  els.carryPrev.hidden = !(last && last.status === 'done') || busy;
}

function clearComposerIfMatches(t) {
  if (els.question.value.trim() === t.question && els.context.value.trim() === (t.context || '')) {
    els.question.value = ''; els.context.value = '';
    els.ctxBox.open = false;
    autosize(els.question); autosize(els.context);
  }
}

// ---------- 提交 / 重试 ----------
async function runTurn(convId, turnId) {
  if (inflight) { toast('上一个问题还在处理中，请稍候。'); return; }
  const conv = store.get(convId);
  const t = conv && conv.turns.find((x) => x.id === turnId);
  if (!t) return;
  // 重试旧轮次时，若输入框为空则把问题放回去，保证等待期间可见、失败后可再编辑
  if (!els.question.value.trim()) { els.question.value = t.question; els.context.value = t.context || ''; autosize(els.question); }
  const ctrl = new AbortController();
  inflight = { convId, turnId, ctrl };
  store.updateTurn(convId, turnId, { status: 'pending', error: null, startedAt: Date.now() });
  mdCache.delete(turnId);
  render(true);
  try {
    const res = await client.ask(composeQuestion(t.question, t.context), { signal: ctrl.signal });
    store.updateTurn(convId, turnId, {
      status: 'done', answer: res.answer, sources: res.sources, requestId: res.requestId,
      clientRequestId: res.clientRequestId, durationMs: Date.now() - t.startedAt,
    });
    clearComposerIfMatches(t);
  } catch (e) {
    store.updateTurn(convId, turnId, {
      status: 'error',
      error: { kind: e.kind || 'network', message: e.message, status: e.status || 0, code: e.code || '', requestId: e.requestId || '', clientRequestId: e.clientRequestId || '' },
    });
  } finally {
    inflight = null;
    render(store.active && store.active.id === convId);
  }
}

function editTurn(convId, turnId) {
  if (inflight) return;
  const conv = store.get(convId);
  const t = conv && conv.turns.find((x) => x.id === turnId);
  if (!t) return;
  els.question.value = t.question;
  els.context.value = t.context || '';
  if (t.context) els.ctxBox.open = true;
  store.removeTurn(convId, turnId);
  render();
  autosize(els.question); autosize(els.context);
  els.question.focus();
}

function submit() {
  if (inflight) { toast('上一个问题还在处理中，请稍候。'); return; }
  const q = els.question.value.trim();
  const ctx = els.context.value.trim();
  if (!q) { els.question.focus(); toast('请输入问题。'); return; }
  const total = composeQuestion(q, ctx).length;
  if (total > client.maxChars) { toast(`内容过长（${total} 字），上限 ${client.maxChars} 字。`); return; }
  const conv = store.active || store.newConversation();
  const last = conv.turns[conv.turns.length - 1];
  if (last && last.status === 'error' && last.question === q && (last.context || '') === ctx) {
    runTurn(conv.id, last.id); // 同一问题失败后再次发送 = 重试，不新增轮次
    return;
  }
  const t = store.addTurn(conv.id, q, ctx);
  runTurn(conv.id, t.id);
}

function carryPrevious() {
  const conv = store.active;
  const last = conv && conv.turns[conv.turns.length - 1];
  if (!last || last.status !== 'done') return;
  const plain = (last.answer || '').replace(/```[\s\S]*?```/g, '[代码略]').replace(/[#>*`|]/g, '').replace(/\n{2,}/g, '\n').trim();
  const brief = plain.length > 600 ? plain.slice(0, 600) + '…' : plain;
  const block = `上一轮问题：${last.question}\n上一轮回答要点：${brief}`;
  els.context.value = els.context.value.trim() ? `${els.context.value.trim()}\n\n${block}` : block;
  els.ctxBox.open = true;
  autosize(els.context);
  updateComposer();
  els.question.focus();
  toast('已把上一轮问答要点放入补充信息，可按需删减。');
}

// ---------- 界面风格 ----------
function currentTheme() { return document.documentElement.getAttribute('data-theme') || 'apple'; }
function syncThemeSwitch() {
  for (const b of document.querySelectorAll('[data-theme-value]')) b.setAttribute('aria-pressed', String(b.dataset.themeValue === currentTheme()));
}
function setTheme(t) {
  document.documentElement.setAttribute('data-theme', t);
  try { window.localStorage.setItem('neteco-qa:theme', t); } catch { /* 存储不可用时只对本次生效 */ }
  syncThemeSwitch();
}

// ---------- 总渲染与事件 ----------
function render(scrollToEnd = false) {
  renderHistory();
  renderThread(scrollToEnd);
  updateComposer();
}

function init() {
  if (client.mode === 'mock') {
    els.modeBadge.hidden = false;
    els.mockBanner.hidden = false;
    els.mockBanner.append(
      h('strong', {}, '模拟模式'), '：回答来自前端模拟数据，不连接问答服务。',
      h('span', { class: 'mock-cmds' }, '测试指令：', ...MOCK_COMMANDS.flatMap((c) => [h('code', {}, c), ' '])));
    document.title = '【模拟】SPMS 技术问答';
  }
  if (window.matchMedia && window.matchMedia('(max-width: 820px)').matches) els.question.placeholder = '输入 SPMS 技术问题';
  if (!store.persistent) els.storageNote.textContent = '当前浏览器禁用了会话存储，对话只保留到刷新页面为止。';

  syncThemeSwitch();
  for (const b of document.querySelectorAll('[data-theme-value]')) b.addEventListener('click', () => setTheme(b.dataset.themeValue));
  els.form.addEventListener('submit', (e) => { e.preventDefault(); submit(); });
  els.question.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); submit(); }
  });
  for (const ta of [els.question, els.context]) ta.addEventListener('input', () => { autosize(ta); updateComposer(); });
  els.stopBtn.addEventListener('click', () => inflight && inflight.ctrl.abort());
  els.carryPrev.addEventListener('click', carryPrevious);
  const newChat = () => { store.newConversation(); setSidebar(false); render(true); if (!inflight) els.question.focus(); };
  els.newChat.addEventListener('click', newChat);
  els.newChatMini.addEventListener('click', newChat);
  els.clearAll.addEventListener('click', () => {
    if (inflight) { toast('有请求正在进行，请先停止。'); return; }
    if (!store.conversations.some((c) => c.turns.length)) return;
    if (!window.confirm('确定清空本标签页中的全部对话吗？')) return;
    store.clearAll(); mdCache.clear(); render(true);
  });
  els.menuBtn.addEventListener('click', () => setSidebar(!els.app.classList.contains('sidebar-open')));
  els.scrim.addEventListener('click', () => setSidebar(false));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setSidebar(false); });
  // 代码块复制（Markdown 渲染出的按钮用事件委托）
  els.thread.addEventListener('click', (e) => {
    const btn = e.target.closest('.copy-code');
    if (!btn) return;
    const code = btn.closest('.code-block')?.querySelector('pre code');
    if (code) copyWithFeedback(btn, code.textContent, '复制代码');
  });
  window.addEventListener('beforeunload', (e) => { if (inflight) { e.preventDefault(); e.returnValue = ''; } });
  setInterval(() => {
    if (!inflight) return;
    const conv = store.get(inflight.convId);
    const t = conv && conv.turns.find((x) => x.id === inflight.turnId);
    const el = t && els.thread.querySelector(`[data-turn="${t.id}"] .elapsed`);
    if (el) el.textContent = `已等待 ${Math.floor((Date.now() - t.startedAt) / 1000)} 秒`;
  }, 1000);

  if (!store.active) store.newConversation();
  render(true);
  els.question.focus();
}

init();
