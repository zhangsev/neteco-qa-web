// 对话历史存储（加固版）：
// 1. 本地存储：默认使用 localStorage 持久保存（config.localPersist=false 时退回 sessionStorage 供公用电脑使用）。
// 2. 服务端按固定 IP 增量同步（探测 GET /api/history 可用时启用，3 秒超时保护）：
//    - 采用 PUT /api/history/turn、PUT /api/history/active、DELETE 增量接口，杜绝多标签页全量覆盖丢数据。
//    - 同步失败项进入 neteco-qa:pending-sync 本地重试队列，并在连续失败时显式提示用户。

import { normalizeSources } from './api.js';

export const LS_KEY = 'neteco-qa:history:v2';
export const LEGACY_SS_KEY = 'neteco-qa:session:v1';
export const SYNC_QUEUE_KEY = 'neteco-qa:pending-sync';
const MAX_CONVERSATIONS = 30;
const INIT_TIMEOUT_MS = 3000;

const uid = (p) => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

function getBrowserStorage(kind) {
  try {
    const s = globalThis.window?.[kind];
    if (!s) return null;
    s.setItem('__t', '1');
    s.removeItem('__t');
    return s;
  } catch {
    return null;
  }
}

export function canAcceptTurnUpdate(existingTurn, incomingTurn, { retry = false } = {}) {
  if (!existingTurn) return true;
  if (existingTurn.status === 'done' && incomingTurn.status !== 'done') return false;
  if (existingTurn.status === 'error' && incomingTurn.status === 'pending' && !retry) return false;
  return true;
}

function sanitizeLoadedConversations(convs, { allowPending = false, gitUrlTemplate = '', synced = false } = {}) {
  if (!Array.isArray(convs)) return [];
  return convs.slice(0, MAX_CONVERSATIONS).map((c) => {
    const turns = Array.isArray(c?.turns) ? c.turns.map((t) => {
      const cp = { ...t };
      if (cp.sources !== undefined && cp.sources !== null && Array.isArray(cp.sources)) {
        const needsNorm = cp.sources.some((s) => typeof s === 'string' || (s && s.id === undefined));
        if (needsNorm) cp.sources = normalizeSources(cp.sources, { gitUrlTemplate });
      }
      if (!allowPending && cp.status === 'pending') {
        cp.status = 'error';
        cp.error = { kind: 'aborted', message: '页面已刷新，等待中的请求被中断。', requestId: '', sessionId: '', clientRequestId: cp.clientRequestId || '' };
      }
      if (synced) cp._synced = true;
      return cp;
    }) : [];
    return {
      id: String(c?.id || uid('c')),
      title: String(c?.title || '新对话'),
      createdAt: Number(c?.createdAt) || Date.now(),
      updatedAt: Number(c?.updatedAt) || Date.now(),
      _synced: synced || Boolean(c?._synced),
      turns,
    };
  });
}

function convMeta(c) {
  return { id: c.id, title: c.title, createdAt: c.createdAt, updatedAt: c.updatedAt };
}

function stripInternalTurn(t) {
  const cp = { ...t };
  delete cp._synced;
  return cp;
}

export function createStore(config = {}) {
  const localPersist = config.localPersist !== false;
  const ls = getBrowserStorage('localStorage');
  const ss = getBrowserStorage('sessionStorage');
  const primaryStore = localPersist ? ls : ss;
  const historyUrl = config.historyUrl || '/api/history';
  const initTimeoutMs = Number(config.initTimeoutMs) > 0 ? Number(config.initTimeoutMs) : INIT_TIMEOUT_MS;
  const gitUrlTemplate = typeof config.gitUrlTemplate === 'string' ? config.gitUrlTemplate.trim() : '';
  const onStatusChange = typeof config.onStatusChange === 'function' ? config.onStatusChange : null;

  let state = { conversations: [], activeId: null };
  let serverSynced = false;
  let syncError = false;
  let consecutiveSyncFails = 0;
  let clientIp = '';
  let pendingQueue = []; // [{ key, method, url, body }]
  let flushing = false;

  // 若切换为公用电脑模式 (localPersist: false)，主动清掉遗留的 localStorage 历史记录确保隐私
  if (!localPersist && ls) {
    try { ls.removeItem(LS_KEY); ls.removeItem(SYNC_QUEUE_KEY); } catch { /* 忽略 */ }
  }

  // 加载待同步队列
  if (primaryStore) {
    try {
      const qRaw = JSON.parse(primaryStore.getItem(SYNC_QUEUE_KEY) || '[]');
      if (Array.isArray(qRaw)) pendingQueue = qRaw;
    } catch { pendingQueue = []; }
  }

  // 加载本地历史；localPersist=true 时兼容自动迁移旧版 sessionStorage
  const storageKey = localPersist ? LS_KEY : LEGACY_SS_KEY;
  if (primaryStore) {
    try {
      const raw = JSON.parse(primaryStore.getItem(storageKey) || 'null');
      if (raw && Array.isArray(raw.conversations)) {
        state = {
          conversations: sanitizeLoadedConversations(raw.conversations, { allowPending: false, gitUrlTemplate }),
          activeId: raw.activeId || null,
        };
      }
    } catch { /* 忽略损坏数据 */ }
  }
  if (localPersist && !state.conversations.length && ss) {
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

  function saveQueue() {
    if (!primaryStore) return;
    try {
      if (pendingQueue.length) primaryStore.setItem(SYNC_QUEUE_KEY, JSON.stringify(pendingQueue.slice(-100)));
      else primaryStore.removeItem(SYNC_QUEUE_KEY);
    } catch { /* 忽略 */ }
  }

  function saveLocal() {
    if (!primaryStore) return;
    const trimmed = state.conversations.slice(0, MAX_CONVERSATIONS);
    state.conversations = trimmed;
    for (let limit = trimmed.length; limit >= 1; limit--) {
      try {
        const subset = trimmed.slice(0, limit);
        primaryStore.setItem(storageKey, JSON.stringify({ conversations: subset, activeId: state.activeId }));
        state.conversations = subset;
        return;
      } catch {
        // 超出配额时逐步缩减最旧会话
      }
    }
    if (trimmed.length === 0) {
      try { primaryStore.setItem(storageKey, JSON.stringify({ conversations: [], activeId: null })); } catch { /* 忽略 */ }
    }
  }

  function setSyncFailureState(failed) {
    if (failed) {
      consecutiveSyncFails += 1;
      if (!syncError) {
        syncError = true;
        if (onStatusChange) onStatusChange();
      }
    } else if (syncError || consecutiveSyncFails > 0) {
      consecutiveSyncFails = 0;
      syncError = false;
      if (onStatusChange) onStatusChange();
    }
  }

  function enqueueOp(op) {
    const idx = pendingQueue.findIndex((x) => x.key === op.key);
    if (idx >= 0) pendingQueue[idx] = op;
    else pendingQueue.push(op);
    saveQueue();
  }

  async function sendOneOp(op) {
    const res = await fetch(op.url, {
      method: op.method,
      headers: op.body !== undefined ? { 'Content-Type': 'application/json', Accept: 'application/json' } : { Accept: 'application/json' },
      body: op.body !== undefined ? JSON.stringify(op.body) : undefined,
      credentials: 'same-origin',
      cache: 'no-store',
    });
    return res.ok;
  }

  async function flushQueue() {
    if (!serverSynced || flushing || !pendingQueue.length) return true;
    flushing = true;
    try {
      while (pendingQueue.length > 0) {
        const op = pendingQueue[0];
        let ok = false;
        try { ok = await sendOneOp(op); } catch { ok = false; }
        if (!ok) {
          setSyncFailureState(true);
          saveQueue();
          return false;
        }
        pendingQueue.shift();
      }
      saveQueue();
      setSyncFailureState(false);
      return true;
    } finally {
      flushing = false;
    }
  }

  function syncOp(op) {
    if (!serverSynced) return Promise.resolve(false);
    enqueueOp(op);
    return flushQueue();
  }

  function mergeRemoteAndLocal(remoteConvs, remoteActiveId) {
    const remoteById = new Map(remoteConvs.map((c) => [c.id, c]));
    const unsyncedTurnsToUpload = [];
    const merged = [...remoteConvs];

    for (const lc of state.conversations) {
      if (!lc.turns.length) continue;
      const rc = remoteById.get(lc.id);
      if (!rc) {
        if (!lc._synced) {
          merged.push(lc);
          for (const lt of lc.turns) unsyncedTurnsToUpload.push({ conv: lc, turn: lt });
        }
      } else {
        const rTurnById = new Map(rc.turns.map((t) => [t.id, t]));
        for (const lt of lc.turns) {
          const rt = rTurnById.get(lt.id);
          if (!rt && !lt._synced) {
            rc.turns.push(lt);
            unsyncedTurnsToUpload.push({ conv: rc, turn: lt });
          } else if (rt && canAcceptTurnUpdate(rt, lt) && lt.status === 'done' && rt.status !== 'done') {
            Object.assign(rt, lt);
            unsyncedTurnsToUpload.push({ conv: rc, turn: rt });
          }
        }
      }
    }

    merged.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    state.conversations = merged.slice(0, MAX_CONVERSATIONS);
    if (remoteActiveId && state.conversations.some((c) => c.id === remoteActiveId)) {
      state.activeId = remoteActiveId;
    } else if (!state.activeId || !state.conversations.some((c) => c.id === state.activeId)) {
      state.activeId = state.conversations[0]?.id || null;
    }
    saveLocal();
    return unsyncedTurnsToUpload;
  }

  const api = {
    persistent: !!primaryStore,
    localPersist,
    get serverSynced() { return serverSynced; },
    get syncError() { return syncError; },
    get pendingSyncCount() { return pendingQueue.length; },
    get clientIp() { return clientIp; },
    get conversations() { return state.conversations; },
    get active() { return state.conversations.find((c) => c.id === state.activeId) || state.conversations[0] || null; },
    get(id) { return state.conversations.find((c) => c.id === id) || null; },
    flushSyncQueue: flushQueue,

    async initRemote() {
      if (config.mode !== 'real' || config.serverHistory === false) return false;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), initTimeoutMs);
      try {
        const res = await fetch(historyUrl, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          credentials: 'same-origin',
          cache: 'no-store',
          signal: ctrl.signal,
        });
        if (!res.ok) return false;
        const data = await res.json();
        if (!data || typeof data !== 'object' || !Array.isArray(data.conversations)) return false;
        serverSynced = true;
        clientIp = String(data.ip || '');
        const remoteConvs = sanitizeLoadedConversations(data.conversations, { allowPending: true, gitUrlTemplate, synced: true });
        const toUpload = mergeRemoteAndLocal(remoteConvs, data.active_id);

        // 逐个轮次增量补传本地尚未上云的记录（严禁整包覆盖上传）
        for (const { conv, turn } of toUpload) {
          turn._synced = true;
          conv._synced = true;
          enqueueOp({
            key: `turn:${conv.id}:${turn.id}`,
            method: 'PUT',
            url: `${historyUrl}/turn`,
            body: { conversation: convMeta(conv), turn: stripInternalTurn(turn), active_id: state.activeId },
          });
        }
        saveLocal();
        await flushQueue();
        if (!api.active) api.newConversation();
        return true;
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
      }
    },

    async refreshFromServer() {
      if (!serverSynced) return false;
      await flushQueue();
      try {
        const res = await fetch(historyUrl, { method: 'GET', headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' });
        if (!res.ok) return false;
        const data = await res.json();
        if (!data || !Array.isArray(data.conversations)) return false;
        if (data.ip) clientIp = String(data.ip);
        const keepActive = state.activeId;
        const remoteConvs = sanitizeLoadedConversations(data.conversations, { allowPending: true, gitUrlTemplate, synced: true });
        mergeRemoteAndLocal(remoteConvs, keepActive || data.active_id);
        setSyncFailureState(false);
        return true;
      } catch {
        return false;
      }
    },

    async cancelRemoteTurn(turnId) {
      if (!serverSynced || !turnId) return false;
      try {
        const res = await fetch(`${historyUrl}/cancel`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ turn_id: turnId }),
          credentials: 'same-origin',
          cache: 'no-store',
        });
        return res.ok;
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
      if (cur && cur.turns.length === 0) return cur;
      const c = { id: uid('c'), title: '新对话', createdAt: Date.now(), updatedAt: Date.now(), turns: [] };
      state.conversations.unshift(c);
      state.conversations = state.conversations.slice(0, MAX_CONVERSATIONS);
      state.activeId = c.id;
      saveLocal();
      return c;
    },

    setActive(id) {
      if (api.get(id)) {
        state.activeId = id;
        saveLocal();
        if (serverSynced) {
          syncOp({ key: 'active', method: 'PUT', url: `${historyUrl}/active`, body: { active_id: id } });
        }
      }
    },

    remove(id) {
      state.conversations = state.conversations.filter((c) => c.id !== id);
      if (state.activeId === id) state.activeId = state.conversations[0]?.id || null;
      pendingQueue = pendingQueue.filter((op) => !op.key.startsWith(`turn:${id}:`));
      saveLocal();
      if (serverSynced) {
        syncOp({ key: `del_conv:${id}`, method: 'DELETE', url: `${historyUrl}?id=${encodeURIComponent(id)}` });
      }
    },

    clearAll() {
      state = { conversations: [], activeId: null };
      pendingQueue = [];
      saveQueue();
      saveLocal();
      if (ls) { try { ls.removeItem(LS_KEY); ls.removeItem(SYNC_QUEUE_KEY); } catch { /* 忽略 */ } }
      if (ss) { try { ss.removeItem(LEGACY_SS_KEY); ss.removeItem(SYNC_QUEUE_KEY); } catch { /* 忽略 */ } }
      if (serverSynced) {
        syncOp({ key: 'clear_all', method: 'DELETE', url: historyUrl });
      }
    },

    addTurn(convId, question, context, scope = null) {
      const c = api.get(convId);
      const t = { id: uid('t'), question, context, scope: scope || null, status: 'pending', startedAt: Date.now(), _synced: serverSynced };
      c.turns.push(t);
      if (c.turns.length === 1) c.title = question.split('\n')[0].slice(0, 40);
      c.updatedAt = Date.now();
      c._synced = serverSynced;
      state.conversations = [c, ...state.conversations.filter((x) => x !== c)];
      state.activeId = c.id;
      saveLocal();
      if (serverSynced) {
        syncOp({
          key: `turn:${c.id}:${t.id}`,
          method: 'PUT',
          url: `${historyUrl}/turn`,
          body: { conversation: convMeta(c), turn: stripInternalTurn(t), active_id: state.activeId },
        });
      }
      return t;
    },

    updateTurn(convId, turnId, patch, { retry = false } = {}) {
      const c = api.get(convId);
      const t = c && c.turns.find((x) => x.id === turnId);
      if (!t) return null;
      if (!canAcceptTurnUpdate(t, { ...t, ...patch }, { retry })) return t;
      Object.assign(t, patch);
      c.updatedAt = Date.now();
      saveLocal();
      if (serverSynced) {
        t._synced = true;
        c._synced = true;
        syncOp({
          key: `turn:${c.id}:${t.id}`,
          method: 'PUT',
          url: `${historyUrl}/turn`,
          body: { conversation: convMeta(c), turn: stripInternalTurn(t), active_id: state.activeId, retry },
        });
      }
      return t;
    },

    removeTurn(convId, turnId) {
      const c = api.get(convId);
      if (!c) return;
      c.turns = c.turns.filter((x) => x.id !== turnId);
      if (c.turns.length === 0) c.title = '新对话';
      c.updatedAt = Date.now();
      pendingQueue = pendingQueue.filter((op) => op.key !== `turn:${convId}:${turnId}`);
      saveLocal();
      if (serverSynced) {
        syncOp({
          key: `del_turn:${convId}:${turnId}`,
          method: 'DELETE',
          url: `${historyUrl}/turn?conv=${encodeURIComponent(convId)}&turn=${encodeURIComponent(turnId)}`,
        });
      }
    },
  };
      return api;
}

export function createRemotePoller({
  store,
  convId,
  turnId,
  timeoutMs = 300000,
  graceMs = 30000,
  pollIntervalMs = 2000,
  maxConsecutiveErrors = 5,
  onTick,
  onDone,
}) {
  let stopped = false;
  let consecutiveErrors = 0;
  let timer = null;

  const stopTimer = () => {
    stopped = true;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const pollOnce = async () => {
    if (stopped) return;
    const conv0 = store.get(convId);
    const t0 = conv0 && conv0.turns.find((x) => x.id === turnId);
    if (!t0) {
      stopTimer();
      if (onDone) onDone({ reason: 'missing', turn: null });
      return;
    }
    if (Date.now() - Number(t0.startedAt || 0) > timeoutMs + graceMs) {
      stopTimer();
      const updated = store.updateTurn(convId, turnId, {
        status: 'error',
        error: {
          kind: 'timeout',
          message: '等待超时，后台任务可能已中断，请重试。',
          status: 0,
          code: 'POLL_TIMEOUT',
          requestId: '',
          sessionId: '',
          clientRequestId: t0.clientRequestId || '',
        },
      });
      if (onDone) onDone({ reason: 'timeout', turn: updated });
      return;
    }

    const ok = await store.refreshFromServer();
    if (stopped) return;
    if (!ok) {
      consecutiveErrors += 1;
      if (consecutiveErrors >= maxConsecutiveErrors) {
        stopTimer();
        const updated = store.updateTurn(convId, turnId, {
          status: 'error',
          error: {
            kind: 'network',
            message: '无法连接问答服务',
            status: 0,
            code: 'POLL_NETWORK',
            requestId: '',
            sessionId: '',
            clientRequestId: t0.clientRequestId || '',
          },
        });
        if (onDone) onDone({ reason: 'network', turn: updated });
      }
      return;
    }

    consecutiveErrors = 0;
    const conv = store.get(convId);
    const t = conv && conv.turns.find((x) => x.id === turnId);
    if (!t || t.status !== 'pending') {
      stopTimer();
      if (onDone) onDone({ reason: t ? t.status : 'missing', turn: t || null });
      return;
    }
    if (onTick) onTick(t);
  };

  if (pollIntervalMs > 0) {
    timer = setInterval(pollOnce, pollIntervalMs);
  }

  return {
    pollOnce,
    stop: stopTimer,
    async cancel() {
      stopTimer();
      await store.cancelRemoteTurn(turnId);
      // 再拉一次确认服务端是否刚好在取消瞬间完成了 done（done 不可被覆盖）
      await store.refreshFromServer();
      const conv = store.get(convId);
      const t = conv && conv.turns.find((x) => x.id === turnId);
      if (t && t.status !== 'done') {
        store.updateTurn(convId, turnId, {
          status: 'error',
          error: {
            kind: 'aborted',
            message: '已停止本次请求。',
            status: 0,
            code: 'ABORTED',
            requestId: '',
            sessionId: '',
            clientRequestId: t.clientRequestId || '',
          },
        });
      }
      if (onDone) onDone({ reason: 'aborted', turn: store.get(convId)?.turns.find((x) => x.id === turnId) || null });
    },
  };
}
