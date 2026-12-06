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

test('composeQuestion 与 buildCarryContext 携带范围及源码仓库路径', () => {
  assert.equal(composeQuestion('虚拟测点怎么加'), '虚拟测点怎么加');
  assert.equal(composeQuestion('虚拟测点怎么加', '', '动态建模'), '[检索范围提示：动态建模]\n虚拟测点怎么加');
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
