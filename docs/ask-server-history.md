# Linux Agent（`ask_server.py`）按固定 IP 历史同步改造与上线指南

本文档面向内网问答主机上的维护工程师或 Linux 侧大模型 Agent，给出与前端 `neteco-qa-web` 完全对齐的 `/api/history` 增量持久化、进程组取消、每 IP 并发限流及上线/回滚操作规范。前端已完成 100% 向下兼容改造，后端按本文改造升级后即可无缝开启「按固定 IP 保存历史 + 按 F5 刷新不断后台任务」。

---

## 1. 核心安全与架构约束（必读）

1. **可信客户端 IP 提取（防伪造）**
   - **仅当 TCP 对端地址（`client_address[0]`）为本机回环（`127.0.0.1`、`::1`、`::ffff:127.0.0.1`）时**，才信任并读取请求头 `X-Real-IP`（由本机 `nginx` 设置为 `$remote_addr`）。
   - 若直连对端不是回环地址，一律忽略所有代理头，直接使用 TCP 对端 IP。
   - **永不读取 `X-Forwarded-For`**，杜绝客户端伪造请求头读取或删除他人 IP 的对话记录。
   - 提取后的 IP 必须经 `ipaddress.ip_address()` 校验合法性（去除 `::ffff:` 前缀）；落盘文件名使用白名单清洗（如将 `:` 替换为 `_`，仅保留 `[0-9a-fA-F._-]`），严防路径穿越。

2. **落盘路径、权限与原子写入**
   - 存储目录：`<DATA_DIR>/history/`（例如 `/opt/agent-workspace/data/neteco-qa/history/`），目录权限 `0700`。
   - 每个 IP 独立一个 JSON 文件：`<DATA_DIR>/history/<safe_ip>.json`，文件权限强制 `0600`。
   - 进程内按 IP 加互斥锁（`threading.Lock` 或 `asyncio.Lock`），写入时先写同目录临时文件 `<safe_ip>.json.tmp.<pid>.<tid>`，设置 `0600`、`flush() + os.fsync()` 后调用 `os.replace()` 原子替换，防止断电或并发读写损坏 JSON。

3. **增量接口与状态单调性（防多标签页互相覆盖、防旧状态回退）**
   - 不提供整包覆盖写接口，仅提供单轮次增量更新 `PUT /api/history/turn`、激活会话切换 `PUT /api/history/active` 及细粒度 `DELETE`。
   - **状态单调保护规则**：
     - 若已存在轮次为 `status == "done"`，拒绝任何 `status != "done"`（如迟到的 `pending`、网络重试、或完成瞬间的 `cancel`）覆盖，直接保留原 `done` 结果。
     - 若已存在轮次为 `status == "error"`，除非请求体显式携带 `"retry": true`，否则拒绝将其回退为 `"pending"`。
   - 每个 IP 最多保留最近活跃的 **30 条**会话（按 `updatedAt` 降序截断）。

4. **每 IP 单并发与子进程组生命周期管理**
   - **每 IP 并发上限 = 1**：同一客户端 IP 若已有在途 `CodeAgentCLI` 子进程，`POST /api/ask` 立即返回 `HTTP 429`：
     ```json
     {"error": {"code": "BUSY_SAME_IP", "message": "你有一个问题仍在处理中，请等待完成或先停止。"}}
     ```
     （前端收到 `429 BUSY_SAME_IP` 后会自动拉取 `/api/history`，切换到该在途对话并恢复等待计时。）
   - **独立进程组启动**：启动 `CodeAgentCLI` 时必须传 `start_new_session=True`（等价于 `os.setsid`），使 CLI 及其派生的所有子进程位于独立进程组中。
   - **F5 刷新不断任务**：当 `nginx` 开启 `proxy_ignore_client_abort on` 或浏览器断开连接导致写响应抛出 `BrokenPipeError` / `ConnectionResetError` 时，`ask_server.py` **不要杀死 CLI 子进程**，而是等 CLI 正常跑完（或超时），将 `answer` 与 `sources` 写入 `<safe_ip>.json`（`status: "done"`），忽略 socket 写入异常即可。
   - **显式停止（`/api/history/cancel`）**：收到 `POST /api/history/cancel`（`{"turn_id": "..."}`）时，校验该 `ip` 当前运行的 `turn_id` 匹配后，调用 `os.killpg(proc.pid, signal.SIGTERM)` 终止整个子进程组（等待 3 秒未退出则补发 `SIGKILL`），并在状态单调保护下将该轮标记为 `status: "error"`（`kind: "aborted"`, `code: "ABORTED"`, `message: "已停止本次请求。"`）。

5. **启动孤儿任务清理与 30 天过期清理**
   - **启动清理**：`ask_server.py` 启动对外监听前，扫描 `<DATA_DIR>/history/*.json`，将所有残留 `status == "pending"` 的轮次统一改为 `status = "error"`，错误信息设为 `"服务重启，请求中断"`（`code = "SERVER_RESTART"`），避免前端恢复轮询后空等 330 秒。
   - **留存周期清理**：读取环境变量 `HISTORY_RETENTION_DAYS`（默认 `30`），服务启动时及后台每 24 小时扫描一次：
     - 若文件最后修改时间超过 `HISTORY_RETENTION_DAYS` 天，直接删除该 `<safe_ip>.json`；
     - 读写单个 IP 文件时，一并剔除 `updatedAt` 距今超过 `HISTORY_RETENTION_DAYS` 天的陈旧会话。

---

## 2. 接口规格速查表

| 方法与路径 | 请求体 / Query | 成功响应（HTTP 200） | 说明 |
| --- | --- | --- | --- |
| `GET /api/history` | 无 | `{"ip": "10.x.x.x", "active_id": "c...", "conversations": [...]}` | 前端启动探测（3s 超时）与轮询恢复 |
| `PUT /api/history/turn` | `{"conversation": {id, title, createdAt, updatedAt}, "turn": {...}, "active_id": "c...", "retry": false}` | `{"ok": true, "applied": true, "turn": {...}}` | 新增或增量更新单个轮次（遵守状态单调性） |
| `PUT /api/history/active` | `{"active_id": "c..."}` | `{"ok": true}` | 记录当前选中的会话 ID |
| `DELETE /api/history/turn` | `?conv=<conv_id>&turn=<turn_id>` | `{"ok": true}` | 删除单轮问答 |
| `DELETE /api/history` | 可选 `?id=<conv_id>` | `{"ok": true}` | 传 `id` 删单条会话；不传清空该 IP 全部记录 |
| `POST /api/history/cancel` | `{"turn_id": "t..."}` | `{"ok": true, "cancelled": true}` | 按进程组终止该 IP 正在执行的对应 CLI 任务 |
| `POST /api/ask` | 原有 `question` + 可选 `conversation_id`, `turn_id`, `raw_question`, `context`, `scope`, `retry` | 原有 `{"request_id", "answer", "sources", ...}`；同 IP 冲突返 `429 BUSY_SAME_IP` | 开始时落盘 `pending`，结束落盘 `done` / `error` |

---

## 3. 参考实现模块（Python 标准库，零第三方依赖）

可将下方代码保存为与 `ask_server.py` 同目录的 `history_store.py`，并在 `ask_server.py` 中直接调用（兼容 `http.server.ThreadingHTTPServer`、`FastAPI/Uvicorn` 或 `aiohttp`）：

```python
# -*- coding: utf-8 -*-
"""按客户端固定 IP 的增量对话历史存储与每 IP 单并发进程组管理器（仅依赖 Python 标准库）。"""

from __future__ import annotations

import ipaddress
import json
import os
import re
import signal
import subprocess
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

MAX_CONVERSATIONS = 30
DEFAULT_RETENTION_DAYS = int(os.getenv("HISTORY_RETENTION_DAYS", "30"))
LOOPBACK_IPS = {"127.0.0.1", "::1"}


def normalize_ip(raw: str) -> Optional[str]:
    if not raw or not isinstance(raw, str):
        return None
    s = raw.strip()
    if s.lower().startswith("::ffff:"):
        s = s[7:]
    try:
        return str(ipaddress.ip_address(s))
    except ValueError:
        return None


def resolve_client_ip(peer_ip: str, headers: Dict[str, str], trust_loopback_proxy: bool = True) -> str:
    """S1：仅当直接连接的 TCP 对端为本机回环时才读取 X-Real-IP；永不读取 X-Forwarded-For。"""
    sock_ip = normalize_ip(peer_ip) or "127.0.0.1"
    if trust_loopback_proxy and sock_ip in LOOPBACK_IPS:
        # 兼容大小写不敏感 header 读取
        x_real_ip = headers.get("X-Real-IP") or headers.get("x-real-ip") or ""
        real_ip = normalize_ip(x_real_ip)
        if real_ip:
            return real_ip
    return sock_ip


def ip_to_filename(ip: str) -> str:
    safe = re.sub(r"[^0-9a-fA-F._-]", "_", ip.replace(":", "_"))
    return f"{safe or 'unknown'}.json"


def can_transition_turn(existing: Optional[Dict[str, Any]], incoming: Dict[str, Any], retry: bool = False) -> bool:
    """S2：状态单调保护——done 永不可被逆转；error 未带 retry=True 不可退回 pending。"""
    if not existing:
        return True
    old_st = existing.get("status")
    new_st = incoming.get("status")
    if old_st == "done" and new_st != "done":
        return False
    if old_st == "error" and new_st == "pending" and not retry:
        return False
    return True


class IpHistoryManager:
    def __init__(self, data_dir: str, retention_days: int = DEFAULT_RETENTION_DAYS) -> None:
        self.history_dir = Path(data_dir) / "history"
        self.history_dir.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(self.history_dir, 0o700)
        except OSError:
            pass
        self.retention_ms = max(1, retention_days) * 86400 * 1000
        self._guard = threading.Lock()
        self._ip_locks: Dict[str, threading.Lock] = {}
        # ip -> {"conv_id": str, "turn_id": str, "proc": subprocess.Popen, "aborted": bool}
        self._running: Dict[str, Dict[str, Any]] = {}
        self._last_cleanup = 0.0

        self.recover_orphan_pending_on_startup()
        self.cleanup_expired_files()

    def _lock_for(self, ip: str) -> threading.Lock:
        with self._guard:
            lock = self._ip_locks.get(ip)
            if lock is None:
                lock = threading.Lock()
                self._ip_locks[ip] = lock
            return lock

    def _path_for(self, ip: str) -> Path:
        return self.history_dir / ip_to_filename(ip)

    def _read_unlocked(self, path: Path) -> Dict[str, Any]:
        if not path.is_file():
            return {"active_id": None, "conversations": []}
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("conversations"), list):
                return {"active_id": data.get("active_id"), "conversations": data["conversations"]}
        except Exception:
            pass
        return {"active_id": None, "conversations": []}

    def _write_unlocked(self, path: Path, record: Dict[str, Any]) -> None:
        now_ms = int(time.time() * 1000)
        cutoff = now_ms - self.retention_ms
        convs = [
            c for c in record.get("conversations", [])
            if isinstance(c, dict) and int(c.get("updatedAt") or now_ms) >= cutoff
        ]
        convs.sort(key=lambda c: int(c.get("updatedAt") or 0), reverse=True)
        convs = convs[:MAX_CONVERSATIONS]
        active_id = record.get("active_id")
        if active_id and not any(c.get("id") == active_id for c in convs):
            active_id = convs[0]["id"] if convs else None
        payload = json.dumps({"active_id": active_id, "conversations": convs}, ensure_ascii=False)

        fd, tmp_name = tempfile.mkstemp(prefix=path.name + ".tmp.", dir=str(self.history_dir))
        try:
            try:
                os.fchmod(fd, 0o600)
            except AttributeError:
                os.chmod(tmp_name, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(payload)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp_name, path)
        finally:
            if os.path.exists(tmp_name):
                try:
                    os.remove(tmp_name)
                except OSError:
                    pass

    def recover_orphan_pending_on_startup(self) -> None:
        """启动时将上次进程退出遗留的 pending 轮次统一置为 error。"""
        for path in self.history_dir.glob("*.json"):
            rec = self._read_unlocked(path)
            changed = False
            for conv in rec.get("conversations", []):
                for turn in conv.get("turns", []):
                    if isinstance(turn, dict) and turn.get("status") == "pending":
                        turn["status"] = "error"
                        turn["error"] = {
                            "kind": "http",
                            "status": 503,
                            "code": "SERVER_RESTART",
                            "message": "服务重启，请求中断",
                            "requestId": "",
                        }
                        changed = True
            if changed:
                self._write_unlocked(path, rec)

    def cleanup_expired_files(self) -> None:
        now = time.time()
        if now - self._last_cleanup < 3600:
            return
        self._last_cleanup = now
        cutoff_sec = now - (self.retention_ms / 1000.0)
        for path in self.history_dir.glob("*.json"):
            try:
                if path.stat().st_mtime < cutoff_sec:
                    path.unlink(missing_ok=True)
            except OSError:
                pass

    def get_history(self, ip: str) -> Dict[str, Any]:
        self.cleanup_expired_files()
        with self._lock_for(ip):
            rec = self._read_unlocked(self._path_for(ip))
            return {"ip": ip, "active_id": rec["active_id"], "conversations": rec["conversations"]}

    def upsert_turn(
        self,
        ip: str,
        conv_meta: Dict[str, Any],
        incoming_turn: Dict[str, Any],
        active_id: Optional[str] = None,
        retry: bool = False,
    ) -> Tuple[bool, Optional[Dict[str, Any]]]:
        cid = str(conv_meta.get("id") or "").strip()
        tid = str(incoming_turn.get("id") or "").strip()
        if not cid or not tid:
            return False, None
        now_ms = int(time.time() * 1000)
        with self._lock_for(ip):
            path = self._path_for(ip)
            rec = self._read_unlocked(path)
            conv = next((c for c in rec["conversations"] if c.get("id") == cid), None)
            if conv is None:
                title = str(conv_meta.get("title") or incoming_turn.get("question") or "新对话").split("\n")[0][:40]
                conv = {
                    "id": cid,
                    "title": title,
                    "createdAt": int(conv_meta.get("createdAt") or now_ms),
                    "updatedAt": int(conv_meta.get("updatedAt") or now_ms),
                    "turns": [],
                }
                rec["conversations"].insert(0, conv)
            elif conv_meta.get("title") and conv_meta.get("title") != "新对话":
                conv["title"] = str(conv_meta["title"])[:40]

            turns = conv.setdefault("turns", [])
            idx = next((i for i, t in enumerate(turns) if t.get("id") == tid), -1)
            if idx < 0:
                created = {"startedAt": now_ms, **incoming_turn}
                turns.append(created)
                conv["updatedAt"] = max(int(conv.get("updatedAt") or 0), int(conv_meta.get("updatedAt") or now_ms))
                if active_id:
                    rec["active_id"] = str(active_id)
                self._write_unlocked(path, rec)
                return True, created

            existing = turns[idx]
            if not can_transition_turn(existing, incoming_turn, retry=retry):
                return False, existing
            merged = {**existing, **incoming_turn}
            turns[idx] = merged
            conv["updatedAt"] = max(int(conv.get("updatedAt") or 0), int(conv_meta.get("updatedAt") or now_ms))
            if active_id:
                rec["active_id"] = str(active_id)
            self._write_unlocked(path, rec)
            return True, merged

    def set_active(self, ip: str, active_id: Optional[str]) -> None:
        if not active_id:
            return
        with self._lock_for(ip):
            path = self._path_for(ip)
            rec = self._read_unlocked(path)
            if any(c.get("id") == active_id for c in rec["conversations"]):
                rec["active_id"] = str(active_id)
                self._write_unlocked(path, rec)

    def delete_conversation(self, ip: str, conv_id: Optional[str]) -> None:
        with self._lock_for(ip):
            path = self._path_for(ip)
            if not conv_id:
                path.unlink(missing_ok=True)
                return
            rec = self._read_unlocked(path)
            rec["conversations"] = [c for c in rec["conversations"] if c.get("id") != conv_id]
            if rec.get("active_id") == conv_id:
                rec["active_id"] = rec["conversations"][0]["id"] if rec["conversations"] else None
            self._write_unlocked(path, rec)

    def delete_turn(self, ip: str, conv_id: str, turn_id: str) -> None:
        if not conv_id or not turn_id:
            return
        with self._lock_for(ip):
            path = self._path_for(ip)
            rec = self._read_unlocked(path)
            conv = next((c for c in rec["conversations"] if c.get("id") == conv_id), None)
            if not conv:
                return
            conv["turns"] = [t for t in conv.get("turns", []) if t.get("id") != turn_id]
            if not conv["turns"]:
                conv["title"] = "新对话"
            conv["updatedAt"] = int(time.time() * 1000)
            self._write_unlocked(path, rec)

    # ---------- S3：每 IP 并发 1 与进程组管理 ----------
    def try_acquire_ip_slot(self, ip: str, conv_id: str, turn_id: str) -> bool:
        with self._guard:
            if ip in self._running:
                return False
            self._running[ip] = {"conv_id": conv_id, "turn_id": turn_id, "proc": None, "aborted": False}
            return True

    def attach_process(self, ip: str, proc: subprocess.Popen) -> bool:
        """绑定 start_new_session=True 启动的 Popen；若绑定前已被用户取消则返回 False。"""
        with self._guard:
            slot = self._running.get(ip)
            if not slot:
                return False
            slot["proc"] = proc
            return not slot["aborted"]

    def is_aborted(self, ip: str, turn_id: str) -> bool:
        with self._guard:
            slot = self._running.get(ip)
            return bool(slot and (not turn_id or slot["turn_id"] == turn_id) and slot["aborted"])

    def release_ip_slot(self, ip: str, turn_id: str) -> None:
        with self._guard:
            slot = self._running.get(ip)
            if slot and (not turn_id or slot["turn_id"] == turn_id):
                self._running.pop(ip, None)

    def cancel_running(self, ip: str, turn_id: str) -> bool:
        with self._guard:
            slot = self._running.get(ip)
            if not slot or (turn_id and slot["turn_id"] != turn_id):
                return False
            slot["aborted"] = True
            proc: Optional[subprocess.Popen] = slot.get("proc")
            conv_id = slot.get("conv_id") or ""
            target_turn_id = slot.get("turn_id") or turn_id

        if proc is not None and proc.poll() is None:
            try:
                pgid = os.getpgid(proc.pid)
                os.killpg(pgid, signal.SIGTERM)
                try:
                    proc.wait(timeout=3.0)
                except subprocess.TimeoutExpired:
                    os.killpg(pgid, signal.SIGKILL)
            except ProcessLookupError:
                pass

        if conv_id and target_turn_id:
            self.upsert_turn(
                ip,
                {"id": conv_id, "updatedAt": int(time.time() * 1000)},
                {
                    "id": target_turn_id,
                    "status": "error",
                    "error": {
                        "kind": "aborted",
                        "status": 0,
                        "code": "ABORTED",
                        "message": "已停止本次请求。",
                        "requestId": "",
                    },
                },
            )
        self.release_ip_slot(ip, target_turn_id)
        return True
```

### `/api/ask` 接入要点示例

```python
# 1. 解析真实客户端 IP
client_ip = resolve_client_ip(self.client_address[0], self.headers, trust_loopback_proxy=True)

conv_id = str(body.get("conversation_id") or "")
turn_id = str(body.get("turn_id") or "")
track_id = turn_id or f"anon-{int(time.time() * 1000)}"

# 2. 每 IP 并发 = 1 检查
if not history_mgr.try_acquire_ip_slot(client_ip, conv_id, track_id):
    return send_json(429, {
        "error": {"code": "BUSY_SAME_IP", "message": "你有一个问题仍在处理中，请等待完成或先停止。"}
    })

started_ms = int(time.time() * 1000)
try:
    if conv_id and turn_id:
        history_mgr.upsert_turn(
            client_ip,
            {"id": conv_id, "title": str(body.get("raw_question") or question)[:40], "updatedAt": started_ms},
            {
                "id": turn_id,
                "question": str(body.get("raw_question") or question),
                "context": str(body.get("context") or ""),
                "scope": body.get("scope"),
                "status": "pending",
                "startedAt": started_ms,
                "error": None,
            },
            active_id=conv_id,
            retry=bool(body.get("retry")),
        )

    # 3. 务必使用 start_new_session=True 启动独立进程组
    proc = subprocess.Popen(
        cli_cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )
    if not history_mgr.attach_process(client_ip, proc):
        # 刚启动即已被 cancel
        os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
        return

    stdout, stderr = proc.communicate(timeout=300)
    # ... 解析 CLI 输出得到 result_payload ...

    if conv_id and turn_id and not history_mgr.is_aborted(client_ip, turn_id):
        history_mgr.upsert_turn(
            client_ip,
            {"id": conv_id, "updatedAt": int(time.time() * 1000)},
            {
                "id": turn_id,
                "status": "done",
                "answer": result_payload["answer"],
                "sources": result_payload.get("sources"),
                "requestId": result_payload.get("request_id", ""),
                "sessionId": result_payload.get("session_id", ""),
                "durationMs": int(time.time() * 1000) - started_ms,
            },
        )

    # 4. 客户端若已按 F5 刷新断开，忽略 BrokenPipeError，结果已安全落盘到 <safe_ip>.json
    try:
        send_json(200, result_payload)
    except (BrokenPipeError, ConnectionResetError):
        pass
finally:
    history_mgr.release_ip_slot(client_ip, track_id)
```

---

## 4. 上线顺序与回滚预案（严格按序执行）

> **核心原则**：`ask_server.py` 必须先于 `nginx` 的 `proxy_ignore_client_abort on` 上线；回滚时必须先关闭 `nginx` 的 `proxy_ignore_client_abort` 再回退 `ask_server.py`。

### 标准上线步骤

1. **升级并重启后端 `ask_server.py`**
   - 部署 `history_store.py` 与更新后的 `ask_server.py`。
   - 重启问答后端服务（如 `systemctl restart neteco-qa-ask` 或执行 `start.sh`）。
   - 本机自检接口已就绪：
     ```bash
     curl -sS -i http://127.0.0.1:18080/api/history
     # 期望：HTTP/1.1 200 OK，返回 {"ip": "127.0.0.1", "active_id": null, "conversations": []}
     ```
2. **部署新版前端静态产物 `dist/`**
   ```bash
   VER=$(date +%Y%m%d%H%M)
   mkdir -p /opt/agent-workspace/web/neteco-qa/releases/$VER
   tar xzf neteco-qa-web-dist.tgz -C /opt/agent-workspace/web/neteco-qa/releases/$VER
   ln -sfn /opt/agent-workspace/web/neteco-qa/releases/$VER /opt/agent-workspace/web/neteco-qa/current
   ```
3. **更新 `nginx` 配置并平滑重载**
   - 同步新版 `deploy/nginx-neteco-qa.conf`（含 `/api/history/turn`、`/api/history/active`、`X-Forwarded-For ""` 及 `proxy_ignore_client_abort on`）。
   - 校验并重载：
     ```bash
     nginx -t && systemctl reload nginx
     ```

### 紧急回滚步骤

1. 若仅需回滚前端页面：将 `/opt/agent-workspace/web/neteco-qa/current` 软链指回上一版本即可。
2. 若需回滚 `ask_server.py` 到无 `/api/history` 的旧版本：
   - **第一步**：先将 `/etc/nginx/conf.d/neteco-qa.conf` 中的 `proxy_ignore_client_abort on;` 改为 `off;` 并执行 `nginx -t && systemctl reload nginx`；
   - **第二步**：再回退并重启旧版 `ask_server.py`（新版前端检测到 `GET /api/history` 返回 404 会自动无感回退到浏览器本机 `localStorage`）。

---

## 5. 上线后 7 项联调验收清单

在 `<QA_HOST_IP>` 上依次执行以下检查，全部通过即为验收合格：

1. **IP 防伪造验证（忽略 `X-Forwarded-For`）**
   ```bash
   curl -sS http://<QA_HOST_IP>/api/history -H 'X-Forwarded-For: 1.2.3.4' -H 'X-Real-IP: 1.2.3.4'
   # 期望：返回的 "ip" 必须是执行机的真实 IP，绝不能是 "1.2.3.4"
   ```
2. **增量写入与权限验证（文件 `0600`）**
   ```bash
   curl -sS -X PUT http://<QA_HOST_IP>/api/history/turn \
     -H 'Content-Type: application/json' \
     -d '{"conversation":{"id":"c-test","title":"测试"},"turn":{"id":"t-1","question":"q1","status":"done","answer":"ok"}}'
   ls -la /opt/agent-workspace/data/neteco-qa/history/
   # 期望：对应 <ip>.json 权限为 -rw------- (0600)
   ```
3. **多标签页并发增量更新不丢数据**
   - 分别以 `conversation.id = "c-tab-a"` 与 `"c-tab-b"` 调用 `PUT /api/history/turn`，再 `GET /api/history`，确认两条会话同时存在。
4. **状态单调保护验证（`done` 不可被覆盖）**
   - 对上面已处于 `status: "done"` 的 `t-1` 发送 `{"conversation":{"id":"c-test"},"turn":{"id":"t-1","status":"pending"}}`，确认响应 `"applied": false` 且 `GET /api/history` 中 `t-1` 仍为 `"done"`。
5. **按 F5 刷新不断任务验证**
   - 在浏览器发起一个耗时问题，等待 3 秒后按 `F5` 刷新页面：确认后台 `CodeAgentCLI` 进程仍在运行，页面自动恢复等待计时并在完成后渲染出完整回答与引用出处。
6. **每 IP 单并发限流（`429 BUSY_SAME_IP`）验证**
   - 在同一台 PC 打开第二个标签页，趁第一个标签页问题仍在执行时提交新问题：确认接口返回 `429 BUSY_SAME_IP`，且第二个标签页自动切换到正在执行的对话恢复等待。
7. **点「停止」按钮回收进程组验证**
   - 发起耗时问题后点击页面「停止」按钮：在服务器上执行 `ps -ef | grep -i codeagent` 确认对应 CLI 及其子进程已在 3 秒内全部退出，无残留进程。
