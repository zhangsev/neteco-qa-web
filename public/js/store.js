// 对话历史存储（加固版 v2）：
// 1. 本地存储：默认使用 localStorage 持久保存；config.localPersist=false 时退回 sessionStorage 且默认关闭按 IP 服务端同步。
// 2. 服务端按固定 IP 增量同步（探测 GET /api/history 可用时启用，严格 3 秒超时保护，不等待后台补传队列）：
//    - 仅由服务端 /api/ask 写入 pending 状态；前端只通过 PUT /api/history/turn 同步已完成/失败轮次。
//    - 发送队列按对象引用出队，防止异步发送期间 clearAll/remove/覆盖入队误删新操作。
//    - 仅在服务端 2xx 确认后才标记 _synced=true；永久性 4xx（除 408/429）转入 neteco-qa:sync-dead 死信队列，不阻塞后续同步且不丢本地记录。

import { normalizeSources } from './api.js';

export const LS_KEY = 'neteco-qa:history:v2';
export const LEGACY_SS_KEY = 'neteco-qa:session:v1';
export const SYNC_QUEUE_KEY = 'neteco-qa:pending-sync';
export const SYNC_DEAD_KEY = 'neteco-qa:sync-dead';
const MAX_CONVERSATIONS = 30;
const INIT_TIMEOUT_MS = 3000;
const REFRESH_TIMEOUT_MS = 5000;
const SYNC_OP_TIMEOUT_MS = 10000;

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

export function isServerHistoryEnabled(config = {}) {
  if (config.mode !== 'real') return false;
  if (config.serverHistory !== undefined) return Boolean(config.serverHistory);
  return config.localPersist !== false;
}

export function canAcceptTurnUpdate(existingTurn, incomingTurn, { retry = false } = {}) {
  if (!existingTurn) return true;
  if (existingTurn.status === 'done' && incomingTurn.status !== 'done') return false;
  if (existingTurn.status === 'error' && incomingTurn.status === 'pending' && !retry) return false;
  return true;
}

function isPermanentClientError(status) {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

function normalizeTurnSourcesIfNeeded(cp, gitUrlTemplate) {
  if (cp.sources !== undefined && cp.sources !== null && Array.isArray(cp.sources)) {
    const needsNorm = cp.sources.some((s) => typeof s === 'string' || (s && s.id === undefined));
    if (needsNorm) cp.sources = normalizeSources(cp.sources, { gitUrlTemplate });
  }
  return cp;
}

function sanitizeLoadedConversations(convs, { allowPending = false, gitUrlTemplate = '', synced = false } = {}) {
  if (!Array.isArray(convs)) return [];
  return convs.slice(0, MAX_CONVERSATIONS).map((c) => {
    const turns = Array.isArray(c?.turns) ? c.turns.map((t) => {
      const cp = normalizeTurnSourcesIfNeeded({ ...t }, gitUrlTemplate);
      if (!allowPending && cp.status === 'pending') {
        cp.status = 'error';
        cp.error = { kind: 'aborted', message: '页面已刷新，等待中的请求被中断。', requestId: '', sessionId: '', clientRequestId: cp.clientRequestId || '' };
        cp._synced = false;
      } else if (synced) {
        cp._synced = true;
      } else {
        cp._synced = Boolean(cp._synced);
      }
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

async function fetchWithTimeout(url, init, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function createStore(config = {}) {
  const localPersist = config.localPersist !== false;
  const serverHistoryAllowed = isServerHistoryEnabled(config);
  const ls = getBrowserStorage('localStorage');
  const ss = getBrowserStorage('sessionStorage');
  const primaryStore = localPersist ? ls : ss;
  const historyUrl = config.historyUrl || '/api/history';
  const initTimeoutMs = Number(config.initTimeoutMs) > 0 ? Number(config.initTimeoutMs) : INIT_TIMEOUT_MS;
  const refreshTimeoutMs = Number(config.refreshTimeoutMs) > 0 ? Number(config.refreshTimeoutMs) : REFRESH_TIMEOUT_MS;
  const syncOpTimeoutMs = Number(config.syncOpTimeoutMs) > 0 ? Number(config.syncOpTimeoutMs) : SYNC_OP_TIMEOUT_MS;
  const gitUrlTemplate = typeof config.gitUrlTemplate === 'string' ? config.gitUrlTemplate.trim() : '';
  const onStatusChange = typeof config.onStatusChange === 'function' ? config.onStatusChange : null;

  let state = { conversations: [], activeId: null };
  let serverSynced = false;
  let syncError = false;
  let consecutiveSyncFails = 0;
  let clientIp = '';
  let pendingQueue = []; // [{ key, method, url, body, convId?, turnId? }]
  let deadQueue = [];    // [{ key, method, url, status, failedAt, convId?, turnId? }]
  let activeFlush = null;

  // 公用电脑模式 (localPersist: false) 下主动清掉遗留的 localStorage 历史与同步队列确保隐私
  if (!localPersist && ls) {
    try {
      ls.removeItem(LS_KEY);
      ls.removeItem(SYNC_QUEUE_KEY);
      ls.removeItem(SYNC_DEAD_KEY);
    } catch { /* 忽略 */ }
  }

  if (primaryStore) {
    try {
      const qRaw = JSON.parse(primaryStore.getItem(SYNC_QUEUE_KEY) || '[]');
      if (Array.isArray(qRaw)) pendingQueue = qRaw;
    } catch { pendingQueue = []; }
    try {
      const dRaw = JSON.parse(primaryStore.getItem(SYNC_DEAD_KEY) || '[]');
      if (Array.isArray(dRaw)) deadQueue = dRaw;
    } catch { deadQueue = []; }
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

  function saveDeadQueue() {
    if (!primaryStore) return;
    try {
      if (deadQueue.length) primaryStore.setItem(SYNC_DEAD_KEY, JSON.stringify(deadQueue.slice(-50)));
      else primaryStore.removeItem(SYNC_DEAD_KEY);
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

  function notifyStatus() {
    if (onStatusChange) onStatusChange();
  }

  function setSyncFailureState(failed) {
    if (failed) {
      consecutiveSyncFails += 1;
      if (!syncError) {
        syncError = true;
        notifyStatus();
      }
    } else if (syncError || consecutiveSyncFails > 0) {
      consecutiveSyncFails = 0;
      syncError = false;
      notifyStatus();
    }
  }

  function enqueueOp(op) {
    const idx = pendingQueue.findIndex((x) => x.key === op.key);
    if (idx >= 0) pendingQueue[idx] = op;
    else pendingQueue.push(op);
    saveQueue();
  }

  function enqueueDead(op, status) {
    const entry = {
      key: op.key,
      method: op.method,
      url: op.url,
      convId: op.convId || '',
      turnId: op.turnId || '',
      status,
      failedAt: Date.now(),
    };
    const idx = deadQueue.findIndex((x) => x.key === op.key);
    if (idx >= 0) deadQueue[idx] = entry;
    else deadQueue.push(entry);
    saveDeadQueue();
    notifyStatus();
  }

  function markSyncedOnSuccess(op) {
    if (op.method === 'PUT' && op.convId && op.turnId) {
      const c = state.conversations.find((x) => x.id === op.convId);
      const t = c && c.turns.find((x) => x.id === op.turnId);
      if (c) c._synced = true;
      if (t) t._synced = true;
      saveLocal();
    }
    if (deadQueue.some((d) => d.key === op.key)) {
      deadQueue = deadQueue.filter((d) => d.key !== op.key);
      saveDeadQueue();
      notifyStatus();
    }
  }

  async function sendOneOp(op) {
    try {
      const res = await fetchWithTimeout(op.url, {
        method: op.method,
        headers: op.body !== undefined ? { 'Content-Type': 'application/json', Accept: 'application/json' } : { Accept: 'application/json' },
        body: op.body !== undefined ? JSON.stringify(op.body) : undefined,
        credentials: 'same-origin',
        cache: 'no-store',
      }, syncOpTimeoutMs);
      return { ok: Boolean(res.ok), status: Number(res.status) || 0 };
    } catch {
      return { ok: false, status: 0 };
    }
  }

  function flushQueue() {
    if (!serverSynced || !pendingQueue.length) return Promise.resolve(true);
    if (activeFlush) return activeFlush;
    activeFlush = (async () => {
      try {
        while (pendingQueue.length > 0) {
          const op = pendingQueue[0];
          const res = await sendOneOp(op);
          const curIdx = pendingQueue.indexOf(op);
          if (curIdx < 0) {
            // 发送期间该 op 已被 clearAll / remove / 新版本覆盖替换，不可误移当前队首
            saveQueue();
            continue;
          }
          if (res.ok) {
            pendingQueue.splice(curIdx, 1);
            markSyncedOnSuccess(op);
            continue;
          }
          if (isPermanentClientError(res.status)) {
            // B3：413/400 等永久客户端错误移入死信队列，保留本地数据且不阻塞后续操作
            pendingQueue.splice(curIdx, 1);
            saveQueue();
            enqueueDead(op, res.status);
            continue;
          }
          setSyncFailureState(true);
          saveQueue();
          return false;
        }
        saveQueue();
        setSyncFailureState(false);
        return true;
      } finally {
        activeFlush = null;
      }
    })();
    return activeFlush;
  }

  function syncOp(op) {
    if (!serverSynced) return Promise.resolve(false);
    enqueueOp(op);
    return flushQueue();
  }

  function hasPendingTurnOp(convId, turnId) {
    const key = `turn:${convId}:${turnId}`;
    return pendingQueue.some((op) => op.key === key);
  }

  function hasDeadTurnOp(convId, turnId) {
    const key = `turn:${convId}:${turnId}`;
    return deadQueue.some((op) => op.key === key);
  }

  function isLocalTurnUnsynced(convId, turn) {
    return !turn._synced || hasPendingTurnOp(convId, turn.id) || hasDeadTurnOp(convId, turn.id);
  }

  function mergeRemoteAndLocal(remoteConvs, remoteActiveId) {
    const remoteById = new Map(remoteConvs.map((c) => [c.id, c]));
    const unsyncedTurnsToUpload = [];
    const merged = [...remoteConvs];

    for (const lc of state.conversations) {
      if (!lc.turns.length) continue;
      const rc = remoteById.get(lc.id);
      if (!rc) {
        const keepConv = !lc._synced || lc.turns.some((lt) => isLocalTurnUnsynced(lc.id, lt));
        if (keepConv) {
          merged.push(lc);
          for (const lt of lc.turns) {
            if (lt.status !== 'pending' && !hasDeadTurnOp(lc.id, lt.id) && !hasPendingTurnOp(lc.id, lt.id)) {
              unsyncedTurnsToUpload.push({ conv: lc, turn: lt });
            }
          }
        }
      } else {
        const rTurnById = new Map(rc.turns.map((t) => [t.id, t]));
        for (const lt of lc.turns) {
          const rt = rTurnById.get(lt.id);
          if (!rt && isLocalTurnUnsynced(lc.id, lt)) {
            rc.turns.push(lt);
            if (lt.status !== 'pending' && !hasDeadTurnOp(lc.id, lt.id) && !hasPendingTurnOp(lc.id, lt.id)) {
              unsyncedTurnsToUpload.push({ conv: rc, turn: lt });
            }
          } else if (rt && canAcceptTurnUpdate(rt, lt) && lt.status === 'done' && rt.status !== 'done') {
            Object.assign(rt, lt, { _synced: false });
            if (!hasDeadTurnOp(rc.id, rt.id) && !hasPendingTurnOp(rc.id, rt.id)) {
              unsyncedTurnsToUpload.push({ conv: rc, turn: rt });
            }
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

  function queueTurnUpload(c, t, { retry = false } = {}) {
    if (!serverSynced || t.status === 'pending') return Promise.resolve(false);
    return syncOp({
      key: `turn:${c.id}:${t.id}`,
      convId: c.id,
      turnId: t.id,
      method: 'PUT',
      url: `${historyUrl}/turn`,
      body: { conversation: convMeta(c), turn: stripInternalTurn(t), active_id: state.activeId, retry },
    });
  }

  const api = {
    persistent: !!primaryStore,
    localPersist,
    serverHistoryAllowed,
    get serverSynced() { return serverSynced; },
    get syncError() { return syncError; },
    get syncDeadCount() { return deadQueue.length; },
    get pendingSyncCount() { return pendingQueue.length; },
    get clientIp() { return clientIp; },
    get conversations() { return state.conversations; },
    get active() { return state.conversations.find((c) => c.id === state.activeId) || state.conversations[0] || null; },
    get(id) { return state.conversations.find((c) => c.id === id) || null; },
    flushSyncQueue: flushQueue,

    async initRemote() {
      if (!serverHistoryAllowed) return false;
      try {
        const res = await fetchWithTimeout(historyUrl, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          credentials: 'same-origin',
          cache: 'no-store',
        }, initTimeoutMs);
        if (!res.ok) return false;
        const data = await res.json();
        if (!data || typeof data !== 'object' || !Array.isArray(data.conversations)) return false;
        serverSynced = true;
        clientIp = String(data.ip || '');
        const remoteConvs = sanitizeLoadedConversations(data.conversations, { allowPending: true, gitUrlTemplate, synced: true });
        const toUpload = mergeRemoteAndLocal(remoteConvs, data.active_id);

        // B3 & Should-fix #1：入队离线已完成轮次（成功后才标 _synced），且后台异步冲刷不阻塞 3 秒启动锁
        for (const { conv, turn } of toUpload) {
          enqueueOp({
            key: `turn:${conv.id}:${turn.id}`,
            convId: conv.id,
            turnId: turn.id,
            method: 'PUT',
            url: `${historyUrl}/turn`,
            body: { conversation: convMeta(conv), turn: stripInternalTurn(turn), active_id: state.activeId },
          });
        }
        saveLocal();
        void flushQueue();
        if (!api.active) api.newConversation();
        return true;
      } catch {
        return false;
      }
    },

    async refreshFromServer() {
      if (!serverSynced) return false;
      void flushQueue();
      try {
        const res = await fetchWithTimeout(historyUrl, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          credentials: 'same-origin',
          cache: 'no-store',
        }, refreshTimeoutMs);
        if (!res.ok) return false;
        const data = await res.json();
        if (!data || !Array.isArray(data.conversations)) return false;
        if (data.ip) clientIp = String(data.ip);
        const keepActive = state.activeId;
        const remoteConvs = sanitizeLoadedConversations(data.conversations, { allowPending: true, gitUrlTemplate, synced: true });
        mergeRemoteAndLocal(remoteConvs, keepActive || data.active_id);
        return true;
      } catch {
        return false;
      }
    },

    async refreshTurnFromServer(convId, turnId) {
      if (!serverSynced || !turnId) return false;
      void flushQueue();
      try {
        const res = await fetchWithTimeout(`${historyUrl}?turn=${encodeURIComponent(turnId)}`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          credentials: 'same-origin',
          cache: 'no-store',
        }, refreshTimeoutMs);
        if (!res.ok) return false;
        const data = await res.json();
        if (!data || typeof data !== 'object') return false;
        if (data.ip) clientIp = String(data.ip);
        if (data.turn && typeof data.turn === 'object') {
          const targetConvId = String(data.conversation_id || convId || '');
          let conv = api.get(targetConvId);
          const incoming = normalizeTurnSourcesIfNeeded({ ...data.turn, _synced: true }, gitUrlTemplate);
          if (!conv && targetConvId) {
            conv = {
              id: targetConvId,
              title: String(incoming.question || '新对话').split('\n')[0].slice(0, 40),
              createdAt: Date.now(),
              updatedAt: Date.now(),
              _synced: true,
              turns: [incoming],
            };
            state.conversations.unshift(conv);
            saveLocal();
            return true;
          }
          if (conv) {
            const idx = conv.turns.findIndex((x) => x.id === incoming.id);
            if (idx < 0) conv.turns.push(incoming);
            else if (canAcceptTurnUpdate(conv.turns[idx], incoming)) conv.turns[idx] = { ...conv.turns[idx], ...incoming, _synced: true };
            conv._synced = true;
            conv.updatedAt = Date.now();
            saveLocal();
          }
          return true;
        }
        if (Array.isArray(data.conversations)) {
          const keepActive = state.activeId;
          const remoteConvs = sanitizeLoadedConversations(data.conversations, { allowPending: true, gitUrlTemplate, synced: true });
          mergeRemoteAndLocal(remoteConvs, keepActive || data.active_id);
          return true;
        }
        if (data.turn === null) {
          // 服务端找不到该单轮次时做一次全量对齐
          return api.refreshFromServer();
        }
        return false;
      } catch {
        return false;
      }
    },

    async cancelRemoteTurn(turnId) {
      if (!serverSynced || !turnId) return false;
      try {
        const res = await fetchWithTimeout(`${historyUrl}/cancel`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ turn_id: turnId }),
          credentials: 'same-origin',
          cache: 'no-store',
        }, refreshTimeoutMs);
        return res.ok;
      } catch {
        return false;
      }
    },

    findPendingTurn(preferredTurnId = '') {
      if (preferredTurnId) {
        for (const c of state.conversations) {
          for (const t of c.turns) {
            if (t.id === preferredTurnId && t.status === 'pending') return { conv: c, turn: t };
          }
        }
      }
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
      const c = { id: uid('c'), title: '新对话', createdAt: Date.now(), updatedAt: Date.now(), _synced: false, turns: [] };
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
      const hadDead = deadQueue.length;
      deadQueue = deadQueue.filter((op) => !op.key.startsWith(`turn:${id}:`));
      saveQueue();
      if (deadQueue.length !== hadDead) { saveDeadQueue(); notifyStatus(); }
      saveLocal();
      if (serverSynced) {
        syncOp({ key: `del_conv:${id}`, method: 'DELETE', url: `${historyUrl}?id=${encodeURIComponent(id)}` });
      }
    },

    clearAll() {
      state = { conversations: [], activeId: null };
      pendingQueue = [];
      const hadDead = deadQueue.length > 0;
      deadQueue = [];
      saveQueue();
      saveDeadQueue();
      saveLocal();
      if (ls) { try { ls.removeItem(LS_KEY); ls.removeItem(SYNC_QUEUE_KEY); ls.removeItem(SYNC_DEAD_KEY); } catch { /* 忽略 */ } }
      if (ss) { try { ss.removeItem(LEGACY_SS_KEY); ss.removeItem(SYNC_QUEUE_KEY); ss.removeItem(SYNC_DEAD_KEY); } catch { /* 忽略 */ } }
      if (hadDead) notifyStatus();
      if (serverSynced) {
        return syncOp({ key: 'clear_all', method: 'DELETE', url: historyUrl });
      }
      return Promise.resolve(true);
    },

    addTurn(convId, question, context, scope = null) {
      const c = api.get(convId);
      // B2 & B3：pending 轮次仅写本地（_synced=false），服务端 pending 由 /api/ask 独占写入
      const t = { id: uid('t'), question, context, scope: scope || null, status: 'pending', startedAt: Date.now(), _synced: false };
      c.turns.push(t);
      if (c.turns.length === 1) c.title = question.split('\n')[0].slice(0, 40);
      c.updatedAt = Date.now();
      state.conversations = [c, ...state.conversations.filter((x) => x !== c)];
      state.activeId = c.id;
      saveLocal();
      return t;
    },

    updateTurn(convId, turnId, patch, { retry = false } = {}) {
      const c = api.get(convId);
      const t = c && c.turns.find((x) => x.id === turnId);
      if (!t) return null;
      if (!canAcceptTurnUpdate(t, { ...t, ...patch }, { retry })) return t;
      Object.assign(t, patch, { _synced: false });
      c.updatedAt = Date.now();
      if (t.status === 'pending') {
        pendingQueue = pendingQueue.filter((op) => op.key !== `turn:${c.id}:${t.id}`);
        saveQueue();
        saveLocal();
        return t;
      }
      saveLocal();
      if (serverSynced) {
        queueTurnUpload(c, t, { retry });
      }
      return t;
    },

    removeTurn(convId, turnId) {
      const c = api.get(convId);
      if (!c) return;
      c.turns = c.turns.filter((x) => x.id !== turnId);
      if (c.turns.length === 0) c.title = '新对话';
      c.updatedAt = Date.now();
      const wasSynced = Boolean(c._synced);
      pendingQueue = pendingQueue.filter((op) => op.key !== `turn:${convId}:${turnId}`);
      const hadDead = deadQueue.length;
      deadQueue = deadQueue.filter((op) => op.key !== `turn:${convId}:${turnId}`);
      saveQueue();
      if (deadQueue.length !== hadDead) { saveDeadQueue(); notifyStatus(); }
      saveLocal();
      if (serverSynced && wasSynced) {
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
  nowFn = Date.now,
  onTick,
  onDone,
}) {
  let stopped = false;
  let polling = false;
  let consecutiveErrors = 0;
  let timer = null;
  // Should-fix #2：使用本机单调截止时间，避免服务端 startedAt 与客户端时钟偏差误判超时
  const deadline = nowFn() + timeoutMs + graceMs;

  const stopTimer = () => {
    stopped = true;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const pollOnce = async () => {
    if (stopped || polling) return;
    polling = true;
    try {
      const conv0 = store.get(convId);
      const t0 = conv0 && conv0.turns.find((x) => x.id === turnId);
      if (!t0) {
        stopTimer();
        if (onDone) onDone({ reason: 'missing', turn: null });
        return;
      }
      if (nowFn() > deadline) {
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

      const ok = store.refreshTurnFromServer
        ? await store.refreshTurnFromServer(convId, turnId)
        : await store.refreshFromServer();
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
    } finally {
      polling = false;
    }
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
      if (store.refreshTurnFromServer) await store.refreshTurnFromServer(convId, turnId);
      else await store.refreshFromServer();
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
