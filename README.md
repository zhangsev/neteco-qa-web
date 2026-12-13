# SPMS 技术问答 · 前端

浏览器提问 → 同源 `POST /api/ask` → Linux 上的 CodeAgentCLI（经 kb-workbench 查询知识库与源码）生成 Markdown 回答。
> 产品已更名为 SPMS（原 NetEco）。界面文字已统一改为 SPMS；目录名、配置变量 `NETECO_QA_CONFIG`、存储键和服务器路径保持原样，以免与已有部署对不上。

本仓库只负责**前端页面、模拟接口和部署文件**；`/api/ask` 由 Linux Agent 单独实现。

- 运行时**零依赖**：原生 HTML/CSS/ES Module。Markdown（marked）、清洗（DOMPurify）、代码高亮（highlight.js）已预打包进 `public/vendor/libs.js`。
- 内网部署**不需要** `npm install`，也不需要外网；开发服务器只用 Node 标准库（Node ≥ 18）。

## 目录

```text
public/                 页面源码（可直接作为静态目录）
  index.html            页面骨架（含 CSP）
  config.js             运行时配置：mode=mock|real、apiUrl、timeoutMs、theme
  css/app.css           基础样式
  css/theme-warm.css    默认暖调风格（护眼编辑室 + 悬浮岛工作台）
  css/theme-apple.css   玻璃风格（Apple + 浅色毛玻璃）
  css/theme-modern.css  经典风格
  css/theme-neo.css     深色控制台风格
  css/layout-rail.css   宽屏回答 / 来源双栏布局
  js/theme-boot.js      渲染前确定界面风格
  js/api.js             接口适配层：请求、超时/停止、错误解析、sources 归一化
  js/mock.js            模拟接口（浏览器与 server.mjs 共用）
  js/markdown.js        安全 Markdown 渲染
  js/store.js           对话历史（本机 localStorage/sessionStorage + 按固定 IP 服务端增量同步）
  js/app.js             界面逻辑
  vendor/               预打包第三方库及许可证
server.mjs              开发 / 预览 / 轻量生产服务器（静态 + 模拟 API + 反向代理）
scripts/build.mjs       生成部署目录 dist/
deploy/                 nginx 配置、安全头片段、systemd 备选方案
docs/api-contract.md    与 Linux Agent 的接口约定（联调以此为准）
docs/ask-server-history.md  Linux Agent `ask_server.py` 按固定 IP 历史同步改造与上线指南
tests/                  单元测试与 Playwright 端到端验证
```

## 本地开发

```bash
node server.mjs --mode mock                 # npm run dev：浏览器内模拟，http://127.0.0.1:5173
node server.mjs --mode real --mock-api      # npm run dev:api-mock：真实 fetch 链路 + 服务端模拟 /api/ask
node server.mjs --mode real --proxy http://<问答服务地址>   # npm run dev:proxy：接真实接口（需在内网）
```

模拟模式下，页面顶部显示「模拟模式」标识和提示条，标题前加【模拟】。在问题里加入下面的指令，可以触发对应场景：

| 指令 | 场景 |
| --- | --- |
| `#500` | 服务端错误，带 request_id |
| `#502` | 网关错误，非 JSON 响应，无 request_id |
| `#flaky` | 首次 503，重试成功 |
| `#slow` | 延迟 8 秒，用来测试等待计时和「停止」 |
| `#nosource` / `#nofield` | `sources: []` / 不返回 sources 字段 |
| `#xss` | 原始 HTML 与危险链接的过滤 |
| `#bad` | 缺少 answer 字段 |

## 界面风格

顶栏右侧的切换器提供「暖调 / 玻璃 / 经典 / 深色」四项（默认启用「暖调」）：

| 风格 | `theme` 值 | 文件 | 说明 |
| --- | --- | --- | --- |
| **暖调（默认）** | `warm` | `css/theme-warm.css` | 暖调编辑室工作台：燕麦灰米底板上的圆角悬浮岛分栏，羊皮纸护眼长文排版，陶土橘主色 + 蜜桃粉高亮卡片，叠层式悬浮输入台与右侧独立文档引用栏 |
| **玻璃** | `apple` | `css/theme-apple.css` | Apple 风格 + 浅色玻璃背景：彩色光晕背景上的一整块玻璃窗口，半透明侧栏，近白内容区；提问是粗体大标题，来源按源码/知识库分组带编号，系统蓝主色，悬浮玻璃胶囊输入框 |
| **经典** | `modern` | `css/theme-modern.css` | 浅色卡片：深色侧栏、渐变气泡、引用卡片网格 |
| **深色** | `neo` | `css/theme-neo.css` | 深色控制台风格：高对比等宽标签与流光输入栏 |

- 宽屏（≥1180px）下，暖调、玻璃和深色三套都是「回答在左、来源在右」，来源栏随滚动固定（`css/layout-rail.css`）。
- `css/app.css` 是所有风格的基础样式，最早的朴素界面已不在切换器中。
- 风格的优先级：网址参数 `?theme=` > 用户上次的选择 > `config.js` 的 `theme` > `warm`。用户的选择保存在 `localStorage`（键名 `neteco-qa:theme`，只存风格，不存问答内容）。
- 系统开启「减少动态效果」时，动画会自动关闭。

## 模拟 / 真实切换

切换只改 `config.js` 的 `mode`，接口适配层（`js/api.js`）是同一套：

```js
window.NETECO_QA_CONFIG = { mode: 'real', apiUrl: '/api/ask', timeoutMs: 300000, maxQuestionChars: 8000, theme: 'warm' };
```

- `mock`：浏览器内模拟，不发起网络请求。
- `real`：`fetch(apiUrl)`，同源调用。
- 开发服务器的 `--mode` 参数会动态覆盖 `config.js`；`npm run build` 生成的 `dist/config.js` 默认为 `real`。
- 部署后需要临时回到模拟模式，只要把服务器上 `dist/config.js` 里的 `mode` 改成 `'mock'` 并刷新页面，不必重新构建。

## 构建与测试

```bash
node scripts/build.mjs            # npm run build → dist/（mode=real，资源加 ?v=<内容哈希> 防缓存）
node scripts/build.mjs --mode mock
node server.mjs --root dist --mock-api   # npm run preview：本地预览构建产物
node --test tests/adapter.test.mjs       # npm test：适配层单元测试
node tests/e2e.mjs                       # npm run e2e：端到端验证（需要 playwright + Chrome，截图输出到 tests/screenshots/）
```

## 推送到 GitHub

`push-to-github.ps1`（Windows PowerShell）负责初始化仓库、提交和推送：

```powershell
cd D:\dev\project\neteco-qa-web
powershell -ExecutionPolicy Bypass -File .\push-to-github.ps1 -Owner zhangsev -Repo neteco-qa-web -Visibility public
```

已安装并登录 `gh` 时，脚本会自动创建远程仓库；否则请先在 GitHub 网页上新建一个同名空仓库，再执行脚本。

## 内网部署

> 仓库是公开的，文档和配置里不写真实的内网地址，统一用占位符代替，部署时替换：
>
> | 占位符 | 含义 |
> | --- | --- |
> | `<QA_HOST_IP>` | 部署问答网页的内网主机 IP |
> | `<QA_HOSTNAME>` | 该主机的主机名 |
> | `127.0.0.1:8090` | Linux Agent 问答服务的监听地址（待确认，按实际修改） |
>
> 占位符没替换时，`nginx -t` 会直接报错，不会带着错误配置上线。

推荐用 nginx 托管静态文件，并把 `/api/ask` 反代到问答服务。下面的路径是建议值，可以按实际调整：

```bash
# 1. 在开发机上构建并打包
node scripts/build.mjs && tar czf neteco-qa-web-dist.tgz -C dist .

# 2. 在 <QA_HOST_IP> 上解压（按版本放目录，current 软链便于回滚）
VER=$(date +%Y%m%d%H%M)
mkdir -p /opt/agent-workspace/web/neteco-qa/releases/$VER
tar xzf neteco-qa-web-dist.tgz -C /opt/agent-workspace/web/neteco-qa/releases/$VER
ln -sfn /opt/agent-workspace/web/neteco-qa/releases/$VER /opt/agent-workspace/web/neteco-qa/current

# 3. nginx
cp deploy/neteco-qa-security-headers.conf /etc/nginx/snippets/
cp deploy/nginx-neteco-qa.conf /etc/nginx/conf.d/neteco-qa.conf   # 按实际修改 listen 和 upstream 端口
nginx -t && systemctl reload nginx

# 4. 验证
curl -sI http://<QA_HOST_IP>/ | head -5
curl -s -X POST http://<QA_HOST_IP>/api/ask -H 'Content-Type: application/json' -d '{"question":""}'
```

注意事项：

- **nginx 的 `proxy_read_timeout`（330 秒）要大于 CodeAgentCLI 的执行超时（300 秒）**，否则长问题会被网关先断开，返回 504。
- **上线顺序要求（后端 → nginx → 前端）**：`deploy/nginx-neteco-qa.conf` 中开启了 `proxy_ignore_client_abort on` 及 `/api/history/turn` 等增量路由，**必须按「1) 升级重启支持 `/api/history/cancel` 的 `ask_server.py` → 2) 更新并 `reload nginx` → 3) 切换前端 `dist/`」顺序执行**（详见 `docs/ask-server-history.md`），既防止点「停止」无法回收后台子进程，也避免新前端命中旧 nginx 路由返回 404。
- 回滚：把 `current` 指回上一个版本即可；若需回滚 `ask_server.py`，请先关闭 nginx 的 `proxy_ignore_client_abort` 并 reload。
- 主机上没有 nginx 时，可以用 `deploy/neteco-qa-web.service`：用 Node 托管 `dist/` 并转发 `/api`。这种方式需要部署整个仓库，因为 `server.mjs` 依赖 `public/js/mock.js`。
- 用 `http://IP` 访问时，浏览器不把页面当作安全上下文，Clipboard API 不可用。复制功能已自动退回 `execCommand('copy')`，不影响使用。

## 隐私与合规说明（按固定 IP 保存历史）

1. **固定 IP 仅作会话便利关联，不等同于身份认证（IP ≠ Auth）**
   - 本功能面向「每台办公 PC 分配固定内网 IP」的研发内网环境，用于解决刷新页面任务丢失及跨浏览器恢复历史问题，**不具备账号鉴权与机密隔离能力**。请勿在提问或补充信息中输入密码、私钥、Token 等敏感凭据。
2. **共用工位、DHCP、VPN 与 NAT 网关场景限制**
   - 若办公网某网段启用了 DHCP 动态租约变更、多人共用一台测试机/公用终端，或通过统一 VPN / NAT 出口网关访问问答主机（导致多人在 `nginx` 侧呈现相同 `$remote_addr`），相同 IP 下将共享对话历史与单并发配额（`429 BUSY_SAME_IP`）。
   - 对于公用终端或 NAT 共享环境，只需在 `config.js` 中设置 `localPersist: false`：本地将仅使用当前标签页 `sessionStorage`（关闭标签页即销毁，且启动时自动清除遗留 `localStorage`），并**默认同步关闭服务端按 IP 历史同步**，防止下一位使用者看到前人的记录。若专人电脑只想关闭服务端同步而保留本机历史，可单独设 `serverHistory: false`。
3. **数据最小化、留存周期与一键清空**
   - 每台客户端 IP 最多保留最近活跃的 **30 条**对话；服务端历史文件权限严格限制为 `0600`，并按 `HISTORY_RETENTION_DAYS`（默认 **30 天**）自动清理过期历史。
   - 用户点击左侧栏「清空」按钮时，将同步清除浏览器 `localStorage`、`sessionStorage`、待同步重试队列以及服务端对应 IP 的全部历史记录。

## 功能范围

- 已实现：默认 / 经典 / 深色三套界面，模块检索范围胶囊，多轮展示与「带上上一轮」源码路径继承，补充文本与链接，分阶段等待计时与远程停止，按固定 IP 增量历史同步与 F5 刷新不断任务，每 IP 并发保护，失败重试与修改，复制答案/代码/路径，安全 Markdown，源码与知识库分组引用展示，窄屏抽屉式侧栏。
- 未实现：文件上传、流式输出、账号登录鉴权（依赖内网访问控制）。
