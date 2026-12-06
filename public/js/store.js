// 对话历史：只存 sessionStorage（随标签页关闭清除），避免在共享电脑上持久保存内网问答。

const KEY = 'neteco-qa:session:v1';
const MAX_CONVERSATIONS = 30;

const uid = (p) => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

function storage() {
  try { const s = window.sessionStorage; s.setItem('__t', '1'); s.removeItem('__t'); return s; } catch { return null; }
}

export function createStore() {
  const ss = storage();
  let state = { conversations: [], activeId: null };
  if (ss) {
    try {
      const raw = JSON.parse(ss.getItem(KEY) || 'null');
      if (raw && Array.isArray(raw.conversations)) state = raw;
    } catch { /* 忽略损坏数据 */ }
  }
  // 刷新页面时仍在等待的请求已经丢失，标记为可重试的失败
  for (const c of state.conversations) {
    for (const t of c.turns) {
      if (t.status === 'pending') {
        t.status = 'error';
        t.error = { kind: 'aborted', message: '页面已刷新，等待中的请求被中断。', requestId: '', clientRequestId: t.clientRequestId || '' };
      }
    }
  }

  const save = () => { if (ss) { try { ss.setItem(KEY, JSON.stringify(state)); } catch { /* 超出配额时仅保留内存 */ } } };

  const api = {
    persistent: !!ss,
    get conversations() { return state.conversations; },
    get active() { return state.conversations.find((c) => c.id === state.activeId) || null; },
    get(id) { return state.conversations.find((c) => c.id === id) || null; },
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
    setActive(id) { if (api.get(id)) { state.activeId = id; save(); } },
    remove(id) {
      state.conversations = state.conversations.filter((c) => c.id !== id);
      if (state.activeId === id) state.activeId = state.conversations[0]?.id || null;
      save();
    },
    clearAll() { state = { conversations: [], activeId: null }; save(); },
    addTurn(convId, question, context, scope = null) {
      const c = api.get(convId);
      const t = { id: uid('t'), question, context, scope: scope || null, status: 'pending', startedAt: Date.now() };
      c.turns.push(t);
      if (c.turns.length === 1) c.title = question.split('\n')[0].slice(0, 40);
      c.updatedAt = Date.now();
      // 有新提问的对话移到列表顶部
      state.conversations = [c, ...state.conversations.filter((x) => x !== c)];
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
