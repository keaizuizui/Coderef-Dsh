# -*- coding: utf-8 -*-
"""D40 定位开关：给关键路径打时间戳到 stderr 和/或文件。

默认**完全关闭**（不读文件、不打点、零开销），只有设了
`CODEREF_DIAG_TRACE=1` 或 `CODEREF_DIAG_FILE=<路径>` 才输出。

- `CODEREF_DIAG_TRACE=1`：只往 stderr 打（上一轮行为，测试侧 default discards
  stderr 时读不到，见 client.js:28 / index.js:404）。
- `CODEREF_DIAG_FILE=<路径>`：除了 stderr（如果有）还把每行 append 到该文件，
  每行带 PID、每次打开即 flush。测试侧不用接 onStderr，跑完直接 Read 文件。
- `CODEREF_DIAG_FILE=1`（无路径占位值）：写到默认路径
  `cache/mcp_out/diag-trace-<pid>.log`（相对内核 cwd）。

文件写入永远用 try/except 包住，绝不抛异常影响主流程。

    CODEREF_DIAG_TRACE=1 node 独立测试/tools/probe-case-exit.mjs declarations-arch.mjs
    CODEREF_DIAG_TRACE=1 CODEREF_DIAG_FILE=/tmp/diag.log node 独立测试/tools/probe-case-exit.mjs declarations-arch.mjs

输出形状：
    [DIAG +1234.567] arch_verify enter pp=...
    [DIAG +1234.789] arch_verify import done
    ...
文件里每行前缀 `pid=<PID> `。
"""
import os
import sys
import time

_START = time.monotonic()
_PID = os.getpid()

# CODEREF_DIAG_FILE 的占位值：视为「开了文件通道但没给路径」，用默认路径。
_NO_PATH_VALUES = {"1", "true", "yes", "on", "default"}


def _diag_file_path() -> str:
    """返回诊断文件路径；未设置返回空串。"""
    raw = os.environ.get("CODEREF_DIAG_FILE")
    if not raw or not raw.strip():
        return ""
    val = raw.strip()
    if val.lower() in _NO_PATH_VALUES:
        return os.path.join("cache", "mcp_out", f"diag-trace-{_PID}.log")
    return val


def trace(label: str, detail: str = "") -> None:
    """打一条诊断时间戳；两个开关都没设时立即返回（零开销）。"""
    to_stderr = os.environ.get("CODEREF_DIAG_TRACE") == "1"
    path = _diag_file_path()
    if not to_stderr and not path:
        return

    delta = time.monotonic() - _START
    suffix = f" {detail}" if detail else ""
    line = f"[DIAG +{delta:.3f}] {label}{suffix}"
    if to_stderr:
        try:
            print(line, file=sys.stderr, flush=True)
        except Exception:  # noqa: BLE001 —— 诊断永远不能影响主流程
            pass
    if path:
        try:
            parent = os.path.dirname(path)
            if parent:
                os.makedirs(parent, exist_ok=True)
            with open(path, "a", encoding="utf-8") as f:
                f.write(f"pid={_PID} {line}\n")
        except Exception:  # noqa: BLE001 —— 诊断永远不能影响主流程
            pass
