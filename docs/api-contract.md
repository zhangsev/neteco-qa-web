# `/api/ask` 接口约定（前端 ↔ Linux Agent）

> 状态：前端已按本文实现，并用模拟接口验证过。标注「待确认」的条目需要 Linux Agent 回复后定稿。

## 1. 基本约定

| 项 | 约定 |
| --- | --- |
| 地址 | 与页面同源的 `POST /api/ask`，由 nginx 反向代理到问答服务，浏览器不跨域，**不需要 CORS** |
| 请求头 | `Content-Type: application/json`；`Accept: application/json`；`X-Client-Request-ID: web-<32位hex>`（前端每次请求生成一个，重试时重新生成） |
| 请求体 | 默认 `{"question": "..."}`；当服务端开启了 `/api/history` 按 IP 历史同步时，额外附带可选字段 `conversation_id`、`turn_id`、`raw_question`、`context`、`scope`、`retry` |
| 长度 | 前端限制 `question` ≤ 8000 字符（`config.js` 的 `maxQuestionChars`），后端建议 400/413 兜底 |
| 并发 | 同一标签页同一时间只发一个请求；服务端按客户端固定 IP 限制**同一 IP 最多 1 个在途任务**（超出返回 `429 BUSY_SAME_IP`，前端自动切回该在途任务恢复轮询），全局并发超限返回 `429 BUSY` |
| 超时 | 前端请求 300 秒超时，远程轮询恢复最大等待 `timeoutMs + 30s`（330 秒）。建议 CodeAgentCLI 执行超时 ≤ 300 秒，nginx `proxy_read_timeout` 330 秒 |
| 停止与刷新 | 开启 `/api/history` 时，`nginx` 设 `proxy_ignore_client_abort on`，用户按 F5 刷新页面不断开后台 CLI，刷新后前端轮询 `/api/history` 恢复等待；用户点「停止」按钮时显式请求 `POST /api/history/cancel` 终止对应 CLI 进程组 |

### 补充信息与范围提示怎么传

用户选中「范围胶囊」或在「补充信息 / 链接」中填写内容时，前端统一拼进 `question` 尾部的 `补充信息：` 段（绝不污染首行主问题，避免干扰 `kb-workbench` 分词），格式固定为：

```text
<用户问题>

---
补充信息：
模块：<范围提示，未选范围时省略本行>
<用户补充的文本，可能包含链接，每行一个>
```

既未选范围也未填补充信息时，`question` 就是纯 `<用户问题>`。

### 多轮对话

页面可以显示多轮问答，但**每次只提交当前问题**，后端无需也不应维护会话状态。页面会提示用户：追问时要写明上下文，也可以点「带上上一轮」，把上一轮的问题和回答要点填入补充信息。

## 2. 成功响应：HTTP 200

```json
{
  "request_id": "20261121-183024-a1b2c3",
  "answer": "Markdown 文本……",
  "sources": [
    {
      "title": "AlarmForwarder 转发实现",
      "type": "code",
      "repo": "neteco-core",
      "branch": "master",
      "path": "alarm/src/main/java/com/neteco/alarm/AlarmForwarder.java",
      "line_start": 88,
      "line_end": 121,
      "url": "http://git.xxx/neteco-core/blob/master/...#L88-L121",
      "snippet": "可选，几行原文摘录"
    },
    {
      "title": "告警转发设计说明",
      "type": "kb",
      "url": "http://kb-workbench.xxx/doc/123"
    }
  ]
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `request_id` | 建议必填 | 用于排查日志。同时建议在响应头 `X-Request-ID` 中返回；前端优先取 body，其次取响应头 |
| `answer` | **必填**，字符串 | Markdown（GFM：表格、代码块、列表、链接）。缺少该字段时前端按「数据格式不正确」报错 |
| `sources` | 可选 | 数组，可以为空 `[]`。不返回该字段时前端提示「后端未返回出处信息」；返回 `[]` 时提示「本回答没有附带出处」 |

### `sources` 每一项的建议字段（待确认）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `title` | string | 显示标题；缺省时用文件名或 URL |
| `type` | string | `code` / `doc` / `kb` / `web`，显示为「代码 / 文档 / 知识库 / 网页」标签，其他值原样显示 |
| `repo` | string | 仓库名或知识库名 |
| `branch` | string | 分支 / tag / commit，可选 |
| `path` | string | 仓库内相对路径 |
| `line_start` / `line_end` | int | 行号，从 1 开始；只有一行时可只给 `line_start` |
| `url` | string | 可点击链接，**只接受 `http://`、`https://`、`mailto:` 或以 `/` 开头的站内路径**，其他协议会被前端移除并提示 |
| `snippet` | string | 可选摘录，前端截断到 2000 字符，折叠显示 |

既没有 `path` 也没有 `url` 的来源，前端会如实标注「出处不完整」。

**前端已兼容的其他写法**（后端不必刻意迎合，按建议格式输出即可）：

- 别名：`name/label` → title；`repository/project/kb` → repo；`file/file_path/filename` → path；`start_line/line/startLine` 和 `end_line/endLine` → 行号；`lines: "88-121"`、`"L88-L121"`、`[88,121]`、`{start,end}`；`link/href/uri` → url；`kind/source_type` → type；`excerpt/content` → snippet。
- 字符串：`"https://..."`、`"repo:path/to/file:88-121"`、`"path/to/file#L88-L121"`。

## 3. 失败响应：非 2xx

```json
{ "request_id": "20261121-183024-a1b2c3", "error": { "code": "AGENT_TIMEOUT", "message": "回答生成超时，请精简问题后重试。" } }
```

- `error.message` **会原样显示给用户**，请写成用户能看懂的话，不要包含服务器路径、命令行参数、模型名、系统提示词或凭据。
- 前端也兼容 `{"error": "..."}`、`{"message": "..."}`、`{"detail": "..."}`；响应体不是 JSON 时（例如 nginx 的 502 页面），按状态码显示默认文案。
- 后端没有返回 `request_id` 时，前端显示自己的 `X-Client-Request-ID`，便于对照日志。**建议后端在日志中记录这个请求头。**

建议的状态码和错误码：

| HTTP | `error.code` | 场景 | 前端默认文案（无 message 时） |
| --- | --- | --- | --- |
| 400 | `INVALID_QUESTION` | 空问题、JSON 格式错误 | 请求内容无效，请检查问题后重试 |
| 413 | `QUESTION_TOO_LONG` | 超长 | 问题内容过长，请精简后重试 |
| 429 | `BUSY` | 全局并发已满 | 当前提问较多，服务繁忙，请稍后重试 |
| 429 | `BUSY_SAME_IP` | 同一客户端 IP 已有问题正在处理中 | 你有一个问题仍在处理中，请等待完成或先停止（前端收到后会自动刷新 `/api/history` 并切回该任务恢复等待） |
| 500 | `AGENT_FAILED` | CodeAgentCLI 非 0 退出、输出无法解析 | 问答服务返回错误（HTTP 500） |
| 503 | `UNAVAILABLE` | 服务维护、依赖（kb-workbench）不可用 | 问答服务暂不可用，请稍后重试 |
| 504 | `AGENT_TIMEOUT` | CLI 执行超时 | 问答服务处理超时，可以精简问题后重试 |

所有失败都可以重试，前端统一提供「重试」和「修改问题」。

## 4. 安全边界

- 浏览器只调用 `/api/ask`。模型、系统提示词、凭据、CLI 参数、kb-workbench 地址都只在服务器上配置（`/opt/agent-workspace/config/neteco-qa/`），前端代码里没有，也不会接收。
- 前端按安全方式渲染 `answer`：原始 HTML 一律当文本显示，链接只允许上面列出的协议，图片不自动加载（显示为链接），再经 DOMPurify 白名单清洗。后端不需要自行转义 Markdown。
- 页面 CSP 为 `connect-src 'self'`，浏览器无法请求其他地址。

## 5. 联调自查（在 <QA_HOST_IP> 上执行）

```bash
# 直连问答服务（端口以 Linux Agent 实际为准，下面假设 8090）
curl -sS -X POST http://127.0.0.1:8090/api/ask \
  -H 'Content-Type: application/json' -H 'X-Client-Request-ID: web-manual-001' \
  -d '{"question":"SPMS 告警转发的队列满了会怎样？"}' | python3 -m json.tool

# 经 nginx（与浏览器同路径）
curl -sS -i -X POST http://<QA_HOST_IP>/api/ask -H 'Content-Type: application/json' -d '{"question":""}'
# 期望：400 + JSON 错误体 + request_id
```

## 6. 按客户端固定 IP 保存对话历史（可选增强：`/api/history` 增量协议）

内网每台办公 PC 拥有固定 IP，`nginx` 通过 `X-Real-IP: $remote_addr` 将客户端真实 IP 传给本机 `ask_server.py`（并清空 `X-Forwarded-For: ""`）。完整后端实现规范见 `docs/ask-server-history.md`。

前端启动时以 3 秒超时探测 `GET /api/history`（探测期间锁定发送按钮防止竞态）：
- 若返回 `404` 或超时（后端尚未升级）：前端自动回退到本机 `localStorage`（公用电脑配置 `localPersist: false` 时为 `sessionStorage`），且 `POST /api/ask` 仍只发 `{"question": "..."}`，100% 向下兼容。
- 若返回 `200`：自动启用服务端按 IP 增量持久化、「多标签页无损合并」与「F5 刷新不断任务」。

### 6.1 可信客户端 IP 判定（防伪造强约束）

- 后端**仅当直接连接的 TCP 对端地址为本机回环（`127.0.0.1` 或 `::1`）时**，才读取请求头 `X-Real-IP`；直连非回环地址时一律取 `socket` 对端 IP。
- **严禁读取 `X-Forwarded-For`**，防止客户端伪造请求头读取或篡改他人固定 IP 的历史记录。

### 6.2 增量接口定义（禁止整包覆盖）

| 接口 | 请求体 / 参数 | 说明 |
| --- | --- | --- |
| `GET /api/history` | 可选 `?turn=<tid>` | 不带参数返回全量 `{"ip": "10.x.x.x", "active_id": "...", "conversations": [...]}`；带 `?turn=<tid>` 轻量返回单轮状态 `{"ip": "...", "conversation_id": "...", "turn": {...}}` 供恢复轮询使用 |
| `PUT /api/history/turn` | `{"conversation": {id, title, createdAt, updatedAt}, "turn": {...}, "active_id": "...", "retry": false}` | 按 `conversation.id` + `turn.id` 增量新增或更新已完成/失败轮次（**客户端传入 `status: "pending"` 一律忽略**，`pending` 仅由 `/api/ask` 独占写入） |
| `PUT /api/history/active` | `{"active_id": "..."}` | 更新该 IP 当前选中的会话 ID |
| `DELETE /api/history/turn?conv=<cid>&turn=<tid>` | Query 参数 | 删除指定会话中的单个轮次（如「修改问题」重填时） |
| `DELETE /api/history?id=<cid>` | 可选 `id` | 传 `id` 删除单条对话；不传 `id` 清空该 IP 下全部历史对话 |
| `POST /api/history/cancel` | `{"turn_id": "..."}` | 向该 IP 正在运行的对应 CLI 进程组发送信号终止任务，并将该轮标记为 `error`（`kind: "aborted"`） |

> **删除幂等约定**：`DELETE /api/history`、`DELETE /api/history?id=`、`DELETE /api/history/turn` 删除不存在的会话或轮次时也应返回 `200 {"ok": true}`。`404` 仅表示 `/api/history` 接口本身未启用，前端确认接口返回 `404` 后将切换为本机保存。

### 6.3 轮次状态单调优先级（防旧状态倒退覆盖）

服务端在 `PUT /api/history/turn`、后台 `/api/ask` 完成回调及 `POST /api/history/cancel` 写入前，必须执行状态单调校验：
1. **`pending` 状态独占写入**：`PUT /api/history/turn` 只接受终态（`done` / `error`），收到 `status: "pending"` 直接忽略（返回 `{"ok": true, "applied": false}`），防止重试被 `429` 拦截时留下无人执行的假 `pending` 轮次。
2. **已完成态不可逆（`done` 最高优）**：一旦服务端某轮次已是 `status: "done"`，任何 `status: "pending"` 或 `status: "error"`（含取消/超时）请求均不得覆盖该轮次，直接忽略写入并返回当前 `done` 记录。
3. **失败态防误回退**：`/api/ask` 内部将已处于 `status: "error"` 的轮次重新置为 `pending` 时，仅当请求显式携带 `"retry": true` 才允许状态转移。

### 6.4 并发配额与数据留存策略

- **每 IP 并发上限 = 1**：同一固定 IP 同时只允许运行 1 个 `/api/ask` 子进程；重复提交返回 `429` + `{"error": {"code": "BUSY_SAME_IP", "message": "你有一个问题仍在处理中，请等待完成或先停止。", "conversation_id": "<在途会话ID>", "turn_id": "<在途轮次ID>"}}`，前端据此精确切回正在运行的轮次恢复轮询。
- **条数与天数留存上限**：每个 IP 最多保留最近活跃的 **30 条**会话（按 `updatedAt` 淘汰最旧会话）；服务端定期清理超过 `HISTORY_RETENTION_DAYS`（默认 **30 天**）未更新的历史文件，磁盘文件权限固定为 `0600`。

## 7. 待 Linux Agent 确认

1. `sources` 是否采用第 2 节的建议字段；kb-workbench 的结果能否提供 `url`（可点击）或只能提供 `repo + path + 行号`。
2. 问答服务的监听地址和端口（前端部署文件中暂写 `127.0.0.1:8090`）。
3. CLI 超时和全局并发上限的取值，以及超限时返回 429 还是排队等待。
4. `request_id` 的格式，以及是否在日志中记录 `X-Client-Request-ID`。
