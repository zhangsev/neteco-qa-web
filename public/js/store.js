// 对话历史存储：
// 1. 本地兜底：使用 localStorage 持久保存（自动迁移旧版 sessionStorage，超出配额时自动淘汰最早对话），刷新/关页不丢失。
// 2. 服务端按固定 IP 同步（可选，探测 GET /api/history 可用时自动启用）：
//    按客户端内网固定 IP 在服务端保存与加载对话；提问中途刷新页面不会中断后台任务，刷新后自动恢复等待轮询。

import { normalizeSources } from './api.js';

const LS_KEY = 'neteco-qa:history:v2';
const LEGACY_SS_KEY = 'neteco-qa:session:v1';
const MAX_CONVERSATIONS = 30;

const uid = (p) => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

function getStorage(kind) {
  try {
    const s = window[kind];
    s.setItem('__t', '1');
    s.removeItem('__t');
    return s;
  } catch {
    return null;
  }
}

function sanitizeLoadedConversations(convs, { allowPending = false, gitUrlTemplate = '' } = {}) {
  if (!Array.isArray(convs)) return [];
  return convs.slice(0, MAX_CONVERSATIONS).map((c) => {
    const turns = Array.isArray(c?.turns) ? c.turns.map((t) => {
      const cp = { ...t };
      if (cp.sources !== undefined && cp.sources !== null && Array.isArray(cp.sources)) {
        // 兼容服务端直接写入的原始 sources 对象
        const needsNorm = cp.sources.some((s) => typeof s === 'string' || (s && s.id === undefined));
        if (needsNorm) cp.sources = normalizeSources(cp.sources, { gitUrlTemplate });
      }
      if (!allowPending && cp.status === 'pending') {
        cp.status = 'error';
        cp.error = { kind: 'aborted', message: '页面已刷新，等待中的请求被中断。', requestId: '', sessionId: '', clientRequestId: cp.clientRequestId || '' };
      }
      return cp;
    }) : [];
    return {
      id: String(c?.id || uid('c')),
      title: String(c?.title || '新对话'),
      createdAt: Number(c?.createdAt) || Date.now(),
      updatedAt: Number(c?.updatedAt) || Date.now(),
      turns,
    };
  });
}

export function createStore(config = {}) {
  const ls = getStorage('localStorage');
  const ss = getStorage('sessionStorage');
  const historyUrl = config.historyUrl || '/api/history';
  const gitUrlTemplate = typeof config.gitUrlTemplate === 'string' ? config.gitUrlTemplate.trim() : '';

  let state = { conversations: [], activeId: null };
  let serverSynced = false;
  let clientIp = '';
  let syncTimer = null;

  // 优先读取 localStorage；若为空则自动迁移旧版 sessionStorage 数据
  if (ls) {
    try {
      const raw = JSON.parse(ls.getItem(LS_KEY) || 'null');
      if (raw && Array.isArray(raw.conversations)) {
        state = {
          conversations: sanitizeLoadedConversations(raw.conversations, { allowPending: false, gitUrlTemplate }),
          activeId: raw.activeId || null,
        };
      }
    } catch { /* 忽略损坏数据 */ }
  }
  if (!state.conversations.length && ss) {
    try {
      const legacy = JSON.parse(ss.getItem(LEGACY_SS_KEY) || 'null');
      if (legacy && Array.isArray(legacy.conversations) && legacy.conversations.length) {
        state = {
          conversations: sanitizeLoadedConversations(legacy.conversations, { allowPending: false, gitUrlTemplate }),
          activeId: legacy.activeId || null,
        };
        saveLocal();
        try { ss.removeItem(LEGACY_SS_KEY); } catch { /* 忽略 */ }
      }
    } catch { /* 忽略 */ }
  }

  function saveLocal() {
    if (!ls) return;
    const trimmed = state.conversations.slice(0, MAX_CONVERSATIONS);
    state.conversations = trimmed;
    // 超出 localStorage 配额时逐步淘汰最旧的非当前对话，杜绝静默丢失
    for (let limit = trimmed.length; limit >= 1; limit--) {
      try {
        const subset = trimmed.slice(0, limit);
        ls.setItem(LS_KEY, JSON.stringify({ conversations: subset, activeId: state.activeId }));
        state.conversations = subset;
        return;
      } catch {
        // 继续缩减再试
      }
    }
  }

  async function pushServerNow() {
    if (!serverSynced) return;
    try {
      await fetch(historyUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ active_id: state.activeId, conversations: state.conversations }),
        credentials: 'same-origin',
        cache: 'no-store',
      });
    } catch { /* 网络波动时保留本地副本 */ }
  }

  function scheduleServerPush() {
    if (!serverSynced) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => { pushServerNow(); }, 180);
  }

  const save = ({ syncServer = true } = {}) => {
    saveLocal();
    if (syncServer) scheduleServerPush();
  };

  const api = {
    persistent: !!(ls || ss),
    get serverSynced() { return serverSynced; },
    get clientIp() { return clientIp; },
    get conversations() { return state.conversations; },
    get active() { return state.conversations.find((c) => c.id === state.activeId) || state.conversations[0] || null; },
    get(id) { return state.conversations.find((c) => c.id === id) || null; },

    async initRemote() {
      if (config.mode !== 'real' || config.serverHistory === false) return false;
      try {
        const res = await fetch(historyUrl, { method: 'GET', headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' });
        if (!res.ok) return false;
        const data = await res.json();
        if (!data || typeof data !== 'object' || !Array.isArray(data.conversations)) return false;
        serverSynced = true;
        clientIp = String(data.ip || '');
        const remoteConvs = sanitizeLoadedConversations(data.conversations, { allowPending: true, gitUrlTemplate });
        if (remoteConvs.length > 0) {
          state.conversations = remoteConvs;
          state.activeId = data.active_id && remoteConvs.some((c) => c.id === data.active_id)
            ? data.active_id
            : remoteConvs[0].id;
          saveLocal();
        } else if (state.conversations.some((c) => c.turns.length > 0)) {
          // 首次开启服务端存储时，把本机已有的历史自动上传到当前 IP 名下
          await pushServerNow();
        }
        if (!api.active) api.newConversation();
        return true;
      } catch {
        return false;
      }
    },

    async refreshFromServer() {
      if (!serverSynced) return false;
      try {
        const res = await fetch(historyUrl, { method: 'GET', headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' });
        if (!res.ok) return false;
        const data = await res.json();
        if (!data || !Array.isArray(data.conversations)) return false;
        if (data.ip) clientIp = String(data.ip);
        const keepActive = state.activeId;
        state.conversations = sanitizeLoadedConversations(data.conversations, { allowPending: true, gitUrlTemplate });
        if (keepActive && state.conversations.some((c) => c.id === keepActive)) state.activeId = keepActive;
        else state.activeId = data.active_id || state.conversations[0]?.id || null;
        saveLocal();
        return true;
      } catch {
        return false;
      }
    },

    async cancelRemoteTurn(turnId) {
      if (!serverSynced || !turnId) return false;
      try {
        await fetch(`${historyUrl}/cancel`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ turn_id: turnId }),
          credentials: 'same-origin',
          cache: 'no-store',
        });
        return true;
      } catch {
        return false;
      }
    },

    findPendingTurn() {
      for (const c of state.conversations) {
        for (const t of c.turns) {
          if (t.status === 'pending') return { conv: c, turn: t };
        }
      }
      return null;
    },

    newConversation() {
      const cur = api.active;
      if (cur && cur.turns.length === 0) return cur; // 已经是空对话就复用
      const c = { id: uid('c'), title: '新对话', createdAt: Date.now(), updatedAt: Date.now(), turns: [] };
      state.conversations.unshift(c);
      state.conversations = state.conversations.slice(0, MAX_CONVERSATIONS);
      state.activeId = c.id;
      save();
      return c;
    },

    setActive(id) {
      if (api.get(id)) {
        state.activeId = id;
        save();
      }
    },

    remove(id) {
      state.conversations = state.conversations.filter((c) => c.id !== id);
      if (state.activeId === id) state.activeId = state.conversations[0]?.id || null;
      saveLocal();
      if (serverSynced) {
        fetch(`${historyUrl}?id=${encodeURIComponent(id)}`, { method: 'DELETE', credentials: 'same-origin', cache: 'no-store' }).catch(() => {});
      }
    },

    clearAll() {
      state = { conversations: [], activeId: null };
      saveLocal();
      if (serverSynced) {
        fetch(historyUrl, { method: 'DELETE', credentials: 'same-origin', cache: 'no-store' }).catch(() => {});
      }
    },

    addTurn(convId, question, context, scope = null) {
      const c = api.get(convId);
      const t = { id: uid('t'), question, context, scope: scope || null, status: 'pending', startedAt: Date.now() };
      c.turns.push(t);
      if (c.turns.length === 1) c.title = question.split('\n')[0].slice(0, 40);
      c.updatedAt = Date.now();
      state.conversations = [c, ...state.conversations.filter((x) => x !== c)];
      state.activeId = c.id;
      save();
      return t;
    },

    updateTurn(convId, turnId, patch) {
      const c = api.get(convId);
      const t = c && c.turns.find((x) => x.id === turnId);
      if (!t) return null;
      Object.assign(t, patch);
      c.updatedAt = Date.now();
      save();
      return t;
    },

    removeTurn(convId, turnId) {
      const c = api.get(convId);
      if (!c) return;
      c.turns = c.turns.filter((x) => x.id !== turnId);
      if (c.turns.length === 0) c.title = '新对话';
      save();
    },
  };
  return api;
}
