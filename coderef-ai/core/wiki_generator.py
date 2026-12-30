# -*- coding: utf-8 -*-
"""
Wiki Generator —— 面向不懂代码的 AI 辅助开发者的项目 Wiki 生成器

基于 LLM 理解代码语义，生成结构化多文档 Wiki，替代旧版机械 docstring 搬运。
借鉴 ai-codebase-scribe 和 readme-llm-generator 的设计理念。

输出结构：
  docs/wiki/
  ├── README.md           # 项目概述（给老板/同事看的）
  ├── ARCHITECTURE.md     # 架构设计（技术全景）
  ├── INSTALLATION.md     # 安装指南（手把手）
  ├── USAGE.md            # 使用指南（怎么用）
  ├── MODULES/            # 模块详解
  │   ├── _index.md       # 模块索引
  │   ├── core.md         # 核心模块
  │   └── ...             # 每个模块一页
  ├── API.md              # API 文档（如有 Web 框架）
  └── WIKI_INDEX.md       # 导航首页

特性：
- LLM 驱动：让 AI 理解代码语义，而非机械搬运 docstring
- 大仓库支持：>300 文件自动切换采样模式，优先核心文件
- Git Hook 配置：可选安装 post-commit hook 自动更新 wiki
- 通俗语言：面向不懂代码的用户，解释"做什么"而不只是"是什么"

作者: CodeRef Team
版本: v2.0 (升级自 generate_docs)
"""

import os
import re
import ast
import json
import shutil
import subprocess
import hashlib
from datetime import datetime
from typing import Dict, List, Optional, Tuple
from dataclasses import dataclass, field
from concurrent.futures import ThreadPoolExecutor, as_completed
import logging

logger = logging.getLogger(__name__)
# ═══════════════════════════════════════════════════════════════════
# 共享配置常量（自 core/wiki_constants.py 外置，re-export 保持模块符号面）
# ═══════════════════════════════════════════════════════════════════
from core.wiki_constants import (
    BADGE_MD, CITE_IGNORE, CORE_RULES_FILE, DEFAULT_ENTRY_FILES,
    DEFAULT_MIN_FILES, ENTRY_FUNCTION_NAMES, EXCLUDE_DIRS, LARGE_REPO_SAMPLE,
    LARGE_REPO_THRESHOLD, MAX_COLLECT_FILES_PER_MODULE, MAX_CONTEXT_CHARS,
    MAX_ENTRY_DOCS, MAX_FLOW_DOCS, METADATA_MAX_CLASSES,
    METADATA_MAX_FILES, METADATA_MAX_FUNCS, SUBPROJECT_INDICATORS,
    WIKI_AGENT_POINTER_END, WIKI_AGENT_POINTER_START,
    WIKI_BROWSER_MARKERS, WIKI_CODE_EXTS, WIKI_CONFIDENCE_MAP,
    WIKI_EXT_LANGUAGE, WIKI_FRONTEND_EXTS, WIKI_INCREMENTAL_MAX_CHANGED_FILES,
    WIKI_INSTRUCTIONS_FILE, WIKI_INSTRUCTIONS_MAX_CHARS,
    WIKI_LAST_GOOD_DIR, WIKI_LAST_UPDATE_FILE, WIKI_PY_EXTS,
    WIKI_SCRIPT_EXTS, WIKI_SCOPE_NOTE, WIKI_SRC_MARK_PREFIX,
    WIKI_STYLES,
)
# 配置加载机制（随常量外置；本模块保留 _cfg/_settings 符号面，供既有引用兼容）
import core.wiki_constants as _wiki_constants
_cfg = _wiki_constants._cfg
_settings = _wiki_constants._settings

from core.path_key import project_key

# 正文质量门禁（自 core/wiki_text_quality.py 外置，re-export 保持模块符号面）
from core.wiki_text_quality import (
    _HALF_SENTENCE_TAILS, _META_TALK_LINE_EXTRA, _META_TALK_LINE_MARKERS,
    _META_TALK_MARKERS, _META_TALK_MARKERS_EN, _META_TALK_STRONG,
    _ends_half_sentence, _list_item_truncated, _looks_like_meta_talk,
    _looks_truncated, _sanitize_meta_talk, _strip_outer_code_fence,
    _unfenced_text,
)


_FAILED_DOC_PLACEHOLDER = (
    "> ⚠️ 本文档生成失败：模型返回了推理过程或空内容，重试后仍不合格。\n"
    ">\n"
    "> 请重新运行 `coderef_docs` 生成本文档；若持续失败，请检查 LLM 配置与预算。\n"
)

# 单篇文档输出预算：4096 tokens 对 README/OVERVIEW/MODULES 主文档偏紧，
# 长文极易在结尾被切断（5 篇核心文档连续两轮失败）。
# DeepSeek 支持 8192，统一提到该上限；截断重试仍保留两道兜底。
_WIKI_MAX_TOKENS = 8192



# 交叉验证徽章渲染（可选导入：wiki_cross_verify 缺失时降级为空渲染，不阻断生成）
def module_badge_md(status: str) -> str:
    """模块文档顶部徽章区块（与 wiki_cross_verify 同构，防导入失败降级）。"""
    label = {
        "confirmed": "✅ **确证** — 该模块全部符号都在入口管线闭包内，功能确被调用",
        "partial": "🔵 **部分确证** — 部分符号在入口管线内，其余独立/未走主流程",
        "unverified": "🟡 **存疑** — 该模块不在入口管线内（可能动态调用或未走主流程），描述需编程 AI 复核",
        "missing": "🔴 **缺失** — 图谱中找不到该模块，描述无静态铁证背书",
    }.get(status, "")
    if not label:
        return ""
    return (
        "> **静态交叉验证**：" + label + "\n>\n"
        "> 本徽章来自知识图谱调用闭包（确定性铁证），用于核验下方描述的 "
        "「是否真的在流程里被调用」。" + (" 未确证不代表流程错误，只代表需进一步核验。" if status in ("unverified", "missing") else "") + "\n"
    )


# ═══════════════════════════════════════════════════════════════════
# 数据结构
# ═══════════════════════════════════════════════════════════════════

@dataclass
class WikiModule:
    """Wiki 模块信息"""
    name: str
    path: str
    py_files: List[str]
    file_count: int
    is_core: bool = False
    description: str = ""
    # LLM 上下文采样清单（样本）。必须与 py_files / file_count 分开：
    # 采样只决定「喂给模型哪些文件」，绝不能改写真实文件总数，
    # 否则正文会把 302 个文件的模块写成「20 个文件」（外部实测 D-1）。
    sample_files: List[str] = field(default_factory=list)
    # 多语言盘点口径（issue #26）：all_files 为该模块全部代码文件（Python +
    # JS/TS 等），file_count 取它的长度；py_files 仍只含 Python 文件（AST 元数据
    # 来源）。旧构造方式不传 all_files 时自动回退到 py_files。
    all_files: List[str] = field(default_factory=list)
    language_stats: Dict[str, int] = field(default_factory=dict)
    # 前端/界面源码（html/css/vue 等），仅用于「有网页界面」判断，不计入代码文件总数
    frontend_files: List[str] = field(default_factory=list)


@dataclass
class WikiResult:
    """Wiki 生成结果"""
    project_path: str
    project_name: str
    output_dir: str
    wiki_style: str = "comprehensive"
    documents: List[str] = field(default_factory=list)
    module_count: int = 0
    total_files: int = 0
    large_repo: bool = False
    subprojects: List[str] = field(default_factory=list)
    subproject_results: List[Dict] = field(default_factory=list)
    errors: List[str] = field(default_factory=list)
    warnings: List[str] = field(default_factory=list)
    # 多语言盘点结果（issue #26）：扩展名 → 文件数；范围限制披露；聚合工作区标记。
    language_stats: Dict[str, int] = field(default_factory=dict)
    scope_note: str = ""
    aggregate_workspace: bool = False
    frontend_detected: bool = False


# ═══════════════════════════════════════════════════════════════════
# 多级管线元数据结构
# ═══════════════════════════════════════════════════════════════════

@dataclass
class CodeFileMetadata:
    """单文件 AST 元数据（约原代码 5-10% 体积）"""
    rel_path: str
    docstring: str = ""
    classes: List[Dict] = field(default_factory=list)
    functions: List[Dict] = field(default_factory=list)
    imports: List[str] = field(default_factory=list)
    has_main_block: bool = False
    is_entry_point: bool = False
    # 语言标记：python 文件经 AST 解析；其他语言仅计入盘点（issue #26）
    language: str = "python"
    # `if __name__ == "__main__"` 块内直接调用的函数名（真实 CLI 入口识别，
    # issue #28：避免把模块内首个 helper 误当入口）
    main_calls: List[str] = field(default_factory=list)


@dataclass
class ModuleCodeMetadata:
    """模块级的元数据聚合"""
    name: str
    path: str
    files: List[CodeFileMetadata] = field(default_factory=list)
    total_files: int = 0
    language_stats: Dict[str, int] = field(default_factory=dict)


@dataclass
class ProjectCodeMetadata:
    """项目级元数据"""
    project_path: str
    modules: List[ModuleCodeMetadata] = field(default_factory=list)
    total_files: int = 0
    has_web_framework: bool = False
    # 多语言盘点与界面判断（issue #26）
    language_stats: Dict[str, int] = field(default_factory=dict)
    has_frontend_source: bool = False
    frontend_evidence: List[str] = field(default_factory=list)
    non_python_files: int = 0
    scope_note: str = ""
    aggregate_workspace: bool = False
    subproject_dirs: List[str] = field(default_factory=list)



def _count_extensions(files: List[str]) -> Dict[str, int]:
    """按扩展名统计代码文件数（issue #26 多语言盘点）。"""
    stats: Dict[str, int] = {}
    for f in files or []:
        ext = os.path.splitext(f)[1].lower()
        if ext:
            stats[ext] = stats.get(ext, 0) + 1
    return stats


def _module_all_files(mod) -> List[str]:
    """模块的全部代码文件；旧构造方式未填 all_files 时回退 py_files。"""
    return list(getattr(mod, "all_files", None) or getattr(mod, "py_files", []) or [])


def _format_lang_stats(stats: Dict[str, int]) -> str:
    """把扩展名统计渲染成人类可读的语言分布（如 `Python 16、JavaScript 48`）。"""
    if not stats:
        return ""
    order = {ext: i for i, ext in enumerate(
        (".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"))}
    parts = []
    for ext in sorted(stats, key=lambda e: (order.get(e, 99), e)):
        n = stats.get(ext) or 0
        if not n:
            continue
        label = WIKI_EXT_LANGUAGE.get(ext, ext or "其他")
        parts.append(f"{label} {n}")
    return "、".join(parts)


def _merge_lang_stats(stats_list: List[Dict[str, int]]) -> Dict[str, int]:
    """合并多个模块的语言分布统计。"""
    merged: Dict[str, int] = {}
    for stats in stats_list or []:
        for ext, n in (stats or {}).items():
            merged[ext] = merged.get(ext, 0) + int(n or 0)
    return merged


def _has_non_python(stats: Dict[str, int]) -> int:
    """返回非 Python 代码文件数量（范围限制/置信度降级判据）。"""
    return sum(int(n or 0) for ext, n in (stats or {}).items()
               if ext not in WIKI_PY_EXTS)


def _whitelist_exclude_dirs(project_path: str) -> List[str]:
    """读取 whitelist 中的 dir 条目（目录级排除，备份/镜像目录不污染 wiki 生成）。

    与 arch_gap_analyzer._whitelist_exclude_dirs 同源；延迟 import pipeline_runner
    避免模块级循环依赖。
    """
    try:
        from core.pipeline_runner import whitelist_list
        return [e["dir"] for e in whitelist_list(project_path) if e.get("dir")]
    except Exception:  # pragma: no cover
        return []


def _is_wl_excluded(path: str, project_path: str, exclude_dirs: List[str]) -> bool:
    """判断 path（目录/文件）是否位于 whitelist 排除目录下（复用图谱排除口径）。"""
    if not exclude_dirs:
        return False
    from core.code_knowledge_graph import _is_excluded_path
    return _is_excluded_path(path, project_path, exclude_dirs)



# ═══════════════════════════════════════════════════════════════════
# _WikiGitMixin：git 集成 / 增量更新（R1 增量同步 / R3 证据锚定与 Last-good 门控）
# ═══════════════════════════════════════════════════════════════════
class _WikiGitMixin:
    def _decide_incremental(self, output_dir: str, project_path: str, result: WikiResult):
        """阶段 1（R1）：增量同步判定，返回 (git_bin, incremental_mode, changed_files)。

        存在上次状态 + git 可用 + 变更文件数在阈值内 → 增量；
        无 git 环境 / 无上次状态 / 变更过多时优雅降级为全量生成，不抛异常。
        """
        incremental_mode = False
        changed_files: List[str] = []
        git_bin = self._git_bin()
        if git_bin:
            last_state = self._load_last_update(output_dir)
            if last_state and last_state.get("gitHead"):
                changed = self._git_changed_files(git_bin, project_path, last_state["gitHead"])
                if changed is None:
                    result.warnings.append("无法读取 git 变更记录，本次采用全量生成。")
                elif len(changed) <= WIKI_INCREMENTAL_MAX_CHANGED_FILES:
                    incremental_mode = True
                    changed_files = changed
                else:
                    result.warnings.append(
                        f"变更文件数 {len(changed)} 超过增量阈值 "
                        f"{WIKI_INCREMENTAL_MAX_CHANGED_FILES}，本次采用全量重建。")
        else:
            result.warnings.append("未检测到 git 环境，增量同步不可用，本次采用全量生成。")
        return git_bin, incremental_mode, changed_files


    def _git_bin(self) -> Optional[str]:
        """探测 git 可执行文件路径（参考 operation_memory 的做法）。

        先在 PATH 中查找；找不到再在常见便携根探测（PortableGit 等不在 PATH 的
        便携包，Windows 上很常见）。仍找不到返回 None，调用方据此降级为全量生成。
        """
        try:
            p = shutil.which("git")
            if p:
                return os.path.abspath(p)
        except Exception:
            # git 探测失败时继续尝试便携根
            pass
        # 便携根探测：复用 operation_memory 的便携根 / bin 子目录配置
        try:
            import glob
            roots = getattr(_settings, "OMEM_ENV_TOOL_ROOTS", ()) if _settings else ()
            if _settings and hasattr(_settings, "omem_extra_tool_roots"):
                roots = tuple(roots) + tuple(_settings.omem_extra_tool_roots())
            subdirs = getattr(_settings, "OMEM_ENV_TOOL_BIN_SUBDIRS",
                              ("bin", "cmd", "mingw64/bin", "usr/bin")) if _settings else ("bin", "cmd")
            for root_pat in roots:
                try:
                    matches = glob.glob(os.path.expanduser(root_pat))
                except Exception:
                    # glob 模式异常时跳过该根
                    continue
                for root in matches:
                    if not os.path.isdir(root):
                        continue
                    for sub in subdirs:
                        cand = os.path.join(root, sub.replace("/", os.sep), "git.exe")
                        if os.path.isfile(cand):
                            return os.path.abspath(cand)
        except Exception:
            # 便携根探测整体失败时返回 None，走无 git 降级
            pass
        return None


    def _git_head(self, git_bin: str, project_path: str) -> Optional[str]:
        """返回当前 HEAD 短哈希；非 git 仓库或命令失败返回 None。"""
        try:
            out = subprocess.run(
                [git_bin, "rev-parse", "--short", "HEAD"],
                cwd=project_path, capture_output=True, text=True, timeout=15,
                stdin=subprocess.DEVNULL,
            )
            if out.returncode == 0:
                return out.stdout.strip() or None
        except Exception as e:
            logger.warning(f"获取 git HEAD 失败，跳过版本标注: {e}")
        return None


    def _git_last_commit(self, git_bin: str, project_path: str, file_path: str) -> str:
        """返回某文件最近一次提交的短哈希；失败返回空串（调用方据此降级）。"""
        try:
            out = subprocess.run(
                [git_bin, "log", "-1", "--format=%h", "--", file_path],
                cwd=project_path, capture_output=True, text=True, timeout=15,
                stdin=subprocess.DEVNULL,
            )
            if out.returncode == 0:
                return out.stdout.strip() or ""
        except Exception as e:
            logger.warning(f"获取文件最近提交哈希失败: {e}")
        return ""


    def _git_changed_files(self, git_bin: str, project_path: str,
                           last_head: str) -> Optional[List[str]]:
        """返回 last_head..HEAD 之间的变更文件相对路径列表。

        非 git 仓库 / last_head 无效 / 命令失败返回 None（调用方降级全量）。
        已提交变更（last_head..HEAD）与工作区未提交变更（git status）一并纳入，
        否则开发者在改动文件但尚未 commit 时增量同步会漏掉这些模块。
        """
        try:
            files = []
            # 1. 已提交变更
            out = subprocess.run(
                [git_bin, "log", f"{last_head}..HEAD", "--name-only", "--pretty=format:"],
                cwd=project_path, capture_output=True, text=True, timeout=30,
                stdin=subprocess.DEVNULL,
            )
            if out.returncode != 0:
                return None
            for line in out.stdout.splitlines():
                line = line.strip()
                if line and line not in files:
                    files.append(line)
            # 2. 工作区未提交变更（已跟踪文件的修改，以及新增/删除/重命名）
            #    status --porcelain 第二列为路径，支持包含空格/特殊字符的路径
            st = subprocess.run(
                [git_bin, "status", "--porcelain", "--untracked-files=no"],
                cwd=project_path, capture_output=True, text=True, timeout=30,
                stdin=subprocess.DEVNULL,
            )
            if st.returncode == 0:
                for line in st.stdout.splitlines():
                    if len(line) < 4:
                        continue
                    rel = line[3:].strip()
                    # 重命名 "R old -> new" 取新路径
                    if " -> " in rel:
                        rel = rel.split(" -> ", 1)[1]
                    rel = rel.strip('"')
                    if rel and rel not in files:
                        files.append(rel)
            return files
        except Exception as e:
            logger.warning(f"解析 git ls-files 输出失败，回退全量扫描: {e}")
            return None


    def _load_last_update(self, output_dir: str) -> Optional[dict]:
        """读取增量同步状态文件 .last-update.json；不存在或损坏返回 None。"""
        path = os.path.join(output_dir, WIKI_LAST_UPDATE_FILE)
        try:
            with open(path, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception as e:
            logger.warning(f"读取增量状态文件失败，将全量生成: {e}")
            return None


    def _save_last_update(self, output_dir: str, git_head: Optional[str],
                          doc_count: int) -> None:
        """写增量同步状态文件（当前 HEAD、更新时间、文档数）；失败静默。"""
        path = os.path.join(output_dir, WIKI_LAST_UPDATE_FILE)
        data = {
            "gitHead": git_head,
            "updatedAt": datetime.now().isoformat(timespec="seconds"),
            "docCount": doc_count,
        }
        try:
            with open(path, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False, indent=2)
        except Exception as e:
            logger.warning(f"写入增量状态文件失败，下次将全量生成: {e}")


    def _incremental_update(self, project_path: str, output_dir: str,
                            changed_files: List[str], wiki_style: str,
                            cross_verify: bool, cross_entry_spec: str,
                            result: WikiResult, progress_cb=None) -> List[str]:
        """R1 增量同步：只重新生成受影响模块的 MODULES 文档，全局文档按需重建。

        调用方已判定变更文件数在阈值内；本方法对比变更文件所属模块，
        仅对受影响模块重新生成模块文档；全局文档（README/ARCHITECTURE 等）
        在存在代码变更时重新生成。无 git 环境时调用方已降级为全量，不会进入本方法。
        """
        project_name = os.path.basename(project_path)
        modules = self._discover_modules(project_path)
        result.total_files = sum(m.file_count for m in modules)
        if not modules:
            result.errors.append("未发现任何可识别的代码模块（支持 .py/.js/.mjs/.cjs/.ts/.tsx/.jsx）")
            return []
        result.language_stats = _merge_lang_stats(
            [m.language_stats for m in modules])
        subprojects = self._discover_subprojects(project_path)
        self._subproject_dirs = list(subprojects)
        # 聚合工作区判定与全量路径保持一致
        root_has_code = False
        try:
            for entry in os.scandir(project_path):
                if entry.is_file() and not entry.name.startswith(("_", ".")):
                    if os.path.splitext(entry.name)[1].lower() in WIKI_CODE_EXTS:
                        root_has_code = True
                        break
        except OSError:
            root_has_code = False
        self._aggregate_workspace = (not root_has_code) and len(subprojects) >= 2
        result.aggregate_workspace = self._aggregate_workspace
        if _has_non_python(result.language_stats):
            result.scope_note = WIKI_SCOPE_NOTE
            result.warnings.append(f"范围限制：{WIKI_SCOPE_NOTE}。")
        if result.total_files > self.LARGE_REPO_THRESHOLD:
            result.large_repo = True
            modules = self._sample_large_repo(modules)

        # 计算受影响模块：变更文件（相对路径）按所在模块目录归属。
        # 用模块目录路径匹配而非 py_files 成员，避免大仓库采样后被排除/采样的
        # 模块失真（其变更仍正确归属到目录所属模块）。
        changed_set = {os.path.normpath(c) for c in changed_files}
        affected = set()
        for mod in modules:
            try:
                mod_rel = os.path.normpath(os.path.relpath(mod.path, project_path))
            except ValueError:
                # relpath 失败（跨盘符）时跳过该模块
                continue
            for rel in changed_set:
                # 多语言代码文件的变更同样归属模块（issue #26）
                if os.path.splitext(rel)[1].lower() not in WIKI_CODE_EXTS:
                    continue
                parent = os.path.normpath(os.path.dirname(rel)) or "."
                if mod.name == "root":
                    # root 伪模块只接收项目根下的直接 .py 文件
                    if parent == ".":
                        affected.add(mod.name)
                elif parent == mod_rel or parent.startswith(mod_rel + os.sep):
                    affected.add(mod.name)

        # INSTRUCTIONS.md（项目根，R6）影响全部文档：其变更须全局失效 MODULES，
        # 否则只改指令不改代码时受影响模块集为空，指令变更不会生效。
        if WIKI_INSTRUCTIONS_FILE in changed_set:
            affected.update(m.name for m in modules)

        # Stage 1: 全量 AST 元数据（无 LLM，成本低）。
        # 增量路径下变更文件已改动，缓存的元数据必然过时 → 跳过缓存重扫。
        code_metadata = self._build_code_metadata(modules, project_path,
                                                  skip_cache=bool(changed_files))
        if result.large_repo:
            code_metadata = self._sample_metadata(code_metadata)

        # Stage 2: 受影响模块的描述必须重算（invalidate 失效其缓存），其余复用缓存
        module_descriptions = self._generate_module_descriptions(
            code_metadata, wiki_style, invalidate=sorted(affected))

        # Stage 2.5: 静态交叉验证（可选，熔断降级）
        cross_badges = {}
        if cross_verify:
            cross_badges = self._cross_verify_modules(
                project_path, modules, cross_entry_spec)

        # 只重新生成受影响模块的 MODULES 文档（跳过全局文档）
        docs = self._generate_all_documents(
            project_name, modules, code_metadata, module_descriptions,
            output_dir, result, cross_badges,
            affected_modules=sorted(affected),
            skip_global=True,
            progress_cb=progress_cb,
        )

        # 全局文档：存在代码变更时重建（README/ARCHITECTURE 等描述可能过时）
        if changed_files:
            cite_warnings: List[str] = []
            global_docs = self._generate_global_docs(
                project_name, modules, code_metadata, module_descriptions,
                output_dir, result, cite_warnings,
            )
            docs.extend(global_docs)
            if cite_warnings:
                result.warnings.extend(cite_warnings)

        # 清理已删除/改名模块的残留 MODULES/*.md（增量路径下的孤儿文档）
        self._prune_stale_module_docs(output_dir, modules)

        return docs


    def _prune_stale_module_docs(self, output_dir: str,
                                 modules: List[WikiModule]) -> None:
        """增量同步：删除当前模块已不存在（删除/改名/清空）的 MODULES/*.md，
        避免增量重生成后残留过期模块文档；索引 _index.md 始终保留。"""
        modules_dir = os.path.join(output_dir, "MODULES")
        if not os.path.isdir(modules_dir):
            return
        keep = {m.name for m in modules}
        try:
            for entry in os.scandir(modules_dir):
                if not entry.is_file() or not entry.name.endswith(".md"):
                    continue
                base = entry.name[:-3]
                if base == "_index" or base in keep:
                    continue
                try:
                    os.remove(entry.path)
                except OSError:
                    # 过期文档删除尽力而为
                    pass
        except OSError:
            # 目录扫描失败时跳过清理
            pass


    def _anchor_evidence(self, confirmed: List[str], project_path: str,
                         git_bin: Optional[str] = None) -> List[str]:
        """R3 证据锚定：把交叉验证 confirmed 符号锚定到 Git 文件+行号+commit。

        输入格式（来自 _cross_verify_modules）：`func@file.py:line`；
        输出格式：`SRC n: file.py:line (commit)`（n 为序号）。
        无 git 时降级为 `file.py:line` 不带 commit。

        性能/正确性：
        - 用相对项目根的路径做 pathspec（`git log -- <rel>`），避免裸文件名在
          非根目录匹配不到（file_base 只给了 basename）。
        - 每个不同文件只 spawn 一次 git（按 rel 缓存 commit），避免同一文件
          被多个 confirmed 符号重复触发 git 进程。
        """
        git_bin = git_bin or self._git_bin()
        commit_cache: Dict[str, str] = {}
        anchors = []
        for i, item in enumerate(confirmed or [], 1):
            m = re.match(r"^(.*)@(.+):(\d+)$", item.strip())
            if not m:
                continue
            file_path, line = m.group(2), m.group(3)
            # 归一为相对项目根的路径；已经是相对/绝对路径则原样，避免 pathspec 失配
            rel = self._to_repo_rel(project_path, file_path)
            commit = commit_cache.get(rel, "")
            if not commit and git_bin and project_path:
                commit = self._git_last_commit(git_bin, project_path, rel)
                commit_cache[rel] = commit or ""
            if commit:
                anchors.append(
                    f"{WIKI_SRC_MARK_PREFIX} {i}: {file_path}:{line} ({commit})")
            else:
                anchors.append(f"{WIKI_SRC_MARK_PREFIX} {i}: {file_path}:{line}")
        return anchors


    def _save_last_good(self, output_dir: str) -> None:
        """R3 Last-good 门控：把当前 wiki 输出目录整体备份到同级隐藏目录。

        备份放在输出目录的同级目录（`<输出目录>.<last-good后缀>`），而不是输出
        目录内部，避免 docs_read / _count_md 递归枚举输出目录时把备份里的文档
        重复统计（Last-good 是门控产物，不应进 Wiki 维度计数）。拷贝时忽略
        嵌套的 Last-good 目录，防止把上次备份一起带进新备份。
        先删旧备份再复制，避免残留旧文件；失败静默（备份是增强项，不阻断主流程）。
        """
        absp = os.path.abspath(output_dir)
        dst = os.path.join(os.path.dirname(absp),
                           os.path.basename(absp) + WIKI_LAST_GOOD_DIR)
        try:
            if os.path.exists(dst):
                shutil.rmtree(dst)
            shutil.copytree(
                output_dir, dst,
                ignore=shutil.ignore_patterns(WIKI_LAST_GOOD_DIR))
        except Exception as e:
            logger.warning(f"写入 last-good 备份失败，忽略: {e}")



# ═══════════════════════════════════════════════════════════════════
# _WikiMetaMixin：元数据 / 模块发现（采样、AST 元数据、缓存、核心规则）
# ═══════════════════════════════════════════════════════════════════
class _WikiMetaMixin:
    def _load_core_rules(self, project_path: str) -> dict:
        """加载核心模块判定规则（默认值 + 配置文件覆盖）"""
        rules = {
            "entry_files": list(self.DEFAULT_ENTRY_FILES),
            "core_names": [],
            "min_files": self.DEFAULT_MIN_FILES,
        }
        path = self._core_rules_path(project_path)
        if os.path.exists(path):
            try:
                with open(path, "r", encoding="utf-8") as f:
                    saved = json.load(f)
                if "entry_files" in saved:
                    rules["entry_files"] = saved["entry_files"]
                if "core_names" in saved:
                    rules["core_names"] = saved["core_names"]
                if "min_files" in saved:
                    rules["min_files"] = saved["min_files"]
            except Exception as e:
                logger.warning(f"加载入口规则缓存失败，使用默认规则: {e}")
        return rules


    def _generate_prepare(self, project_path: str, output_dir: str, wiki_style: str):
        """阶段 0：路径标准化、风格校验、输出目录准备与 WikiResult 构造。

        返回 (result, project_path, project_name, output_dir, wiki_style, llm_ready)；
        llm_ready=False 表示 LLM 不可用（硬阻断），调用方应直接返回 result。
        """
        project_path = os.path.abspath(project_path)
        project_name = os.path.basename(project_path)

        # 验证风格参数
        if wiki_style not in self.WIKI_STYLES:
            wiki_style = "comprehensive"

        if not output_dir:
            output_dir = os.path.join(project_path, "docs", "wiki")
        else:
            # P1 修复：pipeline_runner._wiki 在调用方未指定 output_dir 时，会默认传入
            # cwd 侧路径 {CodeRef安装目录}/txt（而非 project_path 侧），导致多个项目
            # 共用同一输出目录、文档互相覆盖/残留（OVERVIEW 描述他项目、audit 报缺
            # docs/）。识别该默认路径并纠正为 project_path 侧默认输出，保证文档归属
            # 严格跟随当前 project_path。
            _install_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
            _default_txt = os.path.join(_install_dir, "txt")
            if os.path.normcase(os.path.abspath(output_dir)) == os.path.normcase(
                    os.path.abspath(_default_txt)):
                output_dir = os.path.join(project_path, "docs", "wiki")

        os.makedirs(output_dir, exist_ok=True)
        os.makedirs(os.path.join(output_dir, "MODULES"), exist_ok=True)

        result = WikiResult(
            project_path=project_path,
            project_name=project_name,
            output_dir=output_dir,
            wiki_style=wiki_style,
        )

        # 硬阻断：Wiki 人话文档依赖 LLM 才能产出，LLM 不可用时直接明确告知，
        # 不跑完整流程、不产出任何降级/占位内容，避免把"未生成"伪装成"已成功"。
        # 审计/知识图谱等确定性分析不受影响（由外层管线独立调度）。
        if not self.llm.is_available():
            result.errors.append(
                "Wiki 文档生成需要 LLM，但当前未配置有效的 API Key。"
                "请在配置面板填写 API Key 后再运行 coderef_docs。"
                "（审计、知识图谱等确定性分析不受影响，可正常使用）"
            )
            return result, project_path, project_name, output_dir, wiki_style, False

        # R10: 每轮生成重新获得完整 LLM 调用额度，避免实例复用后永久被预算拒绝
        try:
            self.llm.reset_budget()
        except Exception as e:
            result.warnings.append(
                f"重置 LLM 调用预算失败：{e}；本次生成可能在预算用尽后拒绝 LLM 调用")

        # R6: 用户授权层（INSTRUCTIONS.md，只读不重写，内容注入 LLM system prompt）
        self._instructions = self._load_instructions(project_path)
        return result, project_path, project_name, output_dir, wiki_style, True


    def _ensure_wl_exclude(self, project_path: str) -> None:
        """按项目路径惰性加载 whitelist 排除（切换项目时重新加载，不复用旧排除）。"""
        if self._wl_exclude_loaded and self._wl_exclude_path == project_path:
            return
        self._wl_exclude_dirs = _whitelist_exclude_dirs(project_path)
        self._wl_exclude_path = project_path
        self._wl_exclude_loaded = True


    def _discover_modules(self, project_path: str) -> List[WikiModule]:
        """发现项目中的模块（多语言盘点口径，issue #26）。

        旧实现只认 `.py`：混合 Node/JS 工作区被写成「16 个 Python 文件、
        1 个模块、没有网页界面」。现在按 WIKI_CODE_EXTS（.py/.js/.mjs/.cjs/
        .ts/.tsx/.jsx）盘点全部代码文件；py_files 仍只存 Python 文件供 AST
        级元数据使用，all_files/file_count/language_stats 反映真实盘点结果。
        """
        modules = []

        # 先检查根目录下的代码文件（多语言；下划线/点开头视为内部/隐藏文件）
        root_code_files, root_frontend = [], []
        for entry in os.scandir(project_path):
            if not entry.is_file():
                continue
            if entry.name.startswith(("_", ".")):
                continue
            ext = os.path.splitext(entry.name)[1].lower()
            if ext in WIKI_CODE_EXTS:
                root_code_files.append(entry.path)
            elif ext in WIKI_FRONTEND_EXTS:
                root_frontend.append(entry.path)

        if root_code_files:
            root_py = [f for f in root_code_files if f.lower().endswith(".py")]
            modules.append(WikiModule(
                name="root",
                path=project_path,
                py_files=root_py,
                file_count=len(root_code_files),
                is_core=True,
                all_files=root_code_files,
                language_stats=_count_extensions(root_code_files),
                frontend_files=root_frontend,
            ))

        # 再检查子目录（含只有 JS/TS 的 Node 模块目录）
        self._ensure_wl_exclude(project_path)
        core_rules = self._load_core_rules(project_path)
        entry_files = core_rules.get("entry_files", self.DEFAULT_ENTRY_FILES)
        core_names = core_rules.get("core_names", [])
        min_files = core_rules.get("min_files", self.DEFAULT_MIN_FILES)
        for entry in os.scandir(project_path):
            if not entry.is_dir():
                continue
            if entry.name.startswith(".") or entry.name.startswith("_"):
                continue
            if entry.name in self.EXCLUDE_DIRS:
                continue
            if _is_wl_excluded(entry.path, project_path, self._wl_exclude_dirs):
                continue
            if entry.name.startswith(("Python3.", "Python2.", "pypy", ".git")):
                continue

            code_files = self._collect_code_files(entry.path, project_path)
            if code_files:
                py_files = [f for f in code_files if f.lower().endswith(".py")]
                frontend = self._collect_frontend_files(entry.path, project_path)
                has_package_json = os.path.isfile(
                    os.path.join(entry.path, "package.json"))
                # 判断是否核心模块：
                # 1. 模块名在 AI 指定的 core_names 中
                # 2. 包含入口文件（可配置列表）
                # 3. Node 包（含 package.json）
                # 4. 文件数量 >= min_files 阈值（按全部语言代码文件计）
                is_core = (
                    entry.name in core_names or
                    any(os.path.basename(f) in entry_files for f in code_files) or
                    has_package_json or
                    len(code_files) >= min_files
                )
                modules.append(WikiModule(
                    name=entry.name,
                    path=entry.path,
                    py_files=py_files,
                    file_count=len(code_files),
                    is_core=is_core,
                    all_files=code_files,
                    language_stats=_count_extensions(code_files),
                    frontend_files=frontend,
                ))

        return modules


    def _collect_py_files(self, dir_path: str, project_path: str = None) -> List[str]:
        """收集目录下的 Python 文件"""
        base = project_path or os.path.dirname(dir_path)
        self._ensure_wl_exclude(base)
        py_files = []
        for root, dirs, files in os.walk(dir_path):
            dirs[:] = [d for d in dirs
                       if not d.startswith(".")
                       and d not in self.EXCLUDE_DIRS
                       and not _is_wl_excluded(os.path.join(root, d), base,
                                               self._wl_exclude_dirs)]
            for f in files:
                if f.endswith(".py") and not f.startswith("_"):
                    py_files.append(os.path.join(root, f))
            if len(py_files) > self.MAX_COLLECT_FILES_PER_MODULE:
                break
        return py_files


    def _collect_code_files(self, dir_path: str,
                            project_path: str = None) -> List[str]:
        """收集目录下全部语言的代码文件（WIKI_CODE_EXTS，issue #26）。

        与 _collect_py_files 同样的目录排除口径（EXCLUDE_DIRS + whitelist），
        并额外跳过隐藏文件与 Python 下划线内部文件（保持旧 Python 行为）。
        """
        base = project_path or os.path.dirname(dir_path)
        self._ensure_wl_exclude(base)
        code_files = []
        for root, dirs, files in os.walk(dir_path):
            dirs[:] = [d for d in dirs
                       if not d.startswith(".")
                       and d not in self.EXCLUDE_DIRS
                       and not _is_wl_excluded(os.path.join(root, d), base,
                                               self._wl_exclude_dirs)]
            for f in files:
                if f.startswith("."):
                    continue
                ext = os.path.splitext(f)[1].lower()
                if ext not in WIKI_CODE_EXTS:
                    continue
                if ext in WIKI_PY_EXTS and f.startswith("_"):
                    continue
                code_files.append(os.path.join(root, f))
            if len(code_files) > self.MAX_COLLECT_FILES_PER_MODULE:
                break
        return code_files


    def _collect_frontend_files(self, dir_path: str,
                                project_path: str = None) -> List[str]:
        """收集目录下的前端/界面源码（html/css/vue/svelte 等，仅用于界面判断）。"""
        base = project_path or os.path.dirname(dir_path)
        self._ensure_wl_exclude(base)
        out = []
        for root, dirs, files in os.walk(dir_path):
            dirs[:] = [d for d in dirs
                       if not d.startswith(".")
                       and d not in self.EXCLUDE_DIRS
                       and not _is_wl_excluded(os.path.join(root, d), base,
                                               self._wl_exclude_dirs)]
            for f in files:
                if f.startswith("."):
                    continue
                if os.path.splitext(f)[1].lower() in WIKI_FRONTEND_EXTS:
                    out.append(os.path.join(root, f))
            if len(out) > self.MAX_COLLECT_FILES_PER_MODULE:
                break
        return out


    def _discover_subprojects(self, project_path: str) -> List[str]:
        """发现大项目中的子项目（monorepo 支持）

        检测子目录中是否包含独立的依赖文件（requirements.txt /
        pyproject.toml / setup.py / package.json / pnpm-workspace.yaml），
        如果有则视为独立子项目。限定深度为 2 层，避免过度递归。
        """
        subprojects = []
        max_depth = 2

        def _scan(dir_path: str, depth: int):
            if depth > max_depth:
                return
            try:
                for entry in os.scandir(dir_path):
                    if not entry.is_dir():
                        continue
                    if entry.name.startswith(".") or entry.name.startswith("_"):
                        continue
                    if entry.name in self.EXCLUDE_DIRS:
                        continue

                    # 检查是否为子项目
                    for indicator in self.SUBPROJECT_INDICATORS:
                        if os.path.isfile(os.path.join(entry.path, indicator)):
                            subprojects.append(entry.path)
                            break
                    else:
                        # 不是子项目，继续深入
                        _scan(entry.path, depth + 1)
            except PermissionError:
                # 无权限目录跳过
                pass

        _scan(project_path, 1)
        return subprojects


    def _apply_meta_scope(self, meta: ProjectCodeMetadata) -> None:
        """把多语言范围限制/聚合工作区标记同步进元数据（issue #26）。"""
        if meta is None:
            return
        if not getattr(meta, "scope_note", "") and getattr(meta, "non_python_files", 0):
            meta.scope_note = WIKI_SCOPE_NOTE
        if getattr(self, "_aggregate_workspace", False):
            meta.aggregate_workspace = True
        if getattr(self, "_subproject_dirs", None):
            meta.subproject_dirs = list(self._subproject_dirs)


    def _coderef_cache_dir(self) -> str:
        """返回 CodeRef 自身的 cache 目录（用于存元数据，不污染目标项目）"""
        script_dir = os.path.dirname(os.path.abspath(__file__))
        cache_dir = os.path.join(os.path.dirname(script_dir), "cache", "wiki_cache")
        os.makedirs(cache_dir, exist_ok=True)
        return cache_dir


    def _project_cache_path(self, project_path: str) -> str:
        """返回某项目的 cache 子目录"""
        h = hashlib.md5(project_key(project_path).encode("utf-8")).hexdigest()[:8]
        p = os.path.join(self._coderef_cache_dir(), h)
        os.makedirs(p, exist_ok=True)
        return p


    def _build_code_metadata(self, modules: List[WikiModule], project_path: str,
                             skip_cache: bool = False) -> ProjectCodeMetadata:
        """Stage 1：对全部 Python 文件执行 AST 扫描，多语言文件仅计入盘点

        - 不采样、不截断，所有文件全部扫描
        - 元数据约为原始代码 5-10% 体积
        - JS/TS 等其他语言文件只生成盘点条目（language 字段），不做 AST 解析；
          只有 Python 模块的符号级描述进入 LLM 文档（issue #26 范围限制）
        - 缓存到 CodeRef cache 目录，重复调用不重复扫描
        """
        cache_dir = self._project_cache_path(project_path)
        cache_file = os.path.join(cache_dir, "stage1_metadata.json")

        # 如果缓存存在且有效，直接加载
        if not skip_cache and os.path.exists(cache_file):
            try:
                with open(cache_file, "r", encoding="utf-8") as f:
                    raw = json.load(f)
                meta = self._metadata_from_dict(raw)
                # P1 修复：缓存校验必须同时确认 project_path 归属当前项目，
                # 防止缓存目录被误用/哈希碰撞时读到其他项目的元数据（OVERVIEW 错位根因之一）。
                if (meta and meta.project_path == project_path
                        and len(meta.modules) == len(modules)):
                    return meta
            except Exception as e:
                logger.warning(f"读取元数据缓存失败，重新探测: {e}")

        web_framework_kws = {"fastapi", "django", "flask", "sanic", "tornado",
                             "aiohttp", "starlette", "bottle", "falcon"}
        has_web = False
        has_frontend = False
        frontend_evidence: List[str] = []
        mod_metas: List[ModuleCodeMetadata] = []
        all_lang_stats: Dict[str, int] = {}

        def _mark_frontend(rel: str, reason: str):
            nonlocal has_frontend
            has_frontend = True
            tag = f"{rel}（{reason}）" if reason else rel
            if tag not in frontend_evidence and len(frontend_evidence) < 8:
                frontend_evidence.append(tag)

        for mod in modules:
            files_meta: List[CodeFileMetadata] = []
            all_files = _module_all_files(mod)
            py_set = {os.path.normcase(os.path.normpath(p)) for p in mod.py_files}
            mod_stats = _count_extensions(all_files) or dict(
                getattr(mod, "language_stats", {}) or {})
            for fpath in sorted(all_files):
                rel = os.path.relpath(fpath, mod.path)
                ext = os.path.splitext(fpath)[1].lower()
                key = os.path.normcase(os.path.normpath(fpath))
                if ext in WIKI_PY_EXTS and key in py_set:
                    try:
                        with open(fpath, "r", encoding="utf-8", errors="ignore") as f:
                            content = f.read()
                    except (OSError, IOError):
                        continue
                    fm = self._extract_file_metadata(content, rel)
                    fm.language = "python"
                    files_meta.append(fm)

                    # 检查 Web 框架
                    if not has_web:
                        for imp in fm.imports:
                            if imp.lower() in web_framework_kws:
                                has_web = True
                                break
                    continue

                # 非 Python（或未被纳入 py_files 的）代码文件：仅盘点，不做 AST
                language = WIKI_EXT_LANGUAGE.get(ext, ext.lstrip(".") or "其他")
                fm = CodeFileMetadata(rel_path=rel, language=language)
                files_meta.append(fm)
                if ext in (".jsx", ".tsx"):
                    _mark_frontend(rel, "React/JSX 组件源码")
                elif ext in WIKI_SCRIPT_EXTS:
                    try:
                        with open(fpath, "r", encoding="utf-8", errors="ignore") as f:
                            head = f.read(20000).lower()
                    except (OSError, IOError):
                        head = ""
                    base = os.path.basename(fpath).lower()
                    node_web_markers = (
                        "require('express')", 'require("express")',
                        "from 'express'", 'from "express"', "fastify",
                        "http.createserver", "createserver(", "app.listen(",
                        "require('koa')", 'require("koa")',
                    )
                    if any(m in head for m in WIKI_BROWSER_MARKERS + node_web_markers) or \
                            base.startswith(("client", "renderer", "browser")):
                        _mark_frontend(rel, "浏览器端/Node Web 源码")
                elif ext in (".vue", ".svelte"):
                    _mark_frontend(rel, "前端组件源码")

            # 前端资源文件（html/css 等，只参与界面判断，不混入代码文件数）
            pkg_json = os.path.join(mod.path, "package.json")
            if os.path.isfile(pkg_json):
                try:
                    with open(pkg_json, "r", encoding="utf-8", errors="ignore") as f:
                        pkg_text = f.read(20000).lower()
                    if any(k in pkg_text for k in (
                            '"react"', '"vue"', '"next"', '"svelte"', '"vite"',
                            '"express"', '"koa"', '"fastify"', '"electron"')):
                        _mark_frontend(os.path.join(mod.name, "package.json"),
                                       "Node/前端框架依赖")
                except (OSError, IOError):
                    pass
            for apath in getattr(mod, "frontend_files", []) or []:
                try:
                    rel = os.path.relpath(apath, mod.path)
                except ValueError:
                    rel = os.path.basename(apath)
                ext = os.path.splitext(apath)[1].lower()
                if ext in (".html", ".htm"):
                    _mark_frontend(rel, "HTML 页面")
                elif ext in (".vue", ".svelte", ".css"):
                    _mark_frontend(rel, "前端资源")

            for ext, n in mod_stats.items():
                all_lang_stats[ext] = all_lang_stats.get(ext, 0) + int(n or 0)
            mod_metas.append(ModuleCodeMetadata(
                name=mod.name,
                path=mod.path,
                files=files_meta,
                total_files=len(all_files),
                language_stats=mod_stats,
            ))

        non_py = _has_non_python(all_lang_stats)
        meta = ProjectCodeMetadata(
            project_path=project_path,
            modules=mod_metas,
            total_files=sum(m.total_files for m in mod_metas),
            has_web_framework=has_web,
            language_stats=all_lang_stats,
            has_frontend_source=has_frontend,
            frontend_evidence=frontend_evidence,
            non_python_files=non_py,
            scope_note=WIKI_SCOPE_NOTE if non_py else "",
            aggregate_workspace=bool(getattr(self, "_aggregate_workspace", False)),
            subproject_dirs=list(getattr(self, "_subproject_dirs", []) or []),
        )

        # 缓存
        try:
            with open(cache_file, "w", encoding="utf-8") as f:
                json.dump(self._metadata_to_dict(meta), f, ensure_ascii=False, indent=1)
        except Exception as e:
            logger.warning(f"写入元数据缓存失败，忽略: {e}")

        return meta


    def _extract_file_metadata(self, content: str, rel_path: str) -> CodeFileMetadata:
        """从文件内容中提取结构化元数据（AST 扫描）"""
        fm = CodeFileMetadata(rel_path=rel_path)

        try:
            tree = ast.parse(content)

            # docstring
            doc = ast.get_docstring(tree)
            if doc:
                fm.docstring = doc.strip()[:300]

            # 类
            for node in ast.walk(tree):
                if isinstance(node, ast.ClassDef):
                    bases = []
                    for b in node.bases:
                        if isinstance(b, ast.Name):
                            bases.append(b.id)
                        elif isinstance(b, ast.Attribute):
                            bases.append(b.attr)
                        elif isinstance(b, ast.Subscript) and isinstance(b.value, ast.Name):
                            bases.append(b.value.id)
                        else:
                            bases.append("?")
                    cls_doc = ast.get_docstring(node) or ""
                    methods = [
                        n.name for n in node.body
                        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))
                        and not n.name.startswith("_")
                    ]
                    fm.classes.append({
                        "name": node.name,
                        "bases": bases,
                        "doc": cls_doc.strip()[:200],
                        "methods": methods[:10],  # 只保留前 10 个
                    })

            # 顶层函数
            for node in ast.iter_child_nodes(tree):
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    func_doc = ast.get_docstring(node) or ""
                    params = [arg.arg for arg in node.args.args[:8]]
                    fm.functions.append({
                        "name": node.name,
                        "params": params,
                        "doc": func_doc.strip()[:200],
                        "line": getattr(node, "lineno", 0),
                    })

            # import 依赖
            imports = set()
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        imports.add(alias.name.split(".")[0])
                elif isinstance(node, ast.ImportFrom):
                    if node.module:
                        imports.add(node.module.split(".")[0])
            fm.imports = sorted(imports)

            # 是否有 main 入口；同时记录 __main__ 块里实际调用的入口函数
            # （issue #28：真实 CLI 入口可能是被 __main__ 块调用的 run()/cli()，
            # 不能拿模块里第一个 helper 充当入口）。
            main_calls: List[str] = []
            for node in ast.iter_child_nodes(tree):
                if isinstance(node, ast.If):
                    if (isinstance(node.test, ast.Compare)
                            and isinstance(node.test.left, ast.Name)
                            and node.test.left.id == "__name__"):
                        fm.has_main_block = True
                        for sub in ast.walk(node):
                            if isinstance(sub, ast.Call):
                                fn = sub.func
                                if isinstance(fn, ast.Name):
                                    main_calls.append(fn.id)
                                elif isinstance(fn, ast.Attribute):
                                    main_calls.append(fn.attr)
                        break
            fm.main_calls = list(dict.fromkeys(main_calls))

            # 是否入口文件：命名约定 + `if __name__ == "__main__"` 实证。
            # 旧实现只认 4 个文件名，导致有 4098 行 HTTP 服务的 web_gui.py
            # 不被当入口，LLM 据此写出「没有网页界面」（外部实测 D-5）。
            base = os.path.basename(rel_path).lower()
            stem = os.path.splitext(base)[0]
            in_tests = "tests" in rel_path.replace("\\", "/").split("/")[:-1]
            fm.is_entry_point = (
                base in ("main.py", "app.py", "server.py", "run.py")
                or stem in ("wsgi", "asgi", "manage", "cli", "gui", "web",
                            "web_gui", "launch", "start", "startup")
                or stem.startswith(("web_", "gui_", "app_"))
                or (fm.has_main_block and not in_tests)
            )

        except SyntaxError:
            # 语法错误文件保留默认元信息
            pass

        return fm


    def _metadata_to_dict(self, meta: ProjectCodeMetadata) -> Dict:
        """ProjectCodeMetadata → dict（用于 JSON 缓存）"""
        return {
            "schema_version": 2,
            "project_path": meta.project_path,
            "total_files": meta.total_files,
            "has_web_framework": meta.has_web_framework,
            "language_stats": meta.language_stats,
            "has_frontend_source": meta.has_frontend_source,
            "frontend_evidence": meta.frontend_evidence,
            "non_python_files": meta.non_python_files,
            "scope_note": meta.scope_note,
            "aggregate_workspace": meta.aggregate_workspace,
            "subproject_dirs": meta.subproject_dirs,
            "modules": [
                {
                    "name": m.name,
                    "path": m.path,
                    "total_files": m.total_files,
                    "language_stats": m.language_stats,
                    "files": [
                        {
                            "rel_path": f.rel_path,
                            "docstring": f.docstring,
                            "classes": f.classes,
                            "functions": f.functions,
                            "imports": f.imports,
                            "has_main_block": f.has_main_block,
                            "is_entry_point": f.is_entry_point,
                            "language": getattr(f, "language", "python"),
                            "main_calls": getattr(f, "main_calls", []),
                        }
                        for f in m.files
                    ],
                }
                for m in meta.modules
            ],
        }


    def _metadata_from_dict(self, d: Dict) -> Optional[ProjectCodeMetadata]:
        """dict → ProjectCodeMetadata（从 JSON 缓存恢复）"""
        try:
            # 旧缓存（v1）没有多语言盘点和入口函数调用信息，丢弃重扫，
            # 避免把「16 个 Python 文件」的旧元数据继续喂给 LLM（issue #26）。
            if int(d.get("schema_version") or 1) != 2:
                return None
            modules = []
            for md in d.get("modules", []):
                files = [
                    CodeFileMetadata(**ff)
                    for ff in md.get("files", [])
                ]
                modules.append(ModuleCodeMetadata(
                    name=md["name"],
                    path=md["path"],
                    files=files,
                    total_files=md.get("total_files", len(files)),
                    language_stats=md.get("language_stats", {}),
                ))
            return ProjectCodeMetadata(
                project_path=d.get("project_path", ""),
                modules=modules,
                total_files=d.get("total_files", 0),
                has_web_framework=d.get("has_web_framework", False),
                language_stats=d.get("language_stats", {}),
                has_frontend_source=d.get("has_frontend_source", False),
                frontend_evidence=d.get("frontend_evidence", []),
                non_python_files=d.get("non_python_files", 0),
                scope_note=d.get("scope_note", ""),
                aggregate_workspace=d.get("aggregate_workspace", False),
                subproject_dirs=d.get("subproject_dirs", []),
            )
        except Exception as e:
            logger.warning(f"反序列化元数据缓存失败，忽略: {e}")
            return None


    def _sample_metadata(self, meta: ProjectCodeMetadata) -> ProjectCodeMetadata:
        """超大项目时对元数据进行采样（比采样原始代码损失小得多）。

        采样必须先保留入口文件：随机截断会把 web_gui.py 这类入口挤掉，
        模型据此写出「没有网页界面 / 无入口」（外部 D-5 残留）。
        """
        for mod in meta.modules:
            if mod.total_files > self.METADATA_MAX_FILES:
                entries = [f for f in mod.files if f.is_entry_point]
                rest = [f for f in mod.files if not f.is_entry_point]
                mod.files = (entries + rest)[:self.METADATA_MAX_FILES]
            for f in mod.files:
                if len(f.classes) > self.METADATA_MAX_CLASSES:
                    f.classes = f.classes[:self.METADATA_MAX_CLASSES]
                if len(f.functions) > self.METADATA_MAX_FUNCS:
                    f.functions = f.functions[:self.METADATA_MAX_FUNCS]
        return meta


    def _module_metadata_to_text(self, mod: ModuleCodeMetadata) -> str:
        """将模块元数据转为紧凑文本"""
        # 必须显式给出真实总数：meta.files 会被 _sample_metadata 截断成样本，
        # 旧实现只列样本，模型据此把 302 文件写成「20 个文件」（外部 D-1 残留）。
        lines = [f"文件总数: {mod.total_files}"
                 f"（以下仅列出 {len(mod.files)} 个样本文件；写到文档时总数必须用 "
                 f"{mod.total_files}）"]
        lang_text = _format_lang_stats(getattr(mod, "language_stats", {}) or {})
        if lang_text:
            lines.append(f"语言分布（全部语言代码文件盘点）: {lang_text}")
        if _has_non_python(getattr(mod, "language_stats", {}) or {}):
            lines.append(f"范围限制: {WIKI_SCOPE_NOTE}")
        for f in mod.files:
            parts = [f"## {f.rel_path}"]
            lang = getattr(f, "language", "python") or "python"
            if lang != "python":
                parts.append(f"  [非 Python 文件（{lang}）：仅计入文件盘点，未做 AST 级解析]")
                lines.extend(parts)
                continue
            if f.docstring:
                parts.append(f"  doc: {f.docstring[:200]}")
            if f.is_entry_point:
                parts.append("  [入口文件]")
            if f.classes:
                for c in f.classes:
                    bases = f"({', '.join(c['bases'])})" if c["bases"] else ""
                    doc = f": {c['doc']}" if c["doc"] else ""
                    methods = f" [方法: {', '.join(c['methods'][:6])}]" if c["methods"] else ""
                    parts.append(f"  class {c['name']}{bases}{doc}{methods}")
            if f.functions:
                for fn in f.functions:
                    params = f"({', '.join(fn['params'])})" if fn["params"] else "()"
                    doc = f": {fn['doc']}" if fn["doc"] else ""
                    parts.append(f"  def {fn['name']}{params}{doc}")
            if f.imports:
                parts.append(f"  依赖: {', '.join(f.imports[:10])}")
            lines.extend(parts)
        return "\n".join(lines)


    def _sample_large_repo(self, modules: List[WikiModule]) -> List[WikiModule]:
        """大仓库采样：只挑「喂给 LLM 的样本文件」，不改真实文件总数。

        旧实现直接改写 py_files / file_count，导致元数据 302、正文却写
        「20 个文件」（外部实测 D-1：同一份 Wiki 出现 5 种文件数）。
        """
        # 核心模块优先保留全部
        core_modules = [m for m in modules if m.is_core]
        non_core = [m for m in modules if not m.is_core]

        import random
        random.seed(42)  # 确定性采样

        # 非核心模块：样本不超过 15
        for m in non_core:
            if len(m.py_files) > 15:
                m.sample_files = random.sample(m.py_files, 15)

        # 总文件数过多时，核心模块样本不超过 20
        if sum(m.file_count for m in modules) > self.LARGE_REPO_SAMPLE:
            for m in core_modules:
                if len(m.py_files) > 20:
                    m.sample_files = random.sample(m.py_files, 20)

        return modules


    def _extract_file_info(self, content: str, rel_path: str) -> str:
        """从文件内容中提取关键信息"""
        lines = [f"\n### `{rel_path}`\n"]

        try:
            tree = ast.parse(content)

            # 模块 docstring
            doc = ast.get_docstring(tree)
            if doc:
                lines.append(f"**用途**: {doc.strip()[:200]}\n")

            # 类定义
            classes = []
            for node in ast.walk(tree):
                if isinstance(node, ast.ClassDef):
                    bases = [
                        b.id if isinstance(b, ast.Name)
                        else b.attr if isinstance(b, ast.Attribute)
                        else str(b)
                        for b in node.bases
                    ]
                    doc = ast.get_docstring(node)
                    cls_info = f"- **class `{node.name}`**"
                    if bases:
                        cls_info += f"({', '.join(bases)})"
                    if doc:
                        cls_info += f": {doc.strip()[:100]}"
                    # 公开方法
                    public_methods = [
                        n.name for n in node.body
                        if isinstance(n, ast.FunctionDef) and not n.name.startswith("_")
                    ]
                    if public_methods:
                        cls_info += f" (方法: {', '.join(public_methods[:5])})"
                    classes.append(cls_info)

            if classes:
                lines.append("**类**:")
                lines.extend(classes[:5])
                if len(classes) > 5:
                    lines.append(f"  ...还有 {len(classes) - 5} 个类")
                lines.append("")

            # 函数定义
            functions = []
            for node in ast.iter_child_nodes(tree):
                if isinstance(node, ast.FunctionDef) and not node.name.startswith("_"):
                    doc = ast.get_docstring(node)
                    func_info = f"- **`{node.name}()`**"
                    if doc:
                        func_info += f": {doc.strip()[:100]}"
                    functions.append(func_info)

            if functions:
                lines.append("**函数**:")
                lines.extend(functions[:8])
                if len(functions) > 8:
                    lines.append(f"  ...还有 {len(functions) - 8} 个函数")
                lines.append("")

            # import 依赖
            imports = []
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        imports.append(alias.name.split(".")[0])
                elif isinstance(node, ast.ImportFrom):
                    if node.module:
                        imports.append(node.module.split(".")[0])

            if imports:
                unique_imports = list(set(imports))[:10]
                lines.append(f"**依赖**: {', '.join(unique_imports)}")
                lines.append("")

        except SyntaxError:
            lines.append("(*无法解析 AST，可能包含语法错误*)\n")

        return "\n".join(lines)



# ═══════════════════════════════════════════════════════════════════
# _WikiDocMixin：LLM 文档生成 / 引用核验（模块描述、全局文档、入口/数据流、cite 核验）
# ═══════════════════════════════════════════════════════════════════
class _WikiDocMixin:
    def generate(self, project_path: str, output_dir: str = "",
                 enable_git_hook: bool = False,
                 wiki_style: str = "comprehensive",
                 include_subprojects: bool = False,
                 cross_verify: bool = True,
                 cross_entry_spec: str = "class:pipeline_runner:Pipe",
                 enable_agent_pointer: bool = False,
                 progress_cb=None,
                 mode: str = "auto") -> WikiResult:
        """生成项目 Wiki（编排入口）

        拆分说明：原 220+ 行长函数按阶段拆为 _generate_prepare / _decide_incremental /
        _generate_full_pipeline / _generate_subproject_wikis / _finalize_generation
        五个模块级函数，本函数仅保留阶段编排，对外签名与行为不变。

        Args:
            project_path: 项目根目录
            output_dir: 输出目录，默认 {project_path}/docs/wiki/
            enable_git_hook: 是否安装 git post-commit hook
            wiki_style: Wiki 风格 (comprehensive / reference / tutorial / plain)
            include_subprojects: 是否同时为子项目生成独立 Wiki
            cross_verify: 是否对模块描述做静态交叉验证（给每篇模块文档打确证徽章）
            cross_entry_spec: 交叉验证的入口（入口调用闭包为确证依据）
            enable_agent_pointer: 是否在项目根维护 AGENTS.md 的 CodeRef Wiki 指针区块（R7）
            mode: auto（默认，有上次状态且变更少则增量）/ full（强制全量）/ incremental（强制增量，不可行时回退全量）

        Returns:
            WikiResult: 生成结果
        """
        # 重置本次生成失败统计（实例可能被复用，需保证每次 generate 独立）
        self._failed_docs = []
        self._truncated_docs = []
        self._unwritten_docs = []
        self._written_paths = set()
        self._last_llm_error = ""
        # 字面量缓存按项目路径命中；同一实例再次 generate（源码可能已变）
        # 必须重算，否则新增/删除的字典 key 会沿用旧集合（CodeRabbit minor）。
        self._str_literals_cache = None
        self._aggregate_workspace = False
        self._subproject_dirs = []

        # 阶段 0：路径标准化 / 风格校验 / 目录准备 / LLM 可用性硬阻断
        result, project_path, project_name, output_dir, wiki_style, llm_ready = \
            _generate_prepare(self, project_path, output_dir, wiki_style)
        if not llm_ready:
            return result

        # 阶段 1：增量同步判定（R1）
        git_bin, incremental_mode, changed_files = _decide_incremental(
            self, output_dir, project_path, result)

        # mode 显式覆盖增量判定：此前接口没有 mode 参数，用户只能删 wiki 目录
        # 才能触发全量（外部 v5.21.22 实测），且不同调用方式会得到不同结果。
        if mode == "full" and incremental_mode:
            result.warnings.append("mode=full：忽略增量判定，强制全量重建。")
            incremental_mode = False
        elif mode == "incremental" and not incremental_mode:
            result.warnings.append(
                "mode=incremental 但当前无法增量（无 git / 无上次状态 / 变更过多），"
                "已回退全量重建。")

        if incremental_mode:
            # ─── 增量路径（R1）：只重新生成受影响模块的文档，全局文档按需重建 ───
            result.warnings.append(
                "增量模式：仅更新受影响模块与全局文档；未重新生成的页面保持原样，"
                "不清理旧页、不更新子项目。如需完整重建请传 mode=full。")
        try:
            if incremental_mode:
                docs = self._incremental_update(
                    project_path, output_dir, changed_files, wiki_style,
                    cross_verify, cross_entry_spec, result, progress_cb=progress_cb,
                )
                result.documents = docs
            else:
                # ─── 全量路径：三级管线 + 子项目 ───
                subprojects = _generate_full_pipeline(
                    self, project_path, project_name, output_dir, wiki_style,
                    include_subprojects, cross_verify, cross_entry_spec, result,
                    progress_cb=progress_cb)
                if subprojects is None:
                    return result
                if subprojects:
                    _generate_subproject_wikis(self, subprojects, output_dir, wiki_style,
                                               result, progress_cb=progress_cb)
        except BaseException:
            # 取消（progress_cb 抛 TaskCancelled）/异常中断会绕过 finalize 的检查点清理：
            # 旧 `.last-update.json` 仍宣称「上次生成成功」，下次增量会据此跳过本次
            # 已写成失败占位的模块，甚至把坏输出当 last-good。中断路径同样必须失效
            # 成功标记（CodeRabbit major），然后原样抛出取消/异常。
            self._invalidate_last_update(output_dir)
            raise

        # 阶段 4：Git hook / Agent 指针 / 失败汇总 / 增量状态与 Last-good 门控
        _finalize_generation(self, project_path, output_dir, enable_git_hook,
                             enable_agent_pointer, git_bin, result,
                             full_run=not incremental_mode,
                             include_subprojects=include_subprojects)
        return result


    def _generate_full_pipeline(self, project_path: str, project_name: str, output_dir: str,
                                wiki_style: str, include_subprojects: bool,
                                cross_verify: bool, cross_entry_spec: str,
                                result: WikiResult, progress_cb=None):
        """阶段 2：全量三级管线（元数据提取 → LLM 模块描述 → 文档生成）。

        返回 subprojects 列表（include_subprojects=False 时为空列表）；
        未发现任何 Python 模块时向 result.errors 记录并返回 None（调用方直接返回）。
        """
        # 0. 发现子项目
        all_subprojects = self._discover_subprojects(project_path)
        subprojects = all_subprojects if include_subprojects else []
        if include_subprojects:
            result.subprojects = subprojects

        # 1. 发现模块（多语言盘点口径，issue #26）
        modules = self._discover_modules(project_path)
        result.total_files = sum(m.file_count for m in modules)

        if not modules:
            result.errors.append("未发现任何可识别的代码模块（支持 .py/.js/.mjs/.cjs/.ts/.tsx/.jsx）")
            return None

        # 1.5 工作区形态：根目录无源码但存在多个子项目（package.json /
        # pyproject.toml 等）的聚合工作区，必须识别为多项目并提示限制，
        # 不能给出「唯一模块 1 个」的误导总览。
        root_has_code = False
        try:
            for entry in os.scandir(project_path):
                if entry.is_file() and not entry.name.startswith(("_", ".")):
                    if os.path.splitext(entry.name)[1].lower() in WIKI_CODE_EXTS:
                        root_has_code = True
                        break
        except OSError:
            root_has_code = False
        aggregate = (not root_has_code) and len(all_subprojects) >= 2
        self._aggregate_workspace = aggregate
        self._subproject_dirs = list(all_subprojects)
        result.aggregate_workspace = aggregate
        result.language_stats = _merge_lang_stats(
            [m.language_stats for m in modules])
        non_py = _has_non_python(result.language_stats)
        if non_py:
            result.scope_note = WIKI_SCOPE_NOTE
            result.warnings.append(
                f"范围限制：{WIKI_SCOPE_NOTE}。本次共盘点 {result.total_files} 个代码文件"
                f"（{_format_lang_stats(result.language_stats)}），其中非 Python 文件 "
                f"{non_py} 个未做 AST 级深度文档。")
        if aggregate:
            rel_subs = []
            for sp in all_subprojects[:8]:
                try:
                    rel_subs.append(os.path.relpath(sp, project_path).replace("\\", "/"))
                except ValueError:
                    rel_subs.append(os.path.basename(sp))
            result.warnings.append(
                f"检测到聚合工作区（多项目）：根目录无直接源码，发现 {len(all_subprojects)} "
                f"个子项目（{', '.join(rel_subs)}{' ...' if len(all_subprojects) > 8 else ''}）。"
                "文档按目录模块汇总，不代表单一项目或只有一个模块。")

        # 2. 判断大仓库模式（旧采样保留用于模块发现，元数据不采样）
        if result.total_files > self.LARGE_REPO_THRESHOLD:
            result.large_repo = True
            modules = self._sample_large_repo(modules)

        # ─── 三级管线 ───

        # Stage 1: 全量代码元数据提取（AST，无 LLM）。
        # 全量重建必须跳过缓存：缓存只校验项目路径与模块数，源码改了但模块数
        # 不变时会复用旧元数据，导致重跑 mode=full 文档逐字节不变。
        code_metadata = self._build_code_metadata(
            modules, project_path, skip_cache=True)
        self._apply_meta_scope(code_metadata)
        result.frontend_detected = bool(code_metadata.has_frontend_source)

        # 超大仓库时对元数据采样降级（但仍比原始代码采样损失小得多）
        if result.large_repo:
            code_metadata = self._sample_metadata(code_metadata)

        # Stage 2: LLM 逐模块归纳描述（从全量元数据写，不丢失信息）。
        # 全量重建强制重算全部描述：元数据可能被采样截断，指纹无法覆盖样本外
        # 的源码变化；若复用旧描述，mode=full 后 ARCHITECTURE/OVERVIEW 仍可能
        # 描述旧实现（Brooks-Lint / 回归记录）。
        module_descriptions = self._generate_module_descriptions(
            code_metadata, wiki_style,
            invalidate=[m.name for m in code_metadata.modules])

        # Stage 2.5: 静态交叉验证（可选，熔断降级）
        # 给每篇模块文档打"确证徽章"，让非技术人员能区分"确被调用"与"LLM 推测"。
        # 纯静态、确定性，不依赖 LLM；图谱缺失/入口未命中时静默跳过，不阻断生成。
        cross_badges = {}
        if cross_verify:
            cross_badges = self._cross_verify_modules(
                project_path, modules, cross_entry_spec)

        # Stage 3: LLM 生成各文档（用 Stage 2 的输出，而非原始代码摘要）
        docs = self._generate_all_documents(
            project_name, modules, code_metadata, module_descriptions,
            output_dir, result, cross_badges, progress_cb=progress_cb,
        )
        result.documents = docs
        return subprojects


    def _generate_subproject_wikis(self, subprojects: List[str], output_dir: str,
                                   wiki_style: str, result: WikiResult,
                                   progress_cb=None):
        """阶段 3：子项目 Wiki（每个子项目独立跑三级管线）。"""
        for sub_path in subprojects:
            sub_name = os.path.basename(sub_path)
            sub_output = os.path.join(output_dir, "subprojects", sub_name)
            # MODULES 目录由落盘时按需创建：没有可生成文档时不留空壳目录
            # （subprojects/<name>/MODULES 为空）。
            os.makedirs(sub_output, exist_ok=True)

            sub_result = WikiResult(
                project_path=sub_path,
                project_name=sub_name,
                output_dir=sub_output,
                wiki_style=wiki_style,
            )

            sub_modules = self._discover_modules(sub_path)
            sub_result.total_files = sum(m.file_count for m in sub_modules)

            if sub_modules:
                if sub_result.total_files > self.LARGE_REPO_THRESHOLD:
                    sub_result.large_repo = True
                    sub_modules = self._sample_large_repo(sub_modules)

                # Stage 1（全量：子项目元数据同样不能复用旧缓存，否则
                # invalidate 描述会用旧元数据重写，删掉的符号仍被写进文档；
                # CodeRabbit major）
                self._aggregate_workspace = False
                self._subproject_dirs = []
                sub_meta = self._build_code_metadata(sub_modules, sub_path,
                                                     skip_cache=True)
                self._apply_meta_scope(sub_meta)
                sub_result.language_stats = _merge_lang_stats(
                    [m.language_stats for m in sub_modules])
                if _has_non_python(sub_result.language_stats):
                    sub_result.scope_note = WIKI_SCOPE_NOTE
                sub_result.frontend_detected = bool(sub_meta.has_frontend_source)
                if sub_result.large_repo:
                    sub_meta = self._sample_metadata(sub_meta)
                # Stage 2
                # 子项目同样按全量重建处理：描述必须随本次扫描重算
                sub_descriptions = self._generate_module_descriptions(
                    sub_meta, wiki_style,
                    invalidate=[m.name for m in sub_meta.modules])
                # Stage 3
                sub_docs = self._generate_all_documents(
                    sub_name, sub_modules, sub_meta, sub_descriptions,
                    sub_output, sub_result, progress_cb=progress_cb,
                )
                sub_result.documents = sub_docs
                sub_result.module_count = self._module_doc_count(sub_docs)

            result.subproject_results.append({
                "name": sub_name,
                "path": sub_path,
                "documents": len(sub_result.documents),
                "total_files": sub_result.total_files,
                "large_repo": sub_result.large_repo,
            })


    def _load_stage2_cache(self, cache_dir: str, style: str,
                           module_names: set) -> Tuple[Dict[str, str], Dict[str, str]]:
        """读取描述缓存与指纹缓存，并剔除已删除/改名模块的残留项。"""
        cache_file = os.path.join(cache_dir, f"stage2_descriptions_{style}.json")
        fp_file = os.path.join(cache_dir, f"stage2_fingerprints_{style}.json")
        cached: Dict[str, str] = {}
        saved_fps: Dict[str, str] = {}
        for path, target in ((cache_file, "desc"), (fp_file, "fp")):
            if not os.path.exists(path):
                continue
            try:
                with open(path, "r", encoding="utf-8") as f:
                    data = json.load(f)
            except Exception:
                data = {}
            if target == "desc":
                cached = {k: v for k, v in data.items() if k in module_names}
            else:
                saved_fps = {k: v for k, v in data.items() if k in module_names}
        return cached, saved_fps

    def _description_fingerprints(self, meta: ProjectCodeMetadata) -> Dict[str, str]:
        """模块元数据文本 → md5 指纹；文本变化即要求重算描述。"""
        return {
            m.name: hashlib.md5(
                self._module_metadata_to_text(m).encode("utf-8")).hexdigest()
            for m in meta.modules
        }

    def _description_prompts(self, mod: ModuleCodeMetadata, style: str,
                             md_text: str) -> Tuple[str, str]:
        """按风格构造单个模块描述的 system/user prompt。"""
        guidelines = self._style_guidelines(style)
        if style in ("reference", "plain"):
            system_prompt = (
                f"你是一个代码分析助手。基于下方元数据，用中文简要描述此模块。"
                f"{guidelines}"
                "输出纯 Markdown，直接列出关键信息。"
            )
        else:
            system_prompt = (
                f"你是一个代码分析助手。基于下方元数据，用通俗语言描述此模块。"
                f"{guidelines}"
                "要求：基于事实归纳，不要虚构任何类/函数/依赖。"
                "输出纯 Markdown。"
            )
        lang_stats = getattr(mod, "language_stats", {}) or {}
        lang_text = _format_lang_stats(lang_stats)
        lang_hint = f"，语言分布: {lang_text}" if lang_text else ""
        py_hint = ""
        if _has_non_python(lang_stats):
            py_hint = (f"\n注意：{WIKI_SCOPE_NOTE}；不要把 Python 子集说成整个模块的全部实现。")
        user_prompt = (
            f"请描述模块 **{mod.name}** ({mod.total_files} 个代码文件{lang_hint}, "
            f"{len(md_text)} 字符元数据)。{py_hint}\n\n"
            f"元数据：\n```\n{md_text[:20000]}\n```\n\n"
            f"输出模块描述（不要包含 '基于元数据' 之类的前缀，直接输出内容）。"
        )
        return system_prompt, user_prompt

    def _save_stage2_cache(self, cache_dir: str, style: str,
                           descriptions: Dict[str, str],
                           fingerprints: Dict[str, str]) -> None:
        """写回描述与指纹缓存；失败只记日志，不影响本次生成。"""
        try:
            with open(os.path.join(cache_dir, f"stage2_descriptions_{style}.json"),
                      "w", encoding="utf-8") as f:
                json.dump(descriptions, f, ensure_ascii=False, indent=1)
            with open(os.path.join(cache_dir, f"stage2_fingerprints_{style}.json"),
                      "w", encoding="utf-8") as f:
                json.dump(fingerprints, f, ensure_ascii=False, indent=1)
        except Exception as e:
            logger.warning(f"写入描述缓存失败，忽略: {e}")

    def _generate_module_descriptions(self, meta: ProjectCodeMetadata,
                                       style: str,
                                       invalidate: Optional[List[str]] = None
                                       ) -> Dict[str, str]:
        """Stage 2：对每个模块，LLM 从元数据归纳出模块描述。

        缓存命中条件：描述存在、不在 invalidate、且模块元数据指纹未变。
        全量路径由调用方传 invalidate=全部模块，确保 mode=full 真正重算。
        """
        invalidate = invalidate or []
        cache_dir = self._project_cache_path(meta.project_path)
        module_names = {m.name for m in meta.modules}
        cached, saved_fps = self._load_stage2_cache(cache_dir, style, module_names)
        current_fps = self._description_fingerprints(meta)

        missing = [m.name for m in meta.modules
                   if m.name not in cached or m.name in invalidate
                   or saved_fps.get(m.name) != current_fps[m.name]]
        if not missing and len(cached) == len(meta.modules):
            return cached

        # 复用缓存仅限「指纹未变且未被失效」的模块：指纹变化的旧描述必须丢弃，
        # 否则 missing 判了差异、循环里又命中旧描述跳过 LLM（U-86 半修）。
        descriptions = {
            k: v for k, v in cached.items()
            if k not in invalidate
            and saved_fps.get(k) == current_fps.get(k)
        }
        for mod in meta.modules:
            if mod.name in descriptions:
                continue
            md_text = self._module_metadata_to_text(mod)
            system_prompt, user_prompt = self._description_prompts(
                mod, style, md_text)
            descriptions[mod.name] = self._llm_ask(system_prompt, user_prompt)

        self._save_stage2_cache(cache_dir, style, descriptions, current_fps)
        return descriptions


    def _collect_code_summaries(self, modules: List[WikiModule]) -> Dict[str, str]:
        """收集每个模块的代码摘要文本（供 LLM 分析）"""
        summaries = {}

        for mod in modules:
            parts = [f"## 模块: {mod.name}\n"]
            # 文件数必须是真实总数：模型只能看到样本，不能把样本数当总数
            parts.append(f"文件数: {mod.file_count}（以下仅列出样本，不是全部）\n")

            listed = 0
            for fpath in sorted(mod.sample_files or mod.py_files):
                rel = os.path.relpath(fpath, mod.path)
                try:
                    with open(fpath, "r", encoding="utf-8", errors="ignore") as f:
                        content = f.read()
                except (OSError, IOError):
                    continue

                # 提取关键信息
                info = self._extract_file_info(content, rel)
                parts.append(info)
                listed += 1

                # 控制总长度
                if sum(len(p) for p in parts) > self.MAX_CONTEXT_CHARS:
                    break

            if mod.file_count > listed:
                parts.append(
                    f"\n...(共 {mod.file_count} 个文件，以上列出 {listed} 个样本；"
                    f"写到文档时文件总数必须用 {mod.file_count}，不得用样本数)\n")

            summaries[mod.name] = "\n".join(parts)

        return summaries


    def _strip_deterministic_prefix(self, doc_text: str) -> Tuple[str, str]:
        """把模块文档拆成「确定性前缀」与「LLM body」两部分。

        模块文档 = front matter（R2） + 徽章/证据锚定引用块（R3，`>` 开头）
        + LLM 生成的正文。cite-verify/fix 只应对 LLM body 生效，
        否则修复（LLM 重写全文）会把确定性前缀覆盖或改写成立造的文本。

        Returns:
            (prefix, body) —— 前缀原样保留，body 交给 LLM 校验/修复。
        """
        prefix = ""
        body = doc_text
        # 1. front matter（--- 包裹的 YAML 头，R2）
        if body.startswith("---"):
            end = body.find("\n---\n", 3)
            if end != -1:
                prefix += body[:end + 5]
                body = body[end + 5:]
        # 2. 开头的 `>` 引用块（交叉验证徽章 + 证据锚定，R3）
        lines = body.split("\n")
        idx = 0
        while idx < len(lines):
            line = lines[idx]
            if line.lstrip().startswith(">") or line.strip() == "":
                idx += 1
                continue
            break
        if idx:
            prefix += "\n".join(lines[:idx])
            body = "\n".join(lines[idx:])
        # 保证装配 prefix + body 时有换行分隔，防止末尾徽章/锚点行与正文首行合并
        if prefix and not prefix.endswith("\n"):
            prefix += "\n"
        return prefix, body


    @staticmethod
    def _module_doc_count(docs: List[str]) -> int:
        """模块文档数：排除 `MODULES/_index.md` 索引页。"""
        return sum(1 for d in docs
                   if "MODULES" in d and os.path.basename(d) != "_index.md")

    def _generate_all_documents(self, project_name: str, modules: List[WikiModule],
                                 meta: ProjectCodeMetadata,
                                 descriptions: Dict[str, str],
                                 output_dir: str,
                                 result: WikiResult,
                                 cross_badges: Dict[str, dict] = None,
                                 affected_modules: Optional[List[str]] = None,
                                 skip_global: bool = False,
                                 progress_cb=None) -> List[str]:
        """生成所有 Wiki 文档

        顺序优化：先逐模块 → 再合并产出跨模块文档
        每篇文档生成后执行 cite-verify，未通过的再由 LLM 修复

        Args:
            affected_modules: 非空时只生成这些模块的 MODULES 文档（R1 增量同步用）
            skip_global: True 时跳过全局文档（README/ARCHITECTURE 等），
                         由调用方单独调用 _generate_global_docs（R1 增量路径）
        """
        docs = []
        style = result.wiki_style
        cite_warnings: List[str] = []
        cross_badges = cross_badges or {}

        # =============================================================
        # 第一轮：逐模块文档（MODULES/*.md）
        # =============================================================
        module_docs = self._generate_module_docs(modules, descriptions, output_dir,
                                                 style, meta, cross_badges,
                                                 affected_modules=affected_modules,
                                                 progress_cb=progress_cb)
        docs.extend(module_docs)
        result.module_count = self._module_doc_count(module_docs)

        # cite-verify 模块文档
        for doc_path in module_docs:
            doc_name = os.path.basename(doc_path)
            try:
                content = open(doc_path, encoding="utf-8").read()
            except Exception as e:
                # 文档不可读，跳过该文档
                logger.warning(f"读取模块文档失败，跳过 cite-verify {doc_path}: {e}")
                continue
            # 只对 LLM body 做 cite-verify/fix，保留确定性前缀（front matter/
            # 徽章/证据锚定）不被 LLM 重写覆盖；修复后原子拼回前缀与修复后的 body。
            prefix, body = self._strip_deterministic_prefix(content)
            fixed = self._cite_repair(body, doc_name, meta, cite_warnings)
            if fixed != body:
                with open(doc_path, "w", encoding="utf-8") as f:
                    f.write(prefix + fixed)

        # =============================================================
        # 第二轮：跨模块文档（README、ARCHITECTURE 等）
        # =============================================================
        if not skip_global:
            docs.extend(self._generate_global_docs(
                project_name, modules, meta, descriptions, output_dir, result,
                cite_warnings))

        # 记录编校警告到 result（引用修复是成功操作，记入 warnings，
        # 不进入 errors——否则任何一次标识符修复都会触发 R1/R3 的"失败"门控，
        # 导致增量同步永不激活、Last-good 永不备份）
        if cite_warnings:
            result.warnings.extend(cite_warnings)

        return docs


    def _generate_global_docs(self, project_name: str, modules: List[WikiModule],
                              meta: ProjectCodeMetadata,
                              descriptions: Dict[str, str],
                              output_dir: str, result: WikiResult,
                              cite_warnings: List[str] = None) -> List[str]:
        """生成跨模块全局文档（README/OVERVIEW/ARCHITECTURE/INSTALLATION/USAGE/API/WIKI_INDEX 等）。

        从 _generate_all_documents 的第二轮提取，供 R1 增量同步单独调用全局文档重建。
        cite_warnings 为共享列表（引用传递），编校警告统一由调用方汇总。
        """
        docs = []
        style = result.wiki_style
        cite_warnings = cite_warnings if cite_warnings is not None else []
        project_summary = self._build_project_summary(project_name, modules, descriptions)
        # 多语言混合/聚合工作区只对 Python 做 AST 级文档，整体结论不能标 high
        # （issue #26）：降级为 medium 并在正文/结果中披露范围限制。
        global_conf = "high"
        if meta and (getattr(meta, "non_python_files", 0)
                     or getattr(meta, "aggregate_workspace", False)):
            global_conf = "medium"
        project_path = getattr(meta, "project_path", "") or ""
        symbol_index = None
        if project_path and os.path.isdir(project_path):
            symbol_index = _build_symbol_index(project_path)

        # 1. README.md（元数据作为事实源，描述作为风格参考）
        readme = self._generate_readme(project_name, project_summary, modules, style,
                                       descriptions, meta)
        readme = self._cite_repair(readme, "README.md", meta, cite_warnings)
        self._emit(docs, output_dir, "README.md", readme,
                   front_matter=self._build_front_matter(
                       "readme", title="README",
                       description="项目概述与快速开始",
                       source=project_path or project_name,
                       confidence=global_conf))

        # 2. OVERVIEW.md（业务视角，面向非技术读者，与技术文档分层）
        overview = self._generate_overview(project_name, modules, style,
                                           descriptions, meta)
        overview = self._cite_repair(overview, "OVERVIEW.md", meta, cite_warnings)
        self._emit(docs, output_dir, "OVERVIEW.md", overview,
                   front_matter=self._build_front_matter(
                       "overview", title="业务概览",
                       description="项目业务视角总览：面向非技术读者梳理项目是做什么的、怎么用",
                       source=project_path or project_name,
                       confidence=global_conf))

        # 2.5 分层人话版：入口级(L1) + 数据流级(L2)
        # 面向更大规模项目：按入口/数据流分块喂 LLM（避免 token 爆炸），
        # 实证绑定抗幻想（只翻译图谱调用链/数据流边，不编造）。图谱缺失时降级。
        if project_path:
            # 只定位一次图谱、构造单个 FlowVerifier 复用，避免每个入口重复加载全图
            fv = None
            db = self._locate_kg_db(project_path)
            if db:
                try:
                    from core.flow_verify import FlowVerifier
                    fv = FlowVerifier(db)
                except Exception:
                    fv = None
            entries = self._discover_entry_points(meta, fv, symbol_index)
            if len(entries) > self.MAX_ENTRY_DOCS:
                result.warnings.append(
                    f"检测到 {len(entries)} 个入口，仅生成前 {self.MAX_ENTRY_DOCS} 篇入口文档"
                    f"（可分批生成或调整内部上限）")
                entries = entries[:self.MAX_ENTRY_DOCS]
            for entry in entries:
                chain = self._extract_entry_chain(entry, fv)
                edoc = self._generate_entry_doc(project_name, entry, chain, style, meta,
                                                symbol_index=symbol_index)
                edoc = self._cite_repair(
                    edoc, f"ENTRIES/{entry['key']}.md", meta, cite_warnings)
                os.makedirs(os.path.join(output_dir, "ENTRIES"), exist_ok=True)
                # R2：入口文档带 source/description（从入口元数据回填）
                entry_src = (entry.get("files") or [""])[0] or entry.get("module", "")
                efm = self._build_front_matter(
                    "entry", title=f"{entry['module']} 入口",
                    description=f"{entry['module']} 业务入口流程",
                    source=entry_src, confidence=global_conf,
                )
                self._emit(docs, output_dir, f"ENTRIES/{entry['key']}.md", edoc,
                           front_matter=efm)

            flows = self._extract_cross_module_flows(fv)
            if len(flows) > self.MAX_FLOW_DOCS:
                result.warnings.append(
                    f"检测到 {len(flows)} 条数据流，仅生成前 {self.MAX_FLOW_DOCS} 条"
                    f"（可按调用热度人工挑选关键链路，或分批生成）")
                flows = flows[:self.MAX_FLOW_DOCS]
            for flow in flows:
                fs = self._sanitize_doc_name(flow["source"])
                ft = self._sanitize_doc_name(flow["target"])
                fdoc = self._generate_flow_doc(project_name, flow, style)
                fdoc = self._cite_repair(
                    fdoc, f"FLOWS/{fs}__{ft}.md", meta, cite_warnings)
                os.makedirs(os.path.join(output_dir, "FLOWS"), exist_ok=True)
                # R2：数据流文档带 source/description（源→目标 模块名回填）
                ffm = self._build_front_matter(
                    "flow", title=f"{flow['source']} → {flow['target']}",
                    description=f"数据流 {flow['source']} → {flow['target']}",
                    source=f"{flow['source']} → {flow['target']}", confidence=global_conf,
                )
                self._emit(docs, output_dir, f"FLOWS/{fs}__{ft}.md", fdoc,
                           front_matter=ffm)

        # 3. ARCHITECTURE.md
        arch = self._generate_architecture(project_name, project_summary, modules, style,
                                           descriptions, meta)
        arch = self._cite_repair(arch, "ARCHITECTURE.md", meta, cite_warnings)
        self._emit(docs, output_dir, "ARCHITECTURE.md", arch,
                   front_matter=self._build_front_matter(
                       "architecture", title="架构设计",
                       description="系统架构与技术全景：模块划分、调用关系与设计理念",
                       source=project_path or project_name,
                       confidence=global_conf))

        # 3. INSTALLATION.md
        install = self._generate_installation(project_name, project_summary, modules, style, meta)
        install = self._cite_repair(install, "INSTALLATION.md", meta, cite_warnings)
        self._emit(docs, output_dir, "INSTALLATION.md", install,
                   front_matter=self._build_front_matter(
                       "installation", title="安装指南",
                       description="安装、环境配置与运行说明",
                       source=project_path or project_name,
                       confidence=global_conf))

        # 4. USAGE.md
        usage = self._generate_usage(project_name, project_summary, modules, style,
                                     descriptions, meta)
        usage = self._cite_repair(usage, "USAGE.md", meta, cite_warnings)
        self._emit(docs, output_dir, "USAGE.md", usage,
                   front_matter=self._build_front_matter(
                       "usage", title="使用指南",
                       description="功能使用说明",
                       source=project_path or project_name,
                       confidence=global_conf))

        # 5. API.md (如果有 Web 框架)
        if meta.has_web_framework:
            api = self._generate_api_doc(project_name, project_summary, modules, style, meta)
            api = self._cite_repair(api, "API.md", meta, cite_warnings)
            self._emit(docs, output_dir, "API.md", api,
                       front_matter=self._build_front_matter(
                           "api", title="API 文档",
                           description="API 端点说明",
                           source=project_path or project_name,
                           confidence=global_conf))

        # 6. WIKI_INDEX.md（纯模板，无需 cite-verify）
        index = self._build_wiki_index(project_name, modules, docs, result)
        self._emit(docs, output_dir, "WIKI_INDEX.md", index,
                   front_matter=self._build_front_matter(
                       "index", title="Wiki 导航",
                       description="Wiki 文档导航首页",
                       confidence=global_conf))

        return docs


    def _cross_verify_modules(self, project_path: str,
                              modules: List[WikiModule],
                              entry_spec: str) -> Dict[str, dict]:
        """对 wiki 模块做静态交叉验证（熔断降级，不阻断生成）。

        结果：{模块名: {status, reason, total, in_pipe, confirmed, ...}}。
        图谱不存在 / 入口未命中 / 任何异常 → 返回空 dict（静默跳过徽章）。
        """
        try:
            from core.wiki_cross_verify import locate_kg_db, ModuleCrossVerify
            db = locate_kg_db(project_path)
            if not db:
                return {}
            v = ModuleCrossVerify(db)
            mod_names = [m.name for m in modules]
            # root 伪模块的路径是项目根目录，其目录名是项目名而非 "root"
            dir_aliases = {"root": os.path.basename(project_path.rstrip(os.sep))}
            result = v.verify_modules(mod_names, entry_spec,
                                       dir_aliases=dir_aliases)
            if not result.get("ok"):
                return {}
            # 转为 {模块名: 徽章信息}
            return {m["module"]: m for m in result.get("modules", [])}
        except Exception:
            # 交叉验证是增强项，任何失败都不应阻断 Wiki 主体生成
            return {}


    def _build_project_summary(self, project_name: str, modules: List[WikiModule],
                                summaries: Dict[str, str]) -> str:
        """构建项目摘要文本"""
        lang_stats = _merge_lang_stats(
            [getattr(m, "language_stats", {}) or {} for m in modules])
        total_files = sum(m.file_count for m in modules)
        lines = [
            f"# 项目: {project_name}",
            "",
            "## 代码盘点（多语言口径）",
            "",
            f"- 代码文件总数: {total_files} 个（.py/.js/.mjs/.cjs/.ts/.tsx/.jsx）",
        ]
        lang_text = _format_lang_stats(lang_stats)
        if lang_text:
            lines.append(f"- 语言分布: {lang_text}")
        non_py = _has_non_python(lang_stats)
        if non_py:
            lines.append(f"- 范围限制: {WIKI_SCOPE_NOTE}；非 Python 文件 {non_py} 个"
                         "只计入盘点，不代表没有这些语言的实现")
        if getattr(self, "_aggregate_workspace", False):
            subs = getattr(self, "_subproject_dirs", []) or []
            lines.append(
                f"- 工作区形态: 聚合工作区/多项目（根目录无直接源码，检测到 "
                f"{len(subs)} 个子项目）——不能写成只有单一模块或单一项目")
        lines.append(f"- 模块数: {len(modules)} 个（按目录模块盘点，含 Node/JS 目录）")
        lines += ["", "## 模块列表", ""]
        for mod in modules:
            core_tag = " [核心]" if mod.is_core else ""
            mod_lang = _format_lang_stats(getattr(mod, "language_stats", {}) or {})
            suffix = f"（{mod_lang}）" if mod_lang else ""
            lines.append(f"- **{mod.name}**{core_tag}: {mod.file_count} 个文件{suffix}")
        lines.append("")
        lines.append("## 代码摘要")
        lines.append("")

        # 限制总长度
        total_chars = sum(len(l) for l in lines)
        for mod_name, summary in summaries.items():
            if total_chars + len(summary) > self.MAX_CONTEXT_CHARS:
                lines.append(f"\n*(模块 {mod_name} 的摘要已省略，总共 {len(modules)} 个模块)*\n")
                break
            lines.append(summary)
            lines.append("")
            total_chars += len(summary)

        return "\n".join(lines)


    def _load_instructions(self, project_path: str) -> dict:
        """R6 读取项目根 INSTRUCTIONS.md，解析 scope/priority 等章节。

        简单解析：按行读取，识别 `## 章节名` 标题，把其下的非空行归入该章节；
        返回 {章节名(小写): 章节内容文本}。文件不存在 / 解析失败返回空 dict。
        """
        path = os.path.join(project_path, WIKI_INSTRUCTIONS_FILE)
        if not os.path.isfile(path):
            return {}
        try:
            with open(path, "r", encoding="utf-8") as f:
                lines = f.readlines()
        except Exception:
            return {}
        instructions: Dict[str, List[str]] = {}
        current = None
        for line in lines:
            stripped = line.strip()
            m = re.match(r"^##\s+(.+)$", stripped)
            if m:
                current = m.group(1).strip().lower()
                instructions.setdefault(current, [])
                continue
            if current and stripped:
                instructions[current].append(stripped)
        # 防注入/防撑爆：按章节累计封顶 WIKI_INSTRUCTIONS_MAX_CHARS，超限截断
        #（保留已读章节内容，丢弃后续，避免超大 INSTRUCTIONS.md 撑爆 system prompt）
        capped: Dict[str, str] = {}
        used = 0
        for k, v in instructions.items():
            text = "\n".join(v)
            if not text:
                continue
            remain = WIKI_INSTRUCTIONS_MAX_CHARS - used
            if remain <= 0:
                break
            capped[k] = text[:remain]
            used += min(len(text), remain)
        return capped


    def _instructions_text(self) -> str:
        """把解析出的 INSTRUCTIONS.md 内容转成注入 system prompt 的文本；无内容返回空串。"""
        instructions = getattr(self, "_instructions", None) or {}
        if not instructions:
            return ""
        parts = ["=== 用户授权指令（INSTRUCTIONS.md，必须遵守）==="]
        for key, val in instructions.items():
            parts.append(f"## {key}\n{val}")
        return "\n\n".join(parts)


    def _retry_llm(self, messages, accept, fail_msg: str) -> str:
        """重试一次 LLM 调用；仍不满足 accept 时记失败并返回空串。

        思考过程与截断两类失败共用同一条重试/预算路径（Brooks-Lint：
        三段复制粘贴的重试会让参数与预算口径漂移）。
        """
        retry = self.llm.chat_completion(messages, max_tokens=_WIKI_MAX_TOKENS,
                                         temperature=0.3)
        if not self.llm.is_error_response(retry) and retry and accept(retry):
            # 中间失败已被重试覆盖：清空诊断字段，避免「40/40 成功仍报 errors」
            # 并阻断 .last-good / .last-update.json。
            self._last_llm_error = ""
            return retry
        self._last_llm_error = fail_msg
        return ""


    def _llm_ask(self, system_prompt: str, user_prompt: str) -> str:
        """调用 LLM 生成内容。

        失败时返回空串并记录错误：空内容统一由 _write_doc 跳过落盘并计入失败统计，
        避免把"(LLM 生成失败: ...)"这类占位符当成正常文档写入，产生"看似成功实为错误"的假象。

        R6：若存在 INSTRUCTIONS.md，其内容会作为 user-level 上下文拼入 user prompt
        （不进承载事实约束的 system prompt），让所有文档生成遵循用户的 scope/优先级指令。
        """
        try:
            # R6: 注入用户授权指令（INSTRUCTIONS.md，只读不重写）。
            # 该内容源自仓库文件，作为 user-level 数据拼入 user prompt（而非 system），
            # 不进承载事实/安全约束的 system prompt，仅作为项目上下文偏好参考。
            instr = self._instructions_text()
            if instr:
                user_prompt = (user_prompt.rstrip()
                               + "\n\n"
                               + "[项目 INSTRUCTIONS.md 用户授权上下文]\n"
                               + instr)
            messages = [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ]
            text = self.llm.chat_completion(messages, max_tokens=_WIKI_MAX_TOKENS,
                                            temperature=0.3)
            # fix9：预算拒绝/缺Key/调用失败等结构化错误串不得写入文档，
            # 统一判定后返回空串（由 _write_doc 跳过落盘并计入失败统计）。
            if self.llm.is_error_response(text):
                self._last_llm_error = text
                return ""
            # 偶发空内容（非结构化错误）再给一次机会：核心文档直接落占位
            # 的代价过高。
            if not text or not text.strip():
                text = self._retry_llm(
                    messages,
                    lambda t: bool(t and t.strip()),
                    "LLM 返回空内容，重试后仍为空，已丢弃")
                if not text:
                    return ""
            # 思考过程不得落盘：先重试一次，仍不合格再判失败（不写空壳文件）
            if _looks_like_meta_talk(text):
                text = self._retry_llm(
                    messages,
                    lambda t: not _looks_like_meta_talk(t),
                    "LLM 返回疑似思考过程，重试后仍不合格，已丢弃")
                if not text:
                    return ""
            # 尾句截断不得静默落盘：最多重试两次；
            # 第二次要求压缩篇幅，避免同样的长文再次被切断；仍不完整才判失败。
            rounds = 0
            while _looks_truncated(text) and rounds < 2:
                rounds += 1
                hint = ("上一次输出在结尾被截断了。请从开头完整输出全文，"
                        "不要省略、不要续写。")
                if rounds == 2:
                    hint += "如果篇幅过长，请压缩到 3000 字以内，确保一次输出完整。"
                retry_messages = messages + [{"role": "user", "content": hint}]
                retried = self._retry_llm(
                    retry_messages,
                    lambda t: (not _looks_truncated(t)
                               and not _looks_like_meta_talk(t)),
                    "LLM 输出疑似截断，重试后仍不完整")
                # 本轮失败不立即返回：否则 rounds==2 的压缩重试永不可达
                # 。两轮都失败后才按失败处理。
                if retried:
                    text = retried
            if _looks_truncated(text) or _looks_like_meta_talk(text):
                self._last_llm_error = "LLM 输出疑似截断，重试两次后仍不完整，已丢弃"
                return ""
            return text
        except Exception as e:
            self._last_llm_error = str(e)
            return ""


    def _style_guidelines(self, style: str) -> str:
        """根据 Wiki 风格返回写作指引"""
        guidelines = {
            "comprehensive": (
                "目标读者是不懂代码的用户（老板、同事、客户），用通俗语言解释。"
                "内容要详细全面，不遗漏任何重要信息。"
            ),
            "reference": (
                "目标读者是有经验的开发者。内容精简，直接给出关键信息，"
                "不做过多的背景解释。使用表格和列表组织信息，方便快速查阅。"
            ),
            "tutorial": (
                "目标读者是新手。采用教程风格，逐步引导，每一步都解释清楚。"
                "可以包含「学习目标」「前置知识」「实践练习」等环节。"
            ),
            "plain": (
                "极简风格。只保留核心要点，用最简洁的语言描述。"
                "避免任何修饰性文字，每个模块不超过 3-5 句话。"
            ),
        }
        return guidelines.get(style, guidelines["comprehensive"])


    def _make_fact_constraint(self) -> str:
        """返回事实约束段落，插入到所有 LLM prompt 中，强制基于代码分析结果如实描述"""
        return (
            "⚠️ 事实约束（必须遵守）：\n"
            "1. 本项目是一个目录，包含多个独立的工具/模块，它们可能互不关联，不要编造成一个统一产品。\n"
            "2. 你所写的一切内容必须基于下方「项目分析结果」中的代码分析数据，不得自创概念、虚构功能。\n"
            "3. 描述模块时，直接引用分析结果中出现的类名、函数名、依赖库。\n"
            "4. 如果分析结果显示模块之间没有依赖关系，就说它们独立工作。\n"
            "5. 不要使用「平台」「系统」「架构分层」「数据流」等暗示统一产品的词语，除非分析结果证据确凿。\n"
            "6. 宁可保守（如实列出文件），不要夸张（编造模块间协作关系）。\n"
            "7. 引用文件路径必须与分析结果中的相对路径逐字一致，不得省略中间目录"
            "（例如 `pkg/sub/x.py` 不能写成 `pkg/x.py`）；分析清单未覆盖的文件不要编造路径。\n"
            "8. 文件总数以「文件数: N」为准；正文只列了样本，不得把样本数当成总数。\n"
            "9. 不得引用本文不存在的章节编号（如「见第四节」）；只能引用本文实际包含的标题，"
            "或直接给出命令/路径。\n"
            "10. 多语言口径：文件总数/语言分布以事实数据为准；仅对 Python 模块做 AST 级文档，"
            "JS/TS 等其他语言仅计入文件盘点，不得把 Python 子集说成整个工作区的事实。\n"
            "11. 不得在缺少依据时断言「无网页界面/没有前端」：事实数据检测到 HTML 或"
            "浏览器端 JS/TS 源码时必须明确说存在网页界面；未检测到时也要写明这是"
            "本次已扫描范围内的结果。\n"
            "12. 聚合工作区（根目录无源码、多个子项目）不得写成只有一个模块或单一产品，"
            "须如实说明是多项目/多子项目目录。\n"
        )


    def _extract_entry_files(self, meta: ProjectCodeMetadata) -> List[str]:
        """提取实证入口文件清单（is_entry_point 的文件），供业务概览"零幻想"引用。

        入口是业务结构的实证起点：由代码静态分析标记，不经过 LLM 推断，
        避免 LLM 编造"哪个文件是入口"。业务概览必须原样引用这份清单。
        """
        if not meta:
            return []
        entries = []
        for mod in meta.modules:
            for f in mod.files:
                if getattr(f, "is_entry_point", False):
                    rel = getattr(f, "rel_path", "")
                    if rel and rel not in entries:
                        entries.append(rel)
        return entries


    def _generate_overview(self, project_name: str, modules: List[WikiModule],
                           style: str = "comprehensive",
                           descriptions: Dict[str, str] = None,
                           meta: ProjectCodeMetadata = None) -> str:
        """生成 OVERVIEW.md — 业务视角报告。

        面向非技术 / 非程序员读者：用大白话讲清项目是做什么的、价值在哪、
        适合谁、怎么大致用起来。与 README/ARCHITECTURE/USAGE 等技术文档分层，
        侧重业务理解而非实现细节（社区反馈：Wiki 过于技术化，缺一份业务人员能看懂的）。

        减少幻想设计：入口清单由静态分析实证提取（_extract_entry_files），LLM 只能
        原样引用，不得编造；每个业务断言要求标注「✅实证 / ❓推测」分级，标识符用
        反引号包裹以便 _cite_verify 交叉校验，无法确证的宁可不说也不夸大。
        """
        guidelines = self._style_guidelines(style)
        desc_text = self._summarize_descriptions(descriptions or {})
        fact_data = self._make_arch_overview(meta, descriptions or {}) if meta else desc_text
        entries = self._extract_entry_files(meta)
        entry_list = "、".join(f"`{e}`" for e in entries) if entries else "（本次未检测到明确入口文件）"
        system_prompt = (
            f"你是一位既懂技术又会讲人话的资深产品顾问，为项目撰写一份"
            f"面向非技术读者（业务人员、管理层、投资人）的业务视角概览。"
            f"{guidelines}"
            "输出纯 Markdown。\n\n"
            "⚠️ 写作规则（减少幻想，务必遵守）：\n"
            "1. 用大白话，避免堆砌类名、函数名；必须提及代码标识符时用 `反引号` 包裹（供证据校验）。\n"
            "2. 只能引用下方「实证入口清单」「事实数据」「模块描述」中真实存在的模块/入口/依赖，\n"
            "   不得编造功能模块或入口文件。\n"
            "3. 每个断言分级标注：有模块/入口/依赖支撑的标「✅实证」；仅凭理解推断的标「❓推测」。\n"
            "4. 不要使用「平台」「系统」「引擎」等暗示统一产品的词语。\n"
            "5. 宁缺毋滥：无法确证的功能宁可不说，也不夸大。"
        )
        user_prompt = (
            f"请为目录 **{project_name}** 编写一份业务视角概览（OVERVIEW.md）。\n\n"
            f"Wiki 风格: {style} ({self.WIKI_STYLES.get(style, '')})\n\n"
            f"要求包含以下小节：\n"
            f"## 这是什么\n"
            f"  用一两段大白话说明这个项目是做什么的、解决什么问题。\n"
            f"## 核心价值\n"
            f"  列出主要好处（3-5 条，通俗短句；每条尽量标注实证或推测）。\n"
            f"## 适合谁\n"
            f"  基于代码推断目标用户，并以「❓推测」标注。\n"
            f"## 入口文件（实证清单，必须原样引用，不得增删）\n"
            f"  {entry_list}\n"
            f"  逐个用一句人话解释每个入口大致做什么。\n"
            f"## 大致怎么用\n"
            f"  用非技术语言描述从拿到项目到用起来的大致步骤；仅引用上述实证入口文件。\n"
            f"## 模块干什么用\n"
            f"  用一句话说明每个模块（目录）大致承担什么角色，标注实证或推测。\n\n"
            f"⚠️ 全文面向非技术读者；不确定处用「❓推测」标注，切勿编造。\n\n"
            f"=== 实证入口清单（零幻想，必引）===\n{entry_list}\n\n"
            f"=== 事实数据（模块/入口/依赖的事实来源）===\n{fact_data[:15000]}\n\n"
            f"=== 模块描述（理解各模块用途的参考）===\n{desc_text[:15000]}"
        )
        return self._llm_ask(system_prompt, user_prompt)


    def _generate_readme(self, project_name: str, summary: str,
                          modules: List[WikiModule], style: str = "comprehensive",
                          descriptions: Dict[str, str] = None,
                          meta: ProjectCodeMetadata = None) -> str:
        """生成 README.md（元数据为事实源，描述为风格参考）"""
        guidelines = self._style_guidelines(style)
        constraint = self._make_fact_constraint()
        desc_text = self._summarize_descriptions(descriptions or {})
        fact_data = self._make_arch_overview(meta, descriptions or {}) if meta else desc_text
        system_prompt = (
            f"你是一个技术文档撰写专家。编写 README。"
            f"{guidelines}"
            "输出纯 Markdown。\n\n"
            "⚠️ 写作规则：\n"
            "1. 所有类名、函数名、文件名必须来自下方「事实数据」，不得编造。\n"
            "2. 模块描述仅作为理解模块用途的参考，具体标识符以事实数据为准。\n"
            "3. 不要使用「平台」「系统」「引擎」等暗示统一产品的词语。"
        )
        user_prompt = (
            f"请为目录 **{project_name}** 编写 README.md 文档。\n\n"
            f"{constraint}\n"
            f"Wiki 风格: {style} ({self.WIKI_STYLES.get(style, '')})\n\n"
            f"要求：\n"
            f"1. 目录概述：一句话说明这个目录下放了哪些内容\n"
            f"2. 各模块：列出每个模块的名称和功能描述\n"
            f"3. 安装运行：如果事实数据中有入口文件（main.py/app.py），给出运行方式\n"
            f"4. 目录结构：列出实际目录名\n"
            f"5. 文档导航：链接到 docs/wiki/ 下的其他文档\n\n"
            f"=== 事实数据（以此为唯一准确来源）===\n{fact_data[:15000]}\n\n"
            f"=== 模块描述（风格参考，标识符以事实数据为准）===\n{desc_text[:15000]}"
        )
        return self._llm_ask(system_prompt, user_prompt)


    def _generate_architecture(self, project_name: str, summary: str,
                                modules: List[WikiModule], style: str = "comprehensive",
                                descriptions: Dict[str, str] = None,
                                meta: ProjectCodeMetadata = None) -> str:
        """生成 ARCHITECTURE.md（使用全量元数据）"""
        guidelines = self._style_guidelines(style)
        constraint = self._make_fact_constraint()
        # 从 meta 构建结构概览
        arch_meta = self._make_arch_overview(meta, descriptions or {})
        system_prompt = (
            f"你是一个技术文档专家。请基于下方实际代码结构数据，如实描述各个模块。"
            f"{guidelines}"
            "输出纯 Markdown。"
        )
        user_prompt = (
            f"请为目录 **{project_name}** 编写模块结构文档。\n\n"
            f"{constraint}\n"
            f"Wiki 风格: {style} ({self.WIKI_STYLES.get(style, '')})\n\n"
            f"要求：\n"
            f"1. 模块清单：列出每个目录及其中检测到的文件\n"
            f"2. 技术栈：只列出实际出现的库\n"
            f"3. 依赖关系：只列出现有的 import 依赖\n\n"
            f"以下是代码结构数据：\n\n{arch_meta[:30000]}"
        )
        return self._llm_ask(system_prompt, user_prompt)


    def _generate_installation(self, project_name: str, summary: str,
                                modules: List[WikiModule], style: str = "comprehensive",
                                meta: ProjectCodeMetadata = None) -> str:
        """生成 INSTALLATION.md"""
        guidelines = self._style_guidelines(style)
        constraint = self._make_fact_constraint()
        deps_info = self._extract_deps_info(summary)
        fact_data = self._make_arch_overview(meta, {}) if meta else summary
        system_prompt = (
            f"你是一个技术文档撰写专家。如实编写安装指南。"
            f"{guidelines}"
            "输出纯 Markdown。\n\n"
            "⚠️ 所有依赖库、文件名必须来自下方事实数据。"
        )
        user_prompt = (
            f"请为目录 **{project_name}** 编写 INSTALLATION.md 安装指南。\n\n"
            f"{constraint}\n"
            f"Wiki 风格: {style} ({self.WIKI_STYLES.get(style, '')})\n\n"
            f"要求：\n"
            f"1. 环境要求：只列事实数据中检测到的 requirements.txt / pyproject.toml 内容\n"
            f"2. 依赖安装：只列事实数据中出现的依赖库\n"
            f"3. 配置步骤：只列事实数据中检测到的 config 文件\n"
            f"4. 验证安装：只列事实数据中的入口文件\n\n"
            f"=== 事实数据 ===\n{fact_data[:15000]}\n\n"
            f"依赖信息：{deps_info}"
        )
        return self._llm_ask(system_prompt, user_prompt)


    def _generate_usage(self, project_name: str, summary: str,
                         modules: List[WikiModule], style: str = "comprehensive",
                         descriptions: Dict[str, str] = None,
                         meta: ProjectCodeMetadata = None) -> str:
        """生成 USAGE.md"""
        guidelines = self._style_guidelines(style)
        constraint = self._make_fact_constraint()
        desc_text = self._summarize_descriptions(descriptions or {})
        fact_data = self._make_arch_overview(meta, descriptions or {}) if meta else desc_text
        system_prompt = (
            f"你是一个技术文档撰写专家。如实编写使用说明。"
            f"{guidelines}"
            "输出纯 Markdown。\n\n"
            "⚠️ 所有入口文件、函数名必须来自下方事实数据。"
        )
        user_prompt = (
            f"请为目录 **{project_name}** 编写 USAGE.md 使用说明。\n\n"
            f"{constraint}\n"
            f"Wiki 风格: {style} ({self.WIKI_STYLES.get(style, '')})\n\n"
            f"要求：\n"
            f"1. 运行方式：只列事实数据中的 main.py/app.py/server.py 入口\n"
            f"2. 每个模块用法：基于模块描述说明用途，但入口函数以事实数据为准\n"
            f"3. 入口文件：列出事实数据中检测到的入口文件\n\n"
            f"=== 事实数据（标识符以此为唯一来源）===\n{fact_data[:15000]}\n\n"
            f"=== 模块描述（风格参考）===\n{desc_text[:15000]}"
        )
        return self._llm_ask(system_prompt, user_prompt)


    def _generate_module_docs(self, modules: List[WikiModule],
                               descriptions: Dict[str, str],
                               output_dir: str, style: str = "comprehensive",
                               meta: ProjectCodeMetadata = None,
                               cross_badges: Dict[str, dict] = None,
                               affected_modules: Optional[List[str]] = None,
                               progress_cb=None) -> List[str]:
        """生成 MODULES/ 目录下的模块文档

        Args:
            affected_modules: 非空时只生成这些模块的文档（R1 增量同步用）；
                              None 表示全量生成所有核心模块文档。
        """
        docs = []
        modules_dir = os.path.join(output_dir, "MODULES")
        guidelines = self._style_guidelines(style)
        constraint = self._make_fact_constraint()
        cross_badges = cross_badges or {}
        affected_set = set(affected_modules) if affected_modules is not None else None

        index = self._build_module_index(modules, cross_badges)
        index_conf = "high"
        if any(_has_non_python(getattr(m, "language_stats", {}) or {})
               for m in modules) or getattr(meta, "aggregate_workspace", False):
            index_conf = "medium"
        self._emit(docs, modules_dir, "_index.md", index,
                   front_matter=self._build_front_matter(
                       "index", title="模块索引",
                       description="模块列表与多语言代码盘点",
                       confidence=index_conf))

        # 为每个核心模块生成详细文档
        # 并发提速（测试反馈）：LLM 调用是网络 IO 主耗时段，用固定并发线程池并行执行；
        # 落盘/文档列表/进度回调仍回到主线程按原顺序执行，保证线程安全与输出顺序稳定。
        # 注：self._last_llm_error 仅作诊断提示，并发下最后写入者胜，不影响产物正确性。
        try:
            wmax = int(os.environ.get("CODEREF_WIKI_CONCURRENCY") or "4")
            wmax = max(1, min(wmax, 16))  # 防止误设超大并发耗尽连接
        except Exception:
            wmax = 4

        # 1) 主线程预算每个模块的 prompt 与落盘物料（纯本地计算，不耗时）
        plan = []
        for mod in modules:
            #  保留取消/进度检查点；预算阶段同样每模块回报，后台可提前收尾
            if progress_cb:
                progress_cb("wiki生成", 2, 3, f"准备模块文档: {mod.name}")
            if not mod.is_core:
                continue
            # R1 增量：只处理受影响模块
            if affected_set is not None and mod.name not in affected_set:
                continue
            desc = descriptions.get(mod.name, "")
            # 模块描述缺失也必须出模块文档：旧实现直接 continue，导致
            # MODULES/<模块>.md 静默缺件。描述只是风格参考，
            # 事实数据仍来自元数据，空描述时照常生成。

            # 交叉验证徽章：有铁证时注入文档顶部，供非技术人员核验描述可信度
            badge_md = ""
            mod_badge = cross_badges.get(mod.name)
            if mod_badge:
                try:
                    badge_md = module_badge_md(mod_badge.get("status", ""))
                except Exception:
                    badge_md = ""

            # R3 证据锚定：confirmed/partial 的符号锚定到 Git 文件+行号+commit
            anchor_md = ""
            if mod_badge and mod_badge.get("status") in ("confirmed", "partial"):
                confirmed = mod_badge.get("confirmed") or []
                if confirmed:
                    project_path = getattr(meta, "project_path", "") if meta else ""
                    anchors = self._anchor_evidence(confirmed, project_path, self._git_bin())
                    if anchors:
                        anchor_md = (
                            "> **证据锚定**（Git 文件+行号+commit，来自知识图谱调用闭包）：\n>\n"
                            + "\n".join(f"> - {a}" for a in anchors)
                            + "\n"
                        )

            # R2 front matter：模块文档带 source（相对项目根）与 confidence（徽章映射）
            conf = "high"
            if mod_badge:
                conf = WIKI_CONFIDENCE_MAP.get(mod_badge.get("status"), "high")
            # 含非 Python 代码文件的模块只做了 Python AST 级文档（其他语言仅盘点），
            # 不能给 high 置信度（issue #26）；聚合工作区同样降级。
            mod_lang_stats = getattr(mod, "language_stats", {}) or {}
            mod_non_py = _has_non_python(mod_lang_stats)
            if conf == "high" and (mod_non_py or
                                   getattr(meta, "aggregate_workspace", False)):
                conf = "medium"
            source = ""
            if meta:
                try:
                    source = os.path.relpath(mod.path, meta.project_path).replace("\\", "/")
                except Exception:
                    source = mod.path
            front_matter = self._build_front_matter(
                "module", title=mod.name,
                description=(mod_badge.get("reason", "") if mod_badge else ""),
                source=source, confidence=conf,
            )

            # 从 meta 提取该模块的事实数据
            mod_meta_text = ""
            if meta:
                for mm in meta.modules:
                    if mm.name == mod.name:
                        mod_meta_text = self._module_metadata_to_text(mm)
                        break
            scope_extra = ""
            if mod_non_py:
                scope_extra = (f"5. 多语言范围限制：{WIKI_SCOPE_NOTE}；"
                               f"非 Python 文件（{_format_lang_stats(mod_lang_stats)}）"
                               "只能列文件名/盘点数量，不得编造其内部类与函数。\n\n")
            system_prompt = (
                f"你是一个技术文档撰写专家。如实编写模块文档。"
                f"{guidelines}"
                "输出纯 Markdown。\n\n"
                "⚠️ 所有类名、函数名、文件名必须来自下方事实数据。"
                + ("\n⚠️ 本模块含非 Python 代码文件，仅计入盘点、未做 AST 级解析，"
                   "不得把 Python 符号当作全部实现。" if mod_non_py else "")
            )
            user_prompt = (
                f"请为目录下的 **{mod.name}** 模块编写文档。\n\n"
                f"{constraint}\n"
                f"Wiki 风格: {style} ({self.WIKI_STYLES.get(style, '')})\n\n"
                f"要求：\n"
                f"1. 模块内容：只列事实数据中检测到的文件\n"
                f"2. 类与函数：只列事实数据中出现的类和函数\n"
                f"3. 依赖关系：只列事实数据中的依赖\n"
                f"4. 使用方式：如果有入口文件说明如何运行\n"
                f"{scope_extra}"
                f"=== 事实数据（以此为唯一准确来源）===\n{mod_meta_text[:15000] if mod_meta_text else ''}\n\n"
                f"=== 模块描述（风格参考）===\n{desc[:10000]}"
            )
            plan.append(dict(name=mod.name, badge_md=badge_md, anchor_md=anchor_md,
                             front_matter=front_matter, prompt=(system_prompt, user_prompt)))

        # 2) 并发调用 LLM（网络 IO 并行）；每完成一个立即落盘。
        # 旧实现把所有结果攒到全部完成后再写，外部实测「15 分钟 0 文件落盘」：
        # 大项目 300+ 模块时，取消信号也要等整批 LLM 结束才生效。改为
        # as_completed 逐篇写盘 + 逐篇回报进度，取消可在两篇之间立即收尾，
        # 且已生成的文档不会因后续模块慢/失败而全部丢失。
        def _gen(item):
            sp, up = item["prompt"]
            return item["name"], self._llm_ask(sp, up)

        ex = ThreadPoolExecutor(max_workers=wmax) if plan else None
        try:
            if ex is not None:
                fut_map = {ex.submit(_gen, it): it for it in plan}
                done = 0
                for fut in as_completed(fut_map):
                    item = fut_map[fut]
                    name = item["name"]
                    try:
                        _, content = fut.result()
                    except Exception as exc:  # noqa: BLE001 —— 单篇失败不拖垮整批
                        content = ""
                        self._last_llm_error = f"{name}: {exc}"
                    done += 1
                    if item["badge_md"] and content:
                        content = item["badge_md"] + "\n" + content
                    if item["anchor_md"] and content:
                        content = item["anchor_md"] + "\n" + content
                    # 先落盘再回报进度：progress_cb 是取消检查点，抛异常时本批
                    # 已完成的文档必须已在磁盘上（外部反馈 C10）。
                    self._emit(docs, modules_dir, f"{name}.md", content,
                               front_matter=item["front_matter"])
                    if progress_cb:
                        progress_cb(
                            "wiki生成", 2, 3,
                            f"写入模块文档: {name}（{done}/{len(plan)}）")
        finally:
            if ex is not None:
                # 取消/异常时不再等待剩余 LLM 调用；已写文档保留
                ex.shutdown(wait=False, cancel_futures=True)

        return docs


    def _summarize_descriptions(self, descriptions: Dict[str, str]) -> str:
        """将 Stage 2 模块描述转为紧凑文本"""
        lines = []
        for mod_name, desc in descriptions.items():
            lines.append(f"## {mod_name}")
            lines.append(desc[:1500])  # 每个模块描述截断以防超长
            lines.append("")
        return "\n".join(lines)


    def _make_arch_overview(self, meta: ProjectCodeMetadata,
                            descriptions: Dict[str, str]) -> str:
        """从元数据构建架构概览（多语言盘点口径，issue #26）"""
        lines = [f"总文件数: {meta.total_files if meta else '?'} 个代码文件"
                 "（.py/.js/.mjs/.cjs/.ts/.tsx/.jsx 全部语言盘点）"]
        lang_stats = getattr(meta, "language_stats", {}) if meta else {}
        if lang_stats:
            lines.append(f"语言分布: {_format_lang_stats(lang_stats)}")
        lines.append(f"模块数: {len(meta.modules) if meta else '?'} 个（按目录模块盘点）")
        non_py = getattr(meta, "non_python_files", 0) if meta else 0
        scope_note = getattr(meta, "scope_note", "") if meta else ""
        if non_py or scope_note:
            lines.append(f"范围限制: {scope_note or WIKI_SCOPE_NOTE}"
                         f"（非 Python 代码文件 {non_py} 个仅计入盘点）")
        if meta and getattr(meta, "aggregate_workspace", False):
            sub_dirs = getattr(meta, "subproject_dirs", []) or []
            lines.append(
                "工作区形态: 聚合工作区/多项目（根目录无直接源码，检测到 "
                f"{len(sub_dirs)} 个子项目）——不得写成只有一个模块或单一项目；"
                "各子项目/目录独立维护")
        has_frontend = bool(getattr(meta, "has_frontend_source", False))
        if has_frontend:
            ev = getattr(meta, "frontend_evidence", []) or []
            ev_text = "、".join(ev[:5])
            lines.append("界面形态: 检测到浏览器端/前端源码"
                         + (f"（如 {ev_text}）" if ev_text else "")
                         + "，存在网页界面，不得写成「无网页界面」")
        if meta and meta.has_web_framework:
            lines.append("Web 框架: 检测到 Python Web 框架（见下方依赖/文件）")
        elif not has_frontend:
            lines.append("界面形态: 在本次已扫描的代码文件中未检测到 Python Web 框架"
                         "或 HTML/浏览器端源码（仅为已扫描范围内的结果，不能据此"
                         "断言整个目录绝对没有网页界面）")
        lines.append("")
        if meta:
            for mod in meta.modules:
                entry_files = [f.rel_path for f in mod.files if f.is_entry_point]
                mod_lang = _format_lang_stats(
                    getattr(mod, "language_stats", {}) or {})
                lang_suffix = f"；语言: {mod_lang}" if mod_lang else ""
                lines.append(f"### {mod.name} ({mod.total_files} 文件{lang_suffix})")
                if entry_files:
                    lines.append(f"入口: {', '.join(entry_files)}")
                # 所有文件的类/函数摘要（非 Python 文件无 AST 符号，只列文件名）
                all_classes = []
                all_funcs = []
                all_imports = set()
                non_py_files = []
                for f in mod.files:
                    if (getattr(f, "language", "python") or "python") != "python":
                        non_py_files.append(f"{f.rel_path}({f.language})")
                        continue
                    for c in f.classes:
                        all_classes.append(c["name"])
                    for fn in f.functions:
                        all_funcs.append(fn["name"])
                    for imp in f.imports:
                        all_imports.add(imp)
                if non_py_files:
                    lines.append("非 Python 文件(仅盘点，未做 AST 解析): "
                                 + ", ".join(non_py_files[:12])
                                 + (" ..." if len(non_py_files) > 12 else ""))
                if all_classes:
                    lines.append(f"类: {', '.join(all_classes[:10])}")
                if all_funcs:
                    lines.append(f"函数: {', '.join(all_funcs[:10])}")
                if all_imports:
                    lines.append(f"依赖: {', '.join(sorted(all_imports)[:15])}")
                lines.append("")
        return "\n".join(lines)


    def _locate_kg_db(self, project_path: str) -> Optional[str]:
        """定位知识图谱数据库；图谱不存在返回 None（调用方据此降级）。"""
        try:
            from core.code_knowledge_graph import CodeKnowledgeGraph
            db = CodeKnowledgeGraph(project_path).db_path
            if db and os.path.exists(db):
                return db
        except Exception as e:
            logger.warning(f"定位知识图谱数据库失败: {e}")
        return None


    def _discover_entry_points(self, meta: ProjectCodeMetadata,
                               fv=None, symbol_index: dict = None) -> List[dict]:
        """规模化：自动发现真正的业务入口（issue #28）。

        旧实现从「入口文件所在模块的全部函数」里挑第一个（优先无 caller 的函数），
        会把 kill_port 这类内部 helper 当成业务入口并生成 ENTRIES/*_kill_port.md。
        现在只认真实用户入口：
          1. 入口文件里的显式入口函数（main / cli / run / start / entry / launch /
             serve / app）；
          2. `if __name__ == "__main__"` 块实际调用的函数（剔除已被其他命名函数
             调用的内部 helper）；
          3. `__main__` 脚本本身（无函数）→ 脚本级入口（func 为空，key 用模块名）；
          4. 标准入口文件名（main.py/app.py/cli.py/run.py/server.py）且无函数。
        不再把「函数名匹配/模块里第一个函数」当业务入口。
        返回 [{key, module, func, files, entry_file, has_kg}]。
        """
        if not meta:
            return []
        project_path = getattr(meta, "project_path", "") or ""
        if symbol_index is None and project_path and os.path.isdir(project_path):
            symbol_index = _build_symbol_index(project_path)
        calls_all = (symbol_index or {}).get("calls") or {}

        entries: List[dict] = []
        seen = set()
        for mod in meta.modules:
            for f in mod.files:
                if not getattr(f, "is_entry_point", False):
                    continue
                if (getattr(f, "language", "python") or "python") != "python":
                    continue
                file_func_names = [fn.get("name") for fn in (f.functions or [])]
                named = [fn.get("name") for fn in (f.functions or [])
                         if str(fn.get("name") or "").lower() in ENTRY_FUNCTION_NAMES]
                candidates: List[str] = []
                if named:
                    candidates = list(dict.fromkeys(named))
                elif getattr(f, "main_calls", None):
                    helpers = set()
                    for nm in f.main_calls:
                        for c in calls_all.get(nm, []):
                            caller = c.get("caller") or ""
                            if caller and caller != "<module>":
                                helpers.add(nm)
                                break
                    candidates = [nm for nm in f.main_calls
                                  if nm in file_func_names and nm not in helpers
                                  and not _looks_like_helper_name(nm)]
                if not candidates and getattr(f, "has_main_block", False):
                    candidates = [""]
                if not candidates and not file_func_names:
                    base = os.path.basename(f.rel_path).lower()
                    if base in ("main.py", "app.py", "cli.py", "run.py", "server.py"):
                        candidates = [""]
                for chosen in candidates:
                    key = self._sanitize_doc_name(
                        f"{mod.name}_{chosen}" if chosen else mod.name)
                    if key in seen:
                        continue
                    seen.add(key)
                    entries.append({
                        "key": key,
                        "module": mod.name,
                        "func": chosen,
                        "files": [f.rel_path],
                        "entry_file": f.rel_path,
                        "has_kg": bool(fv),
                    })
        return entries


    def _extract_entry_chain(self, entry: dict, fv=None) -> List[dict]:
        """用 FlowVerifier 提取入口的实证调用链（调用闭包内函数节点）。

        fv: FlowVerifier 实例（generate 阶段复用，不再重复加载图谱）。
        返回 [{name, file, line, doc}]；图谱缺失或入口未命中返回 []。
        """
        if not fv:
            return []
        try:
            spec = f"{entry['module']}.{entry['func']}" if entry.get("func") \
                else entry["module"]
            return fv.entry_chain(spec, max_depth=8)
        except Exception:
            return []


    def _generate_entry_doc(self, project_name: str, entry: dict,
                            chain: List[dict], style: str,
                            meta: ProjectCodeMetadata,
                            symbol_index: dict = None) -> str:
        """LLM 把入口的实证调用链翻译成人话（入口级 L1 人话版）。

        issue #28 修复：
        - 生成前清理整篇代码围栏（入口文档不得整篇包在 ``` 里）；
        - 证据附录由同一工作区完整定义/调用索引确定性生成，多定义/多调用
          如实列出，不再出现「只确证一处/无调用方」与源码不符的陈述；
        - 「未查到」与「确定没有」分开表述，非 Python 文件未覆盖时写明范围限制。
        """
        guidelines = self._style_guidelines(style)
        project_path = getattr(meta, "project_path", "") or ""
        if symbol_index is None and project_path and os.path.isdir(project_path):
            symbol_index = _build_symbol_index(project_path)
        if symbol_index is None:
            symbol_index = {"defs": {}, "calls": {}, "direct_calls": {},
                            "py_files": [], "non_py_count": 0}
        ev_lines = []
        for i, s in enumerate(chain, 1):
            loc = f"{s['file']}:{s['line']}" if s["file"] else s["name"]
            doc = f" —— {s['doc'][:80]}" if s["doc"] else ""
            ev_lines.append(f"{i}. `{s['name']}` ({loc}){doc}")
        evidence = "\n".join(ev_lines) if ev_lines else "（本次未提取到实证调用链）"
        ev_md = _format_entry_evidence_markdown(entry, chain, symbol_index, meta)
        index_summary = ev_md.replace("## 证据附录（同一工作区源码静态索引）",
                                      "同一工作区源码静态定义/调用索引").strip()

        system_prompt = (
            f"你是一位既懂技术又擅长讲人话的产品顾问。为项目 **{project_name}** 的"
            f"某个业务入口撰写一篇面向非技术读者的「入口流程人话版」。{guidelines}"
            "输出纯 Markdown（不要用代码围栏包裹整篇文档）。\n\n"
            "⚠️ 写作规则（减少幻想，务必遵守）：\n"
            "1. 用大白话解释这个入口是做什么的、进来要什么、出去给什么。\n"
            "2. 只能引用下方「实证调用链」「静态定义/调用索引」中真实存在的函数/文件，不得编造步骤。\n"
            "3. 提及代码标识符用 `反引号` 包裹（供证据校验）。\n"
            "4. 每个步骤标注确信度：有实证调用链支撑标「✅实证」，仅凭理解推断标「❓推测」。\n"
            "5. 宁缺毋滥：无法确证的步骤宁可不说，也不夸大。\n"
            "6. 证据数量必须与「静态定义/调用索引」一致：索引显示几个定义就写几个、"
            "几处调用就列几处，不得写成「只确证一处」「没有调用方」；"
            "索引未查到调用时须说明是已索引 Python 范围内的结果（存在范围限制）。\n"
            "7. 只描述入口本身及其真实下游，不要把同模块的内部 helper 当成业务入口。"
        )
        entry_desc = (
            f"### {entry['module']} 入口\n"
            f"入口函数: `{entry.get('func') or '(脚本级入口)'}`\n"
            f"入口文件: {', '.join(entry.get('files') or []) or '(未识别)'}\n"
            f"实证状态: {'✅ 有知识图谱实证调用链' if chain else '⚠️ 无图谱（弱实证，以下为基于模块理解的推测）'}"
        )
        user_prompt = (
            f"请为入口 **{entry['module']}** 撰写一篇入口流程说明，包含：\n"
            f"## {entry['module']} 入口是做什么的\n"
            f"  一两段人话说明。\n"
            f"## 它大致怎么做\n"
            f"  依据实证调用链，按顺序用大白话描述流程步骤（每步标注实证/推测）。\n"
            f"## 进入这个入口需要什么 / 它产出什么\n"
            f"  基于实证调用链推断输入输出，标注实证或推测。\n\n"
            f"=== 入口信息 ===\n{entry_desc}\n\n"
            f"=== 实证调用链（零幻想，只能引用，不得增删编造）===\n{evidence}\n\n"
            f"=== 同一工作区源码静态定义/调用索引（与源码逐条核对，数量必须一致）===\n"
            f"{index_summary}"
        )
        doc = self._llm_ask(system_prompt, user_prompt)
        if not doc:
            return ""
        doc = _strip_outer_code_fence(doc)
        return doc.rstrip() + "\n" + ev_md


    def _extract_cross_module_flows(self, fv=None) -> List[dict]:
        """聚合跨模块 CALLS 边为业务数据流（模块→模块）。

        fv: FlowVerifier 实例（generate 阶段复用）；None 表示图谱缺失，返回 []。
        返回 [{source, target, funcs, count}]（无实证则不生数据流）。
        """
        if not fv:
            return []
        try:
            return fv.cross_module_flows()
        except Exception:
            return []


    def _generate_flow_doc(self, project_name: str, flow: dict,
                           style: str) -> str:
        """LLM 把跨模块数据流实证翻译成人话（数据流级 L2 人话版）。"""
        guidelines = self._style_guidelines(style)
        func_text = "、".join(f"`{f}`" for f in flow["funcs"]) or "（未识别具体函数）"
        system_prompt = (
            f"你是一位既懂技术又擅长讲人话的业务分析师。为项目 **{project_name}** 撰写一篇"
            f"面向非技术读者的「数据流说明」，解释数据/调用如何从一个模块流向另一个模块。{guidelines}"
            "输出纯 Markdown。\n\n"
            "⚠️ 写作规则（减少幻想，务必遵守）：\n"
            "1. 只能引用下方「实证数据流边」中真实存在的模块与函数，不得编造。\n"
            "2. 提及代码标识符用 `反引号` 包裹（供证据校验）。\n"
            "3. 不确定模块之间传递的具体字段时，用「❓推测」标注，不要假装知道。\n"
            "4. 讲清业务意义即可，不要过度展开实现细节。"
        )
        user_prompt = (
            f"请说明数据流 **{flow['source']} → {flow['target']}**：\n"
            f"## 谁在向谁要东西\n"
            f"  用大白话说清源模块依赖目标模块的什么能力。\n"
            f"## 传递了什么\n"
            f"  基于实证调用的函数推断传递内容，标注实证或推测。\n"
            f"## 为什么这样设计\n"
            f"  结合业务理解给出一两句推测，标注「❓推测」。\n\n"
            f"=== 实证数据流边（零幻想，只能引用）===\n"
            f"源模块: `{flow['source']}`\n"
            f"目标模块: `{flow['target']}`\n"
            f"跨模块调用函数: {func_text}\n"
            f"调用次数: {flow['count']}"
        )
        return self._llm_ask(system_prompt, user_prompt)


    def _make_web_info(self, meta: ProjectCodeMetadata) -> str:
        """从元数据提取 Web 框架信息"""
        if not meta or not meta.has_web_framework:
            return "未检测到 Web 框架。"
        lines = ["检测到 Web 框架。以下文件可能包含路由/端点："]
        for mod in meta.modules:
            for f in mod.files:
                if any(imp.lower() in {"fastapi", "flask", "django", "aiohttp",
                                       "starlette", "apirouter"} for imp in f.imports):
                    lines.append(f"  - {mod.name}/{f.rel_path}")
                    for c in f.classes:
                        lines.append(f"    class {c['name']}")
                    for fn in f.functions:
                        lines.append(f"    def {fn['name']}()")
        return "\n".join(lines)


    def _project_string_literals(self, meta: ProjectCodeMetadata) -> set:
        """项目源码中的字符串字面量集合（常量 / 字典 key），按项目缓存。

        回归记录：`DIMENSIONS = {"keyword_completeness": ...}` 这类业务词在
        文档里应视为已知，但它们不是类/函数/文件名，旧 known 集合收不到，
        cite-fix 会把它们当错名改写掉。AST 只扫一次，40 篇文档复用缓存。
        """
        pp = getattr(meta, "project_path", "") or ""
        cache = getattr(self, "_str_literals_cache", None)
        if cache and cache[0] == pp:
            return cache[1]
        lits = set()
        if pp and os.path.isdir(pp):
            for mod in meta.modules:
                # rel_path 是相对**模块目录**（_build_code_metadata 用
                # relpath(fpath, mod.path)），必须再拼回 mod.path 才能读到源码
                # （CodeRabbit minor：旧实现按项目根拼，真实仓全部读不到）。
                base = mod.path or ""
                if base and not os.path.isabs(base):
                    base = os.path.join(pp, base)
                base = base or pp
                for f in mod.files:
                    fp = os.path.join(base, f.rel_path)
                    try:
                        with open(fp, encoding="utf-8", errors="ignore") as fh:
                            tree = ast.parse(fh.read())
                    except Exception:  # noqa: BLE001 —— 单文件解析失败跳过
                        continue
                    for node in ast.walk(tree):
                        if isinstance(node, ast.Constant) and \
                                isinstance(node.value, str):
                            v = node.value.strip()
                            if 2 <= len(v) <= 80 and " " not in v and "\n" not in v:
                                lits.add(v)
        self._str_literals_cache = (pp, lits)
        return lits


    def _cite_verify(self, text: str, meta: ProjectCodeMetadata,
                     doc_name: str) -> List[str]:
        """从生成的文本中提取反引号标识符，与元数据交叉核对

        Returns:
            未在元数据中验证通过的标识符列表
        """
        if not meta:
            return []

        # 1. 提取所有反引号片段
        tokens = set()
        for m in re.finditer(r'`([^`]+)`', text):
            token = m.group(1).strip()
            # 过滤：太短、太长、含空格、换行、纯数字
            if len(token) < 2 or len(token) > 80:
                continue
            if ' ' in token or '\n' in token:
                continue
            if token.isdigit():
                continue
            # 过滤含中文的文本（代码标识符不含中文）
            if re.search(r'[\u4e00-\u9fff]', token):
                continue
            # 过滤纯标点或纯符号
            if re.match(r'^[^\w]+$', token):
                continue
            tokens.add(token)

        # 2. 收集元数据中所有已知标识符
        known = set()
        # 类名 + 方法名
        for mod in meta.modules:
            for f in mod.files:
                for c in f.classes:
                    known.add(c["name"])
                    for m in c.get("methods", []):
                        known.add(m)
        # 函数名
        for mod in meta.modules:
            for f in mod.files:
                for fn in f.functions:
                    known.add(fn["name"])
        # 文件名（含正反斜杠两种路径格式）
        for mod in meta.modules:
            for f in mod.files:
                known.add(f.rel_path)
                known.add(f.rel_path.replace("\\", "/"))
                known.add(f.rel_path.replace("/", "\\"))
                known.add(os.path.basename(f.rel_path))
        # 目录名
        for mod in meta.modules:
            for f in mod.files:
                d = os.path.dirname(f.rel_path)
                if d and d != ".":
                    known.add(d)
                    known.add(d.replace("\\", "/"))
                # 逐级目录名：文档里常单独引用 `_skills` 这类目录片段，
                # 只登记完整相对路径会把合法路径片段判成未验证（U-94）。
                for part in re.split(r"[\\/]+", d or ""):
                    if part and part != ".":
                        known.add(part)
                # 文件名词干（去扩展名）：`chonggou`、`research_engine` 等
                stem = os.path.splitext(os.path.basename(f.rel_path))[0]
                if stem:
                    known.add(stem)
        # 依赖库名
        for mod in meta.modules:
            for f in mod.files:
                for imp in f.imports:
                    known.add(imp)
        # 模块名
        for mod in meta.modules:
            known.add(mod.name)
        # 项目名
        known.add(os.path.basename(meta.project_path))

        # 小写化用于忽略大小写匹配
        known_lower = {k.lower() for k in known}
        # 字符串常量 / 字典 key 也是项目里真实存在的名字
        known_lower |= {v.lower() for v in self._project_string_literals(meta)}

        # 3. 校验
        unverified = []
        for token in sorted(tokens):
            # 标准化：去拖尾斜杠，连字符转下划线
            t = token.rstrip("/").rstrip("\\")
            t = t.replace("-", "_")
            if t.lower() in self.CITE_IGNORE:
                continue
            if t.lower() in known_lower:
                continue
            # 去掉 .py / .json 等后缀再试
            base = re.sub(r'\.(py|json|yaml|yml|toml|cfg|ini|md|txt|html|css|js|ts)$', '', t)
            if base.lower() in known_lower:
                continue
            # 去掉可能的 () 后缀（函数调用）
            base2 = re.sub(r'\(.*\)$', '', t)
            if base2.lower() in known_lower:
                continue
            # 前缀族：`research_` / `search_` / `beh_` 是文件名前缀而非符号，
            # 文档用它们指代一族文件属正常内容。
            if t.endswith("_") and len(t) >= 3 and any(
                    k.startswith(t.lower()) for k in known_lower):
                continue
            unverified.append(token)

        if unverified:
            print(f"[cite-verify] {doc_name}: {len(unverified)} 个未验证标识符: {unverified[:20]}")

        return unverified


    def _cite_fix(self, doc_text: str, doc_name: str, unverified: List[str],
                   meta: ProjectCodeMetadata) -> str:
        """让 LLM 根据校验结果修复文档段落"""
        if not unverified:
            return doc_text

        system_prompt = (
            "你是一个文档校对专家。你的任务是修正下文中出现的代码标识符错误。\n"
            "以下标识符在代码中不存在，请将它们替换为文中合理且实际存在的名称，"
            "或删除含这些标识符的句子。\n"
            "不要改变文章的整体结构和写作风格。\n"
            "输出修正后的全文。"
        )
        user_prompt = (
            f"文档: {doc_name}\n\n"
            f"不存在的标识符 ({len(unverified)} 个): {', '.join(unverified[:20])}\n"
            f"{'...' if len(unverified) > 20 else ''}\n\n"
            f"原文:\n```\n{doc_text[:30000]}\n```\n\n"
            f"请修正后输出全文。"
        )
        fixed = self._llm_ask(system_prompt, user_prompt)
        if not fixed or len(fixed) <= 100:
            return doc_text
        # 模型可能把校对提示词/推理过程当正文回传：
        # 命中提示词特征时保留原文，绝不把内部指令交付给用户。
        if _looks_like_meta_talk(fixed) or any(
                m in fixed for m in ("任务：文档校对专家", "不存在的标识符",
                                     "输出修正后", "请将它们替换为文中合理")):
            logger.warning(f"[cite-fix] {doc_name}: 返回疑似提示词回显，保留原文")
            return doc_text
        return fixed


    def _cite_repair(self, doc_text: str, doc_name: str,
                     meta: ProjectCodeMetadata,
                     cite_warnings: List[str]) -> str:
        """cite-verify → fix → 复验 → 门禁 的统一收口。

        7 个全局文档入口原先各自复制 verify/fix/warning，导致两个问题：
          - cite-fix 回写前没有截断门禁（二次截断会把原文变成占位）；
          - 修复后不复验，warnings 仍宣称「修复了 N 个」。
        这里统一为：修复稿必须非空、不截断；回写前复跑 `_cite_verify`，
        未清零时如实记录剩余项，不把「已修复」当质量信号。
        """
        uv = self._cite_verify(doc_text, meta, doc_name)
        if not uv:
            return doc_text
        fixed = self._cite_fix(doc_text, doc_name, uv, meta)
        if not fixed or len(fixed) <= 100:
            cite_warnings.append(
                f"- {doc_name}: 校对未产出可用修复稿，保留原文（{len(uv)} 个待核）")
            return doc_text
        if _looks_truncated(fixed):
            cite_warnings.append(
                f"- {doc_name}: 校对回写被判截断，保留原文（{len(uv)} 个待核）")
            return doc_text
        remain = self._cite_verify(fixed, meta, doc_name)
        if remain:
            cite_warnings.append(
                f"- {doc_name}: 校对后仍有 {len(remain)} 个未验证标识符: "
                f"{', '.join(remain[:8])}")
        else:
            cite_warnings.append(
                f"- {doc_name}: 修复了 {len(uv)} 个未验证标识符: "
                f"{', '.join(uv[:8])}")
        return fixed


    def _generate_api_doc(self, project_name: str, summary: str,
                           modules: List[WikiModule], style: str = "comprehensive",
                           meta: ProjectCodeMetadata = None) -> str:
        """生成 API.md（Web 框架专用）"""
        guidelines = self._style_guidelines(style)
        constraint = self._make_fact_constraint()
        web_info = self._make_web_info(meta)
        system_prompt = (
            f"你是一个 API 文档撰写专家。如实编写 API 文档。"
            f"{guidelines}"
            "输出纯 Markdown。\n\n"
            "⚠️ 所有端点、路由、参数必须来自下方事实数据，不得编造。"
        )
        user_prompt = (
            f"请为目录 **{project_name}** 编写 API.md 文档。\n\n"
            f"{constraint}\n"
            f"Wiki 风格: {style} ({self.WIKI_STYLES.get(style, '')})\n\n"
            f"要求：\n"
            f"1. 只列事实数据中检测到的 Web 框架文件和其中定义的类/函数\n"
            f"2. 每个文件路径如实写明\n"
            f"3. 如果没有检测到路由信息，直接写「未检测到 API 端点」\n\n"
            f"=== 事实数据 ===\n{web_info[:15000]}"
        )
        return self._llm_ask(system_prompt, user_prompt)


    def _extract_deps_info(self, summary: str) -> str:
        """从摘要中提取依赖信息"""
        # 搜索 "依赖:" 行
        deps = re.findall(r'\*\*依赖\*\*:\s*(.+)', summary)
        if deps:
            return "\n".join(deps[:5])
        return "未找到明确的依赖信息"



# ═══════════════════════════════════════════════════════════════════
# _WikiEmitMixin：落盘 / 索引 / 钩子（front matter、模块/全局索引、git hook、agent 指针）
# ═══════════════════════════════════════════════════════════════════
class _WikiEmitMixin:
    def _invalidate_last_update(self, output_dir: str) -> None:
        """删除表示「上次生成成功」的增量检查点 .last-update.json（幂等、容错）。

        失败/截断（issue #27）与取消/异常中断（progress_cb 抛 TaskCancelled 绕过
        finalize）路径都必须调用：旧成功标记残留会让下次增量把含失败占位的模块
        误当已同步跳过。
        """
        stale = os.path.join(output_dir or "", WIKI_LAST_UPDATE_FILE)
        try:
            if os.path.exists(stale):
                os.remove(stale)
        except OSError:
            pass

    def _finalize_generation(self, project_path: str, output_dir: str,
                             enable_git_hook: bool, enable_agent_pointer: bool,
                             git_bin, result: WikiResult,
                             full_run: bool = True,
                             include_subprojects: bool = False):
        """阶段 4：Git hook / Agent 指针（R7）/ 失败汇总 / 增量状态（R1）与 Last-good 门控（R3）。"""
        # 6. Git hook 配置
        if enable_git_hook:
            self._setup_git_hook(project_path, output_dir)

        # R7: Agent 指针集成（在项目根维护 AGENTS.md 的 CodeRef Wiki 指针区块）
        if enable_agent_pointer:
            self._write_agent_pointer(project_path, output_dir)

        # 清理旧版本残留（只在全量路径；增量模式未重写的页面仍是有效产物）
        if full_run:
            self._cleanup_stale_docs(output_dir, include_subprojects, result)

        # 汇总本次生成失败（主项目 + 子项目），让调用方感知"部分文档生成失败"
        self._summarize_failures(result)

        # R1: 生成结束后更新增量同步状态文件（写当前 HEAD；仅无错误时更新，
        # 避免把"生成失败"误记为"已同步到 HEAD"导致下次增量漏更）。
        # 无 git 环境时 gitHead 记为 null，状态文件仍生成（记录更新时间/文档数）。
        # issue #27：出现任何截断/失败/未落盘文档都不得写成功状态标记。
        has_failures = bool(self._failed_docs or self._truncated_docs
                            or self._unwritten_docs)
        if not result.errors and not has_failures:
            head = self._git_head(git_bin, project_path) if git_bin else None
            self._save_last_update(output_dir, head, len(result.documents))
        else:
            # issue #27：本次存在截断/失败文档时，不保留上一次的成功状态标记，
            # 避免下游把旧 `.last-update.json` 误读成「本次 Wiki 已完整更新」。
            self._invalidate_last_update(output_dir)

        # R3: Last-good 门控（本次无错误则备份当前产物；有错误保留上次可用版本）
        if not result.errors and not has_failures:
            self._save_last_good(output_dir)
        else:
            absp = os.path.abspath(output_dir)
            last_good = os.path.join(os.path.dirname(absp),
                                     os.path.basename(absp) + WIKI_LAST_GOOD_DIR)
            # 全新输出目录并没有「上次可用版本」，不能给出与实际不符的保留承诺
            # 。
            if os.path.isdir(last_good):
                result.warnings.append("本次生成未通过校验，已保留上次可用版本（.last-good）。")
            else:
                result.warnings.append(
                    "本次生成未通过校验，且尚无上次可用版本；请按 errors 修复后重跑。")


    def _cleanup_stale_docs(self, output_dir: str, include_subprojects: bool,
                            result: WikiResult) -> None:
        """删除带 CodeRef 生成签名、但不属于本次产物的旧页。

        只在全量重建时调用：增量模式本次只重写受影响文档，其余页面仍是有效
        产物，按「本次没写」判旧页会把它们整批误删（外部 v5.21.22 实测）。
        """
        generated = set(self._written_paths)
        removed = []
        for root, dirs, files in os.walk(output_dir):
            # include_subprojects=False 时不动子项目产物：调用方只是关掉更新，
            # 不等于要求删除已有子项目 Wiki。
            if (not include_subprojects
                    and os.path.abspath(root) == os.path.abspath(output_dir)):
                dirs[:] = [d for d in dirs if d != "subprojects"]
            for fn in files:
                if not fn.endswith(".md") or fn == WIKI_INSTRUCTIONS_FILE:
                    continue
                fp = os.path.abspath(os.path.join(root, fn))
                if fp in generated:
                    continue
                try:
                    with open(fp, "r", encoding="utf-8", errors="ignore") as f:
                        head = f.read(2048)
                    # 只删「有 CodeRef 生成签名」的旧页：只看第一个 front matter
                    # 块，并要求 type + confidence + generated_at 三者同在。
                    # 用户手写 front matter 或正文示例里的同名键不能被当成签名
                    # 删除（CodeRabbit major）。
                    if not head.lstrip().startswith("---"):
                        continue
                    fm_end = head.find("\n---", 3)
                    fm = head[:fm_end] if fm_end != -1 else head
                    if ("type:" not in fm or "confidence:" not in fm
                            or "generated_at:" not in fm):
                        continue
                except OSError:
                    continue
                try:
                    os.remove(fp)
                    removed.append(os.path.relpath(fp, output_dir))
                except OSError:
                    continue
        if removed:
            result.warnings.append(
                f"已清理 {len(removed)} 篇旧版本残留文档: {', '.join(removed[:10])}"
                + (" ..." if len(removed) > 10 else ""))


    def _summarize_failures(self, result: WikiResult) -> None:
        """把失败文档汇总进 result.errors（占位已写与未能落盘分开表述）。"""
        if self._failed_docs:
            result.errors.append(
                f"以下 {len(self._failed_docs)} 个文档生成失败（LLM 返回空内容），已写失败占位: "
                f"{', '.join(self._failed_docs[:20])}"
                + (" ..." if len(self._failed_docs) > 20 else "")
            )
        if self._truncated_docs:
            result.errors.append(
                f"以下 {len(self._truncated_docs)} 个文档在落盘前被判为截断"
                f"（半句/列表项悬空/未闭合围栏/括号/引号），已写失败占位: "
                f"{', '.join(self._truncated_docs[:20])}"
                + (" ..." if len(self._truncated_docs) > 20 else "")
            )
        if self._unwritten_docs:
            result.errors.append(
                f"以下 {len(self._unwritten_docs)} 个文档未能落盘（写文件失败）: "
                f"{', '.join(self._unwritten_docs[:20])}"
                + (" ..." if len(self._unwritten_docs) > 20 else "")
            )
        # 只有存在最终失败文档时，才把最后一次异常作为诊断附加：被重试覆盖的
        # 中间失败不得进入 errors，更不能阻断 last-good 与增量状态。
        if self._last_llm_error and (
                self._failed_docs or self._truncated_docs or self._unwritten_docs):
            result.errors.append(f"LLM 调用异常: {self._last_llm_error}")


    def _build_module_index(self, modules: List[WikiModule],
                            cross_badges: Dict[str, dict] = None) -> str:
        """生成模块索引"""
        cross_badges = cross_badges or {}
        has_badges = any(b.get("status") for b in cross_badges.values())
        lines = [
            "# 模块索引",
            "",
        ]
        lang_stats = _merge_lang_stats(
            [getattr(m, "language_stats", {}) or {} for m in modules])
        if lang_stats:
            total = sum(m.file_count for m in modules)
            lines.append(f"> 代码盘点：共 {total} 个代码文件（{_format_lang_stats(lang_stats)}）")
            if _has_non_python(lang_stats):
                lines.append(f"> ⚠️ 范围限制：{WIKI_SCOPE_NOTE}")
            lines.append("")
        if has_badges:
            lines.append("> 每行带「静态交叉验证」徽章：确证 ✅ / 部分确证 🔵 / 存疑 🟡 / 缺失 🔴。"
                         "徽章来自知识图谱调用闭包，用于核验该模块描述是否真的被调用。")
            lines.append("")
            lines.append("| 模块 | 文件数 | 类型 | 文档 | 交叉验证 |")
            lines.append("|------|--------|------|------|----------|")
        else:
            lines.append("| 模块 | 文件数 | 类型 | 文档 |")
            lines.append("|------|--------|------|------|")
        for mod in modules:
            core_tag = "核心" if mod.is_core else "辅助"
            doc_link = f"[查看]({mod.name}.md)" if mod.is_core else "-"
            mod_badge = cross_badges.get(mod.name)
            if has_badges:
                badge_label = (BADGE_MD.get(mod_badge.get("status"), "—")
                               if mod_badge else "—")
                lines.append(f"| {mod.name} | {mod.file_count} | {core_tag} | {doc_link} | {badge_label} |")
            else:
                lines.append(f"| {mod.name} | {mod.file_count} | {core_tag} | {doc_link} |")
        return "\n".join(lines)


    def _build_wiki_index(self, project_name: str, modules: List[WikiModule],
                            docs: List[str], result: WikiResult) -> str:
        """生成 WIKI_INDEX.md（导航首页）

        issue #27/#28：入口/数据流链接统一用相对路径（不得出现盘符绝对路径）；
        本次生成失败/截断（占位）的文档不作为正常链接展示，改为失败标注。
        issue #26：首页披露多语言代码盘点、范围限制、聚合工作区与前端检测。
        """
        now = datetime.now().strftime("%Y-%m-%d %H:%M")
        large_tag = " (大仓库采样模式)" if result.large_repo else ""
        style_tag = f" [{result.wiki_style} 风格]"
        failed = set(self._truncated_docs or []) | set(self._failed_docs or []) \
            | set(self._unwritten_docs or [])

        def _rel_link(path: str) -> str:
            p = (path or "").replace("\\", "/")
            out = (getattr(result, "output_dir", "") or "").replace("\\", "/")
            if out:
                try:
                    rel = os.path.relpath(os.path.abspath(p), os.path.abspath(out))
                    rel = rel.replace("\\", "/")
                    if not rel.startswith("..") and ":" not in rel:
                        return rel
                except ValueError:
                    pass
            for marker in ("ENTRIES/", "FLOWS/", "MODULES/"):
                if marker in p:
                    return p[p.index(marker):]
            return os.path.basename(p)

        def _failed_doc(rel: str) -> bool:
            rel_norm = (rel or "").replace("\\", "/")
            if rel_norm in failed or os.path.basename(rel_norm) in failed:
                return True
            # _emit 对模块文档传入的是裸文件名（如 m.md），索引里是 MODULES/m.md
            if rel_norm.startswith("MODULES/") and os.path.basename(rel_norm) in failed:
                return True
            return False

        lines = [
            f"# {project_name} — 项目 Wiki",
            "",
            f"> 自动生成于 {now}{large_tag}{style_tag}",
            "> 由 CodeRef Wiki Generator 驱动",
        ]
        lang_text = _format_lang_stats(getattr(result, "language_stats", {}) or {})
        if lang_text:
            lines.append(f"> 代码盘点：{result.total_files} 个代码文件（{lang_text}）")
        if getattr(result, "scope_note", ""):
            lines.append(f"> ⚠️ 范围限制：{result.scope_note}")
        if getattr(result, "aggregate_workspace", False):
            lines.append("> ⚠️ 聚合工作区（多项目）：根目录无直接源码，文档按目录/子项目汇总，"
                         "不代表单一项目或只有一个模块。")
        if getattr(result, "frontend_detected", False):
            lines.append("> 🖥️ 已检测到浏览器端/前端源码：本项目存在网页界面。")
        lines += [
            "",
            "## 导航",
            "",
            "| 文档 | 内容 | 适合谁 |",
            "|------|------|--------|",
        ]

        def _nav_row(label: str, rel: str, desc: str, who: str) -> str:
            if _failed_doc(rel):
                return f"| {label}（⚠️ 生成失败，已写占位） | {desc} | {who} |"
            return f"| [{label}]({rel}) | {desc} | {who} |"

        for label, rel, desc, who in (
            ("💡 业务概览", "OVERVIEW.md", "项目是什么、核心价值、适合谁、怎么用", "非技术读者"),
            ("📖 README", "README.md", "项目概述、快速开始", "所有人"),
            ("🏗️ 架构设计", "ARCHITECTURE.md", "系统架构、模块关系", "开发者"),
            ("📦 安装指南", "INSTALLATION.md", "手把手安装教程", "新用户"),
            ("📘 使用指南", "USAGE.md", "功能使用说明", "用户"),
            ("📂 模块索引", "MODULES/_index.md", "模块列表和文档", "开发者"),
        ):
            lines.append(_nav_row(label, rel, desc, who))

        if any("API.md" in d for d in docs):
            lines.append(_nav_row("🔌 API 文档", "API.md", "API 端点说明", "开发者"))

        # 分层人话版导航：入口流程(L1) + 数据流(L2)
        # 统一转换为相对 WIKI_INDEX 的路径（issue #28：旧实现用了绝对盘符路径）。
        rel_docs = [_rel_link(d) for d in docs if d]
        entry_docs = [r for r in rel_docs
                      if r.startswith("ENTRIES/") and not _failed_doc(r)]
        flow_docs = [r for r in rel_docs
                     if r.startswith("FLOWS/") and not _failed_doc(r)]
        if entry_docs:
            lines.append(f"| [🚪 入口流程]({entry_docs[0]}) | 每个业务入口做什么、怎么做（人话版） | 非技术读者 |")
        elif any(r.startswith("ENTRIES/") for r in rel_docs):
            lines.append("| 🚪 入口流程（⚠️ 生成失败，见错误列表） | 每个业务入口做什么、怎么做（人话版） | 非技术读者 |")
        if flow_docs:
            lines.append(f"| [🔗 数据流]({flow_docs[0]}) | 模块之间如何传递数据（人话版） | 非技术读者 |")

        lines.append("")
        lines.append("## 模块概览")
        lines.append("")
        for mod in modules:
            core_tag = " 🔑" if mod.is_core else ""
            mod_lang = _format_lang_stats(getattr(mod, "language_stats", {}) or {})
            suffix = f"（{mod_lang}）" if mod_lang else ""
            lines.append(f"- **{mod.name}**{core_tag} — {mod.file_count} 个文件{suffix}")

        # 子项目导航
        if result.subprojects:
            lines.append("")
            lines.append("## 子项目 Wiki")
            lines.append("")
            for sp in result.subproject_results:
                sp_name = sp["name"]
                sp_docs = sp["documents"]
                sp_files = sp["total_files"]
                sp_large = " ⚠️" if sp["large_repo"] else ""
                lines.append(f"- [{sp_name}](subprojects/{sp_name}/WIKI_INDEX.md) — {sp_files} 个文件, {sp_docs} 个文档{sp_large}")

        lines.append("")
        lines.append("---")
        lines.append("")
        lines.append("### 关于本 Wiki")
        lines.append("")
        lines.append("本 Wiki 由 CodeRef-AI 自动生成，使用 LLM 理解代码语义后撰写。")
        lines.append("如果你修改了代码，可以重新运行 `coderef_generate_wiki` 更新文档。")
        lines.append("")
        if result.large_repo:
            lines.append("⚠️ 本项目文件较多，Wiki 采用采样模式生成。如需完整文档，请在较小批次中分批生成。")
        if getattr(result, "scope_note", ""):
            lines.append(f"⚠️ 范围限制：{result.scope_note}")
        lines.append("")

        return "\n".join(lines)


    def _build_front_matter(self, doc_type: str, title: str = "",
                            description: str = "", tags: List[str] = None,
                            source: str = "", confidence: str = "high") -> str:
        """R2 生成 YAML front matter 字符串（含 type/title/description/tags/source/confidence/generated_at）。

        所有标量值输出为 YAML 双引号字符串，并转义反斜杠与内嵌双引号，
        避免特殊字符破坏 front matter 解析。
        """
        def _yaml_quote(s: str) -> str:
            s = str(s or "").replace("\n", " ").replace("\r", " ").strip()
            # 转义反斜杠与内嵌双引号，再整体用双引号包裹
            return '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'

        tags = tags or ["comprehensive"]
        now = datetime.now().strftime("%Y-%m-%dT%H:%M:%S")
        quoted_tags = ", ".join(_yaml_quote(t) for t in tags)
        lines = [
            "---",
            f"type: {_yaml_quote(doc_type)}",
            f"title: {_yaml_quote(title)}",
            f"description: {_yaml_quote(description)}",
            f"tags: [{quoted_tags}]",
            f"source: {_yaml_quote(source)}",
            f"confidence: {_yaml_quote(confidence)}",
            f"generated_at: {_yaml_quote(now)}",
            "---",
            "",
        ]
        return "\n".join(lines)


    def _auto_front_matter(self, name: str) -> str:
        """R2 根据文件名推断默认 front matter（全局文档 / 索引使用）。

        模块文档由 _generate_module_docs 显式传入带 source/confidence 的 front matter。
        """
        base = os.path.basename(name)
        low = base.lower()
        norm = name.replace("\\", "/")
        norm_lower = norm.lower()
        if low == "readme.md":
            doc_type, title = "readme", "README"
        elif low == "overview.md":
            doc_type, title = "overview", "业务概览"
        elif low == "architecture.md":
            doc_type, title = "architecture", "架构设计"
        elif low == "installation.md":
            doc_type, title = "installation", "安装指南"
        elif low == "usage.md":
            doc_type, title = "usage", "使用指南"
        elif low == "api.md":
            doc_type, title = "api", "API 文档"
        elif low == "wiki_index.md":
            doc_type, title = "index", "Wiki 导航"
        elif low == "_index.md":
            doc_type, title = "index", "模块索引"
        elif "entries/" in norm_lower:
            doc_type, title = "entry", base
        elif "flows/" in norm_lower:
            doc_type, title = "flow", base
        else:
            doc_type, title = "module", base
        return self._build_front_matter(doc_type, title=title)


    def _emit(self, docs: List[str], output_dir: str, name: str, content: str,
              front_matter: Optional[str] = None) -> None:
        """安全写入文档并追加到 docs 列表（_write_doc 返回空串时不追加）。

        R2：默认在文档顶部注入 front matter（可按文档类型显式传入覆盖）。
        """
        # 入口文档等模型输出可能整篇被 ``` 包住（issue #28）：先剥掉最外层
        # 整篇围栏，保留文档内部正常的代码块，再做清洗/截断判定。
        content = _strip_outer_code_fence(content)
        # 统一输出后处理：所有生成入口（根级/FLOWS/MODULES/子项目）都过同一道
        # 推理链清洗，而不是只在 _llm_ask 里按入口逐个接入（外部 v5.21.21：FLOWS 未接入）。
        content = _sanitize_meta_talk(content)
        # 最终落盘门禁：cite-fix 等后处理之后的正文也可能断在半句/未闭合围栏。
        # 截断内容交付给用户比失败占位更糟，统一改写占位并披露。
        truncated = bool(content) and _looks_truncated(content)
        if truncated:
            if name not in self._truncated_docs:
                self._truncated_docs.append(name)
            content = ""
        placeholder = False
        if not content or not content.strip():
            # 写明确占位而不是留空/不写：下游要能区分「没生成」与「生成失败」，
            # 目录也不会因为缺文件而变成空目录（外部 N-2 / N-3）。
            content = _FAILED_DOC_PLACEHOLDER
            placeholder = True
        if front_matter is None:
            front_matter = self._auto_front_matter(name)
        full = (front_matter + content) if front_matter else content
        fp = self._write_doc(output_dir, name, full)
        if fp:
            docs.append(fp)
            # 占位落盘成功才算「已写失败占位」；真正写不进去的另记 unwritten，
            # 错误文案不能把两者混成「未落盘」。
            if truncated:
                pass  # 已记入 _truncated_docs，避免与「真空内容」重复计数
            elif placeholder and name not in self._failed_docs:
                self._failed_docs.append(name)
        elif name not in self._unwritten_docs:
            self._unwritten_docs.append(name)


    def _write_doc(self, output_dir: str, filename: str, content: str) -> str:
        """写入文档文件。

        内容为空（LLM 生成失败返回空串）时不落盘，避免产生 0 字节空文件；
        空文件对外表现为"文档已生成"的假象，且无法再触发重试/告警。
        同时记录失败文档名，供 generate() 末尾汇总进 result.errors，让外层感知部分失败。
        返回实际写入的文件路径；内容为空时返回空串。

        R6：禁止写入用户授权文件 INSTRUCTIONS.md（项目根只读不重写）。
        """
        if not content or not content.strip():
            if filename not in self._failed_docs:
                self._failed_docs.append(filename)
            return ""
        # R6: 确保生成器不覆盖用户授权文件 INSTRUCTIONS.md
        if os.path.basename(filename) == WIKI_INSTRUCTIONS_FILE:
            return ""
        filepath = os.path.join(output_dir, filename)
        # 逐篇落盘时目录可能尚未创建（旧实现依赖 generate() 预先建目录）；
        # 缺目录会让整批文档在写第一句时就崩，这里统一兜底建目录（含 ENTRIES/
        # FLOWS 等嵌套子目录，issue #27/#28 测试直接 _emit 嵌套名也不崩）。
        try:
            os.makedirs(os.path.dirname(filepath) or output_dir, exist_ok=True)
        except OSError as exc:  # noqa: BLE001 —— 建目录失败交由写文件如实暴露
            self._last_llm_error = f"创建文档目录失败 {output_dir}: {exc}"
            return ""
        with open(filepath, "w", encoding="utf-8") as f:
            f.write(content)
        self._written_paths.add(os.path.abspath(filepath))
        return filepath


    def _setup_git_hook(self, project_path: str, output_dir: str):
        """安装 git post-commit hook 自动更新 wiki"""
        git_dir = os.path.join(project_path, ".git")
        if not os.path.isdir(git_dir):
            return

        hooks_dir = os.path.join(git_dir, "hooks")
        os.makedirs(hooks_dir, exist_ok=True)

        hook_path = os.path.join(hooks_dir, "post-commit")
        hook_script = f'''#!/bin/bash
    # CodeRef Wiki Auto-Update Hook
    # 每次 git commit 后自动更新项目 Wiki
    # 安装方式: coderef_generate_wiki --enable-git-hook

    echo "[CodeRef] 正在更新项目 Wiki..."

    # 找到 CodeRef 的安装路径
    SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
    PROJECT_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

    # 调用 CodeRef MCP 更新 Wiki
    python -m core.mcp_server --tool generate_wiki --project "$PROJECT_ROOT" --output "{output_dir}" 2>/dev/null

    echo "[CodeRef] Wiki 已更新"
    '''

        try:
            with open(hook_path, "w", encoding="utf-8") as f:
                f.write(hook_script)
            # 设置可执行权限
            os.chmod(hook_path, 0o755)
        except (OSError, IOError):
            pass  # 非阻塞，失败了不影响主流程


    def _write_agent_pointer(self, project_path: str, output_dir: str) -> None:
        """R7 在项目根维护 AGENTS.md 的 CodeRef Wiki 指针区块。

        若 AGENTS.md 已存在，只重写 `<!--CODEREFF:START-->...<!--CODEREFF:END-->`
        区块，其余内容原样保留；不存在则创建含该区块的文件。
        区块内容指向 wiki 入口（WIKI_INDEX.md 相对项目根的路径）。
        失败静默（指针是增强项，不阻断主流程）。
        """
        agent_file = os.path.join(project_path, "AGENTS.md")
        wiki_entry = os.path.join(output_dir, "WIKI_INDEX.md")
        try:
            rel = os.path.relpath(wiki_entry, project_path).replace("\\", "/")
        except Exception:
            rel = "docs/wiki/WIKI_INDEX.md"
        block = (
            f"{WIKI_AGENT_POINTER_START}\n"
            f"## CodeRef Wiki\n"
            f"本项目的 Wiki 文档由 CodeRef-AI 自动生成，入口见 [WIKI_INDEX]({rel})。\n"
            f"修改代码后请重新生成 Wiki 以保持同步。\n"
            f"{WIKI_AGENT_POINTER_END}"
        )
        try:
            if os.path.isfile(agent_file):
                with open(agent_file, "r", encoding="utf-8") as f:
                    content = f.read()
                pattern = re.compile(
                    re.escape(WIKI_AGENT_POINTER_START) + r".*?" + re.escape(WIKI_AGENT_POINTER_END),
                    re.DOTALL,
                )
                if pattern.search(content):
                    content = pattern.sub(block, content)
                else:
                    content = content.rstrip() + "\n\n" + block + "\n"
            else:
                content = block + "\n"
            with open(agent_file, "w", encoding="utf-8") as f:
                f.write(content)
        except Exception as e:
            logger.warning(f"写入 agent 说明文件失败: {e}")


    def to_report(self, result: WikiResult) -> str:
        """生成 Markdown 格式的生成报告"""
        now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")

        lines = [
            "# Wiki 生成报告",
            "",
            f"> 项目: `{result.project_path}`",
            f"> 项目名称: **{result.project_name}**",
            f"> 生成时间: {now}",
            f"> Wiki 风格: **{result.wiki_style}** ({self.WIKI_STYLES.get(result.wiki_style, '')})",
            f"> 总文件数: {result.total_files}",
        ]
        if getattr(result, "language_stats", None):
            lines.append(f"> 语言分布（代码文件盘点）: {_format_lang_stats(result.language_stats)}")
        if getattr(result, "scope_note", ""):
            lines.append(f"> 范围限制: {result.scope_note}")
        if getattr(result, "aggregate_workspace", False):
            lines.append("> 工作区形态: 聚合工作区/多项目（根目录无直接源码，按子目录汇总）")

        if result.large_repo:
            lines.append(f"> ⚠️ 大仓库模式：文件数超过 {self.LARGE_REPO_THRESHOLD}，采用采样分析")

        lines.append("")
        lines.append("## 生成的文档")
        lines.append("")

        for doc in result.documents:
            rel = os.path.relpath(doc, result.output_dir)
            lines.append(f"- [{rel}]({rel})")

        # 子项目信息
        if result.subprojects:
            lines.append("")
            lines.append("## 发现子项目")
            lines.append("")
            for sp in result.subproject_results:
                sp_name = sp["name"]
                sp_count = sp["documents"]
                sp_files = sp["total_files"]
                lines.append(f"- **{sp_name}**: {sp_files} 个文件 → {sp_count} 个文档 (在 `subprojects/{sp_name}/`)")

        lines.append("")
        lines.append("## 统计")
        lines.append("")
        lines.append("| 指标 | 数值 |")
        lines.append("|------|------|")
        lines.append(f"| 文档总数 | {len(result.documents)} |")
        lines.append(f"| 模块文档 | {result.module_count} |")
        lines.append(f"| 总文件数 | {result.total_files} |")
        lines.append(f"| Wiki 风格 | {result.wiki_style} |")
        lines.append(f"| 大仓库模式 | {'是' if result.large_repo else '否'} |")
        lines.append(f"| 子项目数 | {len(result.subprojects)} |")

        if result.errors:
            lines.append("")
            lines.append("## 警告")
            for e in result.errors:
                lines.append(f"- {e}")

        lines.append("")
        lines.append("---")
        lines.append("*由 CodeRef Wiki Generator v2.0 生成*")

        return "\n".join(lines)



# ═══════════════════════════════════════════════════════════════════
# 模块级符号别名区（mixin 方法绑定为模块级函数，保持既有模块符号面不缺失）
# 原实现即 def _xxx(self, ...) 形态，调用方以 _xxx(self, ...) 直调；
# mixin 方法对象即未绑定函数，签名一致，别名可直接复用。
# ═══════════════════════════════════════════════════════════════════
_decide_incremental = _WikiGitMixin._decide_incremental
_git_bin = _WikiGitMixin._git_bin
_git_head = _WikiGitMixin._git_head
_git_last_commit = _WikiGitMixin._git_last_commit
_git_changed_files = _WikiGitMixin._git_changed_files
_load_last_update = _WikiGitMixin._load_last_update
_save_last_update = _WikiGitMixin._save_last_update
_incremental_update = _WikiGitMixin._incremental_update
_prune_stale_module_docs = _WikiGitMixin._prune_stale_module_docs
_anchor_evidence = _WikiGitMixin._anchor_evidence
_save_last_good = _WikiGitMixin._save_last_good
_load_core_rules = _WikiMetaMixin._load_core_rules
_generate_prepare = _WikiMetaMixin._generate_prepare
_ensure_wl_exclude = _WikiMetaMixin._ensure_wl_exclude
_discover_modules = _WikiMetaMixin._discover_modules
_collect_py_files = _WikiMetaMixin._collect_py_files
_discover_subprojects = _WikiMetaMixin._discover_subprojects
_coderef_cache_dir = _WikiMetaMixin._coderef_cache_dir
_project_cache_path = _WikiMetaMixin._project_cache_path
_build_code_metadata = _WikiMetaMixin._build_code_metadata
_extract_file_metadata = _WikiMetaMixin._extract_file_metadata
_metadata_to_dict = _WikiMetaMixin._metadata_to_dict
_metadata_from_dict = _WikiMetaMixin._metadata_from_dict
_sample_metadata = _WikiMetaMixin._sample_metadata
_module_metadata_to_text = _WikiMetaMixin._module_metadata_to_text
_sample_large_repo = _WikiMetaMixin._sample_large_repo
_extract_file_info = _WikiMetaMixin._extract_file_info
generate = _WikiDocMixin.generate
_generate_full_pipeline = _WikiDocMixin._generate_full_pipeline
_generate_subproject_wikis = _WikiDocMixin._generate_subproject_wikis
_generate_module_descriptions = _WikiDocMixin._generate_module_descriptions
_collect_code_summaries = _WikiDocMixin._collect_code_summaries
_strip_deterministic_prefix = _WikiDocMixin._strip_deterministic_prefix
_generate_all_documents = _WikiDocMixin._generate_all_documents
_generate_global_docs = _WikiDocMixin._generate_global_docs
_cross_verify_modules = _WikiDocMixin._cross_verify_modules
_build_project_summary = _WikiDocMixin._build_project_summary
_load_instructions = _WikiDocMixin._load_instructions
_instructions_text = _WikiDocMixin._instructions_text
_llm_ask = _WikiDocMixin._llm_ask
_style_guidelines = _WikiDocMixin._style_guidelines
_make_fact_constraint = _WikiDocMixin._make_fact_constraint
_extract_entry_files = _WikiDocMixin._extract_entry_files
_generate_overview = _WikiDocMixin._generate_overview
_generate_readme = _WikiDocMixin._generate_readme
_generate_architecture = _WikiDocMixin._generate_architecture
_generate_installation = _WikiDocMixin._generate_installation
_generate_usage = _WikiDocMixin._generate_usage
_generate_module_docs = _WikiDocMixin._generate_module_docs
_summarize_descriptions = _WikiDocMixin._summarize_descriptions
_make_arch_overview = _WikiDocMixin._make_arch_overview
_locate_kg_db = _WikiDocMixin._locate_kg_db
_discover_entry_points = _WikiDocMixin._discover_entry_points
_extract_entry_chain = _WikiDocMixin._extract_entry_chain
_generate_entry_doc = _WikiDocMixin._generate_entry_doc
_extract_cross_module_flows = _WikiDocMixin._extract_cross_module_flows
_generate_flow_doc = _WikiDocMixin._generate_flow_doc
_make_web_info = _WikiDocMixin._make_web_info
_cite_verify = _WikiDocMixin._cite_verify
_cite_fix = _WikiDocMixin._cite_fix
_generate_api_doc = _WikiDocMixin._generate_api_doc
_extract_deps_info = _WikiDocMixin._extract_deps_info
_finalize_generation = _WikiEmitMixin._finalize_generation
_build_module_index = _WikiEmitMixin._build_module_index
_build_wiki_index = _WikiEmitMixin._build_wiki_index
_build_front_matter = _WikiEmitMixin._build_front_matter
_auto_front_matter = _WikiEmitMixin._auto_front_matter
_emit = _WikiEmitMixin._emit
_write_doc = _WikiEmitMixin._write_doc
_setup_git_hook = _WikiEmitMixin._setup_git_hook
_write_agent_pointer = _WikiEmitMixin._write_agent_pointer
to_report = _WikiEmitMixin.to_report


# ═══════════════════════════════════════════════════════════════════
# 模块级工具函数（无 self 参数，保持原调用形态；被类内静态委托与 mixin 方法直调）
# ═══════════════════════════════════════════════════════════════════
def _core_rules_path(project_path: str) -> str:
    """核心模块规则配置文件路径"""
    import hashlib
    ph = hashlib.md5(project_key(project_path).encode()).hexdigest()[:12]
    d = os.path.join(os.path.dirname(os.path.dirname(
        os.path.abspath(__file__))), "cache", "pipeline")
    os.makedirs(d, exist_ok=True)
    return os.path.join(d, f"core_rules_{ph}.json")


@staticmethod
def save_core_rules(project_path: str, rules: dict) -> bool:
    """保存核心模块判定规则（供 AI 调用）"""
    try:
        path = WikiGenerator._core_rules_path(project_path)
        with open(path, "w", encoding="utf-8") as f:
            json.dump(rules, f, ensure_ascii=False, indent=1)
        return True
    except Exception:
        return False


def get_core_rules(project_path: str) -> dict:
    """获取当前核心模块判定规则（供 AI 查看）"""
    wg = WikiGenerator()
    return wg._load_core_rules(project_path)


@staticmethod
def _sanitize_doc_name(name: str) -> str:
    """把入口/数据流标识符转成安全的文件名分词。"""
    name = re.sub(r"[^\w\u4e00-\u9fff]+", "_", name or "").strip("_")
    return name or "untitled"


def _to_repo_rel(project_path: str, file_path: str) -> str:
    """把符号引用的文件路径归一为相对项目根的路径（供 git pathspec 使用）。

    - 空项目路径直接返回原值
    - 绝对路径 → 去掉项目根前缀（仍是相对仓库的路径）
    - 含 ../ 的路径 → 规范化去点
    - 其余（含相对路径、裸文件名）→ 原样返回（裸文件名仅当位于仓库根才可匹配，
      这是 cross-verify 提供 basename 的固有局限，保留给上层感知）
    """
    if not project_path or not file_path:
        return file_path
    fp = file_path.replace("\\", "/")
    root = os.path.abspath(project_path).replace("\\", "/")
    if os.path.isabs(file_path):
        norm = os.path.abspath(file_path).replace("\\", "/")
        try:
            return os.path.relpath(norm, root).replace("\\", "/")
        except ValueError:
            return fp
    # 相对路径规范化（去掉 ./ 及多余的 ..），保留相对仓库形式
    norm = os.path.normpath(fp).replace("\\", "/")
    return norm



def _looks_like_helper_name(name: str) -> bool:
    """函数名是否像内部 helper（issue #28：kill_port 等不得被当业务入口）。"""
    low = (name or "").strip().lower()
    if not low:
        return True
    if low.startswith("_"):
        return True
    return low.startswith((
        "kill_", "clean_", "close_", "helper", "util", "parse_", "load_",
        "save_", "get_", "set_", "is_", "has_", "check_", "make_", "build_",
        "do_", "handle_", "log_", "print_", "read_", "write_", "ensure_",
        "fetch_", "wait_", "start_", "stop_", "restart_", "reset_",
    ))


def _call_target_name(func) -> str:
    """从 ast.Call.func 提取被调函数名（Name / Attribute）；无法识别返回空串。"""
    if isinstance(func, ast.Name):
        return func.id
    if isinstance(func, ast.Attribute):
        return func.attr
    return ""


def _build_symbol_index(project_path: str) -> dict:
    """对同一工作区的 Python 源码建立完整定义/调用索引（issue #28）。

    知识图谱可能只覆盖符号子集（或同名函数合并失真），入口文档证据必须与
    源码事实一致：3 处 def 就记录 3 处、2 处调用就列出 2 处。本索引纯 AST、
    与图谱独立，覆盖项目内全部可解析的 .py 文件（同样排除 EXCLUDE_DIRS）。
    非 Python 文件只计数披露范围限制，不纳入定义/调用统计。
    """
    index = {
        "defs": {}, "calls": {}, "direct_calls": {},
        "py_files": [], "non_py_count": 0,
    }
    if not project_path or not os.path.isdir(project_path):
        return index
    py_paths: List[str] = []
    for root, dirs, files in os.walk(project_path):
        dirs[:] = [d for d in dirs
                   if not d.startswith(".") and d not in EXCLUDE_DIRS]
        for fn in files:
            ext = os.path.splitext(fn)[1].lower()
            if ext == ".py":
                py_paths.append(os.path.join(root, fn))
            elif ext in WIKI_CODE_EXTS:
                index["non_py_count"] += 1

    for fp in sorted(py_paths):
        try:
            with open(fp, "r", encoding="utf-8", errors="ignore") as fh:
                tree = ast.parse(fh.read())
        except (OSError, IOError, SyntaxError, ValueError):
            continue
        rel = os.path.relpath(fp, project_path).replace("\\", "/")
        index["py_files"].append(rel)
        defs, calls, direct = index["defs"], index["calls"], index["direct_calls"]

        def _visit(node, current_fn):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                defs.setdefault(node.name, []).append({
                    "file": rel, "line": getattr(node, "lineno", 0),
                })
                for child in node.body:
                    _visit(child, node.name)
                return
            if isinstance(node, ast.ClassDef):
                for child in node.body:
                    _visit(child, current_fn)
                return
            if isinstance(node, ast.Call):
                target = _call_target_name(node.func)
                if target:
                    calls.setdefault(target, []).append({
                        "file": rel, "line": getattr(node, "lineno", 0),
                        "caller": current_fn or "<module>",
                    })
                    if current_fn:
                        direct.setdefault(current_fn, set()).add(target)
            for child in ast.iter_child_nodes(node):
                _visit(child, current_fn)

        for top in tree.body:
            _visit(top, None)
    return index


def _format_entry_evidence_markdown(entry: dict, chain: List[dict],
                                    index: Optional[dict],
                                    meta: ProjectCodeMetadata = None) -> str:
    """生成入口文档的确定性证据附录（issue #28 证据与源码不符修复）。

    统计口径来自 _build_symbol_index（整个工作区 Python 源码），并区分
    「已索引范围内未查到」与「确定没有」；非 Python 文件未纳入调用索引时
    明确写范围限制。输出不带反引号，避免触发 cite-verify 误改证据。
    """
    index = index or {"defs": {}, "calls": {}, "direct_calls": {},
                      "py_files": [], "non_py_count": 0}
    py_count = len(index.get("py_files") or [])
    non_py = int(index.get("non_py_count") or 0)
    defs_all = index.get("defs") or {}
    calls_all = index.get("calls") or {}
    direct = index.get("direct_calls") or {}

    names: List[str] = []
    entry_func = (entry or {}).get("func") or ""
    if entry_func:
        names.append(entry_func)
    for step in chain or []:
        nm = (step.get("name") or "").split(".")[-1]
        if nm and nm not in names:
            names.append(nm)
    # 从入口沿源码直接调用链补充相关下游函数（最多 20 个），避免只靠可能不完整的图谱
    if entry_func and entry_func in direct:
        frontier = [(entry_func, 0)]
        seen = {entry_func}
        while frontier and len(names) < 20:
            cur, depth = frontier.pop(0)
            if depth >= 3:
                continue
            for callee in sorted(direct.get(cur, ())):
                if callee in seen:
                    continue
                seen.add(callee)
                if callee in defs_all or callee in calls_all:
                    names.append(callee)
                frontier.append((callee, depth + 1))
                if len(names) >= 20:
                    break

    scope_line = (
        f"索引口径：已解析 {py_count} 个 Python 文件（AST，覆盖同一工作区全部可解析 .py）；"
        + (f"另有 {non_py} 个非 Python 代码文件仅计入盘点、未纳入调用索引，"
           "因此「未查到调用」不等于跨语言/动态调用中一定不存在。"
           if non_py else
           "未包含非 Python 代码文件；Python 范围内的「未查到调用」不排除动态调用/反射。")
    )
    lines = ["", "## 证据附录（同一工作区源码静态索引）", "",
             f"> {scope_line}", ""]
    if not names:
        lines.append("- 本次未识别到具体入口函数名（脚本级入口），请结合入口文件源码阅读。")
    for nm in names:
        dlist = defs_all.get(nm, [])
        clist = calls_all.get(nm, [])
        d_fmt = "、".join(f"{d['file']}:{d['line']}" for d in dlist[:10])
        c_fmt = "、".join(
            f"{c['file']}:{c['line']}" + (f"（在 {c['caller']} 内）"
                                          if c.get("caller") and c["caller"] != "<module>" else "")
            for c in clist[:10])
        d_txt = f"定义 {len(dlist)} 个" + (f"（{d_fmt}）" if d_fmt else
                                          "（已索引 Python 文件中未找到定义，范围受限）")
        if clist:
            c_txt = f"调用 {len(clist)} 处" + (f"（{c_fmt}）" if c_fmt else "")
        elif non_py:
            c_txt = (f"已索引的 {py_count} 个 Python 文件中未发现调用"
                     f"（另有 {non_py} 个非 Python 文件未纳入索引，不能断言完全没有调用）")
        else:
            c_txt = (f"已索引的全部 {py_count} 个 Python 文件中未发现调用"
                     "（动态调用/反射除外）")
        lines.append(f"- **{nm}**：{d_txt}；{c_txt}。")
    lines.append("")
    return "\n".join(lines)


# ═══════════════════════════════════════════════════════════════════
# Wiki 生成器
# ═══════════════════════════════════════════════════════════════════

class WikiGenerator(_WikiGitMixin, _WikiMetaMixin, _WikiDocMixin, _WikiEmitMixin):
    """项目 Wiki 生成器"""

    # 拆分说明：规则常量表已整体移至 core/wiki_constants.py（经 re-export 保留），
    # 此处保留同名类属性引用，兼容 WikiGenerator.XXX 与 self.XXX 的既有访问；
    # 方法实现已按职责归入 _WikiGitMixin / _WikiMetaMixin / _WikiDocMixin / _WikiEmitMixin。
    LARGE_REPO_THRESHOLD = LARGE_REPO_THRESHOLD
    LARGE_REPO_SAMPLE = LARGE_REPO_SAMPLE
    MAX_COLLECT_FILES_PER_MODULE = MAX_COLLECT_FILES_PER_MODULE
    MAX_CONTEXT_CHARS = MAX_CONTEXT_CHARS
    MAX_ENTRY_DOCS = MAX_ENTRY_DOCS
    MAX_FLOW_DOCS = MAX_FLOW_DOCS
    DEFAULT_ENTRY_FILES = DEFAULT_ENTRY_FILES
    DEFAULT_MIN_FILES = DEFAULT_MIN_FILES
    CORE_RULES_FILE = CORE_RULES_FILE
    EXCLUDE_DIRS = EXCLUDE_DIRS
    SUBPROJECT_INDICATORS = SUBPROJECT_INDICATORS
    WIKI_STYLES = WIKI_STYLES
    METADATA_MAX_FILES = METADATA_MAX_FILES
    METADATA_MAX_CLASSES = METADATA_MAX_CLASSES
    METADATA_MAX_FUNCS = METADATA_MAX_FUNCS
    CITE_IGNORE = CITE_IGNORE


    def __init__(self, llm_client=None):
        """初始化生成器。
        
        Args:
            llm_client: LLMIntegration 实例，如果为 None 则延迟创建
        """
        self._llm = llm_client
        # whitelist dir 实时排除：备份/镜像目录（如 _refactor_backup）登记在 whitelist
        # 后，wiki 生成与 arch_* 同步排除，避免其进入 wiki 文档（外部反馈：whitelist
        # dir 只在 arch_* 生效，wiki 未吃到）。惰性加载，避免构造时读盘。
        # _wl_exclude_path 记录已加载排除的项目路径：切换项目时重新加载，
        # 不复用上一项目的 whitelist 条目（CodeRabbit major）。
        self._wl_exclude_dirs: List[str] = []
        self._wl_exclude_loaded = False
        self._wl_exclude_path: Optional[str] = None
        # 记录本次生成失败明细，供 generate() 末尾汇总进 result.errors，
        # 让外层能感知"部分文档生成失败"，避免失败被静默吞掉却标记任务 completed。
        self._failed_docs: List[str] = []
        self._truncated_docs: List[str] = []
        self._unwritten_docs: List[str] = []
        self._written_paths = set()
        self._last_llm_error: str = ""
        # 多语言盘点/聚合工作区状态（generate 时按项目重新计算）
        self._aggregate_workspace = False
        self._subproject_dirs: List[str] = []
        # R6 用户授权层：项目根 INSTRUCTIONS.md 解析结果（generate() 时加载）
        self._instructions: Dict[str, str] = {}


    @property
    def llm(self):
        """延迟加载 LLM 客户端"""
        if self._llm is None:
            from core.llm_integration import LLMIntegration
            self._llm = LLMIntegration()
        return self._llm


    @staticmethod
    def _core_rules_path(project_path: str):
        """拆分说明：实现已移至模块级 _core_rules_path，此处保留方法签名做委托"""
        return _core_rules_path(project_path)


    @staticmethod
    def save_core_rules(project_path: str, rules: dict):
        """拆分说明：实现已移至模块级 save_core_rules，此处保留方法签名做委托"""
        return save_core_rules(project_path, rules)


    @staticmethod
    def get_core_rules(project_path: str):
        """拆分说明：实现已移至模块级 get_core_rules，此处保留方法签名做委托"""
        return get_core_rules(project_path)


    @staticmethod
    def _sanitize_doc_name(name: str):
        """拆分说明：实现已移至模块级 _sanitize_doc_name，此处保留方法签名做委托"""
        return _sanitize_doc_name(name)


    @staticmethod
    def _to_repo_rel(project_path: str, file_path: str):
        """拆分说明：实现已移至模块级 _to_repo_rel，此处保留方法签名做委托"""
        return _to_repo_rel(project_path, file_path)
