// 对话历史存储（加固版 v4）：
// 1. 本地存储：默认使用 localStorage 持久保存；config.localPersist=false 时退回 sessionStorage 且默认关闭按 IP 服务端同步。
// 2. 服务端按固定 IP 增量同步（探测 GET /api/history 可用时启用，严格 3 秒超时保护，不阻塞等待后台队列）：
//    - 仅由服务端 /api/ask 写入 pending 状态；前端只通过 PUT /api/history/turn 同步终态轮次。
//    - 发送队列共享 activeFlush Promise 并按对象引用出队，合并远端数据时自动过滤待执行的 clear_all / del_conv / del_turn 墓碑，杜绝删除项复活。
//    - DELETE 返回 404 按幂等成功处理；PUT 返回 404/405 时先通过 GET /api/history 二次探测确认接口下线才切换降级；仅确认接口存活时的单条 400/404/405/413/422 记入死信。
//    - 降级期间的删除/清空操作持续入队保留，且通过退避定时器（60s→300s）与 online 事件自动探测恢复，恢复后自动补传降级期间完成的问答并冲刷删除队列。

import { normalizeSources } from './api.js';

export const LS_KEY = 'neteco-qa:history:v2';
export const LEGACY_SS_KEY = 'neteco-qa:session:v1';
export const SYNC_QUEUE_KEY = 'neteco-qa:pending-sync';
export const SYNC_DEAD_KEY = 'neteco-qa:sync-dead';
const MAX_CONVERSATIONS = 30;
const INIT_TIMEOUT_MS = 3000;
const REFRESH_TIMEOUT_MS = 5000;
const SYNC_OP_TIMEOUT_MS = 10000;
const RETRY_BASE_MS = 2000;
const RETRY_MAX_MS = 60000;
const RECOVER_BASE_MS = 60000;
const RECOVER_MAX_MS = 300000;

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

function isDeadLetterStatus(status) {
  return status === 400 || status === 413 || status === 422;
}

function isBackendMissingStatus(status) {
  return status === 404 || status === 405;
}

function isDeleteOp(op) {
  return op.key === 'clear_all' || op.key.startsWith('del_conv:') || op.key.startsWith('del_turn:');
}

function trimPendingQueue(q) {
  if (q.length <= 100) return q;
  const deletes = q.filter(isDeleteOp);
  const others = q.filter((op) => !isDeleteOp(op));
  const keepOthersCount = Math.max(0, 100 - deletes.length);
  const keptOthers = new Set(others.slice(-keepOthersCount));
  return q.filter((op) => isDeleteOp(op) || keptOthers.has(op));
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
  const retryBaseMs = Number(config.retryBaseMs) > 0 ? Number(config.retryBaseMs) : RETRY_BASE_MS;
  const retryMaxMs = Number(config.retryMaxMs) > 0 ? Number(config.retryMaxMs) : RETRY_MAX_MS;
  const recoverBaseMs = Number(config.recoverBaseMs) > 0 ? Number(config.recoverBaseMs) : RECOVER_BASE_MS;
  const recoverMaxMs = Number(config.recoverMaxMs) > 0 ? Number(config.recoverMaxMs) : RECOVER_MAX_MS;
  const autoRetry = config.autoRetry !== false;
  const gitUrlTemplate = typeof config.gitUrlTemplate === 'string' ? config.gitUrlTemplate.trim() : '';
  const onStatusChange = typeof config.onStatusChange === 'function' ? config.onStatusChange : null;
  const onExternalChange = typeof config.onExternalChange === 'function' ? config.onExternalChange : null;

  let state = { conversations: [], activeId: null };
  let serverSynced = false;
  let serverDowngraded = false;
  let syncError = false;
  let consecutiveSyncFails = 0;
  let clientIp = '';
  let pendingQueue = []; // [{ key, method, url, body, convId?, turnId? }]
  let deadQueue = [];    // [{ key, method, url, status, failedAt, convId?, turnId? }]
  let activeFlush = null;
  let activeRecover = null;
  let wakeRequested = false;
  let retryTimer = null;
  let recoverTimer = null;
  let recoverAttempts = 0;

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

  function clearRetryTimer() {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function clearRecoverTimer() {
    if (recoverTimer !== null) {
      clearTimeout(recoverTimer);
      recoverTimer = null;
    }
  }

  function scheduleRetry() {
    if (!autoRetry || !serverSynced || !pendingQueue.length || retryTimer !== null) return;
    const exp = Math.min(6, Math.max(0, consecutiveSyncFails - 1));
    const delay = Math.min(retryMaxMs, retryBaseMs * (2 ** exp));
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (serverSynced && pendingQueue.length) void flushQueue();
    }, delay);
    if (retryTimer && typeof retryTimer.unref === 'function') retryTimer.unref();
  }

  function scheduleRecoveryProbe() {
    if (!autoRetry || serverSynced || !serverDowngraded || recoverTimer !== null) return;
    const delay = Math.min(recoverMaxMs, recoverBaseMs * (2 ** Math.min(3, recoverAttempts)));
    recoverTimer = setTimeout(async () => {
      recoverTimer = null;
      recoverAttempts += 1;
      const recovered = await api.tryRecoverRemote();
      if (!recovered) scheduleRecoveryProbe();
    }, delay);
    if (recoverTimer && typeof recoverTimer.unref === 'function') recoverTimer.unref();
  }

  function saveQueue() {
    if (!primaryStore) return;
    try {
      if (pendingQueue.length) {
        pendingQueue = trimPendingQueue(pendingQueue);
        primaryStore.setItem(SYNC_QUEUE_KEY, JSON.stringify(pendingQueue));
      } else {
        primaryStore.removeItem(SYNC_QUEUE_KEY);
      }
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

  function downgradeOnMissingEndpoint() {
    clearRetryTimer();
    const changed = serverSynced || !serverDowngraded;
    serverSynced = false;
    serverDowngraded = true;
    syncError = false;
    consecutiveSyncFails = 0;
    recoverAttempts = 0;
    scheduleRecoveryProbe();
    if (changed) notifyStatus();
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

  // 探测历史接口本身是否还在：'ok' | 'missing' | 'unknown'
  async function probeHistoryEndpoint() {
    try {
      const res = await fetchWithTimeout(historyUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
      }, refreshTimeoutMs);
      if (res.ok) return 'ok';
      if (isBackendMissingStatus(res.status)) return 'missing';
      return 'unknown';
    } catch {
      return 'unknown';
    }
  }

  function flushQueue() {
    if (!serverSynced || !pendingQueue.length) return Promise.resolve(true);
    if (activeFlush) return activeFlush;
    clearRetryTimer();
    activeFlush = (async () => {
      try {
        while (pendingQueue.length > 0 && serverSynced) {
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
          if (isBackendMissingStatus(res.status)) {
            // DELETE 返回 404：对象已不存在，按幂等成功处理
            if (op.method === 'DELETE' && res.status === 404) {
              pendingQueue.splice(curIdx, 1);
              markSyncedOnSuccess(op);
              continue;
            }
            // PUT 返回 404/405（或 DELETE 返回 405）：先探测整个历史接口是否真的已下线
            const probe = await probeHistoryEndpoint();
            const idx2 = pendingQueue.indexOf(op);
            if (idx2 < 0) {
              saveQueue();
              continue;
            }
            if (probe === 'missing') {
              saveQueue();
              downgradeOnMissingEndpoint();
              return false;
            }
            if (probe === 'ok') {
              // 接口本身正常，仅当前单条请求被拒：移入死信，不阻塞后续同步
              pendingQueue.splice(idx2, 1);
              saveQueue();
              enqueueDead(op, res.status);
              continue;
            }
            // probe === 'unknown'（探测遇到临时网络抖动或 502），走下方临时失败重试逻辑
          } else if (isDeadLetterStatus(res.status)) {
            pendingQueue.splice(curIdx, 1);
            saveQueue();
            enqueueDead(op, res.status);
            continue;
          }
          if (wakeRequested && serverSynced) {
            wakeRequested = false;
            continue;
          }
          setSyncFailureState(true);
          saveQueue();
          scheduleRetry();
          return false;
        }
        saveQueue();
        clearRetryTimer();
        setSyncFailureState(false);
        return true;
      } finally {
        activeFlush = null;
      }
    })();
    return activeFlush;
  }

  const onWindowOnline = () => {
    if (serverDowngraded && !serverSynced) {
      clearRecoverTimer();
      void api.tryRecoverRemote();
      return;
    }
    if (!serverSynced || !pendingQueue.length) return;
    clearRetryTimer();
    consecutiveSyncFails = 0;
    if (activeFlush) wakeRequested = true;
    else void flushQueue();
  };
  if (typeof globalThis.window?.addEventListener === 'function') {
    globalThis.window.addEventListener('online', onWindowOnline);
  }

  // 同浏览器多标签页 localStorage 变更实时同步（零网络开销，保留当前标签页阅读位置与未提交空白会话）
  const onWindowStorage = (e) => {
    if (!localPersist || !ls || !e) return;
    if (e.key === SYNC_DEAD_KEY || e.key === null) {
      try {
        const dRaw = JSON.parse(ls.getItem(SYNC_DEAD_KEY) || '[]');
        deadQueue = Array.isArray(dRaw) ? dRaw : [];
      } catch { deadQueue = []; }
      notifyStatus();
    }
    if ((e.key === SYNC_QUEUE_KEY || e.key === null) && !activeFlush) {
      try {
        const qRaw = JSON.parse(ls.getItem(SYNC_QUEUE_KEY) || '[]');
        pendingQueue = Array.isArray(qRaw) ? qRaw : [];
      } catch { pendingQueue = []; }
    }
    if (e.key !== LS_KEY && e.key !== null) return;
    try {
      const raw = JSON.parse((e.key === LS_KEY ? e.newValue : ls.getItem(LS_KEY)) || 'null');
      if (!raw || !Array.isArray(raw.conversations) || raw.conversations.length === 0) {
        state = { conversations: [], activeId: null };
      } else {
        const nextConvs = sanitizeLoadedConversations(raw.conversations, { allowPending: true, gitUrlTemplate });
        const curEmptyDraft = state.conversations.find((c) => c.id === state.activeId && c.turns.length === 0);
        if (curEmptyDraft && !nextConvs.some((c) => c.id === curEmptyDraft.id)) {
          nextConvs.unshift(curEmptyDraft);
        }
        const keepCur = state.activeId && nextConvs.some((c) => c.id === state.activeId);
        state = {
          conversations: nextConvs.slice(0, MAX_CONVERSATIONS),
          activeId: keepCur
            ? state.activeId
            : (raw.activeId && nextConvs.some((c) => c.id === raw.activeId) ? raw.activeId : (nextConvs[0]?.id || null)),
        };
      }
      if (onExternalChange) onExternalChange();
      else notifyStatus();
    } catch { /* 忽略损坏数据 */ }
  };
  if (localPersist && typeof globalThis.window?.addEventListener === 'function') {
    globalThis.window.addEventListener('storage', onWindowStorage);
  }

  // 已同步时全部入队；降级期间仍持久化删除类操作，待恢复后先清理再同步
  function shouldPersistOp(op) {
    return serverSynced || (serverDowngraded && isDeleteOp(op));
  }

  function syncOp(op) {
    if (!shouldPersistOp(op)) return Promise.resolve(false);
    enqueueOp(op);
    return serverSynced ? flushQueue() : Promise.resolve(false);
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

  function isTurnTombstoned(convId, turnId) {
    for (const op of pendingQueue) {
      if (op.key === 'clear_all') return true;
      if (op.key.startsWith('del_conv:') && (op.convId || op.key.slice(9)) === convId) return true;
      if (op.key.startsWith('del_turn:')) {
        const pair = (op.convId && op.turnId) ? `${op.convId}:${op.turnId}` : op.key.slice(9);
        if (pair === `${convId}:${turnId}`) return true;
      }
    }
    return false;
  }

  function filterRemoteByPendingTombstones(remoteConvs) {
    if (pendingQueue.some((op) => op.key === 'clear_all')) return [];
    const convTombs = new Set();
    const turnTombs = new Set();
    for (const op of pendingQueue) {
      if (op.key.startsWith('del_conv:')) {
        convTombs.add(op.convId || op.key.slice(9));
      } else if (op.key.startsWith('del_turn:')) {
        turnTombs.add((op.convId && op.turnId) ? `${op.convId}:${op.turnId}` : op.key.slice(9));
      }
    }
    if (!convTombs.size && !turnTombs.size) return remoteConvs;
    return remoteConvs
      .filter((c) => !convTombs.has(c.id))
      .map((c) => (turnTombs.size
        ? { ...c, turns: c.turns.filter((t) => !turnTombs.has(`${c.id}:${t.id}`)) }
        : c));
  }

  function mergeRemoteAndLocal(rawRemoteConvs, remoteActiveId) {
    const remoteConvs = filterRemoteByPendingTombstones(rawRemoteConvs);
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

  function applyRemoteSnapshot(data, { keepActive = false } = {}) {
    if (data.ip) clientIp = String(data.ip);
    const remoteConvs = sanitizeLoadedConversations(data.conversations, { allowPending: true, gitUrlTemplate, synced: true });
    const targetActive = keepActive ? (state.activeId || data.active_id) : data.active_id;
    const toUpload = mergeRemoteAndLocal(remoteConvs, targetActive);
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
    if (toUpload.length || pendingQueue.length) void flushQueue();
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
    get serverDowngraded() { return serverDowngraded; },
    get syncError() { return syncError; },
    get syncDeadCount() { return deadQueue.length; },
    get deadLetterReason() {
      if (!deadQueue.length) return '';
      return deadQueue.some((d) => d.status === 413) ? 'too_large' : 'bad_format';
    },
    get lastDeadStatus() { return deadQueue.length ? (deadQueue[deadQueue.length - 1].status || 400) : 0; },
    get pendingSyncCount() { return pendingQueue.length; },
    get clientIp() { return clientIp; },
    get conversations() { return state.conversations; },
    get active() { return state.conversations.find((c) => c.id === state.activeId) || state.conversations[0] || null; },
    get(id) { return state.conversations.find((c) => c.id === id) || null; },
    flushSyncQueue: flushQueue,

    dispose() {
      clearRetryTimer();
      clearRecoverTimer();
      if (typeof globalThis.window?.removeEventListener === 'function') {
        globalThis.window.removeEventListener('online', onWindowOnline);
        globalThis.window.removeEventListener('storage', onWindowStorage);
      }
    },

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
        serverDowngraded = false;
        recoverAttempts = 0;
        clearRecoverTimer();
        applyRemoteSnapshot(data, { keepActive: false });
        if (!api.active) api.newConversation();
        return true;
      } catch {
        return false;
      }
    },

    tryRecoverRemote() {
      if (serverSynced || !serverHistoryAllowed) return Promise.resolve(serverSynced);
      if (activeRecover) return activeRecover;
      activeRecover = (async () => {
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
          serverSynced = true;
          serverDowngraded = false;
          recoverAttempts = 0;
          clearRecoverTimer();
          applyRemoteSnapshot(data, { keepActive: true });
          notifyStatus();
          return true;
        } catch {
          return false;
        } finally {
          activeRecover = null;
        }
      })();
      return activeRecover;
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
        if (isBackendMissingStatus(res.status)) {
          downgradeOnMissingEndpoint();
          return false;
        }
        if (!res.ok) return false;
        const data = await res.json();
        if (!data || !Array.isArray(data.conversations)) return false;
        applyRemoteSnapshot(data, { keepActive: true });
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
        if (isBackendMissingStatus(res.status)) {
          downgradeOnMissingEndpoint();
          return false;
        }
        if (!res.ok) return false;
        const data = await res.json();
        if (!data || typeof data !== 'object') return false;
        if (data.ip) clientIp = String(data.ip);
        if (data.turn && typeof data.turn === 'object') {
          const targetConvId = String(data.conversation_id || convId || '');
          if (isTurnTombstoned(targetConvId, String(data.turn.id || turnId))) return true;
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
          applyRemoteSnapshot(data, { keepActive: true });
          return true;
        }
        if (data.turn === null) {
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
      pendingQueue = pendingQueue.filter((op) => !op.key.startsWith(`turn:${id}:`) && !op.key.startsWith(`del_turn:${id}:`));
      const hadDead = deadQueue.length;
      deadQueue = deadQueue.filter((op) => !op.key.startsWith(`turn:${id}:`));
      saveQueue();
      if (deadQueue.length !== hadDead) { saveDeadQueue(); notifyStatus(); }
      saveLocal();
      if (serverSynced || serverDowngraded) {
        syncOp({ key: `del_conv:${id}`, convId: id, method: 'DELETE', url: `${historyUrl}?id=${encodeURIComponent(id)}` });
      }
    },

    clearAll() {
      state = { conversations: [], activeId: null };
      clearRetryTimer();
      pendingQueue = [];
      const hadDead = deadQueue.length > 0;
      deadQueue = [];
      saveQueue();
      saveDeadQueue();
      saveLocal();
      if (ls) { try { ls.removeItem(LS_KEY); ls.removeItem(SYNC_QUEUE_KEY); ls.removeItem(SYNC_DEAD_KEY); } catch { /* 忽略 */ } }
      if (ss) { try { ss.removeItem(LEGACY_SS_KEY); ss.removeItem(SYNC_QUEUE_KEY); ss.removeItem(SYNC_DEAD_KEY); } catch { /* 忽略 */ } }
      if (hadDead) notifyStatus();
      if (serverSynced || serverDowngraded) {
        return syncOp({ key: 'clear_all', method: 'DELETE', url: historyUrl });
      }
      return Promise.resolve(true);
    },

    addTurn(convId, question, context, scope = null) {
      const c = api.get(convId);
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
      pendingQueue = pendingQueue.filter((op) => op.key !== `turn:${convId}:${turnId}`);
      const hadDead = deadQueue.length;
      deadQueue = deadQueue.filter((op) => op.key !== `turn:${convId}:${turnId}`);
      saveQueue();
      if (deadQueue.length !== hadDead) { saveDeadQueue(); notifyStatus(); }
      saveLocal();
      if (serverSynced || serverDowngraded) {
        syncOp({
          key: `del_turn:${convId}:${turnId}`,
          convId,
          turnId,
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
