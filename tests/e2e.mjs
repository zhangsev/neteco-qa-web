#!/usr/bin/env node
// 端到端验证（本地模拟）：node tests/e2e.mjs
// 需要 playwright 与 Chrome/Chromium；环境变量 PLAYWRIGHT_MODULE / CHROME_PATH 可覆盖默认位置。
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shots = path.join(root, 'tests', 'screenshots');
fs.mkdirSync(shots, { recursive: true });
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || '/opt/npm-tools/node_modules/playwright');
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';

const results = [];
const check = (name, cond, detail = '') => { results.push({ name, ok: !!cond, detail }); console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };

function startServer(port, extra) {
  const p = spawn(process.execPath, ['server.mjs', '--port', String(port), ...extra], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
  return new Promise((resolve) => p.stdout.once('data', () => resolve(p)));
}

async function ask(page, text) {
  await page.fill('#question', text);
  await page.press('#question', 'Enter');
}
const lastBot = (page) => page.locator('.msg-bot').last();
const waitIdle = (page) => page.waitForSelector('#sendBtn:has-text("发送")', { timeout: 20000 });

const s1 = await startServer(5199, ['--mode', 'mock']);
const s2 = await startServer(5198, ['--mode', 'real', '--mock-api']);
const s3 = await startServer(5197, ['--mode', 'real', '--mock-api', '--no-history-api']);
const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });

try {
  // ================= 桌面 · 浏览器内模拟 =================
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await ctx.newPage();
  const consoleErrors = []; let dialogFired = false;
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push(String(e)));
  page.on('dialog', async (d) => { dialogFired = true; await d.dismiss(); });
  await page.goto('http://127.0.0.1:5199/');
  check('默认风格为 warm（暖调）', (await page.getAttribute('html', 'data-theme')) === 'warm' && (await page.getAttribute('[data-theme-value="warm"]', 'aria-pressed')) === 'true');
  check('切换器包含「暖调 / 玻璃 / 经典 / 深色」', (await page.locator('[data-theme-value]').allTextContents()).join('/') === '暖调/玻璃/经典/深色');
  await page.screenshot({ path: path.join(shots, '00-default-warm-welcome.png') });
  await page.click('[data-theme-value="apple"]');
  check('切换到玻璃模式', (await page.getAttribute('html', 'data-theme')) === 'apple' && (await page.getAttribute('[data-theme-value="apple"]', 'aria-pressed')) === 'true');
  await page.screenshot({ path: path.join(shots, '00a-apple-welcome.png') });
  await page.click('[data-theme-value="modern"]');
  await page.screenshot({ path: path.join(shots, '00b-classic-welcome.png') });
  await page.click('[data-theme-value="warm"]');
  check('页面标题', (await page.textContent('.title')) === 'SPMS 技术问答');
  check('模拟模式标识可见', await page.isVisible('#modeBadge') && await page.isVisible('#mockBanner'));

  // 1. 发送 + 等待状态 + 防重复
  await ask(page, '告警没有上报到北向接口，怎么排查？');
  await page.waitForSelector('.msg-bot.pending');
  const ro = await page.$eval('#question', (e) => ({ ro: e.readOnly, v: e.value }));
  check('等待时输入框立即清空并锁定', ro.ro && ro.v === '', JSON.stringify(ro));
  check('等待时发送按钮禁用', await page.isDisabled('#sendBtn'));
  await page.press('#question', 'Enter'); await page.press('#question', 'Enter');
  check('重复回车不重复提交', (await page.locator('.msg-user').count()) === 1);
  await waitIdle(page);
  const md = lastBot(page).locator('.markdown');
  check('Markdown 表格', (await md.locator('.table-wrap table tr').count()) >= 4);
  check('代码块与高亮', (await md.locator('.code-block').count()) === 2 && (await md.locator('.hljs-keyword').count()) > 0);
  check('引用列表 5 条', (await lastBot(page).locator('.source').count()) === 5);
  const srcText = await lastBot(page).locator('.sources').innerText();
  check('引用展示仓库/文件/行号', srcText.includes('neteco-core@master') && srcText.includes('AlarmForwarder.java:88-121') && srcText.includes('conf/alarm/forwarder.yaml:12-30'));
  check('缺少出处如实显示', srcText.includes('出处不完整'));
  check('不安全来源链接被移除', srcText.includes('不安全的协议') && (await lastBot(page).locator('.source a[href^="javascript"]').count()) === 0);
  check('成功后输入框清空', (await page.inputValue('#question')) === '');
  check('显示请求 ID', /mock-\d{8}/.test(await lastBot(page).locator('.foot-meta').innerText()));
  await page.screenshot({ path: path.join(shots, '01-desktop-answer.png'), fullPage: false });
  await lastBot(page).locator('.markdown table').scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(shots, '01a-default-answer-top.png') });
  const grid = await page.evaluate(() => { const b = document.querySelector('.msg-bot:last-child .bot-body'); const s = b && b.querySelector('.sources'); const m = b && b.querySelector('.markdown'); return b && s && m ? { display: getComputedStyle(b).display, side: s.getBoundingClientRect().left > m.getBoundingClientRect().right - 2 } : null; });
  check('默认（暖调）：宽屏回答与来源双栏', grid && grid.display === 'grid' && grid.side, JSON.stringify(grid));
  await page.click('[data-theme-value="apple"]');
  const appleGrid = await page.evaluate(() => { const b = document.querySelector('.msg-bot:last-child .bot-body'); const s = b && b.querySelector('.sources'); const m = b && b.querySelector('.markdown'); return b && s && m ? { display: getComputedStyle(b).display, side: s.getBoundingClientRect().left > m.getBoundingClientRect().right - 2 } : null; });
  check('玻璃：宽屏回答与来源双栏', appleGrid && appleGrid.display === 'grid' && appleGrid.side, JSON.stringify(appleGrid));
  await page.screenshot({ path: path.join(shots, '01b-apple-answer.png') });
  await page.click('[data-theme-value="modern"]');
  check('切换到经典模式', (await page.getAttribute('html', 'data-theme')) === 'modern');
  await page.reload();
  check('经典模式刷新后保持，问答历史仍在', (await page.getAttribute('html', 'data-theme')) === 'modern' && (await page.locator('.msg-user').count()) === 1);
  await page.screenshot({ path: path.join(shots, '01c-classic-answer.png') });
  await page.goto('http://127.0.0.1:5199/?theme=neo');
  check('?theme=neo 可打开深色风格', (await page.getAttribute('html', 'data-theme')) === 'neo' && (await page.locator('.msg-user').count()) === 1);
  await page.screenshot({ path: path.join(shots, '01d-neo.png') });
  await page.click('[data-theme-value="warm"]');
  await page.goto('http://127.0.0.1:5199/');
  check('切回暖调默认后保持', (await page.getAttribute('html', 'data-theme')) === 'warm');

  // 2. 复制代码 / 复制答案
  await md.locator('.copy-code').first().click();
  const clip1 = await page.evaluate(() => navigator.clipboard.readText());
  check('复制代码', clip1.includes('queue.offer(event, 200'), clip1.slice(0, 40));
  await lastBot(page).locator('.answer-foot .copy-ans-btn').click();
  const clip2 = await page.evaluate(() => navigator.clipboard.readText());
  check('复制答案（含来源）', clip2.includes('| 检查项 |') && clip2.includes('参考来源：'));

  // 3. 失败重试（#flaky：首次 503，重试成功）
  await ask(page, '采集任务调度流程 #flaky');
  await page.waitForSelector('.error-card');
  const err = await page.locator('.error-card').innerText();
  check('失败展示错误与请求 ID', err.includes('回答失败') && err.includes('HTTP 503') && /请求 ID：\s*mock-/.test(err), err.replace(/\s+/g, ' '));
  check('失败后保留问题', (await page.inputValue('#question')).includes('#flaky'));
  await page.screenshot({ path: path.join(shots, '02-desktop-error.png') });
  await page.click('.retry-btn');
  await waitIdle(page);
  check('重试成功且不新增轮次', (await page.locator('.error-card').count()) === 0 && (await page.locator('.msg-user').count()) === 2);

  // 4. 同一问题失败后再按发送 = 重试同一轮
  await ask(page, '服务异常 #500');
  await page.waitForSelector('.error-card');
  await page.press('#question', 'Enter');
  await page.waitForSelector('.msg-bot.pending'); await waitIdle(page);
  check('失败后再次发送同一问题不新增轮次', (await page.locator('.msg-user').count()) === 3);
  await page.click('.error-card >> text=修改问题');
  check('修改问题：回填输入框并移除失败轮次', (await page.inputValue('#question')) === '服务异常 #500' && (await page.locator('.msg-user').count()) === 2);
  await page.fill('#question', '');

  // 5. 安全渲染
  await ask(page, '#xss');
  await waitIdle(page);
  const x = lastBot(page).locator('.markdown');
  const xHtml = await x.innerHTML();
  check('原始 HTML 不执行', !dialogFired && (await x.locator('script, img, b').count()) === 0 && (await x.innerText()).includes('<b>原始 HTML'));
  check('javascript:/data: 链接被移除', !/href="(javascript|data):/i.test(xHtml) && (await x.locator('.unsafe-link').count()) >= 2);
  check('正常链接保留并新窗口打开', (await x.locator('a[href="https://wiki.example.internal/ok"][target="_blank"][rel~="noopener"]').count()) === 1);
  check('图片不自动加载', (await x.locator('a.img-link').count()) === 1);

  // 6. 停止
  await ask(page, '慢查询 #slow');
  await page.waitForSelector('#stopBtn:visible');
  await page.waitForTimeout(1200);
  check('等待计时', /已等待 \d+ 秒/.test(await page.locator('.elapsed').innerText()));
  await page.click('#stopBtn');
  await page.waitForSelector('.error-card.aborted');
  check('停止请求', (await page.locator('.error-card.aborted').innerText()).includes('请求已停止'));
  await page.click('.error-card >> text=修改问题'); await page.fill('#question', '');

  // 7. 补充信息 + 链接；带上上一轮
  await page.click('#carryPrev');
  check('带上上一轮填入补充信息', (await page.inputValue('#context')).includes('上一轮问题：#xss'));
  await page.fill('#context', '版本 V800R022\n参考 https://wiki.example.internal/neteco/alarm 和 javascript:alert(1)');
  check('补充信息识别安全链接', (await page.locator('#ctxLinks .chip').count()) === 1);
  await ask(page, '这个版本有什么已知问题？');
  await waitIdle(page);
  const u = page.locator('.msg-user').last();
  check('补充信息随问题提交并展示', (await u.locator('.q-ctx').count()) === 1 && (await u.locator('.chip').count()) === 1 && (await lastBot(page).innerText()).includes('补充信息'));
  check('提交后补充信息清空', (await page.inputValue('#context')) === '');
  check('追问提示可见', (await page.locator('#composerHint').innerText()).includes('后端看不到本对话之前的问答'));

  // 8. 多对话 + localStorage 持久保存 + 多标签页 storage 事件实时联动
  await page.click('#newChat');
  check('新建对话显示欢迎页', await page.isVisible('.welcome'));
  await ask(page, '第二个对话的问题');
  await waitIdle(page);
  check('历史列表 2 个对话', (await page.locator('.history-item').count()) === 2);
  await page.locator('.history-open').nth(1).click();
  check('切换回第一个对话', (await page.locator('.msg-user').count()) === 4);
  const lsKeys = await page.evaluate(() => Object.keys(localStorage));
  check('问答写入 localStorage (v2) 持久保存', lsKeys.includes('neteco-qa:history:v2'), JSON.stringify(lsKeys));
  await page.reload();
  check('刷新后历史仍在', (await page.locator('.history-item').count()) === 2);
  const page2 = await ctx.newPage(); await page2.goto('http://127.0.0.1:5199/');
  check('新标签页共享本机历史', (await page2.locator('.history-item').count()) === 2);
  await page2.click('#newChat');
  await ask(page2, '跨标签页新增问题');
  await waitIdle(page2);
  await page.waitForTimeout(100);
  check('另一标签页新增对话后原标签页侧栏实时同步', (await page.locator('.history-item').count()) === 3);
  await page2.locator('.history-del').first().click();
  await page.waitForTimeout(100);
  check('另一标签页删除对话后原标签页侧栏实时同步', (await page.locator('.history-item').count()) === 2);
  await page2.close();
  await page.locator('.history-open').first().click();
  await page.screenshot({ path: path.join(shots, '03-desktop-multi-turn.png') });
  check('无控制台错误', consoleErrors.length === 0, consoleErrors.join(' | '));
  await ctx.close();

  // ================= 窄屏 =================
  const m = await browser.newContext({ viewport: { width: 375, height: 760 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const mp = await m.newPage();
  await mp.goto('http://127.0.0.1:5199/');
  check('窄屏：侧栏默认收起、显示菜单按钮', await mp.isVisible('#menuBtn') && (await mp.$eval('#sidebar', (e) => e.getBoundingClientRect().right)) <= 0);
  check('窄屏：模拟提示条不溢出且仍标注模拟模式', (await mp.textContent('#mockBanner')).includes('模拟模式') && await mp.$eval('#mockBanner', (e) => e.scrollWidth <= e.clientWidth));
  const sb = await mp.$eval('#sendBtn', (e) => { const r = e.getBoundingClientRect(); return r.right > innerWidth - 60; });
  check('窄屏：发送按钮靠右', sb);
  await mp.screenshot({ path: path.join(shots, '04-mobile-welcome.png') });
  await ask(mp, '告警没有上报到北向接口，怎么排查？');
  await waitIdle(mp);
  const ov = await mp.evaluate(() => ({ sw: document.documentElement.scrollWidth, w: innerWidth, t: [...document.querySelectorAll('.table-wrap')].map((e) => e.scrollWidth > e.clientWidth) }));
  check('窄屏：页面无横向溢出，表格在容器内滚动', ov.sw <= ov.w, JSON.stringify(ov));
  await mp.click('[data-theme-value="modern"]');
  check('窄屏经典模式无横向溢出', await mp.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await mp.screenshot({ path: path.join(shots, '05c-mobile-classic.png') });
  await mp.click('[data-theme-value="warm"]');
  await mp.screenshot({ path: path.join(shots, '05-mobile-answer.png') });
  await mp.click('#menuBtn'); await mp.waitForTimeout(300);
  check('窄屏：打开对话列表', (await mp.$eval('#sidebar', (e) => e.getBoundingClientRect().left)) >= 0 && await mp.isVisible('#scrim'));
  await mp.screenshot({ path: path.join(shots, '06-mobile-sidebar.png') });
  await mp.click('#scrim', { position: { x: 360, y: 400 } });
  await m.close();

  // ================= 真实请求链路（服务端模拟 /api/ask + 按 IP /api/history） =================
  const r = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const rp = await r.newPage();
  const reqs = [];
  rp.on('request', (q) => { if (q.url().endsWith('/api/ask')) reqs.push({ body: q.postData(), cid: q.headers()['x-client-request-id'], ct: q.headers()['content-type'] }); });
  await rp.goto('http://127.0.0.1:5198/');
  await waitIdle(rp);
  check('真实模式不显示模拟标识且显示终端 IP 标识', !(await rp.isVisible('#modeBadge')) && (await rp.isVisible('#ipBadge')));
  await ask(rp, '告警排查');
  await waitIdle(rp);
  const req0 = reqs[0] ? JSON.parse(reqs[0].body || '{}') : {};
  check('真实模式（含历史同步）：POST /api/ask 携带 question 与 conversation_id/turn_id', reqs.length === 1 && req0.question === '告警排查' && Boolean(req0.conversation_id) && Boolean(req0.turn_id) && /^web-/.test(reqs[0].cid) && reqs[0].ct === 'application/json', JSON.stringify(reqs[0]));
  check('真实模式：成功渲染', (await lastBot(rp).locator('.source').count()) === 5);
  await ask(rp, '网关故障 #502');
  await rp.waitForSelector('.error-card');
  const e2 = await rp.locator('.error-card').innerText();
  check('真实模式：非 JSON 502 显示错误与客户端追踪 ID', e2.includes('暂不可用') && e2.includes('客户端追踪 ID') && e2.includes('HTTP 502'), e2.replace(/\s+/g, ' '));
  await ask(rp, '#nofield 无来源字段'); // 先改问题，避免被当作重试
  await waitIdle(rp);
  check('后端未返回 sources 字段时如实提示', (await lastBot(rp).innerText()).includes('后端未返回出处信息'));
  await rp.screenshot({ path: path.join(shots, '07-real-mode-api-mock.png') });
  await r.close();

  // ================= 旧版后端兼容（/api/history 返回 404 时平滑降级，请求体仅含 question） =================
  const rf = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const rfp = await rf.newPage();
  const fallbackReqs = [];
  rfp.on('request', (q) => { if (q.url().endsWith('/api/ask')) fallbackReqs.push(q.postData()); });
  await rfp.goto('http://127.0.0.1:5197/');
  await waitIdle(rfp);
  await ask(rfp, '兼容旧后端');
  await waitIdle(rfp);
  check('旧后端 404 降级模式：POST /api/ask 请求体仅含 question', fallbackReqs.length === 1 && fallbackReqs[0] === JSON.stringify({ question: '兼容旧后端' }), JSON.stringify(fallbackReqs));
  await rf.close();
} catch (e) {
  check('脚本异常', false, e.stack);
} finally {
  await browser.close();
  s1.kill(); s2.kill(); s3.kill();
}

const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过；截图：${shots}`);
process.exit(failed.length ? 1 : 0);
