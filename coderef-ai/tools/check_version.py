# -*- coding: utf-8 -*-
"""版本一致性校验（发布前必跑）：核心 core/version.py 与所有引用处比对。

背景：v5.14.3 起版本号收敛为单一真源 core/version.py。
功能性引用（__init__ / pyproject dynamic / mcp_server）已自动跟随；
文档性快照（README 版本行 / MCP_SETUP 架构图 / CHANGELOG 最新标题）
是 Markdown 静态文本，无法自动更新，本脚本在发布前兜底校验防漂移。

6.X 起的变化：判定层只作为 Host 插件的内嵌内核，5.x 的 README / MCP_SETUP /
docs 已从本仓移除，对外文档在仓库根与插件侧。所以这三个对象可能不存在——
**不存在就跳过并列出**，不判为漂移。否则每次发布都会冒出一条与版本无关的假红灯。

用法：python tools/check_version.py
退出码：0=一致（或无可核对对象）；1=漂移（输出差异清单）
"""
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)


def main() -> int:
    from core.version import __version__ as truth

    issues = []
    checked = []
    skipped = []

    def read_if_exists(*parts):
        """读得到就返回文本，读不到记为「跳过」并返回 None。"""
        path = os.path.join(ROOT, *parts)
        if not os.path.isfile(path):
            skipped.append("/".join(parts))
            return None
        with open(path, encoding="utf-8") as f:
            return f.read()

    # README：首行 "**Version X.Y.Z**"
    readme = read_if_exists("README.md")
    if readme is not None:
        m_readme = re.search(r"\*\*Version\s+(\d+\.\d+\.\d+)\*\*", readme)
        if m_readme is None or m_readme.group(1) != truth:
            found = m_readme.group(1) if m_readme else "（未找到）"
            issues.append(f"README 版本行 {found} ≠ 真源 {truth}")
        else:
            checked.append("README")

    # MCP_SETUP：架构图 "MCP Server (vX.Y.Z, N 个工具)"
    mcp = read_if_exists("MCP_SETUP.md")
    if mcp is not None:
        m_mcp = re.search(r"MCP Server \(v(\d+\.\d+\.\d+),", mcp)
        if m_mcp is None or m_mcp.group(1) != truth:
            found = m_mcp.group(1) if m_mcp else "（未找到）"
            issues.append(f"MCP_SETUP 架构图版本 {found} ≠ 真源 {truth}")
        else:
            checked.append("MCP_SETUP")

    # CHANGELOG 最新区块标题必须含当前版本（取首个 "### v..." 标题直接比对）
    head = read_if_exists("docs", "changelog", "CHANGELOG.md")
    if head is not None:
        latest = re.search(r"^### v(?P<version>\S+)", head, re.MULTILINE)
        if latest is None or latest.group("version") != truth:
            found = latest.group("version") if latest else "（无标题）"
            issues.append(f"CHANGELOG 最新区块标题版本 {found} ≠ 真源 {truth}")
        else:
            checked.append("CHANGELOG")

    if issues:
        print("版本漂移检测失败：")
        for i in issues:
            print(f"  - {i}")
        print(f"提示：真源为 core/version.py（当前 {truth}），请同步上述文档后重跑。")
        return 1

    if skipped:
        print(f"跳过（本仓已无这些文档）：{'、'.join(skipped)}")
    if checked:
        print(f"OK：版本一致（core/version.py == {truth}），已核对：{'、'.join(checked)}")
    else:
        # 仍说「版本一致」：真源只有一个、没有第二处可漂移，这本身就是一致状态。
        print(f"OK：版本一致（core/version.py == {truth}），本仓没有需要核对的版本文档快照。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
