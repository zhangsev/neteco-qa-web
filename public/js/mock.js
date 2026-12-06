// 模拟问答接口。浏览器（mode: 'mock'）和开发服务器（node server.mjs --mock-api）共用这一份。
// 在问题中加入下列指令可触发测试场景：
//   #500 服务端错误（带 request_id）   #502 网关错误（非 JSON，无 request_id）
//   #flaky 第一次失败、重试成功        #slow 延迟 8 秒（可测试停止按钮）
//   #nosource 无引用   #nofield 不返回 sources 字段   #xss 不安全内容过滤演示   #bad 缺少 answer   #iserror HTTP 200 但 is_error=true

export const MOCK_COMMANDS = ['#500', '#502', '#flaky', '#slow', '#nosource', '#nofield', '#xss', '#bad', '#iserror'];

const flakySeen = new Set();
let seq = 0;

function rid() {
  seq += 1;
  const t = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `mock-${t.getFullYear()}${p(t.getMonth() + 1)}${p(t.getDate())}-${p(t.getHours())}${p(t.getMinutes())}${p(t.getSeconds())}-${p(seq, 4)}`;
}

const json = (status, obj, delayMs) => ({ status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'X-Request-ID': obj.request_id || '' }, body: JSON.stringify(obj), delayMs });

function firstLine(q) {
  const line = q.split('\n')[0].replace(/#\w+/g, '').trim();
  return line.length > 60 ? line.slice(0, 60) + '…' : line || '（空）';
}

function richAnswer(q) {
  const hasCtx = q.includes('补充信息：');
  return `> **模拟回答**：以下内容由前端模拟接口生成，仅用于界面联调，不代表真实知识库结论。

针对「${firstLine(q)}」，排查 SPMS 告警上报链路时一般按下面顺序确认：

1. **采集侧**：确认设备已接入并处于在线状态，北向接口未被限流；
2. **转发侧**：检查 \`alarm-forwarder\` 服务日志中是否有 \`QueueFullException\`；
3. **呈现侧**：确认告警规则没有把该类告警屏蔽或合并（V2 版本后默认按网元类型合并）。
${hasCtx ? '\n已读取你随问题提交的**补充信息**，并据此缩小了排查范围。\n' : ''}
| 检查项 | 命令 / 位置 | 期望结果 |
| --- | --- | --- |
| 服务状态 | \`systemctl status neteco-alarm\` | \`active (running)\` |
| 队列积压 | \`/opt/neteco/logs/alarm/forwarder.log\` | 无 \`QueueFull\` 关键字 |
| 屏蔽规则 | 告警管理 → 屏蔽规则 | 无匹配的生效规则 |

关键逻辑在转发线程池的拒绝策略：

\`\`\`java
// AlarmForwarder.java
public void forward(AlarmEvent event) {
    if (!queue.offer(event, 200, TimeUnit.MILLISECONDS)) {
        LOG.warn("alarm queue full, drop event {}", event.getId());
        metrics.dropped().increment();
    }
}
\`\`\`

可以用下面的命令快速统计丢弃次数：

\`\`\`bash
grep -c "alarm queue full" /opt/neteco/logs/alarm/forwarder.log
\`\`\`

更多说明见 [告警转发设计说明](https://wiki.example.internal/neteco/alarm-forwarder)。`;
}

function richSources() {
  // 故意混用多种字段形态，用于验证前端适配层
  return [
    { title: 'AlarmForwarder 转发实现', type: 'code', repo: 'neteco-core', branch: 'master', path: 'alarm/src/main/java/com/neteco/alarm/AlarmForwarder.java', line_start: 88, line_end: 121, url: 'https://git.example.internal/neteco-core/blob/master/alarm/src/main/java/com/neteco/alarm/AlarmForwarder.java#L88-L121', snippet: 'if (!queue.offer(event, 200, TimeUnit.MILLISECONDS)) { ... }' },
    { name: '告警转发设计说明', kind: 'kb', link: 'https://wiki.example.internal/neteco/alarm-forwarder' },
    'neteco-deploy:conf/alarm/forwarder.yaml:12-30',
    { title: '运维手册：告警屏蔽规则', type: 'kb' },
    { title: '外部引用（协议不安全，链接应被移除）', url: 'javascript:alert(1)', path: 'docs/unsafe.md' },
  ];
}

export function mockRespond(body) {
  const q = body && typeof body.question === 'string' ? body.question : '';
  const delay = 700 + Math.floor(Math.random() * 700);
  const id = rid();
  const sid = `sess-${id.slice(-8)}`;
  if (!q.trim()) return json(400, { request_id: id, error: { code: 'INVALID_QUESTION', message: '问题不能为空。' } }, 100);
  if (q.includes('#500')) return json(500, { request_id: id, session_id: sid, error: { code: 'AGENT_FAILED', message: 'CodeAgentCLI 执行失败（模拟）。' } }, delay);
  if (q.includes('#502')) return { status: 502, headers: { 'Content-Type': 'text/html' }, body: '<html><body><h1>502 Bad Gateway</h1></body></html>', delayMs: delay };
  if (q.includes('#bad')) return json(200, { request_id: id, result: 'no answer field' }, delay);
  if (q.includes('#iserror')) return json(200, { request_id: id, session_id: sid, duration_ms: delay, is_error: true, answer: 'CodeAgentCLI 会话执行异常（模拟 is_error=true）。', sources: [] }, delay);
  if (q.includes('#flaky')) {
    const key = q.trim();
    if (!flakySeen.has(key)) {
      flakySeen.add(key);
      return json(503, { request_id: id, session_id: sid, error: { code: 'BUSY', message: '问答服务繁忙（模拟首次失败），请重试。' } }, delay);
    }
    flakySeen.delete(key);
  }
  if (q.includes('#xss')) {
    return json(200, {
      request_id: id,
      session_id: sid,
      duration_ms: delay,
      is_error: false,
      answer: '**不安全内容过滤演示**\n\n<script>alert("x")</script><img src=x onerror="alert(1)">\n\n<b>原始 HTML 应原样显示为文本</b>\n\n[恶意链接](javascript:alert(1)) · [data 链接](data:text/html,hi) · [正常链接](https://wiki.example.internal/ok)\n\n![远程图片](https://example.com/a.png)',
      sources: [{ title: '恶意来源', url: 'javascript:alert(document.cookie)' }],
    }, delay);
  }
  const answer = richAnswer(q);
  const dur = q.includes('#slow') ? 8000 : delay;
  if (q.includes('#nofield')) return json(200, { request_id: id, session_id: sid, duration_ms: dur, is_error: false, answer }, delay);
  if (q.includes('#nosource')) return json(200, { request_id: id, session_id: sid, duration_ms: dur, is_error: false, answer, sources: [] }, delay);
  return json(200, { request_id: id, session_id: sid, duration_ms: dur, is_error: false, answer, sources: richSources() }, dur);
}

// 浏览器内传输层：返回与 fetch 解析后相同的结构 { status, headers, text }
export function mockTransport(body, { signal } = {}) {
  return new Promise((resolve, reject) => {
    const r = mockRespond(body);
    const t = setTimeout(() => {
      const h = new Map(Object.entries(r.headers).map(([k, v]) => [k.toLowerCase(), v]));
      resolve({ status: r.status, headers: { get: (k) => h.get(String(k).toLowerCase()) || null }, text: r.body });
    }, r.delayMs);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
  });
}
