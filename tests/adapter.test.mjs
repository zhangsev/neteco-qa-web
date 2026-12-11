import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeSource,
  normalizeSources,
  parseAskResponse,
  isSafeUrl,
  isCodeSource,
  composeQuestion,
  buildCarryContext,
  createAskClient,
  formatLocation,
  AskError,
} from '../public/js/api.js';
import {
  createStore,
  createRemotePoller,
  canAcceptTurnUpdate,
  isServerHistoryEnabled,
  LS_KEY,
  LEGACY_SS_KEY,
  SYNC_QUEUE_KEY,
  SYNC_DEAD_KEY,
} from '../public/js/store.js';
import { resolveClientIp, canTransitionTurn, createMockHistoryEngine } from '../server.mjs';

const hdr = (o = {}) => ({ get: (k) => o[k] ?? null });

test('isSafeUrl 只放行 http/https/mailto/站内相对地址', () => {
  for (const u of ['https://a.b/c', 'http://192.0.2.10/x', 'mailto:a@b.c', '/docs/x', '#sec']) assert.ok(isSafeUrl(u), u);
  for (const u of ['javascript:alert(1)', ' JaVaScRiPt:alert(1)', 'java\tscript:alert(1)', 'data:text/html,x', 'vbscript:x', '//evil.com/x', 'file:///etc/passwd', '']) assert.ok(!isSafeUrl(u), u);
});

test('建议格式的来源完整保留', () => {
  const s = normalizeSource({ title: 'A', type: 'code', repo: 'neteco-core', branch: 'master', path: 'a/B.java', line_start: 10, line_end: 20, url: 'https://git/x', snippet: 'x' }, 2);
  assert.equal(s.index, 3);
  assert.equal(s.title, 'A'); assert.equal(s.repo, 'neteco-core'); assert.equal(s.lineStart, 10); assert.equal(s.lineEnd, 20);
  assert.equal(s.url, 'https://git/x'); assert.equal(s.incomplete, false);
  assert.equal(formatLocation(s), 'a/B.java:10-20');
  assert.equal(isCodeSource(s), true);
});

test('gitUrlTemplate 在后端未给 url 时自动拼接安全跳转地址', () => {
  const tpl = 'http://git.example.internal/{repo}/-/blob/{branch}/{path}#L{start}-L{end}';
  const s = normalizeSource({ type: 'code', repo: 'neteco-modeling', path: 'src/VirtualPointService.java', line_start: 12, line_end: 36 }, 0, { gitUrlTemplate: tpl });
  assert.equal(s.url, 'http://git.example.internal/neteco-modeling/-/blob/master/src/VirtualPointService.java#L12-L36');
  // 不安全协议模板应被拦截
  const bad = normalizeSource({ type: 'code', repo: 'r', path: 'a.java' }, 0, { gitUrlTemplate: 'javascript:{repo}/{path}' });
  assert.equal(bad.url, '');
});

test('兼容别名字段与 lines 字符串', () => {
  const s = normalizeSource({ name: 'N', repository: 'r', file_path: 'p.py', lines: 'L5-L9', link: 'https://k' });
  assert.deepEqual([s.title, s.repo, s.path, s.lineStart, s.lineEnd, s.url], ['N', 'r', 'p.py', 5, 9, 'https://k']);
});

test('字符串形式来源与源码/知识库类型识别', () => {
  const codeSrc = normalizeSource('neteco-deploy:conf/a.yaml:12-30');
  assert.deepEqual((({ repo, path, lineStart, lineEnd }) => ({ repo, path, lineStart, lineEnd }))(codeSrc),
    { repo: 'neteco-deploy', path: 'conf/a.yaml', lineStart: 12, lineEnd: 30 });
  assert.equal(isCodeSource(codeSrc), true);
  const kbSrc = normalizeSource({ title: '设计文档', type: 'kb', page: 'concepts/modeling.md' });
  assert.equal(kbSrc.path, 'concepts/modeling.md');
  assert.equal(isCodeSource(kbSrc), false);
  const h = normalizeSource('src/x.py#L3-L4');
  assert.equal(h.path, 'src/x.py'); assert.equal(h.lineStart, 3); assert.equal(h.lineEnd, 4);
  assert.equal(normalizeSource('https://wiki/x').url, 'https://wiki/x');
});

test('不安全链接被移除并标记；缺少出处标记 incomplete', () => {
  const s = normalizeSource({ title: 'x', url: 'javascript:alert(1)' });
  assert.equal(s.url, ''); assert.equal(s.urlRejected, true);
  const t = normalizeSource({ title: '只有标题' });
  assert.equal(t.incomplete, true);
});

test('sources 缺失返回 null，空数组返回 []', () => {
  assert.equal(normalizeSources(undefined), null);
  assert.deepEqual(normalizeSources([]), []);
});

test('成功响应解析：保留 session_id 与 duration_ms', () => {
  const r = parseAskResponse({
    status: 200,
    headers: hdr(),
    text: JSON.stringify({ request_id: 'r1', session_id: 'sess-007', duration_ms: 42310, is_error: false, answer: '# hi', sources: [] }),
  }, 'c1');
  assert.equal(r.requestId, 'r1');
  assert.equal(r.sessionId, 'sess-007');
  assert.equal(r.durationMs, 42310);
  assert.equal(r.answer, '# hi');
  assert.deepEqual(r.sources, []);
});

test('is_error=true（HTTP 200）按业务失败拦截并保留 request_id / session_id', () => {
  assert.throws(
    () => parseAskResponse({
      status: 200,
      headers: hdr(),
      text: JSON.stringify({ request_id: 'r-err', session_id: 'sess-err', is_error: true, answer: 'CLI 子进程执行异常' }),
    }, 'c-err'),
    (e) => e instanceof AskError && e.kind === 'http' && e.requestId === 'r-err' && e.sessionId === 'sess-err' && /CLI 子进程执行异常/.test(e.message),
  );
});

test('F3：composeQuestion 将模块范围放入补充信息段而不污染首行问题，buildCarryContext 携带源码路径', () => {
  assert.equal(composeQuestion('虚拟测点怎么加'), '虚拟测点怎么加');
  assert.equal(composeQuestion('虚拟测点怎么加', '', '动态建模'), '虚拟测点怎么加\n\n---\n补充信息：\n模块：动态建模');
  assert.equal(composeQuestion('虚拟测点怎么加', '关联表 t_mdl', '动态建模'), '虚拟测点怎么加\n\n---\n补充信息：\n模块：动态建模\n关联表 t_mdl');
  assert.ok(!composeQuestion('虚拟测点怎么加', '', '动态建模').startsWith('[检索范围提示'));
  const carry = buildCarryContext({
    question: '虚拟测点涉及哪些表？',
    answer: '主要涉及 `t_mdl_virtual_point` 表。\n```sql\nSELECT * FROM t_mdl_virtual_point;\n```',
    sources: normalizeSources([
      { type: 'code', repo: 'neteco-modeling-service', path: 'src/VirtualPointService.java', line_start: 10, line_end: 35 },
      { type: 'kb', path: 'concepts/virtual-point.md' },
    ]),
  });
  assert.match(carry, /neteco-modeling-service:src\/VirtualPointService\.java:10-35/);
  assert.match(carry, /concepts\/virtual-point\.md/);
  assert.match(carry, /上一轮回答要点/);
});

test('错误响应：读取 error.message / request_id / X-Request-ID', () => {
  assert.throws(() => parseAskResponse({ status: 500, headers: hdr(), text: JSON.stringify({ request_id: 'r2', error: { code: 'AGENT_FAILED', message: '失败了' } }) }, 'c'),
    (e) => e instanceof AskError && e.status === 500 && e.requestId === 'r2' && e.code === 'AGENT_FAILED' && e.message === '失败了');
  assert.throws(() => parseAskResponse({ status: 502, headers: hdr({ 'X-Request-ID': 'h1' }), text: '<html>502</html>' }, 'c'),
    (e) => e.requestId === 'h1' && /暂不可用/.test(e.message));
  assert.throws(() => parseAskResponse({ status: 200, headers: hdr(), text: '{"x":1}' }, 'c'), (e) => e.kind === 'bad_response');
});

test('mock 客户端：成功、失败、is_error、停止', async () => {
  const c = createAskClient({ mode: 'mock' });
  const ok = await c.ask('告警怎么排查');
  assert.match(ok.requestId, /^mock-/);
  assert.match(ok.sessionId, /^sess-/);
  assert.ok(ok.durationMs > 0);
  assert.ok(ok.sources.length >= 3);
  await assert.rejects(c.ask('x #500'), (e) => e.status === 500 && e.requestId.startsWith('mock-'));
  await assert.rejects(c.ask('x #iserror'), (e) => e.code === 'AGENT_ERROR' && e.sessionId.startsWith('sess-'));
  const ctrl = new AbortController();
  const p = c.ask('x #slow', { signal: ctrl.signal });
  setTimeout(() => ctrl.abort(), 50);
  await assert.rejects(p, (e) => e.kind === 'aborted');
  await assert.rejects(c.ask('   '), (e) => e.kind === 'invalid_input');
});

test('超时', async () => {
  const c = createAskClient({ mode: 'mock', timeoutMs: 100 });
  await assert.rejects(c.ask('x #slow'), (e) => e.kind === 'timeout');
});

function memStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  };
}

test('S1：resolveClientIp 仅在 trustProxy 且对端为回环地址时信任 X-Real-IP，永不读取 X-Forwarded-For', () => {
  // 默认不信任任何代理头，防止直连伪造
  assert.equal(resolveClientIp({ headers: { 'x-real-ip': '10.24.8.15', 'x-forwarded-for': '1.1.1.1' }, socket: { remoteAddress: '127.0.0.1' } }), '127.0.0.1');
  // 开启 trustProxy 且来自本机回环时，读取 X-Real-IP
  assert.equal(resolveClientIp({ headers: { 'x-real-ip': '::ffff:10.24.8.15' }, socket: { remoteAddress: '127.0.0.1' } }, { trustProxy: true }), '10.24.8.15');
  assert.equal(resolveClientIp({ headers: { 'x-real-ip': '10.24.8.16' }, socket: { remoteAddress: '::1' } }, { trustProxy: true }), '10.24.8.16');
  // 即使开启 trustProxy，也绝不信任 X-Forwarded-For
  assert.equal(resolveClientIp({ headers: { 'x-forwarded-for': '10.24.8.16, 10.0.0.1' }, socket: { remoteAddress: '127.0.0.1' } }, { trustProxy: true }), '127.0.0.1');
  // 即使开启 trustProxy，若对端非本机回环（外部直连绕过反代），忽略伪造的 X-Real-IP
  assert.equal(resolveClientIp({ headers: { 'x-real-ip': '10.0.0.1' }, socket: { remoteAddress: '::ffff:10.24.8.99' } }, { trustProxy: true }), '10.24.8.99');
});

test('S2 & S3 & B2：增量历史引擎多标签页隔离、拒绝客户端写 pending、done 状态单调不可逆与每 IP 运行互斥', () => {
  assert.equal(canTransitionTurn({ status: 'done' }, { status: 'pending' }), false);
  assert.equal(canTransitionTurn({ status: 'done' }, { status: 'error' }), false);
  assert.equal(canTransitionTurn({ status: 'error' }, { status: 'pending' }, { retry: false }), false);
  assert.equal(canTransitionTurn({ status: 'error' }, { status: 'pending' }, { retry: true }), true);
  assert.equal(canAcceptTurnUpdate({ status: 'done' }, { status: 'error' }), false);

  const eng = createMockHistoryEngine();
  // B2：客户端未带 allowPendingWrite 时严禁写入 pending 轮次
  const rClientPending = eng.upsertTurn('10.0.0.8', { id: 'c-fake', title: '假挂起' }, { id: 't-fake', question: 'qf', status: 'pending' });
  assert.equal(rClientPending.applied, false);
  assert.equal(rClientPending.ignored_pending, true);
  assert.equal(eng.getRecord('10.0.0.8').conversations.length, 0);

  // 标签页 A 同步终态 + /api/ask 内部写入标签页 B 的 pending 轮次，互不覆盖
  eng.upsertTurn('10.0.0.8', { id: 'c-tab-a', title: '会话A', updatedAt: 100 }, { id: 't-a1', question: 'qa', status: 'done', answer: 'ok-a' });
  eng.upsertTurn('10.0.0.8', { id: 'c-tab-b', title: '会话B', updatedAt: 200 }, { id: 't-b1', question: 'qb', status: 'pending' }, { allowPendingWrite: true });
  assert.equal(eng.getRecord('10.0.0.8').conversations.length, 2);
  assert.equal(eng.getTurn('10.0.0.8', 't-b1')?.conversation_id, 'c-tab-b');

  // 已完成的轮次绝不被迟到的 pending 或 error 覆盖
  const rBlocked = eng.upsertTurn('10.0.0.8', { id: 'c-tab-a' }, { id: 't-a1', status: 'error', error: { message: 'late err' } });
  assert.equal(rBlocked.applied, false);
  assert.equal(eng.getRecord('10.0.0.8').conversations.find((c) => c.id === 'c-tab-a').turns[0].status, 'done');

  // 每 IP 运行槽位隔离、在途元数据查询与取消回调闭合
  let cancelHookCalled = false;
  const dummyTimer = setTimeout(() => {}, 60000);
  eng.registerRunning('10.0.0.8', 'c-tab-b', 't-b1', dummyTimer, () => { cancelHookCalled = true; });
  assert.equal(eng.hasRunning('10.0.0.8'), true);
  assert.deepEqual({ c: eng.getRunning('10.0.0.8').convId, t: eng.getRunning('10.0.0.8').turnId }, { c: 'c-tab-b', t: 't-b1' });
  assert.equal(eng.hasRunning('10.0.0.9'), false);
  assert.equal(eng.cancelRunning('10.0.0.8', 't-b1'), true);
  assert.equal(cancelHookCalled, true);
  assert.equal(eng.hasRunning('10.0.0.8'), false);
  assert.equal(eng.getRecord('10.0.0.8').conversations.find((c) => c.id === 'c-tab-b').turns[0].status, 'error');
});

test('store：本地 localStorage 持久化、旧版 sessionStorage 迁移与按 IP 服务端历史同步/恢复', async () => {
  const ls = memStorage();
  const ss = memStorage();
  ss.setItem('neteco-qa:session:v1', JSON.stringify({
    activeId: 'c1',
    conversations: [{ id: 'c1', title: '旧会话', createdAt: 1, updatedAt: 2, turns: [{ id: 't1', question: 'q1', status: 'done', answer: 'a1', sources: [] }] }],
  }));
  globalThis.window = { localStorage: ls, sessionStorage: ss };

  // 1) 自动从旧版 sessionStorage 迁移到 localStorage
  const sLocal = createStore({ mode: 'mock' });
  assert.equal(sLocal.conversations.length, 1);
  assert.equal(sLocal.conversations[0].title, '旧会话');
  assert.ok(ls.getItem('neteco-qa:history:v2'));

  // 2) 服务端未部署 /api/history (404) 时平滑回退到 localStorage
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ ok: false, status: 404 });
    const sFallback = createStore({ mode: 'real' });
    const ok404 = await sFallback.initRemote();
    assert.equal(ok404, false);
    assert.equal(sFallback.serverSynced, false);
    assert.equal(sFallback.conversations.length, 1);

    // 3) 服务端开启 /api/history：返回固定 IP 及后台运行中的 pending 轮次（模拟按 F5 刷新后恢复）
    let cancelledTurn = '';
    let serverTurns = [
      { id: 't-run', question: '动态建模涉及哪些表', status: 'pending', startedAt: Date.now() - 12000 },
    ];
    globalThis.fetch = async (url, init = {}) => {
      if (String(url).endsWith('/cancel')) {
        cancelledTurn = JSON.parse(init.body).turn_id;
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      if (!init.method || init.method === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ip: '10.24.8.101',
            active_id: 'c-ip',
            conversations: [{ id: 'c-ip', title: '动态建模涉及哪些表', createdAt: 10, updatedAt: 20, turns: serverTurns }],
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };

    const sRemote = createStore({ mode: 'real', localStorage: memStorage() });
    const ok200 = await sRemote.initRemote();
    assert.equal(ok200, true);
    assert.equal(sRemote.serverSynced, true);
    assert.equal(sRemote.clientIp, '10.24.8.101');
    // 刷新后 pending 不会被误判为中断，可继续轮询拿到最终结果
    assert.equal(sRemote.findPendingTurn()?.turn.id, 't-run');

    serverTurns = [
      { id: 't-run', question: '动态建模涉及哪些表', status: 'done', answer: '涉及 `t_mdl_virtual_point`', sources: ['neteco-modeling:src/A.java:10-20'] },
    ];
    await sRemote.refreshFromServer();
    assert.equal(sRemote.findPendingTurn(), null);
    assert.equal(sRemote.conversations[0].turns[0].status, 'done');
    assert.equal(sRemote.conversations[0].turns[0].sources[0].repo, 'neteco-modeling');

    await sRemote.cancelRemoteTurn('t-999');
    assert.equal(cancelledTurn, 't-999');
  } finally {
    globalThis.fetch = origFetch;
    delete globalThis.window;
  }
});

test('F2 & F4 & F5：initRemote 超时保护、本地未同步会话增量合并、失败重试队列及公用电脑隐私模式', async () => {
  const origFetch = globalThis.fetch;
  try {
    // 1) initRemote 超过 initTimeoutMs 时主动中止并回退本地模式
    const ls1 = memStorage();
    globalThis.window = { localStorage: ls1, sessionStorage: memStorage() };
    globalThis.fetch = (_url, init = {}) => new Promise((_, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    });
    const sTimeout = createStore({ mode: 'real', initTimeoutMs: 40 });
    const t0 = Date.now();
    const okTimeout = await sTimeout.initRemote();
    assert.equal(okTimeout, false);
    assert.equal(sTimeout.serverSynced, false);
    assert.ok(Date.now() - t0 < 1000);

    // 2) 本地已有离线会话时，initRemote 合并远端会话并通过 PUT /api/history/turn 增量补传，且网络故障时进重试队列并置 syncError
    const ls2 = memStorage();
    const ss2 = memStorage();
    globalThis.window = { localStorage: ls2, sessionStorage: ss2 };
    const sPre = createStore({ mode: 'mock' });
    const cLocal = sPre.newConversation();
    const tLocal = sPre.addTurn(cLocal.id, '离线问题', '');
    sPre.updateTurn(cLocal.id, tLocal.id, { status: 'done', answer: '离线回答', sources: [] });

    const putCalls = [];
    let failWrites = true;
    let statusChanges = 0;
    globalThis.fetch = async (url, init = {}) => {
      const method = init.method || 'GET';
      if (method === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ip: '10.24.8.55',
            active_id: 'c-remote',
            conversations: [{ id: 'c-remote', title: '远端已有会话', createdAt: 5, updatedAt: 10, turns: [{ id: 't-rem', question: 'qr', status: 'done', answer: 'ar', sources: [] }] }],
          }),
        };
      }
      putCalls.push({ method, url: String(url), body: init.body ? JSON.parse(init.body) : null });
      if (failWrites) return { ok: false, status: 502 };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };

    const sMerge = createStore({ mode: 'real', onStatusChange: () => { statusChanges += 1; } });
    // Should-fix #1：即使后台 PUT 很慢，initRemote 也不阻塞等待 flushQueue 完成
    const okMerge = await sMerge.initRemote();
    assert.equal(okMerge, true);
    await new Promise((r) => setTimeout(r, 20));
    // 远端与本地离线会话均完整保留
    assert.equal(sMerge.conversations.length, 2);
    // 首次补传因 502 失败：syncError 为 true，且重试队列已落盘
    assert.equal(sMerge.syncError, true);
    assert.ok(statusChanges >= 1);
    assert.ok(sMerge.pendingSyncCount >= 1);
    assert.ok(ls2.getItem(SYNC_QUEUE_KEY));
    assert.ok(putCalls.every((c) => c.url.endsWith('/api/history/turn')));

    // 网络恢复后 flushSyncQueue 自动重传成功并清除告警状态
    failWrites = false;
    const flushed = await sMerge.flushSyncQueue();
    assert.equal(flushed, true);
    assert.equal(sMerge.syncError, false);
    assert.equal(sMerge.pendingSyncCount, 0);
    assert.equal(ls2.getItem(SYNC_QUEUE_KEY), null);

    // 3) F5 & Should-fix #5：localPersist=false 公用电脑模式只写 sessionStorage、清理遗留 localStorage，且默认关闭服务端按 IP 同步
    assert.equal(isServerHistoryEnabled({ mode: 'real', localPersist: false }), false);
    assert.equal(isServerHistoryEnabled({ mode: 'real', localPersist: true }), true);
    let sharedFetched = false;
    globalThis.fetch = async () => { sharedFetched = true; return { ok: true, status: 200, json: async () => ({ conversations: [] }) }; };
    const sShared = createStore({ mode: 'real', localPersist: false });
    assert.equal(await sShared.initRemote(), false);
    assert.equal(sharedFetched, false);
    assert.equal(ls2.getItem(LS_KEY), null);
    const cShared = sShared.newConversation();
    sShared.addTurn(cShared.id, '公用机临时提问', '');
    assert.equal(ls2.getItem(LS_KEY), null);
    assert.ok(ss2.getItem(LEGACY_SS_KEY));

    const deleteCalls = [];
    globalThis.fetch = async (url, init = {}) => {
      if (init.method === 'DELETE') deleteCalls.push(String(url));
      return { ok: true, status: 200, json: async () => ({ ip: '10.24.8.55', active_id: null, conversations: [] }) };
    };
    await sMerge.clearAll();
    assert.equal(sMerge.conversations.length, 0);
    assert.ok(deleteCalls.includes('/api/history'));
  } finally {
    globalThis.fetch = origFetch;
    delete globalThis.window;
  }
});

test('B1 & B2 & B3：异步发送期间改队列不丢操作、前端不写 pending 与 429 轮次解析、413 死信隔离保数据', async () => {
  const origFetch = globalThis.fetch;
  try {
    // --- B1：PUT 在途等待期间执行 clearAll()，前序 PUT 返回后绝不能把 clear_all 误 shift 掉 ---
    const ls = memStorage();
    globalThis.window = { localStorage: ls, sessionStorage: memStorage() };
    let resolveInflightPut = null;
    const sentOps = [];
    globalThis.fetch = (url, init = {}) => {
      const method = init.method || 'GET';
      if (method === 'GET') {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ ip: '10.0.0.5', active_id: null, conversations: [] }) });
      }
      sentOps.push({ method, url: String(url) });
      if (method === 'PUT' && !resolveInflightPut) {
        return new Promise((resolve) => { resolveInflightPut = () => resolve({ ok: true, status: 200 }); });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) });
    };

    const sB1 = createStore({ mode: 'real' });
    await sB1.initRemote();
    const conv1 = sB1.newConversation();
    // B2：addTurn 和 updateTurn(pending) 不得发送任何 PUT /api/history/turn
    const turn1 = sB1.addTurn(conv1.id, '测试 B1', '');
    sB1.updateTurn(conv1.id, turn1.id, { status: 'pending' }, { retry: true });
    assert.equal(sentOps.length, 0);

    // 变为 done 时触发异步 PUT（挂起在 resolveInflightPut）
    sB1.updateTurn(conv1.id, turn1.id, { status: 'done', answer: 'a1', sources: [] });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(sentOps.length, 1);
    assert.equal(sentOps[0].method, 'PUT');

    // 在 PUT 尚未返回时用户点击「清空全部」
    const clearPromise = sB1.clearAll();
    // 放行在途 PUT，队列应继续把 clear_all (DELETE /api/history) 发出，绝不可将其误删
    resolveInflightPut();
    await clearPromise;
    await sB1.flushSyncQueue();
    assert.ok(sentOps.some((op) => op.method === 'DELETE' && op.url === '/api/history'), 'clear_all DELETE must be sent');

    // --- B2：429 BUSY_SAME_IP 解析 activeConversationId / activeTurnId 且 findPendingTurn 精确匹配 ---
    assert.throws(
      () => parseAskResponse({
        status: 429,
        headers: hdr(),
        text: JSON.stringify({
          error: { code: 'BUSY_SAME_IP', message: '仍在处理中', conversation_id: 'c-real', turn_id: 't-real' },
        }),
      }, 'c-req'),
      (e) => e instanceof AskError && e.code === 'BUSY_SAME_IP' && e.activeConversationId === 'c-real' && e.activeTurnId === 't-real',
    );

    // --- B3：413 永久拒绝转入死信队列，不阻塞后续正常轮次同步，且 refreshFromServer 合并时不丢本地记录 ---
    const lsB3 = memStorage();
    globalThis.window = { localStorage: lsB3, sessionStorage: memStorage() };
    const serverConvs = [];
    globalThis.fetch = async (url, init = {}) => {
      const method = init.method || 'GET';
      if (method === 'GET') {
        return { ok: true, status: 200, json: async () => ({ ip: '10.0.0.6', active_id: null, conversations: serverConvs }) };
      }
      if (method === 'PUT' && String(url).endsWith('/turn')) {
        const body = JSON.parse(init.body);
        if (body.turn.question === '超大轮次') return { ok: false, status: 413 };
        serverConvs.push({ ...body.conversation, turns: [body.turn] });
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };

    const sB3 = createStore({ mode: 'real' });
    await sB3.initRemote();
    const cBig = sB3.newConversation();
    const tBig = sB3.addTurn(cBig.id, '超大轮次', '');
    sB3.updateTurn(cBig.id, tBig.id, { status: 'done', answer: 'x'.repeat(100), sources: [] });

    const cSmall = sB3.newConversation();
    const tSmall = sB3.addTurn(cSmall.id, '正常轮次', '');
    sB3.updateTurn(cSmall.id, tSmall.id, { status: 'done', answer: 'ok', sources: [] });

    await sB3.flushSyncQueue();
    // 413 已转入死信队列，不阻塞后续 cSmall 同步成功
    assert.equal(sB3.syncDeadCount, 1);
    assert.ok(lsB3.getItem(SYNC_DEAD_KEY));
    assert.equal(sB3.pendingSyncCount, 0);
    assert.equal(serverConvs.length, 1);
    assert.equal(serverConvs[0].id, cSmall.id);

    // 关键验证：refreshFromServer 拉回远端（只有 cSmall）时，本地未上云的 cBig 必须完整保留，绝不丢失！
    await sB3.refreshFromServer();
    assert.ok(sB3.get(cBig.id), '413 dead-lettered local conversation must be preserved across refreshFromServer');
    assert.equal(sB3.get(cBig.id).turns[0].answer.length, 100);
  } finally {
    globalThis.fetch = origFetch;
    delete globalThis.window;
  }
});

test('F1 & Should-fix #2/#3：createRemotePoller 免疫服务端时钟偏差、防重入并发与连续 5 次网络熔断', async () => {
  const origFetch = globalThis.fetch;
  try {
    globalThis.window = { localStorage: memStorage(), sessionStorage: memStorage() };
    let netOk = true;
    let getCount = 0;
    let slowRefreshResolve = null;
    globalThis.fetch = (_url, init = {}) => {
      const method = init.method || 'GET';
      if (method === 'GET') {
        getCount += 1;
        if (!netOk) return Promise.reject(new Error('ECONNREFUSED'));
        if (slowRefreshResolve) {
          return new Promise((resolve) => {
            slowRefreshResolve = () => resolve({
              ok: true,
              status: 200,
              json: async () => ({ ip: '10.24.8.77', conversation_id: 'c1', turn: { id: 't1', question: 'q', status: 'pending', startedAt: 1000 } }),
            });
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            ip: '10.24.8.77',
            active_id: 'c1',
            // 故意让服务端 startedAt 比客户端早 1 小时，验证不会因时钟偏差立即误判超时
            conversations: [{ id: 'c1', title: 't', createdAt: 1, updatedAt: 2, turns: [{ id: 't1', question: 'q', status: 'pending', startedAt: Date.now() - 3600_000 }] }],
          }),
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) });
    };

    const s1 = createStore({ mode: 'real' });
    await s1.initRemote();
    let fakeNow = 1_000_000;
    let doneEvent1 = null;
    const poller1 = createRemotePoller({
      store: s1, convId: 'c1', turnId: 't1', timeoutMs: 300000, graceMs: 30000, pollIntervalMs: 0,
      nowFn: () => fakeNow,
      onDone: (ev) => { doneEvent1 = ev; },
    });

    // 1) 即使服务端 startedAt 偏差 1 小时，刚启动轮询时绝不误判超时；且重入调用只发 1 次 GET
    slowRefreshResolve = () => {};
    const beforeGets = getCount;
    const pA = poller1.pollOnce();
    const pB = poller1.pollOnce(); // 重入调用应直接跳过
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(getCount - beforeGets, 1);
    slowRefreshResolve();
    slowRefreshResolve = null;
    await Promise.all([pA, pB]);
    assert.equal(doneEvent1, null);

    // 2) 当本机轮询耗时超过 timeoutMs + graceMs 时，准确触发 timeout 熔断
    fakeNow += 330001;
    await poller1.pollOnce();
    assert.equal(doneEvent1?.reason, 'timeout');
    assert.equal(s1.get('c1').turns[0].status, 'error');
    assert.equal(s1.get('c1').turns[0].error.kind, 'timeout');

    // 3) 未超时但连续 5 次刷新失败时自动熔断并报错“无法连接问答服务”
    globalThis.fetch = async (_url, init = {}) => {
      if (!init.method || init.method === 'GET') {
        if (!netOk) return { ok: false, status: 502 };
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ip: '10.24.8.77',
            active_id: 'c2',
            conversations: [{ id: 'c2', title: 't2', createdAt: 1, updatedAt: 2, turns: [{ id: 't2', question: 'q2', status: 'pending', startedAt: Date.now() - 1000 }] }],
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };
    const s2 = createStore({ mode: 'real' });
    await s2.initRemote();
    netOk = false;
    let doneEvent2 = null;
    const poller2 = createRemotePoller({
      store: s2, convId: 'c2', turnId: 't2', timeoutMs: 300000, graceMs: 30000, pollIntervalMs: 0, maxConsecutiveErrors: 5,
      onDone: (ev) => { doneEvent2 = ev; },
    });
    for (let i = 0; i < 4; i++) {
      await poller2.pollOnce();
      assert.equal(doneEvent2, null);
    }
    await poller2.pollOnce();
    assert.equal(doneEvent2?.reason, 'network');
    assert.equal(s2.get('c2').turns[0].status, 'error');
    assert.equal(s2.get('c2').turns[0].error.message, '无法连接问答服务');
  } finally {
    globalThis.fetch = origFetch;
    delete globalThis.window;
  }
});

test('第三轮回归：删除墓碑防复活、removeTurn 无条件同步、404 回滚自动降级保队列、定时退避/online 自动重传与 499 ABORTED 映射', async () => {
  // Nit #1：另一标签页点停止触发的 499 ABORTED 应解析为 kind='aborted'
  assert.throws(
    () => parseAskResponse({
      status: 499,
      headers: hdr(),
      text: JSON.stringify({ error: { code: 'ABORTED', message: '已停止本次请求。' } }),
    }, 'c-aborted'),
    (e) => e instanceof AskError && e.kind === 'aborted' && e.code === 'ABORTED',
  );

  const origFetch = globalThis.fetch;
  const storesToDispose = [];
  try {
    // 1) Should-fix #1 & #4 + Nit #3：并发 DELETE 未送达前执行 refreshFromServer，已删对话/轮次绝不复活；未 _synced 的新对话 removeTurn 也必发 DELETE；超 100 项截断保留删除墓碑
    const ls1 = memStorage();
    globalThis.window = { localStorage: ls1, sessionStorage: memStorage() };
    const deleteUrls = [];
    let failDeletes = true;
    const remoteSnapshot = [
      { id: 'c-A', title: '保留对话A', createdAt: 1, updatedAt: 100, turns: [{ id: 't-a1', question: 'qa', status: 'done', answer: 'aa', sources: [] }] },
      { id: 'c-B', title: '待删对话B', createdAt: 2, updatedAt: 200, turns: [{ id: 't-b1', question: 'qb', status: 'done', answer: 'ab', sources: [] }] },
    ];
    globalThis.fetch = async (url, init = {}) => {
      const method = init.method || 'GET';
      if (method === 'GET') {
        return { ok: true, status: 200, json: async () => ({ ip: '10.0.0.21', active_id: 'c-A', conversations: remoteSnapshot }) };
      }
      if (method === 'DELETE') {
        deleteUrls.push(String(url));
        if (failDeletes) return { ok: false, status: 502 };
      }
      if (method === 'PUT' && failDeletes) return { ok: false, status: 502 };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };

    const sTomb = createStore({ mode: 'real', autoRetry: false });
    storesToDispose.push(sTomb);
    await sTomb.initRemote();
    assert.equal(sTomb.conversations.length, 2);

    // 新建一个本地尚未 _synced 的对话 C，模拟首轮提问服务端已落盘但客户端点「修改问题」调用 removeTurn
    const cNew = sTomb.newConversation();
    const tNew = sTomb.addTurn(cNew.id, '首轮提问失败', '');
    // 模拟服务端 /api/ask 已经把 cNew + tNew 写入了远端快照
    remoteSnapshot.push({ id: cNew.id, title: '首轮提问失败', createdAt: 3, updatedAt: 300, turns: [{ id: tNew.id, question: '首轮提问失败', status: 'error', error: { message: 'err' } }] });

    // 删除对话 B，并在未 _synced 的 cNew 上调用 removeTurn
    sTomb.remove('c-B');
    sTomb.removeTurn(cNew.id, tNew.id);
    await new Promise((r) => setTimeout(r, 15));
    // Should-fix #4：即使 cNew._synced 为 false，del_turn 也必须入队（排在 502 挂起的 del_conv:c-B 之后）
    const midQueue = JSON.parse(ls1.getItem(SYNC_QUEUE_KEY) || '[]');
    assert.ok(midQueue.some((op) => op.key === `del_turn:${cNew.id}:${tNew.id}`));

    // 此时两个 DELETE 因 502 仍在队列里未送达，远端快照依然返回 c-B 与 tNew；执行 refreshFromServer 绝不可让它们复活！
    await sTomb.refreshFromServer();
    assert.equal(sTomb.get('c-B'), null, 'deleted conversation must not resurrect before DELETE succeeds');
    assert.equal(sTomb.get(cNew.id)?.turns.length || 0, 0, 'deleted turn must not resurrect before DELETE succeeds');

    // Nit #3：连续积压超过 105 条普通更新时，队列中的删除墓碑绝不被 slice(-100) 挤掉
    const cBulk = sTomb.newConversation();
    for (let i = 0; i < 105; i++) {
      const tb = sTomb.addTurn(cBulk.id, `q-${i}`, '');
      sTomb.updateTurn(cBulk.id, tb.id, { status: 'done', answer: 'ok', sources: [] });
    }
    const savedQueue = JSON.parse(ls1.getItem(SYNC_QUEUE_KEY) || '[]');
    assert.ok(savedQueue.length <= 100);
    assert.ok(savedQueue.some((op) => op.key === 'del_conv:c-B'), 'delete conv tombstone must survive queue trimming');
    assert.ok(savedQueue.some((op) => op.key === `del_turn:${cNew.id}:${tNew.id}`), 'delete turn tombstone must survive queue trimming');

    // 网络恢复后重传，两个 DELETE 均真正发往服务端
    await new Promise((r) => setTimeout(r, 10));
    failDeletes = false;
    const flushedOk = await sTomb.flushSyncQueue();
    assert.equal(flushedOk, true);
    assert.ok(deleteUrls.some((u) => u.includes('id=c-B')));
    assert.ok(deleteUrls.some((u) => u.includes(`conv=${encodeURIComponent(cNew.id)}`) && u.includes(`turn=${encodeURIComponent(tNew.id)}`)));

    // 2) Should-fix #2：403 视为临时失败重试（不进死信）；404/405（后端回滚）自动降级为本机保存并保留待同步队列
    const ls2 = memStorage();
    globalThis.window = { localStorage: ls2, sessionStorage: memStorage() };
    let writeStatus = 403;
    globalThis.fetch = async (_url, init = {}) => {
      const method = init.method || 'GET';
      if (method === 'GET') {
        if (writeStatus === 404) return { ok: false, status: 404 };
        return { ok: true, status: 200, json: async () => ({ ip: '10.0.0.22', active_id: null, conversations: [] }) };
      }
      return { ok: writeStatus === 200, status: writeStatus, json: async () => ({ ok: true }) };
    };

    const sRollback = createStore({ mode: 'real', autoRetry: false });
    storesToDispose.push(sRollback);
    await sRollback.initRemote();
    const cRb = sRollback.newConversation();
    const tRb = sRollback.addTurn(cRb.id, '回滚期间提问', '');
    sRollback.updateTurn(cRb.id, tRb.id, { status: 'done', answer: '本机保留答案', sources: [] });
    await sRollback.flushSyncQueue();
    // 403 不进死信，留在重试队列
    assert.equal(sRollback.syncDeadCount, 0);
    assert.equal(sRollback.syncError, true);
    assert.equal(sRollback.pendingSyncCount, 1);

    // 模拟后端临时回滚返回 404：自动切换 serverSynced=false, serverDowngraded=true，且队列完好保留在本地
    writeStatus = 404;
    await sRollback.flushSyncQueue();
    assert.equal(sRollback.serverSynced, false);
    assert.equal(sRollback.serverDowngraded, true);
    assert.equal(sRollback.syncDeadCount, 0);
    assert.equal(sRollback.pendingSyncCount, 1);

    // 后端重新上线返回 200 后，重新 initRemote 自动恢复并将暂存队列同步上云
    writeStatus = 200;
    await sRollback.initRemote();
    await sRollback.flushSyncQueue();
    assert.equal(sRollback.serverSynced, true);
    assert.equal(sRollback.serverDowngraded, false);
    assert.equal(sRollback.pendingSyncCount, 0);

    // 3) Should-fix #3：无用户操作时，指数退避定时器与 window online 事件均可自动完成重传
    const ls3 = memStorage();
    const listeners = new Map();
    globalThis.window = {
      localStorage: ls3,
      sessionStorage: memStorage(),
      addEventListener: (ev, fn) => listeners.set(ev, fn),
      removeEventListener: (ev) => listeners.delete(ev),
    };
    let transientFail = true;
    globalThis.fetch = async (_url, init = {}) => {
      const method = init.method || 'GET';
      if (method === 'GET') return { ok: true, status: 200, json: async () => ({ ip: '10.0.0.23', active_id: null, conversations: [] }) };
      if (transientFail) return { ok: false, status: 503 };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };

    const sRetry = createStore({ mode: 'real', retryBaseMs: 25, retryMaxMs: 80 });
    storesToDispose.push(sRetry);
    await sRetry.initRemote();
    const cRt = sRetry.newConversation();
    const tRt = sRetry.addTurn(cRt.id, '自动重传问题', '');
    sRetry.updateTurn(cRt.id, tRt.id, { status: 'done', answer: 'a', sources: [] });
    await sRetry.flushSyncQueue();
    assert.equal(sRetry.syncError, true);
    assert.equal(sRetry.pendingSyncCount, 1);

    // 网络恢复后不做任何人工操作，等待退避定时器自动重传清空队列（宽容上限防慢机器偶发超时，兼容 Node >= 18）
    const waitFor = async (fn, maxMs = 1500) => {
      const deadline = Date.now() + maxMs;
      while (Date.now() < deadline) {
        if (fn()) return;
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.ok(fn(), 'waitFor timed out');
    };
    transientFail = false;
    await waitFor(() => sRetry.pendingSyncCount === 0 && sRetry.syncError === false);

    // 再测试 online 事件立即唤醒重传（设极长 retryBaseMs 排除定时器干扰）
    const sOnline = createStore({ mode: 'real', retryBaseMs: 60000, retryMaxMs: 60000 });
    storesToDispose.push(sOnline);
    await sOnline.initRemote();
    transientFail = true;
    const cOn = sOnline.newConversation();
    const tOn = sOnline.addTurn(cOn.id, '断网恢复提问', '');
    sOnline.updateTurn(cOn.id, tOn.id, { status: 'done', answer: 'b', sources: [] });
    await sOnline.flushSyncQueue();
    assert.equal(sOnline.pendingSyncCount, 1);

    transientFail = false;
    assert.ok(listeners.has('online'));
    listeners.get('online')();
    await waitFor(() => sOnline.pendingSyncCount === 0 && sOnline.syncError === false);
  } finally {
    for (const st of storesToDispose) st.dispose();
    globalThis.fetch = origFetch;
    delete globalThis.window;
  }
});

test('第四轮回归（1/5）：降级期间调用 clearAll 仍写入队列，恢复后自动发 DELETE /api/history 且不复活旧对话', async () => {
  const origFetch = globalThis.fetch;
  const ls = memStorage();
  globalThis.window = { localStorage: ls, sessionStorage: memStorage() };
  let endpointMissing = false;
  const sentRequests = [];
  const serverConvs = [
    { id: 'c-stale', title: '服务端旧对话', createdAt: 1, updatedAt: 50, turns: [{ id: 't-s1', question: 'qs', status: 'done', answer: 'as', sources: [] }] },
  ];
  const st = createStore({ mode: 'real', autoRetry: false });
  try {
    globalThis.fetch = async (url, init = {}) => {
      const method = init.method || 'GET';
      sentRequests.push({ method, url: String(url) });
      if (endpointMissing) return { ok: false, status: 404 };
      if (method === 'GET') {
        return { ok: true, status: 200, json: async () => ({ ip: '10.0.0.31', active_id: 'c-stale', conversations: serverConvs }) };
      }
      if (method === 'DELETE' && String(url) === '/api/history') {
        serverConvs.length = 0;
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };

    await st.initRemote();
    assert.equal(st.conversations.length, 1);

    // PUT 返回 404 且探测 GET 也返回 404 -> 页面进入降级状态
    endpointMissing = true;
    const cTmp = st.newConversation();
    const tTmp = st.addTurn(cTmp.id, '触发降级', '');
    st.updateTurn(cTmp.id, tTmp.id, { status: 'done', answer: 'a', sources: [] });
    await st.flushSyncQueue();
    assert.equal(st.serverDowngraded, true);
    assert.equal(st.serverSynced, false);

    // 降级期间用户点击「清空」
    await st.clearAll();
    const qAfterClear = JSON.parse(ls.getItem(SYNC_QUEUE_KEY) || '[]');
    assert.ok(qAfterClear.some((op) => op.key === 'clear_all'), '降级期间 clearAll 必须入队持久化');

    // 接口恢复 200 后执行 tryRecoverRemote：合并时不显示旧对话，且自动发出 DELETE /api/history
    endpointMissing = false;
    const okRec = await st.tryRecoverRemote();
    assert.equal(okRec, true);
    await st.flushSyncQueue();
    assert.equal(st.serverSynced, true);
    assert.equal(st.serverDowngraded, false);
    assert.equal(st.conversations.filter((c) => c.turns.length > 0).length, 0, '旧对话不得复活');
    assert.ok(sentRequests.some((r) => r.method === 'DELETE' && r.url === '/api/history'));
  } finally {
    st.dispose();
    globalThis.fetch = origFetch;
    delete globalThis.window;
  }
});

test('第四轮回归（2/5）：DELETE 返回 404 按幂等成功处理，不降级且不进死信', async () => {
  const origFetch = globalThis.fetch;
  globalThis.window = { localStorage: memStorage(), sessionStorage: memStorage() };
  const st = createStore({ mode: 'real', autoRetry: false });
  try {
    globalThis.fetch = async (_url, init = {}) => {
      const method = init.method || 'GET';
      if (method === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ip: '10.0.0.32',
            active_id: 'c-x',
            conversations: [{ id: 'c-x', title: '待删', createdAt: 1, updatedAt: 10, turns: [{ id: 't-x', question: 'q', status: 'done', answer: 'a', sources: [] }] }],
          }),
        };
      }
      if (method === 'DELETE') return { ok: false, status: 404 };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };

    await st.initRemote();
    st.remove('c-x');
    await st.flushSyncQueue();
    assert.equal(st.serverSynced, true);
    assert.equal(st.serverDowngraded, false);
    assert.equal(st.pendingSyncCount, 0);
    assert.equal(st.syncDeadCount, 0);
  } finally {
    st.dispose();
    globalThis.fetch = origFetch;
    delete globalThis.window;
  }
});

test('第四轮回归（3/5）：单条 PUT 返回 404 但探测 GET 返回 200 时，仅该条进死信，不降级且后续 PUT 正常发出', async () => {
  const origFetch = globalThis.fetch;
  globalThis.window = { localStorage: memStorage(), sessionStorage: memStorage() };
  const succeededTurns = [];
  const st = createStore({ mode: 'real', autoRetry: false });
  try {
    globalThis.fetch = async (url, init = {}) => {
      const method = init.method || 'GET';
      if (method === 'GET') {
        return { ok: true, status: 200, json: async () => ({ ip: '10.0.0.33', active_id: null, conversations: [] }) };
      }
      if (method === 'PUT' && String(url).endsWith('/turn')) {
        const body = JSON.parse(init.body);
        if (body.turn.question === '异常404轮次') return { ok: false, status: 404 };
        succeededTurns.push(body.turn.question);
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };

    await st.initRemote();
    const c1 = st.newConversation();
    const t1 = st.addTurn(c1.id, '异常404轮次', '');
    st.updateTurn(c1.id, t1.id, { status: 'done', answer: 'a1', sources: [] });

    const c2 = st.newConversation();
    const t2 = st.addTurn(c2.id, '正常后续轮次', '');
    st.updateTurn(c2.id, t2.id, { status: 'done', answer: 'a2', sources: [] });

    await st.flushSyncQueue();
    assert.equal(st.serverSynced, true);
    assert.equal(st.serverDowngraded, false);
    assert.equal(st.syncDeadCount, 1);
    assert.equal(st.pendingSyncCount, 0);
    assert.deepEqual(succeededTurns, ['正常后续轮次']);
  } finally {
    st.dispose();
    globalThis.fetch = origFetch;
    delete globalThis.window;
  }
});

test('第四轮回归（4/5）：降级后定时器自动探测恢复，并将降级期间完成的轮次自动补传服务端', async () => {
  const origFetch = globalThis.fetch;
  globalThis.window = { localStorage: memStorage(), sessionStorage: memStorage() };
  let backendUp = true;
  const uploadedQuestions = [];
  const st = createStore({ mode: 'real', recoverBaseMs: 25, recoverMaxMs: 80, retryBaseMs: 25 });
  try {
    globalThis.fetch = async (url, init = {}) => {
      const method = init.method || 'GET';
      if (!backendUp) return { ok: false, status: 404 };
      if (method === 'GET') {
        return { ok: true, status: 200, json: async () => ({ ip: '10.0.0.34', active_id: null, conversations: [] }) };
      }
      if (method === 'PUT' && String(url).endsWith('/turn')) {
        uploadedQuestions.push(JSON.parse(init.body).turn.question);
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };

    await st.initRemote();
    // 后端下线触发降级
    backendUp = false;
    await st.refreshFromServer();
    assert.equal(st.serverDowngraded, true);
    assert.equal(st.serverSynced, false);

    // 降级期间用户完成了一轮新问答（此时仅保存在本地）
    const cOff = st.newConversation();
    const tOff = st.addTurn(cOff.id, '降级期间完成的提问', '');
    st.updateTurn(cOff.id, tOff.id, { status: 'done', answer: '降级期间回答', sources: [] });
    assert.equal(uploadedQuestions.length, 0);

    // 后端恢复 200，不执行任何手工操作，等待自动恢复定时器探测并补传该轮次
    backendUp = true;
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && (!st.serverSynced || !uploadedQuestions.includes('降级期间完成的提问'))) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(st.serverSynced, true);
    assert.equal(st.serverDowngraded, false);
    assert.ok(uploadedQuestions.includes('降级期间完成的提问'));
  } finally {
    st.dispose();
    globalThis.fetch = origFetch;
    delete globalThis.window;
  }
});

test('第四轮回归（5/5）：降级后触发 window online 事件立即唤醒恢复，无需等待定时器', async () => {
  const origFetch = globalThis.fetch;
  const listeners = new Map();
  globalThis.window = {
    localStorage: memStorage(),
    sessionStorage: memStorage(),
    addEventListener: (ev, fn) => listeners.set(ev, fn),
    removeEventListener: (ev) => listeners.delete(ev),
  };
  let backendUp = true;
  const st = createStore({ mode: 'real', recoverBaseMs: 300000, recoverMaxMs: 300000 });
  try {
    globalThis.fetch = async (_url, _init = {}) => {
      if (!backendUp) return { ok: false, status: 404 };
      return { ok: true, status: 200, json: async () => ({ ip: '10.0.0.35', active_id: null, conversations: [] }) };
    };

    await st.initRemote();
    backendUp = false;
    await st.refreshFromServer();
    assert.equal(st.serverDowngraded, true);
    assert.equal(st.serverSynced, false);

    // 定时器设为 300 秒不会触发；触发 online 事件后应立即恢复同步
    backendUp = true;
    assert.ok(listeners.has('online'));
    listeners.get('online')();
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && !st.serverSynced) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(st.serverSynced, true);
    assert.equal(st.serverDowngraded, false);
  } finally {
    st.dispose();
    globalThis.fetch = origFetch;
    delete globalThis.window;
  }
});

test('同浏览器跨标签页 storage 事件实时同步：保留当前阅读/草稿会话，同步新增/更新/清空操作', () => {
  const ls = memStorage();
  const listeners = new Map();
  globalThis.window = {
    localStorage: ls,
    sessionStorage: memStorage(),
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
    },
    removeEventListener: (ev, fn) => listeners.get(ev)?.delete(fn),
  };
  let externalEvents = 0;
  const tabA = createStore({ mode: 'mock', onExternalChange: () => { externalEvents += 1; } });
  try {
    // 标签页 A 停留在空白新对话草稿上
    const draftA = tabA.newConversation();
    assert.equal(tabA.active?.id, draftA.id);

    // 模拟标签页 B 写入了两个新会话（其中 t-b2 仍处于 pending，不应被误标为中断）
    const payloadFromTabB = JSON.stringify({
      activeId: 'c-tab-b2',
      conversations: [
        { id: 'c-tab-b2', title: 'B的进行中提问', createdAt: 20, updatedAt: 30, turns: [{ id: 't-b2', question: 'qb2', status: 'pending', startedAt: Date.now() }] },
        { id: 'c-tab-b1', title: 'B的已完成提问', createdAt: 10, updatedAt: 15, turns: [{ id: 't-b1', question: 'qb1', status: 'done', answer: 'ab1', sources: [] }] },
      ],
    });
    ls.setItem(LS_KEY, payloadFromTabB);
    for (const fn of listeners.get('storage') || []) fn({ key: LS_KEY, newValue: payloadFromTabB });

    assert.equal(externalEvents, 1);
    // 标签页 A 当前空白草稿未被冲掉，同时侧栏已实时拿到标签页 B 的两条会话，且 pending 状态完好保留
    assert.equal(tabA.active?.id, draftA.id);
    assert.equal(tabA.conversations.length, 3);
    assert.equal(tabA.get('c-tab-b2')?.turns[0].status, 'pending');

    // 标签页 A 切换到 c-tab-b1 阅读，此时标签页 B 执行「清空全部」
    tabA.setActive('c-tab-b1');
    ls.removeItem(LS_KEY);
    for (const fn of listeners.get('storage') || []) fn({ key: LS_KEY, newValue: null });

    assert.equal(externalEvents, 2);
    assert.equal(tabA.conversations.length, 0);
    assert.equal(tabA.active, null);
  } finally {
    tabA.dispose();
    delete globalThis.window;
  }
});
