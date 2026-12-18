# -*- coding: utf-8 -*-
"""
资源遗漏检测器 —— 检测项目中缺失或未正确连接的资源

检测维度：
1. 缺失的本地模块：import 语句引用的本地模块文件不存在
2. 失效的动态路径：sys.path.insert/append 指向的路径不存在
3. 动态导入风险：importlib.import_module、__import__、exec 等动态导入
4. 未使用的依赖：requirements.txt 中声明但代码中未实际 import 的包
5. 未引用的环境变量：.env 文件中定义但代码中未引用的变量

输出：Markdown 报告，包含资源遗漏总览、缺失模块清单、风险点列表、
未使用依赖（可清理的 requirements.txt 条目）、未引用环境变量。

与 CodeSimplifier / GovernanceAuditor / JunkDetector 的关系：
- CodeSimplifier 聚焦代码精简（YAGNI、死代码、过度工程）
- GovernanceAuditor 聚焦安全与架构合规
- JunkDetector 聚焦项目中的垃圾文件清理
- ResourceGapDetector 聚焦资源遗漏（缺失的模块、未使用的依赖、环境变量遗漏）

作者: CodeRef-AI Team
版本: v1.0
"""

import os
import re
import ast as _ast
from datetime import datetime
from typing import Dict, List, Set
from dataclasses import dataclass
from collections import defaultdict

from loguru import logger
from core.shared_filter import SharedFilter

try:  # Python 3.11+ 标准库；3.10 有 tomli 时回退，否则跳过 pyproject 解析
    import tomllib
except ImportError:  # pragma: no cover - 取决于解释器版本
    try:
        import tomli as tomllib  # type: ignore[no-redef]
    except ImportError:
        tomllib = None  # type: ignore[assignment]

_sf = SharedFilter()


# ═══════════════════════════════════════════════════════════════════
# 数据结构
# ═══════════════════════════════════════════════════════════════════

@dataclass
class ResourceGap:
    """
    单条资源遗漏记录

    Attributes:
        category: 分类（missing_module / invalid_path / dynamic_import /
                  unused_dep / unreferenced_env）
        item: 资源项名称（如模块名、路径、依赖包名、环境变量名）
        detail: 详细说明
        file_path: 相关文件路径
        severity: 严重程度（high / medium / low）
        suggestion: 修复建议
    """
    category: str
    item: str
    detail: str
    file_path: str
    severity: str = "medium"
    suggestion: str = ""

    def to_dict(self) -> Dict:
        return {
            "category": self.category,
            "item": self.item,
            "detail": self.detail,
            "file_path": self.file_path,
            "severity": self.severity,
            "suggestion": self.suggestion,
        }


# ═══════════════════════════════════════════════════════════════════
# 分类标签与说明
# ═══════════════════════════════════════════════════════════════════

CATEGORY_LABELS = {
    "missing_module": "缺失的本地模块",
    "invalid_path": "失效的动态路径",
    "dynamic_import": "动态导入风险点",
    "unused_dep": "未使用的依赖",
    "unreferenced_env": "未引用的环境变量",
}

SEVERITY_ORDER = {"high": 0, "medium": 1, "low": 2}

# 常见包名与 import 名的映射（包名可能与 import 名不同）
# 拆分说明：原 _check_unused_deps 方法内的局部常量提取为模块级，
# 内容与拆分前逐项一致。
_PACKAGE_IMPORT_MAP = {
    "scikit-learn": "sklearn",
    "opencv-python": "cv2",
    "opencv-python-headless": "cv2",
    "opencv-contrib-python": "cv2",
    "opencv-contrib-python-headless": "cv2",
    "python-dateutil": "dateutil",
    "python-dotenv": "dotenv",
    "pymupdf": "fitz",
    "pyyaml": "yaml",
    "pillow": "PIL",
    "beautifulsoup4": "bs4",
    "pymongo": "pymongo",
    "mysql-connector-python": "mysql",
    "psycopg2-binary": "psycopg2",
    "psycopg2": "psycopg2",
    "azure-storage-blob": "azure",
    "google-cloud-storage": "google",
    "django": "django",
    "flask": "flask",
    "fastapi": "fastapi",
    "sqlalchemy": "sqlalchemy",
    "pydantic": "pydantic",
    "celery": "celery",
    "redis": "redis",
    "aiohttp": "aiohttp",
    "httpx": "httpx",
    "websocket-client": "websocket",
    "python-multipart": "multipart",
    "python-jose": "jose",
    "passlib": "passlib",
    "bcrypt": "bcrypt",
    "cryptography": "cryptography",
    "markdown": "markdown",
    "jinja2": "jinja2",
    "boto3": "boto3",
    "botocore": "botocore",
    "docker": "docker",
    "kubernetes": "kubernetes",
    "prometheus-client": "prometheus_client",
    "gunicorn": "gunicorn",
    "uvicorn": "uvicorn",
    "pydantic-settings": "pydantic_settings",
    "starlette": "starlette",
}

# 报告中的分类说明文案（报告渲染用）
_CATEGORY_DESCRIPTIONS = {
    "missing_module": "代码中 import 了但项目里找不到的模块",
    "invalid_path": "sys.path 指向了不存在的路径",
    "dynamic_import": "使用了动态导入，可能隐藏依赖问题",
    "unused_dep": "requirements.txt 中声明但未使用的依赖",
    "unreferenced_env": ".env 中定义但代码中未引用的环境变量",
}

# 报告分节顺序
_REPORT_CATEGORY_ORDER = [
    "missing_module", "invalid_path", "dynamic_import",
    "unused_dep", "unreferenced_env",
]

# Python 标准库模块名（Python 3.10+ 常用）
STDLIB_MODULES = {
    "abc", "aifc", "argparse", "array", "ast", "asynchat", "asyncio",
    "asyncore", "atexit", "audioop", "base64", "bdb", "binascii", "binhex",
    "bisect", "builtins", "bz2", "calendar", "cgi", "cgitb", "chunk", "cmath",
    "cmd", "code", "codecs", "codeop", "collections", "colorsys", "compileall",
    "concurrent", "configparser", "contextlib", "contextvars", "copy", "copyreg",
    "cProfile", "crypt", "csv", "ctypes", "curses", "dataclasses", "datetime",
    "dbm", "decimal", "difflib", "dis", "distutils", "doctest", "email",
    "encodings", "enum", "errno", "faulthandler", "fcntl", "filecmp",
    "fileinput", "fnmatch", "formatter", "fractions", "ftplib", "functools",
    "gc", "getopt", "getpass", "gettext", "glob", "graphlib", "grp", "gzip",
    "hashlib", "heapq", "hmac", "html", "http", "idlelib", "imaplib", "imghdr",
    "imp", "importlib", "inspect", "io", "ipaddress", "itertools", "json",
    "keyword", "lib2to3", "linecache", "locale", "logging", "lzma", "mailbox",
    "mailcap", "marshal", "math", "mimetypes", "mmap", "modulefinder",
    "multiprocessing", "netrc", "nis", "nntplib", "numbers", "operator", "optparse",
    "os", "ossaudiodev", "pathlib", "pdb", "pickle", "pickletools", "pipes",
    "pkgutil", "platform", "plistlib", "poplib", "posix", "posixpath", "pprint",
    "profile", "pstats", "pty", "pwd", "py_compile", "pyclbr", "pydoc",
    "queue", "quopri", "random", "re", "readline", "reprlib", "resource",
    "rlcompleter", "runpy", "sched", "secrets", "select", "selectors",
    "shelve", "shlex", "shutil", "signal", "site", "smtpd", "smtplib",
    "sndhdr", "socket", "socketserver", "sqlite3", "ssl", "stat", "statistics",
    "string", "stringprep", "struct", "subprocess", "sunau", "symtable", "sys",
    "sysconfig", "syslog", "tabnanny", "tarfile", "telnetlib", "tempfile",
    "termios", "test", "textwrap", "threading", "time", "timeit", "tkinter",
    "token", "tokenize", "trace", "traceback", "tracemalloc", "tty", "turtle",
    "turtledemo", "types", "typing", "unicodedata", "unittest", "urllib",
    "uu", "uuid", "venv", "warnings", "wave", "weakref", "webbrowser",
    "winreg", "winsound", "wsgiref", "xdrlib", "xml", "xmlrpc", "zipapp",
    "zipfile", "zipimport", "zlib", "zoneinfo",
    # 常用第三方但被忽略的模式（不是标准库但常见）
}


# ═══════════════════════════════════════════════════════════════════
# 报告渲染（模块级纯函数）
# ═══════════════════════════════════════════════════════════════════

def _render_report_header(lines: List[str], project_path: str, gaps: List[ResourceGap],
                          cat_counts: Dict[str, int], sev_counts: Dict[str, int]):
    """渲染报告头部 + 总览表。空结果时仅输出头部与"未发现问题"提示。"""
    lines.append("# 资源遗漏检测报告")
    lines.append("")
    lines.append(f"> 项目: `{project_path}`")
    lines.append(f"> 生成时间: {datetime.now().strftime('%Y-%m-%d %H:%M')}")
    lines.append("")
    lines.append("---")
    lines.append("")

    # 总览
    lines.append("## 资源遗漏总览")
    lines.append("")
    lines.append("| 指标 | 数值 |")
    lines.append("|------|------|")
    lines.append(f"| 发现问题数 | **{len(gaps)}** |")
    lines.append(f"| 高危 (high) | {sev_counts.get('high', 0)} |")
    lines.append(f"| 中危 (medium) | {sev_counts.get('medium', 0)} |")
    lines.append(f"| 低危 (low) | {sev_counts.get('low', 0)} |")
    lines.append("")


def _render_report_categories(lines: List[str], cat_counts: Dict[str, int]):
    """渲染"按分类统计"表（跳过数量为 0 的分类）。"""
    lines.append("### 按分类统计")
    lines.append("")
    lines.append("| 分类 | 数量 | 说明 |")
    lines.append("|------|------|------|")
    for cat in _REPORT_CATEGORY_ORDER:
        count = cat_counts.get(cat, 0)
        if count == 0:
            continue
        label = CATEGORY_LABELS.get(cat, cat)
        desc = _CATEGORY_DESCRIPTIONS.get(cat, "")
        lines.append(f"| {label} | {count} | {desc} |")
    lines.append("")
    lines.append("---")
    lines.append("")


def _render_report_details(lines: List[str], gaps: List[ResourceGap]):
    """按分类渲染每条资源遗漏的详细清单（分类内按严重程度排序）。"""
    gaps_sorted = sorted(gaps, key=lambda g: (SEVERITY_ORDER.get(g.severity, 9), g.file_path))

    for cat in _REPORT_CATEGORY_ORDER:
        cat_gaps = [g for g in gaps_sorted if g.category == cat]
        if not cat_gaps:
            continue

        label = CATEGORY_LABELS.get(cat, cat)
        lines.append(f"## {label}（{len(cat_gaps)} 项）")
        lines.append("")

        for gap in cat_gaps:
            sev_tag = {"high": "[高危]", "medium": "[中危]", "low": "[低危]"}.get(gap.severity, "")
            lines.append(f"### {sev_tag} {gap.item}")
            lines.append("")
            lines.append(f"- **文件**: `{gap.file_path}`")
            lines.append(f"- **详情**: {gap.detail}")
            if gap.suggestion:
                lines.append(f"- **建议**: {gap.suggestion}")
            lines.append("")


def _render_report_priority(lines: List[str], sev_counts: Dict[str, int]):
    """渲染修复优先级建议段落。"""
    lines.append("---")
    lines.append("")
    lines.append("## 修复优先级建议")
    lines.append("")
    if sev_counts.get("high", 0) > 0:
        lines.append(f"1. **立即修复** ({sev_counts['high']} 项高危): 缺失的本地模块和失效的路径会导致程序运行失败")
    if sev_counts.get("medium", 0) > 0:
        lines.append(f"2. **尽快处理** ({sev_counts['medium']} 项中危): 动态导入风险需要评估，确保有充分的错误处理")
    if sev_counts.get("low", 0) > 0:
        lines.append(f"3. **定期清理** ({sev_counts['low']} 项低危): 未使用的依赖和环境变量可逐步清理")
    lines.append("")
    lines.append("---")
    lines.append("")
    lines.append("*报告由 CodeRef-AI ResourceGapDetector v1.0 生成*")


def _render_resource_gap_report(gaps: List[ResourceGap], project_path: str) -> str:
    """生成 Markdown 格式的资源遗漏报告。

    拆分说明：原 ResourceGapDetector._generate_report 方法提取为模块级
    纯函数（不依赖 self，仅依赖 gaps 列表与 project_path），渲染步骤拆为
    _render_report_header / categories / details / priority 四段，类内保留
    同名方法作委托，输出内容与拆分前逐行一致。
    """
    lines: List[str] = []

    # 分类统计
    cat_counts: Dict[str, int] = defaultdict(int)
    sev_counts: Dict[str, int] = defaultdict(int)
    for gap in gaps:
        cat_counts[gap.category] += 1
        sev_counts[gap.severity] += 1

    _render_report_header(lines, project_path, gaps, cat_counts, sev_counts)

    if not gaps:
        lines.append("**未发现资源遗漏问题，项目资源连接状况良好。**")
        lines.append("")
        return "\n".join(lines)

    _render_report_categories(lines, cat_counts)
    _render_report_details(lines, gaps)
    _render_report_priority(lines, sev_counts)

    return "\n".join(lines)


# ═══════════════════════════════════════════════════════════════════
# 环境变量引用检测辅助（模块级纯函数）
# ═══════════════════════════════════════════════════════════════════

def _parse_env_files(project_path: str, scope) -> Dict[str, str]:
    """查找并解析 .env / .env.* 文件，返回 {变量名: 来源文件路径}。

    拆分说明：原 _check_unreferenced_env 的 .env 扫描解析段提取为模块级
    纯函数，解析规则（跳过注释/空行、KEY=VALUE、export 前缀、合法变量名
    校验）与拆分前一致。
    """
    env_vars: Dict[str, str] = {}  # 变量名 -> 来源文件
    for root, dirs, files in os.walk(project_path):
        dirs[:] = [d for d in dirs if scope.should_scan(os.path.join(root, d))]
        for f in files:
            if f == ".env" or f.startswith(".env."):
                fpath = os.path.join(root, f)
                try:
                    with open(fpath, "r", encoding="utf-8", errors="ignore") as fh:
                        for line in fh:
                            stripped = line.strip()
                            # 跳过注释和空行
                            if not stripped or stripped.startswith("#"):
                                continue
                            # 解析 KEY=VALUE 或 KEY="VALUE"
                            if "=" in stripped:
                                key = stripped.split("=", 1)[0].strip()
                                # 跳过 export 前缀
                                if key.startswith("export "):
                                    key = key[7:].strip()
                                if key and re.match(r'^[A-Za-z_][A-Za-z0-9_]*$', key):
                                    env_vars[key] = fpath
                except Exception as e:
                    # 单文件解析失败，跳过该文件
                    logger.warning(f"解析环境变量引用失败，跳过 {fpath}: {e}")
                    continue
    return env_vars


def _collect_py_env_references(py_files: List[str]) -> Set[str]:
    """扫描 .py 文件，收集代码中引用的环境变量名集合。

    拆分说明：原 _check_unreferenced_env 的 py 文件引用收集段提取为
    模块级纯函数，正则模式与拆分前一致。
    """
    referenced_vars: Set[str] = set()
    env_patterns = [
        re.compile(r'os\.(?:environ|getenv)\s*\[\s*["\']([A-Za-z_][A-Za-z0-9_]*)["\']', re.IGNORECASE),
        re.compile(r'os\.(?:environ|getenv)\s*\(\s*["\']([A-Za-z_][A-Za-z0-9_]*)["\']', re.IGNORECASE),
        re.compile(r'os\.environ\.get\s*\(\s*["\']([A-Za-z_][A-Za-z0-9_]*)["\']', re.IGNORECASE),
        re.compile(r'process\.env\.([A-Za-z_][A-Za-z0-9_]*)', re.IGNORECASE),
        re.compile(r'\bconfig\s*\(\s*["\']([A-Za-z_][A-Za-z0-9_]*)["\']', re.IGNORECASE),
    ]
    for fpath in py_files:
        try:
            with open(fpath, "r", encoding="utf-8", errors="ignore") as fh:
                content = fh.read()
        except Exception as e:
            # 文件不可读，跳过该文件
            logger.warning(f"读取文件失败，跳过环境变量检查 {fpath}: {e}")
            continue
        for pattern in env_patterns:
            for m in pattern.finditer(content):
                referenced_vars.add(m.group(1))
    return referenced_vars


def _scan_other_files_env_refs(project_path: str, scope, env_vars: Dict[str, str],
                               referenced_vars: Set[str]):
    """扫描 .js/.ts/.json/.yaml 等其他类型文件，按子串匹配补充环境变量引用。

    拆分说明：原 _check_unreferenced_env 的其他文件扫描段提取为模块级
    纯函数，扩展名集合与拆分前一致。
    """
    for root, dirs, files in os.walk(project_path):
        dirs[:] = [d for d in dirs if scope.should_scan(os.path.join(root, d))]
        for f in files:
            ext = os.path.splitext(f)[1].lower()
            if ext not in (".js", ".ts", ".jsx", ".tsx", ".json", ".yaml", ".yml", ".toml", ".cfg"):
                continue
            fpath = os.path.join(root, f)
            try:
                with open(fpath, "r", encoding="utf-8", errors="ignore") as fh:
                    content = fh.read()
            except Exception as e:
                # 文件不可读，跳过该文件
                logger.warning(f"读取文件失败，跳过检查 {fpath}: {e}")
                continue
            for var_name in env_vars:
                if var_name in content:
                    referenced_vars.add(var_name)


# ═══════════════════════════════════════════════════════════════════
# pyproject.toml 依赖解析（PEP 621 / optional / dependency-groups / poetry）
# ═══════════════════════════════════════════════════════════════════

_DEP_NAME_RE = re.compile(r"^([A-Za-z0-9][A-Za-z0-9._-]*)")


def _dep_name(spec) -> str:
    """从依赖声明提取分发名（小写）；注释/路径/git 依赖返回空串。"""
    text = str(spec or "").strip()
    if (not text or text.startswith(("#", "-", "git+", "http"))
            or text.startswith(".") or text.startswith("/")):
        return ""
    text = text.split(";", 1)[0].strip()
    match = _DEP_NAME_RE.match(text)
    return match.group(1).lower() if match else ""


def _pyproject_dep_specs(project_path: str) -> List[str]:
    """读取 pyproject.toml 中声明的全部依赖串（含 optional 与依赖组）。

    flask 实测：Werkzeug/itsdangerous/blinker/jinja2/markupsafe/click 写在
    `[project].dependencies`，文档与测试依赖写在 `[dependency-groups]`，
    只查 requirements.txt 会把它们全部误报成 missing_module。

    project_path 可以是项目根，也可以是某个 pyproject.toml 的路径。
    """
    path = project_path if os.path.isfile(project_path) else os.path.join(
        project_path, "pyproject.toml")
    if tomllib is None or not os.path.isfile(path):
        return []
    try:
        with open(path, "rb") as f:
            data = tomllib.load(f)
    except Exception as e:  # noqa: BLE001 —— 损坏的配置文件不阻断检测
        logger.warning(f"[ResourceGapDetector] 解析 pyproject.toml 失败: {e}")
        return []

    specs: List[str] = []

    def _extend(value):
        if isinstance(value, str):
            specs.append(value)
        elif isinstance(value, list):
            for item in value:
                if isinstance(item, str):
                    specs.append(item)
        elif isinstance(value, dict):
            # PEP 735 的 include-group 只是引用其它组，组内依赖已单独收集
            for item in value.values():
                if isinstance(item, str):
                    specs.append(item)

    project = data.get("project") if isinstance(data.get("project"), dict) else {}
    _extend(project.get("dependencies"))
    optional = project.get("optional-dependencies")
    if isinstance(optional, dict):
        for value in optional.values():
            _extend(value)
    groups = data.get("dependency-groups")
    if isinstance(groups, dict):
        for value in groups.values():
            _extend(value)

    tool = data.get("tool") if isinstance(data.get("tool"), dict) else {}
    poetry = tool.get("poetry") if isinstance(tool.get("poetry"), dict) else {}
    for key in ("dependencies", "dev-dependencies"):
        deps = poetry.get(key)
        if isinstance(deps, dict):
            specs.extend(str(k) for k in deps if str(k).lower() != "python")
    poetry_groups = poetry.get("group")
    if isinstance(poetry_groups, dict):
        for group in poetry_groups.values():
            if isinstance(group, dict):
                deps = group.get("dependencies")
                if isinstance(deps, dict):
                    specs.extend(str(k) for k in deps if str(k).lower() != "python")
    pdm = tool.get("pdm") if isinstance(tool.get("pdm"), dict) else {}
    _extend(pdm.get("dev-dependencies"))
    uv = tool.get("uv") if isinstance(tool.get("uv"), dict) else {}
    _extend(uv.get("dev-dependencies"))
    return specs


# ═══════════════════════════════════════════════════════════════════
# 依赖清单发现与解析（根 + 子目录 / 子项目）
# ═══════════════════════════════════════════════════════════════════

# 递归找依赖清单时跳过的目录（依赖/构建/归档产物里的清单不是本项目声明）
_MANIFEST_IGNORE_DIRS = {
    ".git", ".svn", ".hg", "__pycache__", ".pytest_cache", ".mypy_cache",
    ".ruff_cache", ".tox", "node_modules", ".venv", "venv", "env",
    "dist", "build", "egg-info", "site-packages", "third_party", "vendor",
}


def _iter_dep_manifests(project_path: str) -> List[tuple]:
    """递归发现 `requirements*.txt` 与 `pyproject.toml`，按目录深度升序返回。

    旧实现只读仓库根的 requirements.txt：子目录 / 子项目里的清单不读，
    dotenv / uvicorn / openpyxl 这类已声明依赖被误报 missing_module；
    pyproject 只认根目录，monorepo 成员包同理。
    返回 [(清单路径, "requirements" | "pyproject")]，根目录清单在前。
    """
    manifests: List[tuple] = []
    for root, dirs, files in os.walk(project_path):
        dirs[:] = sorted(
            d for d in dirs
            if d not in _MANIFEST_IGNORE_DIRS and not d.startswith(".")
        )
        for name in sorted(files):
            lower = name.lower()
            if lower == "pyproject.toml":
                manifests.append((os.path.join(root, name), "pyproject"))
            elif lower.startswith("requirements") and lower.endswith(".txt"):
                manifests.append((os.path.join(root, name), "requirements"))
    manifests.sort(key=lambda item: (item[0].count(os.sep), item[0]))
    return manifests


def _read_requirements_entries(manifest_path: str) -> Dict[str, str]:
    """解析单个 requirements*.txt，返回 {分发名(小写): 版本}。"""
    packages: Dict[str, str] = {}
    try:
        with open(manifest_path, "r", encoding="utf-8", errors="ignore") as fh:
            lines = fh.readlines()
    except OSError as e:
        logger.warning(f"[ResourceGapDetector] 解析依赖清单失败 {manifest_path}: {e}")
        return packages
    for line in lines:
        stripped = line.strip()
        # 跳过注释、空行、-r 引用、--index-url、git+ 等
        if not stripped or stripped.startswith("#"):
            continue
        if stripped.startswith(("-r ", "-e ", "--")) or stripped.startswith(("git+", "http")):
            continue
        # 格式: package==1.0 / package>=1.0 / package[extra]~=1.0 / package!=1.0
        match = re.match(r'^([A-Za-z0-9][A-Za-z0-9._-]*)', stripped)
        if not match:
            continue
        pkg_name = match.group(1).strip().lower()
        version_match = re.search(r'[=<>~!]+\s*([\d.]+)', stripped)
        packages.setdefault(pkg_name, version_match.group(1) if version_match else "")
    return packages


def _read_manifest_packages(manifest_path: str, kind: str) -> Dict[str, str]:
    """解析单个依赖清单，返回 {分发名(小写): 版本}。"""
    if kind == "pyproject":
        packages: Dict[str, str] = {}
        for spec in _pyproject_dep_specs(manifest_path):
            pkg_name = _dep_name(spec)
            if not pkg_name:
                continue
            version_match = re.search(r'[=<>~!]+\s*([\d.]+)', str(spec))
            packages.setdefault(pkg_name, version_match.group(1) if version_match else "")
        return packages
    return _read_requirements_entries(manifest_path)


# ═══════════════════════════════════════════════════════════════════
# 资源遗漏检测器
# ═══════════════════════════════════════════════════════════════════

class ResourceGapDetector:
    """
    资源遗漏检测器

    扫描项目目录，检测 5 类资源遗漏问题，生成 Markdown 报告。
    帮助发现"用户不知道、AI 没看到"的有价值资源或缺失的连接。

    用法:
        detector = ResourceGapDetector()
        report = detector.detect("/path/to/project")
        print(report)
    """

    # 扫描时忽略的目录名
    IGNORE_DIRS = {
        ".git", ".svn", ".hg",
        "__pycache__", ".pytest_cache", ".mypy_cache",
        ".ruff_cache", ".tox",
        "node_modules",
        ".venv", "venv", "env",
        "dist", "build", "egg-info",
    }

    def __init__(self):
        self._gaps: List[ResourceGap] = []
        self._all_py_files: List[str] = []
        self._all_imports: Set[str] = set()
        self._all_imports_by_file: Dict[str, Set[str]] = defaultdict(set)
        # 清单路径 -> {分发名: 版本}，detect() 时按项目填充
        self._manifest_packages: Dict[str, Dict[str, str]] = {}

    def detect(self, project_path: str) -> str:
        """
        执行资源遗漏检测并生成报告

        Args:
            project_path: 项目根目录路径

        Returns:
            Markdown 格式的资源遗漏报告
        """
        logger.info(f"[ResourceGapDetector] 开始扫描: {project_path}")

        # 加载项目专属的 cache 硬编码优化（白名单）
        SharedFilter.load_cache(project_path)

        from core.project_scope import ProjectScope
        self._scope = ProjectScope(project_path)
        self._scope.analyze()

        self._gaps = []

        # 收集所有 .py 文件
        self._all_py_files = self._collect_py_files(project_path)

        # 预收集所有 import 信息（多项检测共用）
        self._collect_all_imports(project_path)

        # 递归收集全部依赖清单（根 + 子目录 / 子项目；monorepo 成员包各管各的）
        self._manifest_packages = {
            path: _read_manifest_packages(path, kind)
            for path, kind in _iter_dep_manifests(project_path)
        }

        # 1. 检测缺失的本地模块
        self._check_missing_modules(project_path)

        # 2. 检测失效的 sys.path 路径
        self._check_sys_path(project_path)

        # 3. 检测动态导入风险
        self._check_dynamic_imports(project_path)

        # 4. 检测未使用的依赖
        self._check_unused_deps(project_path)

        # 5. 检测未引用的环境变量
        self._check_unreferenced_env(project_path)

        logger.info(f"[ResourceGapDetector] 扫描完成: 发现 {len(self._gaps)} 个资源遗漏项")

        return self._generate_report(project_path)

    # ─── 辅助：收集文件 ─────────────────────────────────────────────

    def _collect_py_files(self, project_path: str) -> List[str]:
        """收集所有 .py 文件路径（排除 whitelist 的 dir 条目）。"""
        from core.pr_whitelist import whitelist_exclude_dirs, path_hits_excluded_dir
        excl_dirs = whitelist_exclude_dirs(project_path)
        py_files = []
        for root, dirs, files in os.walk(project_path):
            dirs[:] = [d for d in dirs if self._scope.should_scan(os.path.join(root, d))]
            for f in files:
                if not f.endswith(".py"):
                    continue
                fp = os.path.join(root, f)
                if path_hits_excluded_dir(os.path.relpath(fp, project_path), excl_dirs):
                    continue
                py_files.append(fp)
        return py_files

    def _collect_all_imports(self, project_path: str):
        """预收集所有文件中的 import 信息

        用 ast 精确解析（含函数体内延迟导入），避免正则手动 split 把
        "import dataclasses" 截断成 "datacl"（"as" 字面量被误当别名分隔符）。
        语法错误文件回退旧正则兜底。
        """
        import ast as _ast
        import_pattern = re.compile(
            r'^\s*(?:from\s+([\w.]+)\s+import\s+\S|import\s+([\w.,\s]+?)(?:\s*(?:as|#|$)))',
            re.MULTILINE
        )

        for fpath in self._all_py_files:
            try:
                with open(fpath, "r", encoding="utf-8", errors="ignore") as fh:
                    content = fh.read()
            except Exception as e:
                # 文件不可读，跳过该文件
                logger.warning(f"读取文件失败，跳过导入分析 {fpath}: {e}")
                continue

            imports = set()
            try:
                tree = _ast.parse(content)
            except SyntaxError:
                # 语法错误（模板/生成文件等）：回退旧正则，保持原有覆盖面
                for m in import_pattern.finditer(content):
                    module = m.group(1) or m.group(2)
                    if module:
                        for part in module.split(","):
                            part = part.strip().split(" as ")[0].strip()
                            if part:
                                imports.add(part)
                                self._all_imports.add(part)
            else:
                for node in _ast.walk(tree):
                    if isinstance(node, _ast.Import):
                        for alias in node.names:
                            imports.add(alias.name)
                            self._all_imports.add(alias.name)
                    elif isinstance(node, _ast.ImportFrom):
                        # 相对导入（level>0）不参与"缺失模块"判定
                        if node.module and node.level == 0:
                            imports.add(node.module)
                            self._all_imports.add(node.module)
            self._all_imports_by_file[fpath] = imports

    # ─── 检测 1: 缺失的本地模块 ─────────────────────────────────────

    def _declared_names_for(self, fpath: str, project_path: str) -> Set[str]:
        """该文件"可用"的已声明依赖名（分发名 + import 名）。

        只认文件所在目录及其祖先目录的依赖清单（根清单对全仓生效）：
        monorepo 里成员包 A 的声明不能掩盖成员包 B 的真实缺失。
        """
        fdir = os.path.abspath(os.path.dirname(fpath))
        root = os.path.abspath(project_path)
        names: Set[str] = set()
        for manifest_path, packages in self._manifest_packages.items():
            mdir = os.path.abspath(os.path.dirname(manifest_path))
            if mdir != root and not (fdir == mdir or fdir.startswith(mdir + os.sep)):
                continue
            for pkg_name in packages:
                names.add(pkg_name)
                names.add(pkg_name.replace("-", "_"))
                import_name = _PACKAGE_IMPORT_MAP.get(pkg_name)
                if import_name:
                    names.add(import_name.lower())
        return names

    def _check_missing_modules(self, project_path: str):
        """
        检查 import 语句中引用的本地模块是否存在

        判断逻辑：
        1. 提取所有 import 的模块名
        2. 排除标准库模块
        3. 排除本文件祖先清单（requirements*.txt / pyproject.toml）中的第三方模块
        4. 检查本地是否有对应的 .py 文件或包目录
        5. 如果都没有，标记为缺失
        """

        # 构建本地模块映射：模块名 -> 文件路径
        local_modules: Dict[str, str] = {}
        for fpath in self._all_py_files:
            fname = os.path.basename(fpath)
            if fname == "__init__.py":
                # 包名是目录名
                pkg_name = os.path.basename(os.path.dirname(fpath))
                local_modules[pkg_name] = fpath
            else:
                module_name = fname[:-3]  # 去掉 .py
                local_modules[module_name] = fpath

        # 也检查子包：如 core.analyzer 对应 core/analyzer.py
        for fpath in self._all_py_files:
            rel = os.path.relpath(fpath, project_path).replace("\\", "/")
            if rel.endswith("/__init__.py"):
                # 包
                pkg_path = rel[:-12]  # 去掉 /__init__.py
                local_modules[pkg_path.replace("/", ".")] = fpath
            elif rel.endswith(".py"):
                mod_path = rel[:-3]  # 去掉 .py
                local_modules[mod_path.replace("/", ".")] = fpath

        # 扁平/子工程导入：真实项目常把子目录加入 sys.path 后 `import web_gui`，
        # 或使用没有 __init__.py 的命名空间包（`import 市场层.market_registry`）。
        # 只按「根目录匹配」会把这些项目内模块误报 missing_module（外部实测 5 条）。
        local_names = set(local_modules)
        for fpath in self._all_py_files:
            local_names.add(os.path.basename(fpath)[:-3] if fpath.endswith(".py")
                            else os.path.basename(fpath))
            # 项目根目录名是仓库名，不能当本地模块：仓库名与依赖同名时
            # （如仓库叫 requests）会隐藏真实缺失模块。
            parent = os.path.dirname(fpath)
            if os.path.abspath(parent) != os.path.abspath(project_path):
                local_names.add(os.path.basename(parent))

        # 检查每个 import
        checked_imports = set()
        for fpath, imports in self._all_imports_by_file.items():
            file_dir = os.path.dirname(fpath)
            # 只把这个文件及其祖先目录的清单当作"已声明"
            declared = self._declared_names_for(fpath, project_path)
            for imp in imports:
                root_module = imp.split(".")[0]
                if root_module in checked_imports:
                    continue

                # 跳过标准库
                if root_module in STDLIB_MODULES:
                    continue
                # 跳过已声明依赖（分发名与 import 名都算，大小写不敏感）
                if root_module.lower() in declared:
                    continue
                # 跳过相对导入（以 . 开头）
                if imp.startswith("."):
                    continue
                # 跳过单字母模块名（正则误匹配，如 h、b）
                if len(root_module) <= 1:
                    continue
                # 跳过内置模块
                if root_module in ("__future__", "__main__"):
                    continue

                # 检查本地是否匹配
                found = False
                # 同目录匹配
                if root_module in local_modules or root_module in local_names:
                    found = True
                # 检查完整路径匹配
                elif imp in local_modules:
                    found = True
                else:
                    # 检查同目录下的 .py 文件
                    candidate = os.path.join(file_dir, root_module + ".py")
                    if os.path.isfile(candidate):
                        found = True
                    # 检查同目录下的包
                    candidate_dir = os.path.join(file_dir, root_module)
                    if os.path.isdir(candidate_dir) and os.path.isfile(
                            os.path.join(candidate_dir, "__init__.py")):
                        found = True

                if not found:
                    # 检查是否为条件导入（try-except ImportError）
                    if self._is_conditional_import(fpath, root_module):
                        continue
                    # 进一步确认：检查是否在 site-packages 中
                    if self._is_third_party_installed(root_module):
                        continue

                    # 确认缺失才登记去重：同一 root 在声明它的成员包里出现时
                    # 不能先占位，否则另一个成员包的真实缺失会被吞掉。
                    checked_imports.add(root_module)

                    # 分类正确但证据只支持「非运行期依赖」的三类降级为 low：
                    # TYPE_CHECKING 下的 typeshed、docs 传递依赖、测试现场生成模块。
                    severity, note = self._missing_module_severity(
                        project_path, fpath, root_module)
                    self._gaps.append(ResourceGap(
                        category="missing_module",
                        item=imp,
                        detail=f"模块 `{imp}` 被 import，但在项目中找不到对应的文件，"
                               f"也不在标准库、requirements.txt 或 pyproject.toml 中。"
                               + (f"（{note}）" if note else ""),
                        file_path=fpath,
                        severity=severity,
                        suggestion=f"检查模块 `{imp}` 是否缺失，或将其添加到 requirements.txt / pyproject.toml 中。",
                    ))

    # 只在类型检查期存在的模块（typeshed 桩），运行时不参与 import
    _TYPESHED_MODULES = ("_typeshed", "typeshed")
    _TEST_FILE_RE = re.compile(r"^(test_.*|.*_test|conftest)\.py$")

    def _missing_module_severity(self, project_path: str, filepath: str,
                                 root_module: str):
        """缺失模块的定级：只有真实运行期缺失才算 high。

        实测 flask 的 8 条 missing_module 全是 high，但分类本身没错——
        它们分别是 TYPE_CHECKING 下的 typeshed 桩、docs 构建期依赖、测试
        函数里现场创建后再 import 的模块，都不会在运行期缺件。这里按证据降级
        为 low，其余（真缺失）保持 high，不做一刀切。
        """
        rel = os.path.relpath(filepath, project_path).replace("\\", "/")
        parts = rel.lower().split("/")
        type_only, in_function = self._import_flags(filepath, root_module)
        if type_only and root_module in self._TYPESHED_MODULES:
            return "low", "TYPE_CHECKING 下的 typeshed 类型桩，运行时不会导入"
        if parts and parts[0] in ("docs", "doc"):
            return "low", "docs 构建期依赖，不是运行期依赖"
        if in_function and (self._TEST_FILE_RE.match(parts[-1])
                            or any(p in ("tests", "test") for p in parts[:-1])):
            return "low", "测试现场生成的模块，静态扫描时尚未创建"
        return "high", ""

    @staticmethod
    def _is_type_checking_guard(test) -> bool:
        """`if TYPE_CHECKING:` / `if typing.TYPE_CHECKING:` / `if t.TYPE_CHECKING:`。"""
        if isinstance(test, _ast.Name):
            return test.id == "TYPE_CHECKING"
        if isinstance(test, _ast.Attribute):
            return test.attr == "TYPE_CHECKING"
        return False

    @classmethod
    def _import_flags(cls, filepath: str, module_name: str):
        """该 import 是否（位于 TYPE_CHECKING 保护下，位于函数体内）。

        找不到对应 import 节点时返回 (False, False)：宁可保持原级别，也不
        凭文件名把真实缺失降级。
        """
        try:
            with open(filepath, "r", encoding="utf-8", errors="ignore") as f:
                content = f.read()
            tree = _ast.parse(content)
        except (OSError, IOError, SyntaxError):
            return False, False
        parents = {}
        for parent in _ast.walk(tree):
            for child in _ast.iter_child_nodes(parent):
                parents[child] = parent
        for node in _ast.walk(tree):
            if isinstance(node, _ast.Import):
                names = [a.name for a in node.names]
            elif isinstance(node, _ast.ImportFrom):
                names = [node.module] if node.module else []
            else:
                continue
            if not any(n.split(".")[0] == module_name for n in names):
                continue
            chain = []
            cur = parents.get(node)
            while cur is not None:
                chain.append(cur)
                cur = parents.get(cur)
            type_only = any(isinstance(p, _ast.If) and cls._is_type_checking_guard(p.test)
                            for p in chain)
            in_function = any(isinstance(p, (_ast.FunctionDef, _ast.AsyncFunctionDef))
                              for p in chain)
            return type_only, in_function
        return False, False

    def _is_conditional_import(self, filepath: str, module_name: str) -> bool:
        """检查 import 是否被 try-except 保护（条件导入 / 可选依赖）。

        识别两类场景：
        1. import 语句本身位于 try/except (ImportError|ModuleNotFoundError|Exception) 块中；
        2. import 位于函数体内，且调用该函数的代码被 try/except 保护（延迟加载的可选依赖，
           如 selenium 等"非强制、未安装则降级"的模块）。
        """
        try:
            with open(filepath, "r", encoding="utf-8", errors="ignore") as f:
                content = f.read()
        except (OSError, IOError):
            return False

        import ast as _ast
        try:
            tree = _ast.parse(content)
        except SyntaxError:
            return False

        # 遍历 AST，找到匹配的 import 节点
        for node in _ast.walk(tree):
            matched = False
            if isinstance(node, _ast.Import):
                for alias in node.names:
                    if alias.name.split(".")[0] == module_name:
                        matched = True
                        break
            elif isinstance(node, _ast.ImportFrom):
                if node.module and node.module.split(".")[0] == module_name:
                    matched = True
            if not matched:
                continue
            # 情况1：import 本身在 try/except 保护内
            if self._is_in_try_except_import_error(node, tree):
                return True
            # 情况2：import 在函数体内，且该函数被 try/except 保护调用
            if self._is_function_import_guarded(node, tree):
                return True

        return False

    def _is_function_import_guarded(self, target_node, tree) -> bool:
        """判断 import 节点是否位于某函数体内，且该函数被 try/except 保护调用。

        用于识别"函数内延迟导入 + 调用处降级"的可选依赖（如 selenium）。
        """
        import ast as _ast
        # 找到包含 target_node 的函数定义
        func_def = None
        for parent in _ast.walk(tree):
            if isinstance(parent, (_ast.FunctionDef, _ast.AsyncFunctionDef)):
                for child in _ast.walk(parent):
                    if child is target_node:
                        func_def = parent
                        break
            if func_def:
                break
        if not func_def:
            return False

        func_name = func_def.name
        # 遍历 tree，找所有调用该函数的 Call 节点，检查是否被 try/except 保护
        for node in _ast.walk(tree):
            if isinstance(node, _ast.Call):
                name = None
                if isinstance(node.func, _ast.Name):
                    name = node.func.id
                elif isinstance(node.func, _ast.Attribute):
                    name = node.func.attr
                if name == func_name:
                    if self._is_in_try_except_import_error(node, tree):
                        return True
        return False

    def _is_in_try_except_import_error(self, target_node, tree) -> bool:
        """检查节点是否在 try-except (ImportError | ModuleNotFoundError | Exception) 块中"""
        import ast as _ast
        for node in _ast.walk(tree):
            if isinstance(node, _ast.Try):
                # 检查 target_node 是否在 try 块中
                for child in _ast.walk(node):
                    if child is target_node:
                        return self._try_has_import_guard(node)
        return False

    def _try_has_import_guard(self, try_node) -> bool:
        """判断 try 块的 except 是否捕获 ImportError/ModuleNotFoundError/Exception"""
        import ast as _ast
        for handler in try_node.handlers:
            if handler.type is None:
                # 裸 except 也能兜底 import 失败
                return True
            if isinstance(handler.type, _ast.Tuple):
                for elt in handler.type.elts:
                    if isinstance(elt, _ast.Name) and elt.id in (
                            "ImportError", "ModuleNotFoundError", "Exception"):
                        return True
            elif isinstance(handler.type, _ast.Name) and handler.type.id in (
                    "ImportError", "ModuleNotFoundError", "Exception"):
                return True
        return False

    def _is_third_party_installed(self, module_name: str) -> bool:
        """检查第三方包是否已安装（通过尝试 import）"""
        try:
            # 使用 importlib.util.find_spec 来检查（不实际执行模块代码）
            from importlib.util import find_spec
            spec = find_spec(module_name)
            return spec is not None
        except (ImportError, ValueError, ModuleNotFoundError):
            return False

    # ─── 检测 2: 失效的 sys.path 路径 ───────────────────────────────

    def _check_sys_path(self, project_path: str):
        """
        检测 sys.path.insert / sys.path.append 指向的路径是否存在

        匹配模式：
        - sys.path.insert(0, "path")
        - sys.path.append("path")
        - sys.path.insert(0, os.path.join(os.path.dirname(__file__), "path"))
        """
        # 路径检测模式：只匹配直接的字符串字面量路径
        path_patterns = [
            # sys.path.insert(0, "xxx") 或 sys.path.append("xxx")
            re.compile(
                r'^\s*sys\.path\.(?:insert|append)\s*\(\s*\d*\s*,\s*["\']([^"\']+)["\']',
                re.IGNORECASE | re.MULTILINE
            ),
            # sys.path.insert(0, os.path.join(os.path.dirname(__file__), "xxx"))
            re.compile(
                r'^\s*sys\.path\.(?:insert|append)\s*\(\s*\d*\s*,\s*os\.path\.join\s*\(\s*'
                r'os\.path\.(?:dirname|abspath)\s*\(\s*__file__\s*\)\s*,\s*'
                r'["\']([^"\']+)["\']',
                re.IGNORECASE | re.MULTILINE
            ),
        ]

        for fpath in self._all_py_files:
            # 跳过自身文件（避免匹配文档字符串中的示例）
            if os.path.basename(fpath) == "resource_gap_detector.py":
                continue

            try:
                with open(fpath, "r", encoding="utf-8", errors="ignore") as fh:
                    content = fh.read()
            except Exception as e:
                # 文件不可读，跳过该文件
                logger.warning(f"读取文件失败，跳过资源缺口检查 {fpath}: {e}")
                continue

            file_dir = os.path.dirname(fpath)

            for pattern in path_patterns:
                for m in pattern.finditer(content):
                    path_ref = m.group(1).strip().strip('"').strip("'")

                    # 跳过空字符串
                    if not path_ref:
                        continue

                    # 如果路径是相对路径，基于文件所在目录解析
                    if not os.path.isabs(path_ref):
                        resolved = os.path.join(file_dir, path_ref)
                    else:
                        resolved = path_ref

                    resolved = os.path.normpath(resolved)

                    if not os.path.exists(resolved):
                        lineno = content[:m.start()].count("\n") + 1
                        self._gaps.append(ResourceGap(
                            category="invalid_path",
                            item=path_ref,
                            detail=f"sys.path 指向的路径不存在: `{resolved}`",
                            file_path=f"{fpath}:{lineno}",
                            severity="high",
                            suggestion=f"检查路径 `{resolved}` 是否正确，或创建缺失的目录。",
                        ))

    # ─── 检测 3: 动态导入风险 ───────────────────────────────────────

    def _check_dynamic_imports(self, project_path: str):
        """
        检测动态导入语句，标记潜在风险

        检测模式：
        - importlib.import_module("...")
        - __import__("...")
        - exec(...)
        - eval(...)（包含字符串拼接的情况）
        """
        dynamic_patterns = [
            (re.compile(r'importlib\.import_module\s*\(', re.IGNORECASE),
             "importlib.import_module() 动态导入"),
            (re.compile(r'__import__\s*\(', re.IGNORECASE),
             "__import__() 动态导入"),
            (re.compile(r'\bexec\s*\(', re.IGNORECASE),
             "exec() 动态执行"),
            (re.compile(r'\beval\s*\(', re.IGNORECASE),
             "eval() 动态求值"),
            (re.compile(r'importlib\.util\.(?:find_spec|spec_from_file_location)\s*\(', re.IGNORECASE),
             "importlib.util 动态模块加载"),
        ]

        for fpath in self._all_py_files:
            # 跳过自身文件（避免报告自身文档和检测代码中的模式）
            if os.path.basename(fpath) == "resource_gap_detector.py":
                continue

            try:
                with open(fpath, "r", encoding="utf-8", errors="ignore") as fh:
                    content = fh.read()
            except Exception as e:
                # 文件不可读，跳过该文件
                logger.warning(f"读取文件失败，跳过动态调用检查 {fpath}: {e}")
                continue

            for pattern, desc in dynamic_patterns:
                for m in pattern.finditer(content):
                    lineno = content[:m.start()].count("\n") + 1
                    # 获取上下文行
                    lines = content.split("\n")
                    ctx_line = lines[lineno - 1].strip() if lineno <= len(lines) else ""

                    # 跳过注释行
                    if ctx_line.startswith("#"):
                        continue

                    # 跳过规则定义字符串中的代码模式（如 "eval() 会将字符串..."）
                    if _sf.is_pattern_def_line(ctx_line):
                        continue

                    self._gaps.append(ResourceGap(
                        category="dynamic_import",
                        item=desc,
                        detail=f"使用了 {desc}，这可能导致静态分析无法追踪依赖关系。"
                               f"如果模块路径是动态拼接的，运行时可能出错。",
                        file_path=f"{fpath}:{lineno}",
                        severity="medium",
                        suggestion="如果可能，改用静态 import 语句。如果是必需的动态导入，"
                                   "确保有充分的错误处理和 fallback 机制。",
                    ))

    # ─── 检测 4: 未使用的依赖 ───────────────────────────────────────

    @staticmethod
    def _manifest_import_names(pkg_name: str) -> Set[str]:
        """分发名可能对应的 import 名集合（含 PEP 503 归一化与已知映射）。"""
        names = {pkg_name.lower(), pkg_name.lower().replace("-", "_")}
        mapped = _PACKAGE_IMPORT_MAP.get(pkg_name.lower())
        if mapped:
            names.add(mapped.lower())
        return names

    def _imported_roots_under(self, scope: str) -> Set[str]:
        """scope 目录子树内出现的 import 顶层模块名（小写）。"""
        scope_abs = os.path.abspath(scope)
        roots: Set[str] = set()
        for fpath, imports in self._all_imports_by_file.items():
            fpath_abs = os.path.abspath(fpath)
            if fpath_abs == scope_abs or fpath_abs.startswith(scope_abs + os.sep):
                roots.update(imp.split(".")[0].lower() for imp in imports)
        return roots

    def _check_unused_deps(self, project_path: str):
        """
        检测依赖清单中声明的依赖是否在代码中实际被使用

        反向检查：清单里的包 -> 对应目录子树内是否 import。
        每个清单只对自己目录下的代码负责（根清单覆盖全仓）：
        monorepo 成员包 B 的 import 不能让成员包 A 的未使用声明隐身；
        同一包被上层清单评估过后，子目录的重复声明不再重复报。
        """
        handled: Set[str] = set()
        for manifest_path, _kind in _iter_dep_manifests(project_path):
            packages = self._manifest_packages.get(manifest_path) or {}
            if not packages:
                continue
            scope = os.path.dirname(manifest_path)
            imported = self._imported_roots_under(scope)
            for pkg_name in packages:
                if pkg_name in handled:
                    continue
                handled.update(self._manifest_import_names(pkg_name))
                if self._manifest_import_names(pkg_name) & imported:
                    continue
                # 检查是否在 setup.py/pyproject.toml 中被引用（非 import 使用）
                if self._is_dep_used_in_config(scope, pkg_name):
                    continue

                rel = os.path.relpath(manifest_path, project_path)
                self._gaps.append(ResourceGap(
                    category="unused_dep",
                    item=pkg_name,
                    detail=f"`{pkg_name}` 在 {rel} 中声明，但在该目录（含子目录）"
                           f"的代码中未找到对应的 import 语句。",
                    file_path=manifest_path,
                    severity="low",
                    suggestion=f"如果确认不再使用 `{pkg_name}`，可以从 {rel} 中移除。"
                               f"（注意：某些工具包如 pytest、black 等可能通过命令行使用，不需要 import）",
                ))

    def _is_dep_used_in_config(self, project_path: str, pkg_name: str) -> bool:
        """检查依赖是否在配置文件中被引用（如 setup.py 的 install_requires、pyproject.toml）"""
        config_files = ["setup.py", "pyproject.toml", "setup.cfg", "tox.ini", ".pre-commit-config.yaml"]
        for cf in config_files:
            cf_path = os.path.join(project_path, cf)
            if os.path.isfile(cf_path):
                try:
                    with open(cf_path, "r", encoding="utf-8", errors="ignore") as fh:
                        content = fh.read()
                    if pkg_name.lower() in content.lower():
                        return True
                except Exception as e:
                    # 配置文件不可读时按未确认处理
                    logger.warning(f"读取文件失败，跳过依赖确认 {cf_path}: {e}")
        return False

    # ─── 检测 5: 未引用的环境变量 ───────────────────────────────────

    def _check_unreferenced_env(self, project_path: str):
        """
        检测 .env 文件中的环境变量是否在代码中被引用

        正向检查：.env 中定义的变量 -> 代码中是否使用 os.getenv/os.environ

        拆分说明：.env 解析 / py 引用收集 / 其他文件扫描提取为模块级
        _parse_env_files / _collect_py_env_references / _scan_other_files_env_refs
        纯函数，本方法仅作编排，判定与输出内容与拆分前一致。
        """
        # 查找 .env 文件（支持 .env, .env.local, .env.development 等）
        env_vars = _parse_env_files(project_path, self._scope)
        if not env_vars:
            return

        # 收集所有代码中引用的环境变量
        referenced_vars = _collect_py_env_references(self._all_py_files)
        # 也检查其他类型的文件（.js, .ts, .json, .yaml 等）
        _scan_other_files_env_refs(project_path, self._scope, env_vars, referenced_vars)

        # 找出未引用的环境变量
        for var_name, env_file in env_vars.items():
            if var_name not in referenced_vars:
                self._gaps.append(ResourceGap(
                    category="unreferenced_env",
                    item=var_name,
                    detail=f"环境变量 `{var_name}` 在 `{os.path.relpath(env_file, project_path)}` "
                           f"中定义，但在代码中未找到引用。",
                    file_path=env_file,
                    severity="low",
                    suggestion=f"如果 `{var_name}` 确实不再使用，可以从 .env 文件中移除。"
                               f"如果仍在使用但未被检测到，请检查引用方式。",
                ))

    # ─── 报告生成 ─────────────────────────────────────────────────

    def _generate_report(self, project_path: str) -> str:
        """生成 Markdown 格式的资源遗漏报告（实现拆分至模块级 _render_resource_gap_report）"""
        return _render_resource_gap_report(self._gaps, project_path)


# ═══════════════════════════════════════════════════════════════════
# 独立运行入口
# ═══════════════════════════════════════════════════════════════════

if __name__ == "__main__":
    import sys

    if len(sys.argv) < 2:
        print("用法: python resource_gap_detector.py <项目路径>")
        print("示例: python resource_gap_detector.py /path/to/project")
        sys.exit(1)

    target_path = sys.argv[1]
    if not os.path.isdir(target_path):
        print(f"错误: 路径不存在或不是目录: {target_path}")
        sys.exit(1)

    detector = ResourceGapDetector()
    report = detector.detect(target_path)
    print(report)
