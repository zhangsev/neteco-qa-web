import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSource, normalizeSources, parseAskResponse, isSafeUrl, createAskClient, formatLocation, AskError } from '../public/js/api.js';

const hdr = (o = {}) => ({ get: (k) => o[k] ?? null });

test('isSafeUrl 只放行 http/https/mailto/站内相对地址', () => {
  for (const u of ['https://a.b/c', 'http://192.0.2.10/x', 'mailto:a@b.c', '/docs/x', '#sec']) assert.ok(isSafeUrl(u), u);
  for (const u of ['javascript:alert(1)', ' JaVaScRiPt:alert(1)', 'java\tscript:alert(1)', 'data:text/html,x', 'vbscript:x', '//evil.com/x', 'file:///etc/passwd', '']) assert.ok(!isSafeUrl(u), u);
});

test('建议格式的来源完整保留', () => {
  const s = normalizeSource({ title: 'A', type: 'code', repo: 'neteco-core', branch: 'master', path: 'a/B.java', line_start: 10, line_end: 20, url: 'https://git/x', snippet: 'x' });
  assert.equal(s.title, 'A'); assert.equal(s.repo, 'neteco-core'); assert.equal(s.lineStart, 10); assert.equal(s.lineEnd, 20);
  assert.equal(s.url, 'https://git/x'); assert.equal(s.incomplete, false);
  assert.equal(formatLocation(s), 'a/B.java:10-20');
});

test('兼容别名字段与 lines 字符串', () => {
  const s = normalizeSource({ name: 'N', repository: 'r', file_path: 'p.py', lines: 'L5-L9', link: 'https://k' });
  assert.deepEqual([s.title, s.repo, s.path, s.lineStart, s.lineEnd, s.url], ['N', 'r', 'p.py', 5, 9, 'https://k']);
});

test('字符串形式来源', () => {
  assert.deepEqual((({ repo, path, lineStart, lineEnd }) => ({ repo, path, lineStart, lineEnd }))(normalizeSource('neteco-deploy:conf/a.yaml:12-30')),
    { repo: 'neteco-deploy', path: 'conf/a.yaml', lineStart: 12, lineEnd: 30 });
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

test('成功响应解析', () => {
  const r = parseAskResponse({ status: 200, headers: hdr(), text: JSON.stringify({ request_id: 'r1', answer: '# hi', sources: [] }) }, 'c1');
  assert.equal(r.requestId, 'r1'); assert.equal(r.answer, '# hi'); assert.deepEqual(r.sources, []);
});

test('错误响应：读取 error.message / request_id / X-Request-ID', () => {
  assert.throws(() => parseAskResponse({ status: 500, headers: hdr(), text: JSON.stringify({ request_id: 'r2', error: { code: 'AGENT_FAILED', message: '失败了' } }) }, 'c'),
    (e) => e instanceof AskError && e.status === 500 && e.requestId === 'r2' && e.code === 'AGENT_FAILED' && e.message === '失败了');
  assert.throws(() => parseAskResponse({ status: 502, headers: hdr({ 'X-Request-ID': 'h1' }), text: '<html>502</html>' }, 'c'),
    (e) => e.requestId === 'h1' && /暂不可用/.test(e.message));
  assert.throws(() => parseAskResponse({ status: 200, headers: hdr(), text: '{"x":1}' }, 'c'), (e) => e.kind === 'bad_response');
});

test('mock 客户端：成功、失败、停止', async () => {
  const c = createAskClient({ mode: 'mock' });
  const ok = await c.ask('告警怎么排查');
  assert.match(ok.requestId, /^mock-/); assert.ok(ok.sources.length >= 3);
  await assert.rejects(c.ask('x #500'), (e) => e.status === 500 && e.requestId.startsWith('mock-'));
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
