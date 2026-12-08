# patch 0004 应用记录（阶段四批次 E）

## 备份

- 时间（本地）：2026-11-27 05:20:06 +0800
- 目录：`mods/coderef-ai/.patch-backups/0004/20261127T052006/`
- 文件：
  - `core/dispatcher.py`（原始，LF，23993 bytes）
  - `core/mcp_server.py`（原始，CRLF，76361 bytes）

## 应用

- 应用时间（本地）：2026-11-27 05:20:06 +0800
- 工作目录：`D:/CodeRef-Dsh/mods/coderef-ai`
- 命令：`patch -p1 -t -N < ../coderef-dsh/patches/0004-dispatch-lineage.patch`
- 结果：退出码 0；`core/dispatcher.py` 与 `core/mcp_server.py` 均应用成功。
  `mcp_server.py` 的 hunk #1 在偏移 9 行处成功（工作树与 tarball 基线有少量位移）。
- 应用后 grep：`core/dispatcher.py` 命中 8 处、`core/mcp_server.py` 命中 2 处
  `intent_id` / `work_item_id`（execute 落盘、status/report 读回、mcp 透传）。

## 编译校验

- 命令：`python -m py_compile core/dispatcher.py core/mcp_server.py`
- 结果：退出码 0，无输出。

## diff 校验（工作树 == 备份 + patch）

- 方法：把备份的两个原文件复制到临时目录的 `core/` 下，对临时副本应用同一个 patch
  （`patch -p1 -t -N`），再用 `diff --strip-trailing-cr -u` 与工作树逐文件比较。
- 结果：`core/dispatcher.py` diff 退出码 0；`core/mcp_server.py` diff 退出码 0。
  工作树与"备份 + patch"逐字节一致（仅忽略 CRLF/LF 差异，`mcp_server.py` 原本就是 CRLF）。

## 边界

只透传不校验：内核 `execute()` 只把 `intent_id` / `work_item_id` 写进 task record，
`status()` / `report()` 从 trace 读回放进返回体；`mcp_server` 只把调用方参数传给 `execute()`。
内核不认识 L0/L1/L2，不关联 gov_issue，不改任何既有校验逻辑与五道 guard。
