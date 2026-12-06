// 按固定 IP 历史同步 HTTP 端到端集成测试（启动真实 server.mjs 子进程验证 S1/S2/S3/B2/F5/取消闭合）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('server.mjs HTTP 集成：可信 IP、拒绝客户端 pending、多标签页增量合并、F5 断连保持、429 返回 turn_id 与取消闭合连接', async () => {
  const port = 5190 + Math.floor(Math.random() * 400);
  const base = `http://127.0.0.1:${port}`;
  const srv = spawn(process.execPath, ['server.mjs', '--port', String(port), '--mode', 'real', '--mock-api', '--trust-proxy'], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let ready = false;
  srv.stdout.on('data', (d) => { if (String(d).includes(String(port))) ready = true; });

  try {
    for (let i = 0; i < 40 && !ready; i++) await sleep(100);
    assert.ok(ready, 'server.mjs 未能在预期时间内启动');

    // 1) S1：忽略伪造的 X-Forwarded-For，仅信任本机回环传入的 X-Real-IP
    const jSpoof = await (await fetch(`${base}/api/history`, { headers: { 'X-Forwarded-For': '1.2.3.4' } })).json();
    assert.equal(jSpoof.ip, '127.0.0.1');

    const jReal = await (await fetch(`${base}/api/history`, { headers: { 'X-Real-IP': '10.24.8.10', 'X-Forwarded-For': '9.9.9.9' } })).json();
    assert.equal(jReal.ip, '10.24.8.10');

    // 2) B2：客户端 PUT /api/history/turn 传入 status=pending 必须被忽略，防止重试 429 时产生假 pending
    const rFakePending = await fetch(`${base}/api/history/turn`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Real-IP': '10.24.8.10' },
      body: JSON.stringify({
        conversation: { id: 'c-retry-victim', title: '重试会话' },
        turn: { id: 't-fake-pending', question: 'q', status: 'pending' },
        retry: true,
      }),
    });
    const jFakePending = await rFakePending.json();
    assert.equal(jFakePending.applied, false);
    assert.equal(jFakePending.ignored_pending, true);

    // 3) S2：多标签页并发增量写入不同会话互不覆盖，且 done 状态不可被逆转
    await fetch(`${base}/api/history/turn`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Real-IP': '10.24.8.10' },
      body: JSON.stringify({
        conversation: { id: 'c-tab-a', title: 'TabA', updatedAt: 100 },
        turn: { id: 't-a1', question: 'qa', status: 'done', answer: 'ans-a', sources: [] },
        active_id: 'c-tab-a',
      }),
    });
    await fetch(`${base}/api/history/turn`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Real-IP': '10.24.8.10' },
      body: JSON.stringify({
        conversation: { id: 'c-tab-b', title: 'TabB', updatedAt: 200 },
        turn: { id: 't-b1', question: 'qb', status: 'done', answer: 'ans-b', sources: [] },
        active_id: 'c-tab-b',
      }),
    });
    const jDown = await (await fetch(`${base}/api/history/turn`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Real-IP': '10.24.8.10' },
      body: JSON.stringify({
        conversation: { id: 'c-tab-a', title: 'TabA', updatedAt: 300 },
        turn: { id: 't-a1', question: 'qa', status: 'error', error: { message: 'bad' } },
      }),
    })).json();
    assert.equal(jDown.applied, false);

    const jMulti = await (await fetch(`${base}/api/history`, { headers: { 'X-Real-IP': '10.24.8.10' } })).json();
    assert.equal(jMulti.conversations.length, 2);
    assert.equal(jMulti.conversations.find((c) => c.id === 'c-tab-a').turns[0].status, 'done');

    // 4) F5 刷新模拟：提问中途主动断开客户端连接，后台任务继续完成并可通过 ?turn=<id> 单轮查询拿到 done
    const f5Ctrl = new AbortController();
    const pAskF5 = fetch(`${base}/api/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Real-IP': '10.24.8.10' },
      body: JSON.stringify({ question: '告警上报排查', conversation_id: 'c-f5', turn_id: 't-f5', raw_question: '告警上报排查' }),
      signal: f5Ctrl.signal,
    }).catch(() => null);
    await sleep(150);
    f5Ctrl.abort();
    await pAskF5;

    const jMidSingle = await (await fetch(`${base}/api/history?turn=t-f5`, { headers: { 'X-Real-IP': '10.24.8.10' } })).json();
    assert.equal(jMidSingle.conversation_id, 'c-f5');
    assert.equal(jMidSingle.turn?.status, 'pending');

    await sleep(1600);
    const jAfterSingle = await (await fetch(`${base}/api/history?turn=t-f5`, { headers: { 'X-Real-IP': '10.24.8.10' } })).json();
    assert.equal(jAfterSingle.turn?.status, 'done');
    assert.ok(jAfterSingle.turn.answer.includes('AlarmForwarder'));

    // 5) S3 & B2 & Nit #1：慢任务在途时同 IP 返回 429 + 在途 turn_id，跨 IP 不受影响，且 cancel 立即闭合在途 /api/ask 响应（返回 499）
    const pSlowResp = fetch(`${base}/api/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Real-IP': '10.24.8.10' },
      body: JSON.stringify({ question: '慢查询 #slow', conversation_id: 'c-slow', turn_id: 't-slow', raw_question: '慢查询 #slow' }),
    });
    await sleep(150);

    const rBusy = await fetch(`${base}/api/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Real-IP': '10.24.8.10' },
      body: JSON.stringify({ question: '另一会话重试触发并发冲突', conversation_id: 'c-other', turn_id: 't-other', retry: true }),
    });
    assert.equal(rBusy.status, 429);
    const jBusy = await rBusy.json();
    assert.equal(jBusy.error.code, 'BUSY_SAME_IP');
    assert.equal(jBusy.error.conversation_id, 'c-slow');
    assert.equal(jBusy.error.turn_id, 't-slow');

    // 另一台固定 IP 终端并发提问正常返回 200
    const rOtherIp = await fetch(`${base}/api/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Real-IP': '10.24.8.20' },
      body: JSON.stringify({ question: '另一台电脑正常提问' }),
    });
    assert.equal(rOtherIp.status, 200);

    // 恢复等待期间删除侧栏另一会话 c-tab-b，持续轮询超过 2 秒后确认已删会话不会重新出现
    await fetch(`${base}/api/history?id=c-tab-b`, {
      method: 'DELETE',
      headers: { 'X-Real-IP': '10.24.8.10' },
    });
    await sleep(2100);
    const jAfterDelWhilePolling = await (await fetch(`${base}/api/history`, { headers: { 'X-Real-IP': '10.24.8.10' } })).json();
    assert.equal(jAfterDelWhilePolling.conversations.some((c) => c.id === 'c-tab-b'), false);

    // 调用 cancel 后，挂起的 /api/ask 连接应在毫秒级内收到 499 响应结束，不再悬空挂起
    const tCancel0 = Date.now();
    const jCancel = await (await fetch(`${base}/api/history/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Real-IP': '10.24.8.10' },
      body: JSON.stringify({ turn_id: 't-slow' }),
    })).json();
    assert.equal(jCancel.cancelled, true);

    const slowFinalResp = await pSlowResp;
    assert.equal(slowFinalResp.status, 499);
    assert.ok(Date.now() - tCancel0 < 1500, 'cancel 应立即闭合挂起的 /api/ask 响应');

    const jCancelledTurn = await (await fetch(`${base}/api/history?turn=t-slow`, { headers: { 'X-Real-IP': '10.24.8.10' } })).json();
    assert.equal(jCancelledTurn.turn?.status, 'error');
    assert.equal(jCancelledTurn.turn?.error?.kind, 'aborted');
  } finally {
    srv.kill();
  }
});
