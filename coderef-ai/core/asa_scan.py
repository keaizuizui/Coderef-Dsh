# -*- coding: utf-8 -*-
"""Agent 安全审计扫描/精炼/报告渲染（asa_scan）

从 core/agent_security_auditor.py 拆出的模块级静态检测逻辑：
_scan_* / _refine_* / _collect_* / _lookup_* / _crosslang_* 等扫描与
精炼函数，以及 _render_* / to_report 报告渲染。常量与数据模型自
asa_patterns 导入。依赖拓扑（单向无环）：asa_patterns ← asa_scan ←
agent_security_auditor。
"""

import ast
import hashlib
import logging
import os
import re
from typing import List, Set
from collections import defaultdict

from core.shared_filter import SharedFilter
from core.path_taint import (
    DROP as PT_DROP,
    analyze_javascript,
    analyze_python,
)

from core.asa_patterns import (
    AgentSecurityRisk,
    SEVERITY_ORDER,
    _SEC53_WRITE_RE,
    _LLM_CONTEXT_RE,
    _USER_AGENT_RE,
    _AGENT_LLM_ONLY_RULES,
    PROMPT_INJECTION_PATTERNS,
    CONTEXT_MANIPULATION_PATTERNS,
    TOOL_MISUSE_PATTERNS,
    BUDGET_EXHAUSTION_PATTERNS,
    DATA_EXFIL_PATTERNS,
    PII_LEAK_PATTERNS,
    SECURITY_CONFIG_PATTERNS,
    AUTONOMOUS_ACTION_PATTERNS,
    SSRF_PATTERNS,
    PATH_TRAVERSAL_PATTERNS,
    DESERIALIZATION_PATTERNS,
    BROWSER_SANDBOX_PATTERNS,
    INFO_LEAK_PATTERNS,
    LLM_EXEC_PATTERNS,
    AUTH_MISSING_PATTERNS,
    SECRET_WRITE_PATTERNS,
    RESOURCE_LEAK_PATTERNS,
    CROSSLANG_GROUPS,
    EXCLUDE_PATTERNS,
    EXCLUDE_DIRS,
    RESILIENCE_GAP_CHECKS,
    SELF_EXEMPT_FILES,
    _SEC08_READONLY_SQL_HEADS,
    _SEC06_SELF_MANAGED_RE,
    _SEC08_SELF_DB_RE,
    _SEC08_WRITE_LITERAL_RE,
    _SEC08_TMP_HANDLE_RE,
    _CLOSURE_STOPWORDS,
    _PT_STATIC_WORDS,
    _PT_UNSAFE_RE,
    _SSRF_LOCAL_RE,
    _SECRET_WRITE_RE,
    _CROSSLANG_FILE_LEVEL_RULES,
    CONFIG_CONTAINER_HINTS,
    CATEGORY_NAMES,
    CATEGORY_DETAILS,
    CATEGORY_ORDER,
)

logger = logging.getLogger(__name__)

# SEC-08 自管缓存库判定结果记忆化：键 (文件路径, 接收对象表达式, 内容指纹)，值 bool。
# 纯文件内容函数（与实例状态无关），进程级共享缓存语义等价于原实例懒加载缓存；
# 内容指纹保证文件变更后缓存失效，不会跨审计累积过期判定。
_SEC08_DB_CACHE = {}

def _has_llm_context(text: str) -> bool:
    """判断文本是否含 LLM/AI 特征（先剔除 user agent 等 HTTP 库常见词）。"""
    return bool(_LLM_CONTEXT_RE.search(_USER_AGENT_RE.sub(' ', text)))



# ==================== 模块级检测函数（自 AgentSecurityAuditor 提取，纯静态检测逻辑） ====================
def _is_excluded_dir(parent: str, name: str) -> bool:
    """路径感知的目录排除：排除 EXCLUDE_DIRS 中的目录，但 Java 生产包例外。

    Java 包结构常用 test 作包名（如 src/main/java/com/foo/test/），属生产代码；
    仅 src/test / src/test/java 等测试目录才应排除，避免把生产 Java 包误排除。
    """
    if name.startswith("."):
        return True
    if name not in EXCLUDE_DIRS:
        return False
    if name in ("test", "tests") and re.search(
            r'(?:src[\\/]main|main[\\/]java)', parent, re.IGNORECASE):
        return False
    return True


def _collect_target_files(project_path: str) -> List[str]:
    """收集所有受支持语言的待扫描文件（单一遍历，正则与 AST 扫描复用）。

    只排除当前目录名，不影响路径中包含该词的项目。Python 走完整 8 维 +
    参数透传 AST 扫描；Go/Node/PHP/Java 走各自跨语言安全模式组。跳过
    SELF_EXEMPT_FILES 中的检测器自身文件（规则文本自命中豁免）。
    """
    scan_files: List[str] = []
    # whitelist 的 dir 条目（如 _refactor_backup）必须与审计/图谱同口径排除：
    # 旧实现只查 EXCLUDE_DIRS 固定名单，导致备份目录仍进入 Agent 安全扫描，
    # 进而让 OWASP 的 LLM 分类把备份代码计成当前项目风险（外部实测 58%）。
    try:
        from core.pr_whitelist import whitelist_exclude_dirs, path_hits_excluded_dir
        excl_dirs = whitelist_exclude_dirs(project_path)
    except Exception:  # noqa: BLE001 —— 白名单读取失败不阻断扫描
        excl_dirs, path_hits_excluded_dir = [], lambda *_: False
    for root, dirs, files in os.walk(project_path):
        dirs[:] = [d for d in dirs if not _is_excluded_dir(root, d)]
        for f in files:
            if f in SELF_EXEMPT_FILES:
                continue
            ext = os.path.splitext(f)[1].lower()
            if ext != ".py" and ext not in CROSSLANG_GROUPS:
                continue
            fpath = os.path.join(root, f)
            if path_hits_excluded_dir(
                    os.path.relpath(fpath, project_path), excl_dirs):
                continue
            scan_files.append(fpath)
    return scan_files


def _collect_docstring_lines(content: str) -> Set[int]:
    """用 AST 收集真正的 docstring 行号（模块/类/函数 docstring）。"""
    doc_lines: Set[int] = set()
    try:
        tree = ast.parse(content)
    except SyntaxError:
        return doc_lines
    for node in ast.walk(tree):
        if isinstance(node, (ast.Module, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            body = node.body
            if body and isinstance(body[0], ast.Expr) and isinstance(body[0].value, ast.Constant) and isinstance(body[0].value.value, str):
                doc_node = body[0]
                for ln in range(doc_node.lineno, getattr(doc_node, "end_lineno", doc_node.lineno) + 1):
                    doc_lines.add(ln)
    return doc_lines


def _collect_noise_lines(content: str) -> Set[int]:
    """用 AST 收集日志/打印/异常等非 prompt 上下文行号。

    提示注入检测按 f-string 变量名（query/content/prompt 等）匹配，会把
    logger.info / print / raise 中的描述性消息误判为注入。这些行由 AST
    精确识别后排除，避免 AST docstring 修复暴露代码后引入误报。
    """
    noise: Set[int] = set()
    try:
        tree = ast.parse(content)
    except SyntaxError:
        return noise
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) \
                and isinstance(node.func.value, ast.Name) and node.func.value.id == "logger":
            for ln in range(node.lineno, getattr(node, "end_lineno", node.lineno) + 1):
                noise.add(ln)
        elif isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "print":
            for ln in range(node.lineno, getattr(node, "end_lineno", node.lineno) + 1):
                noise.add(ln)
        elif isinstance(node, ast.Raise):
            for ln in range(node.lineno, getattr(node, "end_lineno", node.lineno) + 1):
                noise.add(ln)
    return noise


def _scan_file(filepath: str, content: str, ext: str = ".py",
               project: "object | None" = None) -> List[AgentSecurityRisk]:
    """扫描单个文件（content 由调用方统一读取，避免二次 I/O）。

    ext 决定路由：`.py` 走完整 8 维（含 docstring 跟踪 / logger 判断等 Python 语义）；
    Go/Node/PHP 走各自跨语言安全模式组（逐行正则，无 Python 语义）。
    project 为 `path_taint_cross.PathTaintProject`，用于跨模块 1–2 跳传播；
    缺省时退化为同文件分析（既有调用方与用例不受影响）。
    """
    if ext != ".py":
        return _scan_crosslang_file(filepath, content, ext)
    risks = []
    lines = content.splitlines()
    # 日志/打印/异常等非 prompt 上下文行（AST 精确识别），提示注入/上下文操纵
    # 检测只对这些"噪声"行做豁免：logger.info/print/raise 中的描述性消息不判注入
    noise_lines = _collect_noise_lines(content)
    # 用 AST 精确识别真实 docstring 行（模块/类/函数 docstring），避免把多行
    # 字符串赋值（如 TEMPLATE = """..."""）的结束符误判为 docstring 开始，
    # 导致其后的真实代码被当作 docstring 整段跳过（漏检）
    docstring_lines = _collect_docstring_lines(content)
    # 检测规则表定义区间（AST）：整段跳过，避免多行规则表里的元数据行
    # （规则 ID/风险名/说明文本）被自身规则命中（自指误报）。
    pattern_table_lines = SharedFilter.pattern_table_lines(content)
    # 路径穿越污点结论（单文件只分析一次，逐行命中时复用）：
    # 正则层据此决定维持 high / 降 low / 丢弃静态命中。
    pt_cross = project.facts_for(filepath, content) if project is not None else None
    pt_taint = analyze_python(content, filepath, pt_cross)
    # RAG 数据投毒整文件级信号（AGENT-SEC-58/59）：加载面需文件内存在图谱/检索
    # 消费信号，消费面需文件内同时存在数据加载/序列化信号与图谱专用消费信号，
    # 避免把任意 json.load 或 Pydantic 通用 from_dict（如 platform_tools/schema.py）
    # 误判为投毒链。
    file_has_graph_consume = bool(re.search(
        r'(?:kg_search|load_knowledge_graph|knowledge_graph|add_triple|data\.get\s*\(\s*["\']triples|self\.triples)',
        content, re.IGNORECASE))
    file_has_data_load = bool(re.search(
        r'(?:json\.load|json\.loads|yaml\.load|pickle\.load|pd\.read_|json\.dump)',
        content, re.IGNORECASE))

    # 外部长任务轮询无超时（AGENT-SEC-70）整文件确证：文件存在 while not <op>.done
    # 轮询，但全文无 timeout/deadline/max_wait/give_up 等超时防护词才上报。
    # max_retries/retry_delay（429 重试）不算轮询超时防护，避免误放行无超时轮询。
    file_has_poll_timeout = bool(re.search(
        r'\b(?:timeout|deadline|max_wait_seconds?|give_up)\b|while\s+.*\b(?:timeout|deadline)\b',
        content, re.IGNORECASE))

    # AGENT-* 特有规则 LLM 场景过滤：文件含 LLM/AI 特征才允许触发（命中行本身
    # 含特征时也放行，见规则循环内判断）
    file_has_llm = _has_llm_context(content)

    # SEC-58/59 自产数据消费信号（整文件级）：数据根指向工具自管目录
    # （cache/coderef-report/coderef-wiki/.gitnexus/data/memory_state 等，
    # 含 MEMORY_STATE 快照类常量）时，"RAG 投毒"威胁模型错配——加载的是
    # 本工具运行时自产的缓存/快照，不是外部可控输入，降级为 medium 人工确认。
    file_self_managed_data = bool(re.search(
        r'(?:memory_state|coderef-report|coderef-wiki|gitnexus|\w*snapshot\w*'
        r'|(?:^|[\'"\\/])cache[\'"\\/]|_cache_|CACHE_)',
        content, re.IGNORECASE))

    # 字符串字面量覆盖区间（1-based 行 → 字符列区间）：AGENT-SEC-06 只在真实调用处报，
    # 字符串/数据表里出现的 "os.rename"/"os.remove" 不是文件操作。
    py_string_spans = _string_spans_by_line(content)

    for i, line in enumerate(lines, 1):
        stripped = line.strip()
        # 前导缩进长度：m.start() 是相对 stripped（去缩进后）的列，
        # _collect_call_args 起始行用原始行 lines[]，需偏移回原始行列号。
        indent_len = len(line) - len(line.lstrip())
        if not stripped:
            continue
        if i in docstring_lines:
            continue
        # 规则表定义行（多行 re.compile 表整段）不是目标代码
        if i in pattern_table_lines:
            continue

        # 跳过注释
        if any(p.match(stripped) for p in EXCLUDE_PATTERNS):
            continue
        if SharedFilter.is_comment_line(stripped):
            continue

        # 判断是否为 logger 行（PII 检测需要 logger 行，其他检测跳过）
        is_logger = bool(re.match(r'logger\.', stripped))
        # 判断是否为报告生成代码（lines.append 构建 Markdown 报告，不是真正的注入）
        is_report_gen = bool(re.match(r'lines\.append\(', stripped))
        # 判断是否为净化函数包裹的注入点（sanitize/escape/净化 等，视为已安全处理）
        is_sanitized = bool(
            re.search(r'(?:sanitize|escape|净化|_clean|neutralize|safe_)[a-z_\w]*\s*\(', stripped, re.IGNORECASE)
        )
        # 判断是否为错误/诊断消息返回（结构化数据，非 LLM prompt）。
        # 形如 {"error": f"..."} / "message": f"..." 的插值只是把选择器/状态拼进
        # 返回给调用方的错误文本，从未进入任何 prompt。排除含 role 键的聊天消息，
        # 后者（如 {"role":"user","message":f"..."}）仍是真实注入点，需继续检测。
        is_error_msg = bool(
            re.search(r'["\'](?:error|message)["\']\s*:\s*f?["\']', stripped)
            and not re.search(r'role\s*[:=]', stripped)
        )
        # 判断是否为 URL 路径拼接（f"{host}/api/v1/{var}"），构造网络请求而非 prompt。
        # 仅豁免确证的 HTTP(S) URL 构造；裸 "/" 分支会把 "Use /help for {x}" 等
        # prompt 误判为 URL 拼接而漏掉注入，故只保留 http(s):// 前缀限定。
        is_url_concat = bool(
            re.search(r'f["\'].*(?:https?://)\{', stripped, re.IGNORECASE)
        )

        # 检测所有维度
        for patterns, category_key in [
            (PROMPT_INJECTION_PATTERNS, "prompt_injection"),
            (CONTEXT_MANIPULATION_PATTERNS, "context_manipulation"),
            (TOOL_MISUSE_PATTERNS, "tool_misuse"),
            (BUDGET_EXHAUSTION_PATTERNS, "budget"),
            (DATA_EXFIL_PATTERNS, "data_exfil"),
            (PII_LEAK_PATTERNS, "pii_leak"),
            (SECURITY_CONFIG_PATTERNS, "security_config"),
            (AUTONOMOUS_ACTION_PATTERNS, "autonomous"),
            (SSRF_PATTERNS, "ssrf"),
            (PATH_TRAVERSAL_PATTERNS, "path_traversal"),
            (DESERIALIZATION_PATTERNS, "deserialization"),
            (BROWSER_SANDBOX_PATTERNS, "browser_sandbox"),
            (INFO_LEAK_PATTERNS, "info_leak"),
            (LLM_EXEC_PATTERNS, "tool_misuse"),
            (AUTH_MISSING_PATTERNS, "security_config"),
            (SECRET_WRITE_PATTERNS, "security_config"),
            (RESOURCE_LEAK_PATTERNS, "resource_leak"),
        ]:
            # PII 检测需要检查 logger 行，其他检测跳过 logger 行
            if category_key != "pii_leak" and is_logger:
                continue
            # 跳过报告生成代码（lines.append 构建 Markdown 报告）
            if is_report_gen:
                continue
            for pattern, risk_id, risk_name, severity, detail, suggestion in patterns:
                m = pattern.search(stripped)
                if m:
                    # 跳过模式定义自身（如类中的正则表达式定义）
                    if _is_pattern_definition(stripped, risk_name):
                        continue
                    # AGENT-* 特有规则仅对 LLM 相关代码生效：命中行与文件均无
                    # LLM/AI 特征（纯 HTTP 库/认证/网络请求等非 LLM 场景）则跳过
                    if risk_id in _AGENT_LLM_ONLY_RULES \
                            and not (file_has_llm or _has_llm_context(stripped)):
                        continue
                    # 提示注入/上下文操纵：噪声行（logger/print/raise 描述性消息）不明判注入
                    if category_key in ("prompt_injection", "context_manipulation") and i in noise_lines:
                        continue
                    # 提取完整调用参数（平衡括号，支持跨行/嵌套），避免单行匹配误报：
                    # AGENT-SEC-25 无 timeout；AGENT-SEC-AUTH 多行 router 调用挂载了 dependencies
                    if risk_id in ("AGENT-SEC-25", "AGENT-SEC-AUTH"):
                        args = _collect_call_args(lines, i - 1, stripped, m.start() + indent_len)
                        if risk_id == "AGENT-SEC-25" and re.search(r'timeout\s*=', args, re.IGNORECASE):
                            continue
                        if risk_id == "AGENT-SEC-AUTH" and re.search(r'dependencies\s*=', args, re.IGNORECASE):
                            continue
                    # 提示注入/上下文操纵：若注入点已被净化函数包裹，视为已安全处理
                    if is_sanitized and category_key in ("prompt_injection", "context_manipulation"):
                        continue
                    # 提示注入：若是错误/诊断消息返回（结构化数据，非 prompt），跳过
                    if is_error_msg and category_key in ("prompt_injection", "context_manipulation"):
                        continue
                    # 提示注入：若是 URL 路径拼接（构造网络请求），非 prompt，跳过
                    if is_url_concat and category_key == "prompt_injection":
                        continue
                    # 知识图谱投毒：确证 json/pickle 加载的输入参数本身解析为
                    # knowledge_graph 相关路径（如 json.load(open(GRAPH_PATH))），而非
                    # 仅整文件出现 knowledge_graph 字样，避免把任意加载误判为图谱加载。
                    if risk_id == "AGENT-SEC-54":
                        load_args = _collect_call_args(lines, i - 1, stripped, m.start() + indent_len)
                        if not re.search(
                                r'(?:knowledge_graph|knowledge-graph|graph_path|graph_file|kg_path|graph)\w*',
                                load_args, re.IGNORECASE):
                            continue
                    # RAG 数据投毒·加载面：整文件内存在图谱/检索消费信号才判定，
                    # 避免把任意 json.load/yaml.load 误判为投毒链加载。
                    if risk_id == "AGENT-SEC-58" and not file_has_graph_consume:
                        continue
                    # RAG 数据投毒·消费面：整文件内同时存在数据加载/序列化信号与
                    # 图谱专用消费信号才判定，避免把孤立 from_dict/kg_search 或
                    # Pydantic 通用反序列化误判为投毒链消费。
                    if risk_id == "AGENT-SEC-59" and not (file_has_data_load and file_has_graph_consume):
                        continue
                    # 外部长任务轮询无超时：整文件存在 timeout/deadline 防护则跳过
                    if risk_id == "AGENT-SEC-70" and file_has_poll_timeout:
                        continue
                    # ─── 误报抑制/降级（按规则定制，见各 _refine_* 方法注释） ───
                    eff_severity, eff_detail = severity, detail
                    if risk_id == "AGENT-SEC-08":
                        verdict = _refine_sec08(lines, i - 1, stripped, indent_len, m, filepath)
                        if verdict is None:
                            continue
                        if verdict:
                            eff_severity, eff_detail = verdict
                    elif risk_id == "AGENT-SEC-06":
                        if _in_string_spans(py_string_spans.get(i), indent_len + m.start()):
                            continue
                        verdict = _refine_sec06(lines, i - 1, stripped, indent_len, m)
                        if verdict:
                            eff_severity, eff_detail = verdict
                    elif risk_id == "AGENT-SEC-PT":
                        verdict = _refine_secpt(lines, i - 1, stripped, indent_len, m,
                                                 filepath, pt_taint)
                        if verdict and verdict[0] == PT_DROP:
                            continue
                        if verdict:
                            eff_severity, eff_detail = verdict
                    elif risk_id == "AGENT-SEC-SSRF":
                        verdict = _refine_ssrf(lines, i - 1, stripped, indent_len, m)
                        if verdict:
                            eff_severity, eff_detail = verdict
                    elif risk_id == "AGENT-SEC-SECRET":
                        verdict = _refine_secret(lines, i - 1, stripped)
                        if verdict:
                            eff_severity, eff_detail = verdict
                    elif risk_id in ("AGENT-SEC-58", "AGENT-SEC-59"):
                        # CLI 参数显式指定的本地文件（open(args.*)）：用户传参
                        # 即人工确认，与 SEC-08 的 args.* 豁免同口径，降级。
                        _win58 = " ".join(
                            x.strip() for x in lines[max(0, i - 6):i])
                        if re.search(r'\bopen\s*\(\s*args\.', _win58):
                            eff_severity = "medium"
                            eff_detail = detail + "（数据文件为 CLI 参数显式指定（open(args.*)），用户传参即人工确认，非不受信外部数据；需人工复核）"
                        elif file_self_managed_data:
                            eff_severity = "medium"
                            eff_detail = detail + "（数据源为本地自产缓存/快照目录（cache/coderef-report/memory_state 等），非外部输入，威胁模型错配；需人工确认）"
                    elif risk_id == "AGENT-SEC-01" and category_key == "prompt_injection":
                        # ① 全大写常量名（如 MAX_UNITS_PER_PROMPT）不是用户输入，
                        #    剔除后不再命中即视为常量撞名，跳过
                        caps_removed = re.sub(r'\b[A-Z][A-Z0-9_]{2,}\b', ' ', stripped)
                        if not pattern.search(caps_removed):
                            continue
                        # ② dict 字面量键（如 {"content": ...} 的 "content"）是结构
                        #    字段名而非注入变量，跳过
                        if re.search(
                                r'["\'](?:user_input|user_message|query|question|prompt|input|content)["\']\s*:',
                                stripped):
                            continue
                        # ③ 剩余命中为纯关键词撞名候选，降级为人工确认项
                        eff_severity = "medium"
                        eff_detail = detail + "（纯关键词撞名候选，需人工确认是否进入 LLM 调用）"
                    risks.append(AgentSecurityRisk(
                        risk_id=risk_id,
                        risk_name=risk_name,
                        category=category_key,
                        severity=eff_severity,
                        file_path=filepath,
                        line_number=i,
                        line_content=stripped[:150],
                        detail=eff_detail,
                        suggestion=suggestion,
                    ))

    # AST 补充：逐行正则覆盖不到的 .env 写入（Path(".env").write_text、
    # 赋值变量回溯、Path(".env").open("w")、open(Path(".env"), "w")，issue #14）
    risks.extend(_env_write_risks(filepath, content, lines))

    # 同一源行、同一风险族/类别保留最高严重性的一条，避免同行同类重复罗列。
    # 多个规则对同一行命中（如同一行 SSRF+INFO_LEAK 各模式）只取最严重项。
    best: dict = {}
    for r in risks:
        key = (r.line_number, r.category)
        cur = best.get(key)
        if cur is None or SEVERITY_ORDER.get(r.severity, 99) < SEVERITY_ORDER.get(cur.severity, 99):
            best[key] = r
    return list(best.values())


def _lookup_var_rhs(lines: List[str], cur_idx: int, var: str, max_up: int = 60) -> str:
    """从 cur_idx（0-based 当前行）向上回溯变量的全部赋值，拼接返回。

    收集函数内（遇到 def/class/装饰器行即停止）该变量的所有 `=` / `+=` 赋值行
    及其后 2 行（覆盖 `x = os.path.join(\\n ...)` 跨行写法），按"最远在前"拼接：
    SEC-08 判断 SQL 首词时需取基始赋值（如 `sql = "SELECT..."`），而不是更近的
    `sql += " AND ..."` 增量；SEC-06 判定自管产物信号只需任一赋值命中。
    找不到返回空串。
    """
    if not var or not re.fullmatch(r'[A-Za-z_]\w*', var):
        return ""
    assign_re = re.compile(r'(?<![\w.])' + re.escape(var) + r'\s*(?:\+?=)\s*(?!=)')
    found: List[str] = []
    j = cur_idx - 1
    steps = 0
    while j >= 0 and steps < max_up:
        line = lines[j]
        if re.match(r'\s*(?:def|class|@)\s', line):
            break
        if assign_re.search(line):
            found.append(" ".join(s.strip() for s in lines[j:j + 3]))
        j -= 1
        steps += 1
    return " ".join(reversed(found))  # 最远（基始）赋值在前


def _refine_sec08(lines: List[str], cur_idx: int, stripped: str,
                  indent_len: int, m, filepath: str = "") -> "tuple | None":
    """AGENT-SEC-08（无确认写入）误报抑制。

    返回 None 表示跳过不报；返回 ("low", detail) 表示降级为 low 提示；
    返回 () （空 tuple，falsy）表示维持原报。

    - 命中 `.write(` 且调用目标为进程管道（stdin/stdout/stderr，如
      proc.stdin.write）：进程间协议通信，不是文件保存，跳过。
    - 命中 `.execute(`：提取 SQL 首词（字面量优先；参数以变量开头时回溯变量
      赋值再取字面量），SELECT/PRAGMA/EXPLAIN 开头为只读查询，降级 low；
      CREATE 开头为幂等 schema 初始化（CREATE TABLE/INDEX IF NOT
      EXISTS），不写入业务数据，降级 low。DELETE/INSERT/UPDATE 等写入
      语句：若目标库经符号闭包回溯属于自管 cache 目录（如
      cache/kg/{md5}.db），降级 low"自管缓存库写入"；否则维持原报。
    - `.commit(`：目标库属于自管 cache 目录时降级 low；否则维持原报。
    - `.write(`（非管道）/`.save(`：写入目标为 CLI 参数（open(args.*)）
      或路径经符号闭包回溯命中自管产物/报告输出信号（cache、coderef-*、
      *report*、tempfile/mkstemp、.html、.lock 等，见
      _SEC08_WRITE_SIGNAL_RE）时降级 low；写入用户项目路径（无自管
      信号，如 manifest 目标、git hook）维持原报。
    """
    method = m.group(0).lstrip(".").lower()  # 如 "execute(" / "write("
    if method.startswith("write") and re.search(
            r'\.\s*std(?:in|out|err)\s*\.\s*write\s*\(', stripped):
        return None
    # HTTP 响应体写出（wfile.write / response.write / res.write）是请求-响应
    # 协议写入，不是数据库/文件保存，不适用"无确认写入"。
    if method.startswith("write") and re.search(
            r'\.\s*(?:wfile|response|res|reply)\s*\.\s*write\s*\(', stripped,
            re.IGNORECASE):
        return None
    if method.startswith("save") or method.startswith("write"):
        verdict = _sec08_write_target(lines, cur_idx, stripped, m, indent_len)
        return verdict if verdict is not None else ()
    if method.startswith("execute"):
        args = _collect_call_args(lines, cur_idx, stripped, m.start() + indent_len, keep_parens=True)
        sql_literal = _extract_sql_literal(args, lines, cur_idx)
        head = sql_literal.strip().split(None, 1)[0].upper() if sql_literal.strip() else ""
        if head in _SEC08_READONLY_SQL_HEADS:
            return ("low",
                    "检测到数据库/文件写入调用，但 SQL 为只读查询（" + head +
                    "），已降级为提示；如后续引入写语句需人工复核")
        # 事务控制语句不写入业务数据
        if head in ("BEGIN", "COMMIT", "ROLLBACK", "SAVEPOINT", "RELEASE"):
            return ("low",
                    "检测到事务控制语句（" + head + "），不写入业务数据，"
                    "已降级为提示")
        if head == "CREATE":
            return ("low",
                    "检测到数据库写入调用，但 SQL 为 CREATE TABLE/INDEX（幂等 "
                    "schema 初始化，不写入业务数据），已降级为提示")
        if _sec08_self_managed_db(lines, cur_idx, stripped, m, indent_len, filepath):
            return ("low",
                    "检测到数据库写入调用，但目标库为工具自管缓存库"
                    "（cache 目录下的 .db，如 cache/kg/{hash}.db），"
                    "非用户数据库，已降级为提示；写入内容仍建议人工复核")
        return ()
    # commit：目标库为自管缓存库时降级
    if method.startswith("commit") and _sec08_self_managed_db(
            lines, cur_idx, stripped, m, indent_len, filepath):
        return ("low",
                "检测到数据库提交调用，但目标库为工具自管缓存库"
                "（cache 目录下的 .db），非用户数据库，已降级为提示")
    return ()


def _extract_string_literals(blob: str, max_span: int = 120) -> str:
    """配对扫描提取 blob 中的字符串字面量内容（跨双/单引号交替）。

    闭包文本由"行 + 后 2 行"拼接而成，跨行三引号字符串被截断后会产生
    孤立引号；若用简单正则提取，孤立引号会一直吞并到下一段文本的引号，
    把无关的 def 行整段误当作"字面量内容"。这里顺序扫描：每个引号只在
    max_span 内寻找同种配对引号，找不到配对就当作孤立引号跳过。
    三引号（\"\"\"abc\"\"\") 会按空串 + abc + 空串正确取出。
    """
    out: List[str] = []
    i, n = 0, len(blob)
    while i < n:
        ch = blob[i]
        if ch in ('"', "'"):
            j = blob.find(ch, i + 1)
            if j != -1 and j - i <= max_span:
                out.append(blob[i + 1:j])
                i = j + 1
                continue
        i += 1
    return " ".join(out)


def _sec08_write_target(lines: List[str], cur_idx: int, stripped: str,
                        m, indent_len: int) -> "tuple | None":
    """SEC-08 文件写入（.write/.save）的目标确认。

    定位写入句柄来源：写入点向上 15 行窗口内的 open(/fdopen( 行取第一
    参数作闭包种子；`os.write(fd, ...)` 取第一参数（fd）。判定：
    - 路径参数以 args. 开头：CLI 显式指定的输出文件，用户传参即人工
      确认，降级 low；
    - 句柄直接来自 tempfile.mkstemp/mkdtemp：临时文件写入，降级 low；
    - 路径标识符做符号闭包展开（2 层：种子赋值 → 赋值中变量的赋值，
      覆盖 filepath→out_dir→字面量、report_path→fn→字面量这类路径
      构造链；更深展开会把无关函数体/HTML 模板卷进来造成撞词误降），
      闭包与窗口内的字符串字面量（逐行配对提取，防止跨行三引号截断
      产生的孤立引号吞并相邻代码行）命中自管产物/报告输出信号
      （coderef-*、*report*、.html、.lock 等）时降级 low；窗口兜底
      覆盖路径变量来自循环/参数的断链（如 results["xx.html"] 渲染
      产物落盘）；
    - 其余（manifest 目标、git hook、配置恢复、用户项目源码路径等
      无字面量信号写入）返回 None 维持原报。
    """
    win = lines[max(0, cur_idx - 14):cur_idx + 1]
    ctx = " ".join(x.strip() for x in win)
    # ① CLI 参数输出：open(args.xxx, "w") —— 用户显式传参即人工确认
    if re.search(r'\bopen\s*\(\s*args\.', ctx):
        return ("low",
                "检测到文件写入调用，但目标为 CLI 参数显式指定的输出文件"
                "（args.*，用户传参即人工确认），已降级为提示")
    # ② 提取路径闭包种子
    seeds: List[str] = []
    om = re.search(r'\b(?:open|fdopen)\s*\(\s*([^,()]+)', ctx)
    if om:
        seeds.extend(re.findall(r'[A-Za-z_]\w*', om.group(1)))
    if re.match(r'\s*os\.write\s*\(', stripped):
        wm = re.search(r'\bos\.write\s*\(\s*([A-Za-z_][\w.]*)', stripped)
        if wm:
            seeds.extend(re.findall(r'[A-Za-z_]\w*', wm.group(1)))
    # ③ 句柄来源特判：fd/f 直接来自 tempfile.mkstemp/mkdtemp
    if _SEC08_TMP_HANDLE_RE.search(ctx):
        return ("low",
                "检测到文件写入调用，但句柄直接来自 tempfile.mkstemp/"
                "mkdtemp（自管临时文件，通常配合 os.replace 原子落盘），"
                "已降级为提示；最终目标路径仍建议人工复核")
    segments = _symbol_closure_segments(lines, seeds, max_depth=2)
    # 逐行提取字面量（行内配对；跨行三引号截断的孤立引号只影响所在行）
    lit_parts: List[str] = []
    for seg in [win] + segments:
        for ln in seg:
            lit_parts.append(_extract_string_literals(ln))
    literals = " ".join(lit_parts)
    if _SEC08_WRITE_LITERAL_RE.search(literals):
        return ("low",
                "检测到文件写入调用，但目标经回溯属于工具自管产物/报告输出"
                "（路径字面量含 coderef-*、*report*、.html、.lock 等信号），"
                "非用户项目源码，已降级为提示；写入内容仍建议人工复核")
    return None


def _sec08_self_managed_db(lines: List[str], cur_idx: int, stripped: str,
                           m, indent_len: int, filepath: str) -> bool:
    """判定 SEC-08 命中行的目标库是否为自管缓存库。

    提取调用接收对象（`.execute(`/`.commit(` 前的表达式，如 self._conn），
    做全文件符号闭包展开（赋值 RHS / 函数体，5 层），回溯到
    sqlite3.connect(db_path) → db_path 赋值 → 目录推算函数体，
    判定路径是否含 cache 等自管目录信号。按 (文件, 接收对象) 记忆化。
    """
    head = stripped[:m.start()] if m.start() <= len(stripped) else ""
    rm = re.search(r'([A-Za-z_][\w.]*)\s*$', head)
    receiver = rm.group(1) if rm else ""
    if not receiver:
        return False
    # 缓存键带内容指纹：文件内容变更后旧判定自动失效，防止跨审计返回过期结论
    fp = hashlib.md5("\n".join(lines).encode("utf-8", "ignore")).hexdigest()
    key = (filepath, receiver, fp)
    cache = _SEC08_DB_CACHE
    if key in cache:
        return cache[key]
    sig = _symbol_closure_text(lines, re.findall(r'[A-Za-z_]\w*', receiver))
    # 接收对象常是 `with self._tx() as c:` 里的游标别名（c/cur/conn），
    # 自身没有赋值可回溯，闭包为空。此时补一条"数据库句柄 → 连接 → 路径"
    # 的固定回溯链（_conn/db_path/connect），否则自管 .coderef/governance.db
    # 的写入永远判不出自管（自审实测 30 条 SEC-08 high 误报）。
    if not _SEC08_SELF_DB_RE.search(sig) and re.fullmatch(
            r'(?:c|cur|cursor|conn|db|self\.[\w.]+)', receiver):
        sig += " " + _symbol_closure_text(
            lines, ["_conn", "_db", "db_path", "connect"], 5)
    # 参数中标识符的近程赋值也并入（覆盖 conn 由参数传入的情形）
    args = _collect_call_args(lines, cur_idx, stripped, m.start() + indent_len, keep_parens=True)
    for ident in set(re.findall(r'\b[A-Za-z_]\w*\b', args)):
        sig += " " + _lookup_var_rhs(lines, cur_idx, ident)
    verdict = bool(_SEC08_SELF_DB_RE.search(sig))
    cache[key] = verdict
    return verdict


def _symbol_closure_text(lines: List[str], seeds: List[str], max_depth: int = 5) -> str:
    """收集 seeds 符号在全文件中的赋值 RHS / 函数体文本（有限层闭包展开）。

    实现为 _symbol_closure_segments 的拼接视图；文本形态用于信号
    search（DB 路径回溯等）。行级形态见 _symbol_closure_segments。
    """
    return " ".join(" ".join(seg) for seg in
                    _symbol_closure_segments(lines, seeds, max_depth))


def _symbol_closure_segments(lines: List[str], seeds: List[str],
                             max_depth: int = 5) -> List[List[str]]:
    """符号闭包展开（行级）：返回涉及的代码段（每段为行列表）。

    每层对未处理的名字搜索：①赋值行 + 后 2 行（覆盖跨行写法）；环视
    只排除前接 word 字符，因此 `x.attr = ...` 属性赋值与 `d["attr"] = ...`
    字典键赋值也能回溯（如 r.report_path = os.path.join(...)）；②`self.`
    属性赋值行（同①，保留显式形态）；③`def name(` 函数体（到下一个
    def/class 或 30 行）；④name 作为函数参数出现的 def 行本身 + 后 2 行
    （收集参数默认值字面量，如 `def __init__(self, db_path=
    "code_knowledge.db")`，否则参数名无赋值行时回溯断链）。层间从新增
    文本提取新标识符继续展开，用于把调用点回溯到数据来源定义处
    （如 self._conn → sqlite3.connect(self._db_path) → _make_db_path()
    → _kg_dir() → "cache"）。保留行边界供调用方做逐行字面量提取。
    """
    segments: List[List[str]] = []
    seen: Set[str] = set()
    frontier = [s for s in seeds if s and len(s) >= 2]
    for _ in range(max_depth):
        if not frontier:
            break
        for name in frontier:
            if name in seen or name in _CLOSURE_STOPWORDS:
                continue
            seen.add(name)
            esc = re.escape(name)
            assign_re = re.compile(r'(?<!\w)' + esc + r'\s*(?:\+?=)\s*(?!=)')
            attr_re = re.compile(r'self\s*\.\s*' + esc + r'\s*(?:\+?=)\s*(?!=)')
            def_re = re.compile(r'\bdef\s+' + esc + r'\s*\(')
            param_re = re.compile(r'\bdef\s+[\w.]+\s*\([^)\n]*\b' + esc + r'\b')
            for j, line in enumerate(lines):
                if assign_re.search(line) or attr_re.search(line):
                    segments.append(lines[j:j + 3])
                if def_re.search(line):
                    body = []
                    for k in range(j, min(len(lines), j + 30)):
                        if k > j and re.match(r'\s*(?:def|class)\s', lines[k]):
                            break
                        body.append(lines[k])
                    segments.append(body)
                elif param_re.search(line):
                    # name 作为参数出现：收集 def 行（含默认值字面量）
                    segments.append(lines[j:j + 3])
        blob = " ".join(" ".join(seg) for seg in segments)
        frontier = [n for n in set(re.findall(r'[A-Za-z_]\w{3,}', blob))
                    if n not in seen and n not in _CLOSURE_STOPWORDS]
    return segments


def _extract_sql_literal(args: str, lines: List[str], cur_idx: int) -> str:
    """从 execute() 参数中提取 SQL 字符串字面量。

    参数以字符串字面量开头则直接取；以变量开头（如 `sql + " LIMIT 50"`）则
    回溯该变量赋值，从赋值 RHS 中取字面量（拼接表达式取首个字面量）。
    提取不到返回空串（调用方按未知处理，保守维持原报）。
    """
    # keep_parens=True 时 args 以调用开括号 '(' 开头，先剥掉再匹配
    args = args.lstrip()
    if args.startswith("("):
        args = args[1:]
    m = re.match(r'\s*[fFrRbB]{0,2}(?:"""(.*?)"""|\'\'\'(.*?)\'\'\'|"([^"]*)"|\'([^\']*)\')',
                 args, re.S)
    if m:
        return next(g for g in m.groups() if g is not None)
    vm = re.match(r'\s*([A-Za-z_]\w*)\s*(?:\+|,|\)|$)', args)
    if not vm:
        return ""
    rhs = _lookup_var_rhs(lines, cur_idx, vm.group(1))
    if not rhs:
        return ""
    rm = re.search(r'"""(.*?)"""|\'\'\'(.*?)\'\'\'|"([^"]*)"|\'([^\']*)\'', rhs, re.S)
    if not rm:
        return ""
    return next(g for g in rm.groups() if g is not None)


def _string_spans_by_line(content: str) -> dict:
    """用 tokenize 收集每行被字符串字面量覆盖的字符列区间（1-based 行号）。

    语法不完整导致 tokenize 失败时返回空 dict：调用方据此退回原行为，不误跳过。
    """
    spans: dict = {}
    try:
        import io
        import tokenize
        for tok in tokenize.generate_tokens(io.StringIO(content).readline):
            if tok.type != tokenize.STRING:
                continue
            (sr, sc), (er, ec) = tok.start, tok.end
            for row in range(sr, er + 1):
                lo = sc if row == sr else 0
                hi = ec if row == er else 10 ** 9
                spans.setdefault(row, []).append((lo, hi))
    except Exception:  # noqa: BLE001
        return {}
    return spans


def _in_string_spans(spans, col: int) -> bool:
    """该列是否落在字符串字面量内。"""
    for lo, hi in spans or []:
        if lo <= col < hi:
            return True
    return False


def _refine_sec06(lines: List[str], cur_idx: int, stripped: str,
                  indent_len: int, m) -> "tuple":
    """AGENT-SEC-06（危险文件操作）自管产物降级。

    删除/重命名目标明显指向自管缓存/临时/管理文件（cache/tmp/__pycache__/
    checkpoint/write_probe/.tmp/whitelist/last-good 备份/wiki 文档等）时降级为
    low 提示，保持可见性不删条目。

    判定文本 = 调用参数 + 参数中各标识符回溯到的赋值来源（向上到函数边界）
    + 命中行上方 15 行窗口（覆盖 for entry in os.scandir(dir) 这类无赋值形式
    的循环变量来源，如 wiki MODULES/*.md 增量清理）。
    返回 ("low", detail) 降级；返回 () （空 tuple）维持原报。
    """
    args = _collect_call_args(lines, cur_idx, stripped, m.start() + indent_len, keep_parens=True)
    sig_text = args
    for ident in set(re.findall(r'\b[A-Za-z_]\w*\b', args)):
        rhs = _lookup_var_rhs(lines, cur_idx, ident)
        if not rhs:
            # 长函数里赋值可能超出 60 行回溯窗口（如 dirty_marker 在 118 行前
            # 定义），退回全文件常量/浅缩进赋值搜索。
            rhs = _lookup_module_const_rhs(lines, ident)
        sig_text += " " + rhs
    sig_text += " " + " ".join(
        s.strip() for s in lines[max(0, cur_idx - 15):cur_idx + 1])
    # 命中行之后的 3 行也纳入：清理循环常在 remove 之后才用到目录变量
    # （如 removed.append(os.path.relpath(fp, output_dir))），只看上文会漏。
    sig_text += " " + " ".join(
        s.strip() for s in lines[cur_idx + 1:cur_idx + 4])
    if _SEC06_SELF_MANAGED_RE.search(sig_text):
        return ("low",
                "检测到文件删除/重命名操作，但目标为自管缓存/临时/管理文件"
                "（cache/tmp/checkpoint/whitelist/last-good 备份/wiki 文档等），"
                "已降级为提示")
    return ()


def _lookup_module_const_rhs(lines: List[str], var: str) -> str:
    """全文件搜索模块级/类级常量赋值（至多一层缩进），返回 RHS 拼接文本。

    _lookup_var_rhs 在函数内回溯会被 def/class 边界截断，函数体内引用的
    模块级常量（如 AUTO_SUMMARY_FILE）需经本方法补齐来源。
    """
    if not var or not re.fullmatch(r'[A-Za-z_]\w*', var):
        return ""
    found: List[str] = []
    pat = re.compile(r'^\s{0,8}' + re.escape(var) + r'\s*(?:\+?=)\s*(?!=)')
    for j, line in enumerate(lines):
        if pat.search(line):
            found.append(" ".join(s.strip() for s in lines[j:j + 3]))
    return " ".join(found)


def _lookup_attr_rhs(lines: List[str], attr: str) -> str:
    """全文件搜索 `xxx.attr =` / 模块级 `attr =` 赋值，返回 RHS 拼接文本。

    覆盖 self.base_url / self.OSV_API_URL 这类实例属性与全大写类常量
    （定义在 __init__/类体/模块级，跨函数引用时函数内回溯拿不到）。
    """
    if not attr or not re.fullmatch(r'[A-Za-z_]\w*', attr):
        return ""
    found: List[str] = []
    pat = re.compile(r'(?:\.\s*' + re.escape(attr) + r'|(?<![\w.])' + re.escape(attr)
                     + r')\s*(?:\+?=)\s*(?!=)')
    for j, line in enumerate(lines):
        if pat.search(line):
            found.append(" ".join(s.strip() for s in lines[j:j + 3]))
    return " ".join(found)


def _pt_token_is_static(lines: List[str], cur_idx: int, tok: str) -> bool:
    """判定 SEC-PT 命中行中某标识符是否为静态（非用户可控）来源。

    回溯该变量的赋值（函数内 _lookup_var_rhs + 全文件模块级常量补齐），
    RHS 满足以下之一视为静态：
    - 含 __file__ 推算（os.path.dirname(__file__) / Path(__file__) 等）；
    - 字符串段提取（X.split(...)/X.strip(...) 等，模块名/后缀剥离，
      来源是被解析对象而非用户路径输入）且无用户输入痕迹；
    - 剥离字面量后仅引用全大写常量/静态词/调用名。
    回溯不到赋值（函数参数、外部传入）视为非常量。
    """
    rhs = _lookup_var_rhs(lines, cur_idx, tok)
    if not rhs:
        rhs = _lookup_module_const_rhs(lines, tok)
    if not rhs:
        return False
    if "__file__" in rhs:
        return True
    if _PT_UNSAFE_RE.search(rhs):
        return False
    if re.search(r'\.\s*(?:split|strip|lstrip|rstrip|replace)\s*\(', rhs) \
            and not re.search(r'\b(?:input|request|argv|form|recv)\b', rhs, re.IGNORECASE):
        return True
    rest = re.sub(r'"""[\s\S]*?"""|\'\'\'[\s\S]*?\'\'\'|"[^"\n]*"|\'[^\'\n]*\'', ' ', rhs)
    for ident in re.findall(r'[A-Za-z_]\w*', rest):
        if ident in _PT_STATIC_WORDS or ident == tok:
            continue
        if re.fullmatch(r'_*[A-Z][A-Z0-9_]*', ident):
            continue
        if re.search(r'\b' + re.escape(ident) + r'\s*\(', rhs):
            continue
        return False
    return True


def _refine_secpt(lines: List[str], cur_idx: int, stripped: str,
                  indent_len: int, m, filepath: str = "",
                  taint: "object | None" = None) -> "tuple":
    """AGENT-SEC-PT（路径穿越）按污点可达性重分级。

    正则层只知道「有动态段 + 有 IO sink」，无法回答动态值是否来自不可信输入。
    这里复用 path_taint 的逐行结论：
    - 源→汇可达且无白名单校验：维持 high；
    - 有校验或来源未证：降 low 并写明理由；
    - 纯静态拼接：返回 ("drop", "")，由调用方跳过不报。

    返回 ("high"/"low", detail) 或 ("drop", "")；() 保留给调用方兜底。
    """
    if taint is None:
        taint = analyze_python("\n".join(lines), filepath)
    verdict = taint.verdict(cur_idx + 1)
    if verdict:
        return verdict
    if not getattr(taint, "parsed", True):
        return ("low",
                "检测到路径拼接，但文件无法完整解析，动态段来源未证，已降级为提示")
    # 污点分析未覆盖该行：沿用静态回溯判定。全静态则丢弃，否则按来源未证降级。
    rhs_text = stripped
    lhs_names: Set[str] = set()
    am = re.match(r'\s*([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*=\s*(?!=)(.*)$',
                  stripped)
    if am:
        lhs_names = set(re.findall(r'[A-Za-z_]\w*', am.group(1)))
        rhs_text = am.group(2)
    code_only = re.sub(r'"""[\s\S]*?"""|\'\'\'[\s\S]*?\'\'\'|"[^"\n]*"|\'[^\'\n]*\'',
                       ' ', rhs_text)
    tokens = set(re.findall(r'[A-Za-z_]\w*', code_only)) - lhs_names
    all_static = True
    for tok in tokens:
        if tok in _PT_STATIC_WORDS:
            continue
        if re.search(r'\b' + re.escape(tok) + r'\s*\(', rhs_text):
            continue
        if re.search(r'[A-Za-z_]\w*\s*\.\s*' + re.escape(tok) + r'\b', rhs_text):
            continue
        if not _pt_token_is_static(lines, cur_idx, tok):
            all_static = False
            break
    if all_static:
        return ("drop", "")
    return ("low",
            "检测到路径拼接，但动态段未追溯到 HTTP 参数/argv/环境变量/上传文件名/"
            "被读文件内容等不可信源，按「输入来源未证」降级为提示")


def _refine_ssrf(lines: List[str], cur_idx: int, stripped: str,
                 indent_len: int, m) -> "tuple":
    """AGENT-SEC-SSRF 本地/常量端点降级。

    - 请求目标为本地服务（localhost/127.0.0.1/0.0.0.0/::1，如本地
      Ollama http://localhost:11434）时降级 low：无外部 SSRF 面。
    - 请求 URL 为全大写类常量属性（_CAPS 模式，如 OSV_API_URL）且其
      赋值为 http(s) 字面量（官方 API 端点）时降级 low：固定常量端点。

    回溯两层：调用参数 → 裸标识符赋值（req → Request(self.OSV_API_URL)）
    与属性赋值（self.base_url → DEFAULT_BASE_URL → "http://localhost..."）。
    返回 ("low", detail) 降级；返回 () （空 tuple）维持原报。
    """
    args = _collect_call_args(lines, cur_idx, stripped, m.start() + indent_len, keep_parens=True)
    layer1 = " ".join(_lookup_var_rhs(lines, cur_idx, t)
                      for t in set(re.findall(r'\b[A-Za-z_]\w*\b', args)))
    attrs1 = set(re.findall(r'\.\s*([A-Za-z_]\w*)', args))
    layer1 += " " + " ".join(_lookup_attr_rhs(lines, a) for a in attrs1)
    attrs2 = set(re.findall(r'\.\s*([A-Za-z_]\w*)', layer1))
    attrs2 |= set(re.findall(r'\b(_?[A-Z][A-Z0-9_]{2,})\b', layer1))
    attrs2 -= attrs1
    layer2 = " ".join(_lookup_attr_rhs(lines, a) for a in attrs2)
    sig_all = args + " " + layer1 + " " + layer2
    if _SSRF_LOCAL_RE.search(sig_all):
        return ("low",
                "检测到网络请求，但目标为本地服务端点（localhost/127.0.0.1 等），"
                "无外部 SSRF 面，已降级为提示")
    for attr in attrs1 | attrs2:
        if re.fullmatch(r'_?[A-Z][A-Z0-9_]*', attr):
            if re.search(r'=\s*[fFrRbB]{0,2}["\']https?://',
                         _lookup_attr_rhs(lines, attr)):
                return ("low",
                        "检测到网络请求，但目标为固定常量端点"
                        "（全大写类常量 URL，如官方 API），无外部 SSRF 面，"
                        "已降级为提示")
    return ()


def _refine_secret(lines: List[str], cur_idx: int, stripped: str) -> "tuple":
    """AGENT-SEC-SECRET 读配置未见落盘降级。

    仅处理"密钥赋值自配置属性"形态（如 `api_key = self.config.api_key or ""`，
    只是读配置到局部变量）：本行及后 2 行无 .write(/write_text/open(...w)/
    json.dump 等落盘调用时降级 low"仅读取配置，未见落盘"；有落盘调用维持
    原报。save_env()/向 .env 写入的调用形态本身即落盘语义，不适用本降级。
    返回 ("low", detail) 降级；返回 () （空 tuple）维持原报。
    """
    if not re.match(r'\s*[A-Za-z_]\w*\s*=\s*\{?self\.', stripped):
        return ()
    window = " ".join(s.strip() for s in lines[cur_idx:cur_idx + 3])
    if _SECRET_WRITE_RE.search(window):
        return ()
    return ("low",
            "检测到 API Key 赋值，但仅为读取配置到局部变量，"
            "本行及后 2 行未见落盘调用，已降级为提示")


def _is_env_path_literal(value: str) -> bool:
    """字符串字面量是否指向 .env 文件（.env / ./.env / a/b/.env / .env.local）。"""
    s = (value or "").strip()
    if not s:
        return False
    leaf = s.replace("\\", "/").rstrip("/").rsplit("/", 1)[-1]
    return leaf == ".env" or leaf.startswith(".env.")


def _write_mode_is_write(mode_node) -> bool:
    """open(..., mode) 的 mode 是否为写模式（w/a/x/+）；非常量无法确证，不报。"""
    if isinstance(mode_node, ast.Constant) and isinstance(mode_node.value, str):
        return any(ch in mode_node.value for ch in "wax+")
    return False


def _resolve_env_path(node, env: dict, depth: int = 0) -> bool:
    """轻量常量传播：判断路径表达式是否能追溯到 .env 字面量。

    支持：字符串字面量、f-string 尾部常量、局部变量（env 映射）、
    Path(...)/os.path.join(...) 包裹、Path(base) / ".env" 除法拼接、
    .resolve()/.expanduser()/joinpath(...)。不可追溯时返回 False，
    不凭变量名（如 env_path）猜测。
    """
    if node is None or depth > 8:
        return False
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return _is_env_path_literal(node.value)
    if isinstance(node, ast.JoinedStr):
        parts = [v.value for v in node.values
                 if isinstance(v, ast.Constant) and isinstance(v.value, str)]
        return bool(parts) and _is_env_path_literal(parts[-1])
    if isinstance(node, ast.Name):
        return bool(env.get(node.id, False))
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div):
        # Path(base) / ".env"：只认右操作数（Path(".env") / "sub" 是目录）
        return _resolve_env_path(node.right, env, depth + 1)
    if isinstance(node, ast.Call):
        fn = node.func
        fname = fn.id if isinstance(fn, ast.Name) else (
            fn.attr if isinstance(fn, ast.Attribute) else "")
        if fname in ("Path", "PurePath", "PosixPath", "WindowsPath",
                     "PurePosixPath", "PureWindowsPath"):
            return bool(node.args) and _resolve_env_path(node.args[-1], env, depth + 1)
        if fname in ("join", "joinpath"):
            return bool(node.args) and _resolve_env_path(node.args[-1], env, depth + 1)
        if fname in ("resolve", "expanduser", "absolute") \
                and isinstance(fn, ast.Attribute) and not node.args:
            return _resolve_env_path(fn.value, env, depth + 1)
    return False


def _env_write_risks(filepath: str, content: str,
                     lines: List[str]) -> List[AgentSecurityRisk]:
    """AST 识别指向 .env 的写入（issue #14）。

    逐行正则收窄后漏掉 Path(".env").write_text(...)、经局部变量赋值的
    env_path.write_text(...)、Path(".env").open("w") 与 open(Path(".env"), "w")。
    此处用 AST + 轻量常量传播判定目标路径是否可追溯到 .env 字面量，只认
    可追溯的写操作：conf.write_text(...)（redis.conf）、path.write_text(...)
    （Review.lean）、源码字符串里的 write_text、仅变量名含 env 的无来源写入
    均不报。
    """
    try:
        tree = ast.parse(content)
    except SyntaxError:
        return []

    hits: List[int] = []

    def is_env_write_call(call: ast.Call, env: dict) -> bool:
        fn = call.func
        if isinstance(fn, ast.Name):
            if fn.id != "open":
                return False
            if not call.args or not _resolve_env_path(call.args[0], env):
                return False
            mode = call.args[1] if len(call.args) > 1 else None
            if mode is None:
                for kw in call.keywords:
                    if kw.arg == "mode":
                        mode = kw.value
            return _write_mode_is_write(mode)
        if isinstance(fn, ast.Attribute):
            if fn.attr == "write_text":
                return _resolve_env_path(fn.value, env)
            if fn.attr == "open":
                if not _resolve_env_path(fn.value, env):
                    return False
                mode = call.args[0] if call.args else None
                if mode is None:
                    for kw in call.keywords:
                        if kw.arg == "mode":
                            mode = kw.value
                return _write_mode_is_write(mode)
        return False

    def scan_expr(node, env: dict) -> None:
        """扫描表达式中的调用（不进入嵌套 lambda/def 体，避免作用域误判）。"""
        stack = [node]
        while stack:
            n = stack.pop()
            if isinstance(n, (ast.Lambda, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                continue
            if isinstance(n, ast.Call) and is_env_write_call(n, env):
                hits.append(n.lineno)
            stack.extend(ast.iter_child_nodes(n))

    def visit_block(stmts, env: dict) -> None:
        for stmt in stmts:
            if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                for deco in stmt.decorator_list:
                    scan_expr(deco, env)
                a = stmt.args
                for d in list(a.defaults) + [k for k in a.kw_defaults if k is not None]:
                    scan_expr(d, env)
                local = dict(env)
                params = [x.arg for x in list(a.posonlyargs) + list(a.args) + list(a.kwonlyargs)]
                if a.vararg:
                    params.append(a.vararg.arg)
                if a.kwarg:
                    params.append(a.kwarg.arg)
                for p in params:
                    local.pop(p, None)
                visit_block(stmt.body, local)
                continue
            if isinstance(stmt, ast.ClassDef):
                for deco in stmt.decorator_list:
                    scan_expr(deco, env)
                visit_block(stmt.body, dict(env))
                continue
            if isinstance(stmt, ast.Assign):
                scan_expr(stmt.value, env)
                for t in stmt.targets:
                    if isinstance(t, ast.Name):
                        env[t.id] = _resolve_env_path(stmt.value, env)
                continue
            if isinstance(stmt, ast.AnnAssign):
                if stmt.value is not None:
                    scan_expr(stmt.value, env)
                    if isinstance(stmt.target, ast.Name):
                        env[stmt.target.id] = _resolve_env_path(stmt.value, env)
                continue
            if isinstance(stmt, ast.If):
                scan_expr(stmt.test, env)
                visit_block(stmt.body, env)
                visit_block(stmt.orelse, env)
                continue
            if isinstance(stmt, (ast.For, ast.AsyncFor)):
                scan_expr(stmt.iter, env)
                visit_block(stmt.body, env)
                visit_block(stmt.orelse, env)
                continue
            if isinstance(stmt, ast.While):
                scan_expr(stmt.test, env)
                visit_block(stmt.body, env)
                visit_block(stmt.orelse, env)
                continue
            if isinstance(stmt, (ast.With, ast.AsyncWith)):
                for item in stmt.items:
                    scan_expr(item.context_expr, env)
                    if isinstance(item.optional_vars, ast.Name) \
                            and isinstance(item.context_expr, ast.Call) \
                            and isinstance(item.context_expr.func, ast.Attribute) \
                            and item.context_expr.func.attr == "open":
                        env[item.optional_vars.id] = _resolve_env_path(
                            item.context_expr.func.value, env)
                visit_block(stmt.body, env)
                continue
            try_types = tuple(t for t in (ast.Try, getattr(ast, "TryStar", None)) if t)
            if isinstance(stmt, try_types):
                visit_block(stmt.body, env)
                for h in stmt.handlers:
                    visit_block(h.body, env)
                visit_block(stmt.orelse, env)
                visit_block(stmt.finalbody, env)
                continue
            if hasattr(ast, "Match") and isinstance(stmt, ast.Match):
                scan_expr(stmt.subject, env)
                for case in stmt.cases:
                    visit_block(case.body, env)
                continue
            scan_expr(stmt, env)

    visit_block(tree.body, {})

    detail = "检测到向 .env 以写模式写入内容，若包含 API Key/密钥则明文落盘"
    suggestion = "避免将密钥写入 .env；使用密钥管理服务并限制文件权限"
    out: List[AgentSecurityRisk] = []
    for ln in sorted(set(hits)):
        if ln < 1 or ln > len(lines):
            continue
        out.append(AgentSecurityRisk(
            risk_id="AGENT-SEC-SECRET",
            risk_name="密钥明文落盘（.env 写入）",
            category="security_config",
            severity="high",
            file_path=filepath,
            line_number=ln,
            line_content=lines[ln - 1].strip()[:150],
            detail=detail,
            suggestion=suggestion,
        ))
    return out


def _first_js_arg(body: str) -> str:
    """取 JS 调用的第一个实参表达式（按顶层逗号/右括号切分，感知引号与括号嵌套）。"""
    s = (body or '').lstrip()
    if s.startswith('('):
        s = s[1:].lstrip()
    depth = 0
    quote = ''
    i = 0
    while i < len(s):
        ch = s[i]
        if quote:
            if ch == '\\':
                i += 2
                continue
            if ch == quote:
                quote = ''
        elif ch in '"\'':
            quote = ch
        elif ch in '([{':
            depth += 1
        elif ch in ')]}':
            if depth == 0:
                return s[:i].strip()
            depth -= 1
        elif ch == ',' and depth == 0:
            return s[:i].strip()
        i += 1
    return s.strip()


# ─── JS 静态可执行文件表达式评估（issue #17） ───

_JS_EXE_MAX_DEPTH = 6


def _js_skip_quoted(src: str, i: int) -> int:
    """src[i] 为引号（' " `）时返回闭合引号之后的位置；未闭合返回 len(src)。"""
    quote = src[i]
    i += 1
    n = len(src)
    while i < n:
        ch = src[i]
        if ch == "\\":
            i += 2
            continue
        if ch == quote:
            return i + 1
        i += 1
    return n


def _js_find_matching(src: str, open_pos: int,
                      open_ch: str = "(", close_ch: str = ")") -> int:
    """返回与 src[open_pos] 配对的闭合括号下标（跳过引号/模板内字符）；未配对返回 -1。"""
    depth = 0
    i = open_pos
    n = len(src)
    while i < n:
        ch = src[i]
        if ch in "'\"`":
            i = _js_skip_quoted(src, i)
            continue
        if ch == open_ch:
            depth += 1
        elif ch == close_ch:
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


def _js_split_on_ops(text: str, ops: tuple) -> List[str]:
    """按顶层运算符切分 JS 表达式（忽略引号/模板与括号内部）；未命中返回 [text]。"""
    parts: List[str] = []
    start = 0
    depth = 0
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if ch in "'\"`":
            i = _js_skip_quoted(text, i)
            continue
        if ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth -= 1
        elif depth == 0:
            hit = next((op for op in ops if text.startswith(op, i)), None)
            if hit:
                parts.append(text[start:i].strip())
                i += len(hit)
                start = i
                continue
        i += 1
    if not parts:
        return [text]
    parts.append(text[start:].strip())
    return parts


def _js_split_ternary(text: str):
    """切分顶层三目表达式 cond ? a : b，返回 (a, b)；非三目返回 None。"""
    depth = 0
    i = 0
    n = len(text)
    q_pos = -1
    nested = 0
    while i < n:
        ch = text[i]
        if ch in "'\"`":
            i = _js_skip_quoted(text, i)
            continue
        if ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth -= 1
        elif depth == 0:
            if ch == "?":
                # 排除可选链 ?. 与空值合并 ??
                if i + 1 < n and text[i + 1] in ".?":
                    i += 2 if text[i + 1] == "?" else 1
                    continue
                if q_pos < 0:
                    q_pos = i
                else:
                    nested += 1
            elif ch == ":" and q_pos >= 0:
                if nested == 0:
                    return text[q_pos + 1:i].strip(), text[i + 1:].strip()
                nested -= 1
        i += 1
    return None


def _js_split_commas(text: str, keep_empty: bool = False) -> List[str]:
    """按顶层逗号切分参数/数组元素（忽略引号/模板与括号内部）。

    keep_empty=True 时保留空位（用于数组解构的 elision，如 `[, c]`：
    空位必须占住 index 0，c 才是 index 1，不能被丢弃后错位绑定）。
    """
    parts: List[str] = []
    buf: List[str] = []
    depth = 0
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if ch in "'\"`":
            j = _js_skip_quoted(text, i)
            buf.append(text[i:j])
            i = j
            continue
        if ch in "([{":
            depth += 1
            buf.append(ch)
        elif ch in ")]}":
            depth -= 1
            buf.append(ch)
        elif ch == "," and depth == 0:
            part = "".join(buf).strip()
            if part or keep_empty:
                parts.append(part)
            buf = []
        else:
            buf.append(ch)
        i += 1
    tail = "".join(buf).strip()
    if tail:
        parts.append(tail)
    return parts


def _js_ident_reassigned(lines: List[str], name: str, start_idx: int,
                         end_idx: int) -> bool:
    """start_idx 之后到 end_idx（含）之间是否存在对 name 的重新赋值（保守）。

    声明行 `const/let/var name = ...`（含 for 初始化里的 let name = 0）不算
    重新赋值；比较 == / === 与箭头 => 也不算。命中任意裸赋值/复合赋值即认为
    初始静态值已失效，调用方须判否（维持 blocker）。
    """
    pat = re.compile(
        r'(?<![\w$.])' + re.escape(name)
        + r'\s*(?:\+|-|\*|/|%|\*\*|\|\||&&|\?\?|\||&|\^)?=(?![=>])')
    decl = re.compile(r'\b(?:const|let|var)\s+$')
    if end_idx < start_idx + 1:
        return False
    for j in range(start_idx + 1, min(end_idx, len(lines) - 1) + 1):
        line = lines[j]
        for mm in pat.finditer(line):
            if decl.search(line[:mm.start()]):
                continue
            return True
    return False


def _js_collect_expr_from(lines: List[str], idx: int, start_col: int) -> str:
    """从 lines[idx][start_col:] 起收集一个完整 JS 表达式（括号配平、感知引号、可跨行）。"""
    out: List[str] = []
    depth = 0
    quote = ""
    cur = idx
    col = start_col
    while cur < len(lines):
        line = lines[cur]
        i = col
        while i < len(line):
            ch = line[i]
            if quote:
                out.append(ch)
                if ch == "\\" and i + 1 < len(line):
                    out.append(line[i + 1])
                    i += 2
                    continue
                if ch == quote:
                    quote = ""
            elif ch in "'\"`":
                quote = ch
                out.append(ch)
            elif ch in "([{":
                depth += 1
                out.append(ch)
            elif ch in ")]}":
                if depth == 0:
                    return "".join(out).strip()
                depth -= 1
                out.append(ch)
            elif ch == ";" and depth == 0:
                return "".join(out).strip()
            else:
                out.append(ch)
            i += 1
        if depth == 0 and not quote:
            joined = "".join(out).rstrip()
            # 行尾是续行运算符，或下一非空行以续行运算符开头 → 表达式跨行
            nxt = ""
            k = cur + 1
            while k < len(lines):
                if lines[k].strip():
                    nxt = lines[k].strip()
                    break
                k += 1
            if not (joined.endswith(("?", ":", "||", "&&", "??", "+", ",", "="))
                    or nxt.startswith(("?", ":", "||", "&&", "??", "."))):
                return joined.strip()
        out.append("\n")
        cur += 1
        col = 0
    return "".join(out).strip()


def _js_strip_param_default(text: str):
    """拆分 `core = default`（顶层单个 =，排除 == / => / >= / <= / !=）。"""
    depth = 0
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if ch in "'\"`":
            i = _js_skip_quoted(text, i)
            continue
        if ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth -= 1
        elif ch == "=" and depth == 0:
            prev = text[i - 1] if i > 0 else ""
            nxt = text[i + 1] if i + 1 < n else ""
            if nxt not in "=>" and prev not in "=!<>":
                return text[:i].strip(), text[i + 1:].strip()
        i += 1
    return text.strip(), None


def _js_param_binding(params_text: str, name: str):
    """判断 name 是否绑定为函数参数（普通参数 / 对象解构），返回绑定描述或 None。"""
    for idx, raw in enumerate(_js_split_commas(params_text)):
        core, default = _js_strip_param_default(raw)
        core = (core or "").strip()
        if core == name:
            return {"kind": "plain", "index": idx, "default": default}
        if core.startswith("{") and core.endswith("}"):
            for prop in _js_split_commas(core[1:-1]):
                pcore, pdef = _js_strip_param_default(prop)
                pcore = (pcore or "").strip()
                if pcore.startswith("..."):
                    continue
                mm = re.match(r'^([A-Za-z_$][\w$]*)\s*:\s*([A-Za-z_$][\w$]*)$', pcore)
                if mm:
                    if mm.group(2) == name:
                        return {"kind": "destructure", "index": idx,
                                "default": pdef, "prop": mm.group(1)}
                    continue
                if pcore == name:
                    return {"kind": "destructure", "index": idx,
                            "default": pdef, "prop": name}
    return None


def _js_func_defs(lines: List[str]) -> List[dict]:
    """解析文件内函数定义（function 声明 / const f = (..) => / const f = function(..)）。"""
    src = "\n".join(lines)
    defs: List[dict] = []
    pat = re.compile(
        r"^[ \t]*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\("
        r"|^[ \t]*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*"
        r"(?:async\s*)?(?:function\s*)?\(", re.M)
    for m in pat.finditer(src):
        name = m.group(1) or m.group(2)
        paren = m.end() - 1
        close = _js_find_matching(src, paren, "(", ")")
        if close < 0:
            continue
        params = src[paren + 1:close]
        j = close + 1
        while j < len(src) and src[j] in " \t\r\n":
            j += 1
        if src.startswith("=>", j):
            j += 2
            while j < len(src) and src[j] in " \t\r\n":
                j += 1
        if j < len(src) and src[j] == "{":
            end = _js_find_matching(src, j, "{", "}")
            if end < 0:
                end = len(src) - 1
        else:
            nl = src.find("\n", j)
            end = nl if nl >= 0 else len(src) - 1
        defs.append({
            "name": name,
            "params": params,
            "start": src.count("\n", 0, m.start()),
            "end": src.count("\n", 0, end),
        })
    return defs


# JS 文件级解析缓存（按 lines 对象身份，持引用防 id 复用）：同一文件多次命中
# （多个 spawn 调用）时避免重复拼全文/解析函数定义。
_JS_FILE_INDEX_CACHE: dict = {}
_JS_CALL_ARGS_CACHE: dict = {}


def _js_file_index(lines: List[str]):
    """返回 (全文 src, 函数定义列表)，按 lines 对象缓存。"""
    key = id(lines)
    hit = _JS_FILE_INDEX_CACHE.get(key)
    if hit is not None and hit[0] is lines and hit[1] == len(lines):
        return hit[2], hit[3]
    src = "\n".join(lines)
    defs = _js_func_defs(lines)
    if len(_JS_FILE_INDEX_CACHE) > 8:
        _JS_FILE_INDEX_CACHE.clear()
    _JS_FILE_INDEX_CACHE[key] = (lines, len(lines), src, defs)
    return src, defs


def _js_call_arg_lists(src: str, fn_name: str):
    """提取 src 中 fn_name(...) 的全部调用实参列表与调用行号（排除函数定义形态）。"""
    ckey = (id(src), fn_name)
    chit = _JS_CALL_ARGS_CACHE.get(ckey)
    if chit is not None and chit[0] is src:
        return chit[1]
    out = []
    pat = re.compile(r'(?<![\w$.])' + re.escape(fn_name) + r'\s*\(')
    for m in pat.finditer(src):
        before = src[max(0, m.start() - 40):m.start()]
        if re.search(r'(?:function\s+|\.\s*)$', before):
            continue
        paren_pos = src.index('(', m.start())
        close = _js_find_matching(src, paren_pos, '(', ')')
        if close < 0:
            continue
        after = src[close + 1:close + 40].lstrip()
        if after.startswith('{'):
            continue  # 方法简写/函数定义，不是调用
        args_text = src[paren_pos + 1:close]
        out.append((_js_split_commas(args_text), src.count("\n", 0, m.start())))
    if len(_JS_CALL_ARGS_CACHE) > 64:
        _JS_CALL_ARGS_CACHE.clear()
    _JS_CALL_ARGS_CACHE[ckey] = (src, out)
    return out


def _js_mask_strings_comments(src: str) -> str:
    """把 JS 源码里的字符串/模板/注释内容替换为空格（保持偏移），供标识符逃逸检查。"""
    out: List[str] = []
    i = 0
    n = len(src)
    while i < n:
        ch = src[i]
        if ch in "'\"`":
            j = _js_skip_quoted(src, i)
            end = min(j, n)
            if end - i >= 2 and src[end - 1] == ch:
                out.append(ch)
                out.append(" " * (end - i - 2))
                out.append(ch)
            else:
                out.append(ch)
                out.append(" " * max(0, end - i - 1))
            i = end
            continue
        if ch == "/" and i + 1 < n and src[i + 1] == "/":
            j = src.find("\n", i)
            j = n if j < 0 else j
            out.append(" " * (j - i))
            i = j
            continue
        if ch == "/" and i + 1 < n and src[i + 1] == "*":
            j = src.find("*/", i + 2)
            j = n if j < 0 else j + 2
            out.append(" " * (j - i))
            i = j
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _js_func_reference_escapes(src: str, fn_name: str) -> bool:
    """函数名是否以别名/导出/回调等非直接调用形式逃逸。

    逃逸后调用点无法在文件内枚举（`const invoke = run; invoke(userInput)`、
    `export { run }`、`arr.map(run)` 等），实参不可证 → 调用方必须判否。
    只认可：函数定义自身、`const/let/var fn = ...` 定义，以及直接调用 `fn(...)`；
    字符串/注释里出现的同名文本不算引用。
    """
    masked = _js_mask_strings_comments(src)
    pat = re.compile(r'(?<![\w$.])' + re.escape(fn_name) + r'(?![\w$])')
    for mm in pat.finditer(masked):
        pre = masked[max(0, mm.start() - 60):mm.start()]
        line_pre = pre.rsplit("\n", 1)[-1]
        post = masked[mm.end():mm.end() + 20].lstrip()
        if re.search(r'\bfunction\s+$', line_pre):
            # `export function run` / `export default function run` 对外暴露 → 逃逸
            if re.search(r'\bexport\s+[^;{}]*$', line_pre):
                return True
            continue
        if re.search(r'\b(?:const|let|var)\s+$', line_pre):
            continue
        if post.startswith("("):
            continue  # 直接调用点，实参由调用点列表逐一核验
        return True
    return False


def _js_helper_param_static(fn_name: str, binding: dict, lines: List[str],
                            src: str, depth: int) -> bool:
    """helper 函数参数是否静态：默认值静态且同文件所有调用点实参均静态（保守）。

    调用点无法解析（实参为未知变量/未知对象）判否；函数名别名/导出/回调逃逸
    （无法枚举全部调用点）判否；同文件没有任何调用点时仅当参数带静态默认值且
    函数未逃逸才按静态处理。
    """
    calls = _js_call_arg_lists(src, fn_name)
    default_expr = binding.get("default")
    if _js_func_reference_escapes(src, fn_name):
        return False

    def _default_static(call_line: int) -> bool:
        return bool(default_expr) and _js_static_exe_expr(
            default_expr, lines, call_line, depth + 1)

    for args, call_line in calls:
        idx = binding["index"]
        arg = args[idx] if idx < len(args) else None
        if arg is None or arg.strip() in ("undefined",):
            if not _default_static(call_line):
                return False
            continue
        if binding["kind"] == "plain":
            if not _js_static_exe_expr(arg, lines, call_line, depth + 1):
                return False
            continue
        # 对象解构参数：实参须为对象字面量；属性省略回退默认值
        a = arg.strip()
        while a.startswith("(") and _js_find_matching(a, 0) == len(a) - 1:
            a = a[1:-1].strip()
        if a in ("{}", "undefined"):
            if not _default_static(call_line):
                return False
            continue
        if not (a.startswith("{") and _js_find_matching(a, 0, "{", "}") == len(a) - 1):
            return False  # 实参是变量/未知对象，无法证明
        found = False
        for prop in _js_split_commas(a[1:-1]):
            ps = prop.strip()
            if not ps:
                continue
            if ps.startswith("..."):
                return False  # 对象 spread 可覆盖目标属性，实参最终值不可证
            if ps.startswith("["):
                return False  # 计算属性名可覆盖目标属性，无法静态证明
            pm = re.match(r'\s*' + re.escape(binding["prop"]) + r'\s*:\s*(.+)$', ps, re.S)
            if pm:
                found = True
                if not _js_static_exe_expr(pm.group(1), lines, call_line, depth + 1):
                    return False
                continue
            # 简写属性 { ghBin } 等价于 { ghBin: ghBin }
            if re.match(r'^(?:[\'"]?)' + re.escape(binding["prop"])
                        + r'(?:[\'"]?)$', ps):
                found = True
                if not _js_static_exe_expr(binding["prop"], lines, call_line, depth + 1):
                    return False
        if not found and not _default_static(call_line):
            return False
    if not calls:
        return bool(default_expr) and _js_static_exe_expr(default_expr, lines, 0, depth + 1)
    return True


def _js_forof_binding(lines: List[str], cur_idx: int, name: str):
    """查找绑定 name 的最近前置 for-of 循环，返回 (kind, key, iter_expr, for 行号) 或 None。"""
    pat = re.compile(
        r'\bfor\s*\(\s*(?:const|let|var)\s+(\[[^\]]*\]|\{[^}]*\}|[A-Za-z_$][\w$]*)\s+of\s+')
    for step in range(1, min(cur_idx, 200) + 1):
        idx = cur_idx - step
        if idx < 0:
            break
        mm = pat.search(lines[idx])
        if not mm:
            continue
        pat_text = mm.group(1).strip()
        kind, key = None, None
        if pat_text.startswith("["):
            # 保留空位（elision）：`[, command]` 的 command 必须绑定到 index 1，
            # 不能因为空位被丢弃而错绑到 index 0（CodeRabbit major）。
            elems = [e.strip() for e in
                     _js_split_commas(pat_text[1:-1], keep_empty=True)]
            if name in elems:
                kind, key = "array", elems.index(name)
        elif pat_text.startswith("{"):
            for prop in _js_split_commas(pat_text[1:-1]):
                pcore, _ = _js_strip_param_default(prop)
                pcore = (pcore or "").strip()
                cm = re.match(r'^([A-Za-z_$][\w$]*)\s*:\s*([A-Za-z_$][\w$]*)$', pcore)
                if cm:
                    if cm.group(2) == name:
                        kind, key = "object", cm.group(1)
                        break
                    continue
                if pcore == name:
                    kind, key = "object", name
                    break
        elif pat_text == name:
            kind, key = "plain", 0
        if kind is not None:
            iter_expr = _js_collect_expr_from(lines, idx, mm.end())
            return kind, key, iter_expr, idx
    return None


def _js_iterable_elements(lines: List[str], idx: int, iter_expr: str, depth: int):
    """把 for-of 的迭代表达式解析为元素表达式列表；无法证明静态返回 None。"""
    e = (iter_expr or "").strip()
    if not e:
        return None
    while e.startswith("(") and _js_find_matching(e, 0) == len(e) - 1:
        e = e[1:-1].strip()
    # 标识符：回溯其 const 赋值（支持跨行数组字面量 / 条件表达式）
    if re.fullmatch(r'[A-Za-z_$][\w$]*', e):
        for step in range(1, min(idx, 200) + 1):
            j = idx - step
            if j < 0:
                break
            mm = re.search(r'\b(?:const|let|var)\s+' + re.escape(e) + r'\s*=\s*(?!=)', lines[j])
            if mm:
                # 声明后被重新赋值（`let commands=[...]; commands=getCommands()`）
                # 初始静态数组不再可信，判否（CodeRabbit major）。
                if _js_ident_reassigned(lines, e, j, idx - 1):
                    return None
                rhs = _js_collect_expr_from(lines, j, mm.end())
                return _js_iterable_elements(lines, j, rhs, depth)
        return None
    # 条件表达式：各分支都须可解析为静态元素，取并集
    tern = _js_split_ternary(e)
    if tern is not None:
        out = []
        for branch in tern:
            els = _js_iterable_elements(lines, idx, branch, depth)
            if els is None:
                return None
            out.extend(els)
        return out
    # || / ?? 默认数组：每个候选都须可解析
    or_parts = _js_split_on_ops(e, ("||", "??"))
    if len(or_parts) > 1:
        out = []
        for part in or_parts:
            els = _js_iterable_elements(lines, idx, part, depth)
            if els is None:
                return None
            out.extend(els)
        return out
    if not e.startswith("[") or _js_find_matching(e, 0, "[", "]") != len(e) - 1:
        return None
    inner = e[1:-1].strip()
    if not inner:
        return []
    elems = _js_split_commas(inner)
    if any(el.startswith("...") for el in elems):
        return None  # 展开未知数组，保守判否
    return elems


def _js_forof_iter_static(kind: str, key, iter_expr: str, lines: List[str],
                          for_idx: int, depth: int) -> bool:
    """for-of 解构别名是否静态：迭代源每个元素的对应位置均为静态表达式。"""
    elems = _js_iterable_elements(lines, for_idx, iter_expr, depth)
    if elems is None:
        return False
    if kind == "array":
        picked = []
        for el in elems:
            el_s = el.strip()
            if not (el_s.startswith("[") and _js_find_matching(el_s, 0, "[", "]") == len(el_s) - 1):
                return False
            # 保留空位，按真实下标取第 key 个元素（`[, command]` 不能错位）
            inner = _js_split_commas(el_s[1:-1], keep_empty=True)
            if len(inner) <= key or not inner[key]:
                return False
            picked.append(inner[key])
        elems = picked
    elif kind == "object":
        vals = []
        for el in elems:
            el_s = el.strip()
            if not (el_s.startswith("{") and _js_find_matching(el_s, 0, "{", "}") == len(el_s) - 1):
                return False
            hit = None
            for prop in _js_split_commas(el_s[1:-1]):
                ps = prop.strip()
                if not ps:
                    continue
                if ps.startswith("..."):
                    return False  # 展开未知对象，可覆盖目标属性
                if ps.startswith("["):
                    return False  # 计算属性名可覆盖目标属性
                # JS 对象字面量同名属性后写覆盖前写：按顺序取最后一个赋值，
                # 不能命中首个就 break（`{exe:'node', exe:userInput}` 实际是动态）。
                mm = re.match(r'(?:[\'"]?)' + re.escape(str(key))
                              + r'(?:[\'"]?)\s*:\s*(.+)$', ps, re.S)
                if mm:
                    hit = mm.group(1).strip()
                    continue
                if re.match(r'^(?:[\'"]?)' + re.escape(str(key)) + r'(?:[\'"]?)$', ps):
                    hit = str(key)
            if not hit:
                return False
            vals.append(hit)
        elems = vals
    return all(_js_static_exe_expr(el, lines, for_idx, depth + 1) for el in elems)


def _js_lookup_destructure_default(lines: List[str], cur_idx: int, name: str):
    """查找对象解构默认值 `{ name = DEFAULT } = RHS`，返回 (默认值, RHS, 行号) 或 None。"""
    pat = re.compile(r'\{([^{}]*)\}\s*=\s*([^\n;]+)')
    for idx in range(cur_idx - 1, max(-1, cur_idx - 200), -1):
        for mm in pat.finditer(lines[idx]):
            for prop in _js_split_commas(mm.group(1)):
                pm = re.match(r'\s*(?:\.\.\.)?' + re.escape(name) + r'\s*=\s*(.+)$', prop, re.S)
                if pm:
                    return pm.group(1).strip(), mm.group(2).strip(), idx
    return None


def _js_dynamic_property_override(src: str, lines: List[str], name: str, depth: int) -> bool:
    """文件中是否存在对 name 属性的非静态显式赋值（如 `{ ghBin: userInput }`）。"""
    for m in re.finditer(r'(?<![\w$.])' + re.escape(name) + r'\s*:\s*([^,}\n]+)', src):
        val = m.group(1).strip()
        if not val:
            continue
        if not _js_static_exe_expr(val, lines, 0, depth + 1):
            return True
    return False


def _js_static_exe_ident(name: str, lines: List[str], cur_idx: int, depth: int) -> bool:
    """标识符形式的可执行文件表达式判定：赋值链 / for-of 解构 / 参数与默认值。"""
    # 1) 向前回溯最近的 const/let/var name = RHS 声明
    for step in range(1, min(cur_idx, 200) + 1):
        idx = cur_idx - step
        if idx < 0:
            break
        mm = re.search(r'\b(?:const|let|var)\s+' + re.escape(name) + r'\s*=\s*(?!=)', lines[idx])
        if not mm:
            continue
        # 声明之后若又出现裸赋值 name = ...，声明值不再可信（保守维持 blocker）
        for j in range(idx + 1, cur_idx):
            if re.search(r'(?<![\w$.])' + re.escape(name) + r'\s*=(?!=)', lines[j]) \
                    and not re.search(r'\b(?:const|let|var)\s+' + re.escape(name) + r'\s*=', lines[j]) \
                    and not re.search(r'\bfor\s*\(', lines[j]):
                return False
        rhs = _js_collect_expr_from(lines, idx, mm.end())
        return _js_static_exe_expr(rhs, lines, idx, depth + 1)

    # 2) for (const [command, args] of commands) / for (const x of arr) 解构别名
    for_bind = _js_forof_binding(lines, cur_idx, name)
    if for_bind is not None:
        kind, key, iter_expr, for_idx = for_bind
        # 循环绑定变量在循环体内被重新赋值（let/var）时，按最终值判否
        if _js_ident_reassigned(lines, name, for_idx, cur_idx - 1):
            return False
        return _js_forof_iter_static(kind, key, iter_expr, lines, for_idx, depth)

    # 3) 同文件 helper 函数参数（含对象解构默认值 { ghBin = 'gh' } = {}）
    src, defs = _js_file_index(lines)
    for d in reversed(defs):
        if not (d["start"] <= cur_idx <= d["end"]):
            continue
        binding = _js_param_binding(d["params"], name)
        if binding and binding["kind"] != "array":
            # 参数默认值/绑定在函数体内被重新赋值后，默认值不再代表调用时实参
            if _js_ident_reassigned(lines, name, d["start"], cur_idx - 1):
                return False
            return _js_helper_param_static(d["name"], binding, lines, src, depth)

    # 4) 局部对象解构默认值：const { ghBin = 'gh' } = {} / = opts
    destr = _js_lookup_destructure_default(lines, cur_idx, name)
    if destr is not None:
        default_expr, rhs, d_idx = destr
        # 解构绑定变量后续被重新赋值，默认值不再可信
        if _js_ident_reassigned(lines, name, d_idx, cur_idx - 1):
            return False
        if not _js_static_exe_expr(default_expr, lines, d_idx, depth + 1):
            return False
        rhs_s = rhs.strip().rstrip(";").strip()
        if rhs_s in ("{}", "undefined", ""):
            return True
        if re.fullmatch(r'[A-Za-z_$][\w$]*', rhs_s):
            for d in reversed(defs):
                if not (d["start"] <= d_idx <= d["end"]):
                    continue
                outer = _js_param_binding(d["params"], rhs_s)
                if outer and outer["kind"] == "plain":
                    return _js_helper_param_static(
                        d["name"],
                        {"kind": "destructure", "index": outer["index"],
                         "default": default_expr, "prop": name},
                        lines, src, depth)
                break
        # 对象字面量来源：按 JS 语义取该属性的最终值（后者覆盖前者）再判静态
        if rhs_s.startswith("{") and _js_find_matching(rhs_s, 0, "{", "}") == len(rhs_s) - 1:
            hit = None
            for prop in _js_split_commas(rhs_s[1:-1]):
                ps = prop.strip()
                if not ps:
                    continue
                if ps.startswith("...") or ps.startswith("["):
                    return False  # spread / 计算属性可能覆盖该属性
                mm = re.match(r'(?:[\'"]?)' + re.escape(name)
                              + r'(?:[\'"]?)\s*:\s*(.+)$', ps, re.S)
                if mm:
                    hit = mm.group(1).strip()
                    continue
                if re.match(r'^(?:[\'"]?)' + re.escape(name) + r'(?:[\'"]?)$', ps):
                    hit = name
            if not hit:
                return True  # 字面量里没有该属性 → 使用已校验的默认值
            return _js_static_exe_expr(hit, lines, d_idx, depth + 1)
        # 其它来源（`= loadOptions()` 等）：无法证明解构值来自静态来源，
        # 默认值只在属性缺省时生效，来源未知一律判否（保守维持 blocker）。
        return False
    return False


def _js_static_exe_expr(expr: str, lines: List[str], cur_idx: int, depth: int = 0) -> bool:
    """JS 可执行文件表达式是否静态（issue #17）。

    覆盖：字符串/无插值模板字面量、process.execPath、process.env.X、
    条件表达式（各分支均静态）、`||` / `??` 默认值链（每个候选均静态）、
    指向静态值的常量链、for-of 静态数组解构别名、同文件 helper 参数
    （默认值 / 所有调用点实参均静态，保守要求全部调用点可证）、
    对象解构默认值（`{ ghBin = 'gh' } = {}`）。
    任一块无法证明静态即返回 False，由调用方维持 blocker。
    """
    e = (expr or '').strip().rstrip(',').strip()
    if not e or depth > _JS_EXE_MAX_DEPTH:
        return False
    while e.startswith('(') and _js_find_matching(e, 0) == len(e) - 1:
        e = e[1:-1].strip()
    if not e:
        return False
    # 三目条件表达式：所有分支静态才视为静态
    tern = _js_split_ternary(e)
    if tern is not None:
        return all(_js_static_exe_expr(p, lines, cur_idx, depth + 1) for p in tern)
    # || / ?? 默认值链：每个候选都须静态（任一候选未知即可能执行未知命令）
    or_parts = _js_split_on_ops(e, ('||', '??'))
    if len(or_parts) > 1:
        return all(_js_static_exe_expr(p, lines, cur_idx, depth + 1) for p in or_parts)
    if re.fullmatch(r'process\.execPath', e):
        return True
    if re.fullmatch(r'process\.env(?:\.[A-Za-z_$][\w$]*|\[[\'"][^\'"]+[\'"]\])', e):
        return True
    m = re.fullmatch(r'(["\'])(.*)\1', e, re.S)
    if m:
        return '${' not in m.group(2) and m.group(2).find(m.group(1)) < 0
    m = re.fullmatch(r'`([^`]*)`', e, re.S)
    if m:
        return '${' not in m.group(1)
    if re.fullmatch(r'[A-Za-z_$][\w$]*', e):
        return _js_static_exe_ident(e, lines, cur_idx, depth)
    return False


def _node_cmd_is_static(lines: List[str], cur_idx: int, stripped: str, m,
                        indent_len: int = 0) -> bool:
    """Node 命令执行调用是否为"静态可执行文件 + 参数数组"形态（非注入）。

    判据：调用首参是可执行文件表达式（字符串/模板字面量、process.execPath、
    process.env.X 或指向这些值的常量），且参数里没有 ``shell: true``。
    此时外部输入只能落在参数数组里，不经过 shell 解释，不具备注入面；
    ``execSync(`grep ${x}`)``、``execSync("rm " + x)``、shell:true 仍上报。
    """
    try:
        args = _collect_call_args(lines, cur_idx, stripped,
                                  m.start() + indent_len, keep_parens=True)
    except Exception:  # noqa: BLE001 —— 取参失败按原报处理（保守）
        return False
    if re.search(r'shell\s*:\s*true', args, re.IGNORECASE):
        return False
    body = args.lstrip().lstrip("(").lstrip()
    first = _first_js_arg(body)
    if not first:
        return False
    return _js_static_exe_expr(first, lines, cur_idx)


def _scan_crosslang_file(filepath: str, content: str, ext: str) -> List[AgentSecurityRisk]:
    """扫描 Go / Node / PHP 文件：仅应用该语言的跨语言安全模式组。

    跨语言文件无 Python 语义（无 docstring / logger 行判断），直接逐行正则匹配。
    命中即确证性危险操作信号。跳过注释行（// 、#），避免文档中的示例误报。
    少数规则（ticker 泄漏 / 并发写 / 未过滤输入）单行命中只能作为候选，须结合
    整文件上下文确证（见 _crosslang_file_signal_lines），否则跳过避免误报。
    """
    risks: List[AgentSecurityRisk] = []
    group = CROSSLANG_GROUPS[ext][1]
    # 预计算需要整文件确证的文件级规则报警行号（1-based）
    file_level_lines: dict = {}
    for pattern, rid, *_ in group:
        if rid in _CROSSLANG_FILE_LEVEL_RULES:
            file_level_lines.setdefault(rid, _crosslang_file_signal_lines(rid, content))
    lines = content.splitlines()
    pattern_table_lines = SharedFilter.pattern_table_lines(content)
    for i, line in enumerate(lines, 1):
        stripped = line.strip()
        if not stripped:
            continue
        if i in pattern_table_lines:
            continue
        # 跳过注释行（Go // 、Python/Shell # 、PHP #）/ 块注释起止与续行
        if stripped.startswith("//") or stripped.startswith("#") or stripped.startswith("/*"):
            continue
        if SharedFilter.is_comment_line(stripped):
            continue
        indent_len = len(line) - len(line.lstrip())
        for pattern, risk_id, risk_name, severity, detail, suggestion in group:
            m = pattern.search(stripped)
            if m:
                # 跳过模式定义自身（如本项目该文件内联的正则字符串）
                if _is_pattern_definition(stripped, risk_name):
                    continue
                # Node 命令执行：命令为字面量且参数走数组（无 shell:true）时
                # 不构成注入，跳过；动态命令或显式 shell 才继续报。
                if risk_id == "AGENT-SEC-36" and _node_cmd_is_static(
                        lines, i - 1, stripped, m, indent_len):
                    continue
                # 文件级规则：单行命中仅当整文件上下文确证（行号在预计算集合内）才报警
                if risk_id in file_level_lines and i not in file_level_lines[risk_id]:
                    continue
                risks.append(AgentSecurityRisk(
                    risk_id=risk_id,
                    risk_name=risk_name,
                    category="tool_misuse",
                    severity=severity,
                    file_path=filepath,
                    line_number=i,
                    line_content=stripped[:150],
                    detail=detail,
                    suggestion=suggestion,
                ))
    # Node/TS 路径穿越污点：path.join/resolve → readFile/writeFile/sendFile。
    # 旧 NODE_PATTERNS 没有路径穿越规则，这里补源→汇可达性判定，口径与 Python
    # 一致（静态不报、有校验或来源未证降 low）。
    if ext in (".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue"):
        js_result = analyze_javascript(content, filepath)
        for finding in js_result.findings:
            line_no = finding.line
            line_content = lines[line_no - 1].strip()[:150] \
                if 0 < line_no <= len(lines) else ""
            risks.append(AgentSecurityRisk(
                risk_id="AGENT-SEC-PT",
                risk_name="路径穿越",
                category="path_traversal",
                severity=finding.severity,
                file_path=filepath,
                line_number=line_no,
                line_content=line_content,
                detail=finding.detail,
                suggestion=(
                    "对 req/process.argv/process.env/上传文件名等不可信输入做 "
                    "path.basename/白名单归一化，或校验 resolve 后路径位于允许根目录内"
                ),
            ))
    return risks


def _crosslang_file_signal_lines(risk_id: str, content: str) -> set:
    """返回跨语言文件级规则应报警的行号集合（1-based）；无风险返回空集。

    这些规则仅凭单行会误报（NewTicker 往往伴随 Stop、goroutine 内未必写文件、
    写文件参数未必来自请求体、URL 拼接/getenv 未必到达出站请求），须结合整文件
    判定确证：
      - AGENT-SEC-48 SSRF 转发面：URL 拼接行之后存在出站 HTTP 客户端 sink 调用
      - AGENT-SEC-50 SSRF 诱饵可达性：getenv host 读取行之后存在出站 HTTP 客户端 sink 调用
      - AGENT-SEC-51 ticker 泄漏：同一 ticker 变量从未配对 Stop() 调用
      - AGENT-SEC-52 并发写：goroutine 体（配平花括号）内确实存在文件写入调用
      - AGENT-SEC-53 未过滤输入：写文件调用参数里确实出现请求/RPC 字段
      - AGENT-SEC-55 跨语言插件执行：插件执行面出现在同一 json.Marshal 所在函数内
    """
    if risk_id == "AGENT-SEC-48":
        # SSRF 转发面确证：仅当 URL 拼接行的后续窗口内存在出站 HTTP 客户端 sink
        # （curl_exec/curl_init/file_get_contents/Guzzle Client/->request( 等）才上报，
        # 避免孤立 URL 构造被误判，且不向 OWASP/pipeline 上游传播无 sink 支撑的命中。
        return _crosslang_ssrf_signal_lines(
            content, re.compile(r'\$fullUrl\s*=\s*\$[a-z_][\w]*\s*\.\s*\$', re.IGNORECASE))
    if risk_id == "AGENT-SEC-50":
        # SSRF 诱饵确证：getenv 读取 host 后须确实交给 HTTP 客户端发起请求才上报。
        return _crosslang_ssrf_signal_lines(
            content, re.compile(r'getenv\s*\(\s*[\'"]\w+_(?:HOST|URL)[\'"]\s*\)', re.IGNORECASE))
    if risk_id == "AGENT-SEC-51":
        result = set()
        for m in re.finditer(r'([A-Za-z_][\w]*)\s*:?=\s*time\.NewTicker\s*\(', content, re.IGNORECASE):
            var = m.group(1)
            line_no = content[:m.start()].count("\n") + 1
            # Stop() 必须绑定到同一个 ticker 变量（ticker.Stop），单凭 .Reset( 出现
            # 不足以证明该 ticker 被 Stop，不视为已清理。
            if not re.search(r'\b' + re.escape(var) + r'\.Stop\s*\(', content, re.IGNORECASE):
                result.add(line_no)
        return result
    if risk_id == "AGENT-SEC-52":
        result = set()
        for gm in re.finditer(r'go\s+func\s*\([^)]*\)\s*\{', content, re.IGNORECASE):
            # 用配平花括号解析 goroutine 函数体，避免非贪婪到首个 '}' 提前截断。
            depth = 0
            idx = gm.end() - 1  # 指向 goroutine 体起始 '{'
            while idx < len(content):
                if content[idx] == '{':
                    depth += 1
                elif content[idx] == '}':
                    depth -= 1
                    if depth == 0:
                        break
                idx += 1
            body = content[gm.start():idx]
            if re.search(r'(?:WriteFile|WriteFileByString|WriteFileByBytes|WriteAt|os\.Create|os\.OpenFile)', body):
                result.add(content[:gm.start()].count("\n") + 1)
        return result
    if risk_id == "AGENT-SEC-53":
        return {content[:m.start()].count("\n") + 1 for m in _SEC53_WRITE_RE.finditer(content)}
    if risk_id == "AGENT-SEC-55":
        result = set()
        for m in re.finditer(
                r'json\.Marshal\s*\(\s*(?:req|body|payload|param)[a-zA-Z0-9_]*\s*\)',
                content, re.IGNORECASE):
            func_area = content[:m.start()]
            # 定位 json.Marshal 所在函数：普通 Go 函数 func Name( 与 receiver
            # 方法 func (s *Server) Name( 均匹配，receiver 段不包含嵌套括号。
            fm = list(re.finditer(r'\bfunc\s+(?:\([^)]*\)\s*)?[A-Za-z_][\w]*\s*\(', func_area, re.IGNORECASE))
            if not fm:
                continue
            # 定位 json.Marshal 所在函数并配平到函数体结束，插件执行证据须与其绑定。
            last_func = fm[-1]
            open_idx = func_area.find('{', last_func.start())
            if open_idx == -1:
                continue
            depth = 0
            idx = open_idx
            while idx < len(content):
                if content[idx] == '{':
                    depth += 1
                elif content[idx] == '}':
                    depth -= 1
                    if depth == 0:
                        break
                idx += 1
            func_body = content[last_func.start():idx]
            # 确证同一函数内含 Go→PHP 插件执行面（ExecLambdaPhpPlugin / LambdaPool.Exec），
            # 而非文件任意处存在执行标识即认为所有 json.Marshal 都触发了插件执行。
            if re.search(r'(?:ExecLambdaPhpPlugin|LambdaPool\s*\.\s*Exec|Exec\w*Plugin)',
                         func_body, re.IGNORECASE):
                result.add(content[:m.start()].count("\n") + 1)
        return result
    if risk_id == "AGENT-SEC-61":
        # Spring 未鉴权确证：文件须为控制器（@RestController/@Controller），且
        # 无 @PreAuthorize/@Secured/@AuthenticationPrincipal 等鉴权注解，敏感路径
        # 映射（admin/delete/upload/export 等）才上报，避免把已鉴权控制器误判。
        # 先剥离 Java 注释（// 与 /* */），避免注释中提及的鉴权注解干扰判断。
        code = re.sub(r'//[^\n]*|/\*.*?\*/', '', content, flags=re.DOTALL)
        if not re.search(r'@(?:RestController|Controller)\b', code, re.IGNORECASE):
            return set()
        if re.search(
                r'@(?:PreAuthorize|Secured|AuthenticationPrincipal|EnableGlobalMethodSecurity|RequiresPermissions|RequiresAuthentication)\b',
                code, re.IGNORECASE):
            return set()
        return {content[:m.start()].count("\n") + 1
                for m in re.finditer(
                    r'@(?:Get|Post|Put|Delete|Request)Mapping\s*\([^)]*/(?:admin|manage|delete|upload|export|config|secret|user|api)',
                    content, re.IGNORECASE)}
    if risk_id == "AGENT-SEC-66":
        # Vue v-html 注入确证：绑定表达式含用户数据字段（props./item./msg./record./
        # tplInfo./rc./content/description/instructions/answer/question/html 等）且
        # 未经过 escapeHTML/sanitize/DOMPurify 净化才上报；静态文本（t('...')）与
        # 已净化渲染不报。同时识别单/双引号 v-html 绑定（v-html='item.content'）。
        result = set()
        for m in re.finditer(r'''v-html\s*=\s*(?:"([^"]*)"|'([^']*)')''', content, re.IGNORECASE):
            expr = m.group(1) if m.group(1) is not None else m.group(2)
            if re.search(r'escapeHTML|sanitize|DOMPurify|xss|purify', expr, re.IGNORECASE):
                continue
            if re.search(
                    r'(?:props|item|record|msg|tplInfo|rc|row|data)\.'
                    r'|(?:content|description|instructions|answer|question|html|text)\b',
                    expr, re.IGNORECASE):
                result.add(content[:m.start()].count("\n") + 1)
        return result
    if risk_id == "AGENT-SEC-67":
        # token 拼 URL 确证：token 插值拼 URL 且文件内存在 window.open/location 发送
        # 动作才上报；排除同源硬编码路径（模板以 / 开头，如 /manage/...?token=${}，
        # 属常规下载鉴权），避免把 13 处同源下载 URL 全量误报。
        if not re.search(r'window\.open\s*\(|location\.(?:href|assign)|window\.location',
                         content, re.IGNORECASE):
            return set()
        result = set()
        for i, line in enumerate(content.splitlines(), 1):
            if not re.search(r'token\s*=\s*\$\{|[?&]token=\$\{', line, re.IGNORECASE):
                continue
            if re.search(r'`\s*/', line):
                continue
            result.add(i)
        return result
    if risk_id == "AGENT-SEC-68":
        # Node HTTP 服务端无鉴权确证：文件含 HTTP 服务端（createServer/express 等）+
        # 敏感 API 路由 + 无鉴权校验（401/authorization/bearer/jwt/apiKey 等）才上报。
        # 仅出现 session 参数名不算鉴权（session 可能只是会话 ID 查询参数）。
        # 先剥离注释，避免注释中提及鉴权词干扰判断。
        if not re.search(r'createServer\s*\(|express\s*\(|http\.createServer',
                         content, re.IGNORECASE):
            return set()
        code = re.sub(r'//[^\n]*|/\*.*?\*/', '', content, flags=re.DOTALL)
        if re.search(
                r'\b401\b|authorization|api[_-]?key|bearer\s|jwt|verifyToken|checkAuth|'
                r'requireAuth|isAuthenticated|authMiddleware',
                code, re.IGNORECASE):
            return set()
        return {content[:m.start()].count("\n") + 1
                for m in re.finditer(
                    r"url\.pathname\s*===?\s*['\"]/api/(?:messages|agent|config|uploads|admin|user|users|delete|stop|start|exec|shell|file|files)",
                    content, re.IGNORECASE)}
    return set()


def _crosslang_ssrf_signal_lines(content: str, hit_re: re.Pattern) -> set:
    """返回命中行号（1-based），仅当命中 URL 构造/getenv 的行后一段窗口内（同一
    调用链/同函数附近）确实存在出站 HTTP 客户端 sink 调用。无 sink 的孤立 URL 拼接
    或配置读取不构成 SSRF，不返回该行，避免向 OWASP/pipeline 上游传播误报。
    """
    sink_re = re.compile(
        r'(?:curl_exec|curl_init|file_get_contents|new\s+Client\b|->\s*request\s*\(|'
        r'->\s*send\s*\(|Http\s*Client|GuzzleHttp)',
        re.IGNORECASE)
    lines = content.splitlines()
    result = set()
    for m in hit_re.finditer(content):
        line_no = content[:m.start()].count("\n") + 1
        # line_no 为 1-based，需转成 0-based 起点再取窗口，否则漏掉命中行本身
        #（命中行与 sink 同行时 sink 落在被跳过的 index 上，判断会漏报）。
        start = line_no - 1
        window = "\n".join(lines[start: start + 60])
        if sink_re.search(window):
            result.add(line_no)
    return result


def _scan_path_traversal_ast(filepath: str, content: str,
                             project: "object | None" = None) -> List[AgentSecurityRisk]:
    """AST 级路径穿越污点判定（替代「动态段 + IO sink」的潜在面判据）。

    旧判据只看「os.path.join 的段引用了函数参数」且「函数体有 IO sink」，
    回答不了动态值是否来自不可信输入，于是把库函数里由调用方传入的普通
    参数一律判 high。现在交给 path_taint 做源→传播→汇的可达性判定：

    - 源是 HTTP 参数/body/headers/query、argv、环境变量、上传文件名、
      被读文件内容（同文件函数传参可追 1–2 跳）；
    - 汇是 open / Path.* / os.remove|rename / shutil.* / send_file；
    - 源可达且无 basename/前缀校验/固定枚举 → high；有校验或来源未证 → low；
    - 纯静态拼接不产生条目。

    返回的条目仍用 AGENT-SEC-PT / path_traversal，保证报告口径不变。
    """
    risks: List[AgentSecurityRisk] = []
    cross = project.facts_for(filepath, content) if project is not None else None
    result = analyze_python(content, filepath, cross)
    source_lines = content.splitlines()
    for finding in result.findings:
        line_no = finding.line
        line_content = source_lines[line_no - 1].strip()[:150] \
            if 0 < line_no <= len(source_lines) else ""
        risks.append(AgentSecurityRisk(
            risk_id="AGENT-SEC-PT",
            risk_name="路径穿越",
            category="path_traversal",
            severity=finding.severity,
            file_path=filepath,
            line_number=line_no,
            line_content=line_content,
            detail=finding.detail,
            suggestion=(
                "对不可信输入做 basename/白名单归一化，或 resolve 后校验"
                "绝对路径位于允许根目录内；纯静态拼接无需处理"
            ),
        ))
    return risks


def _expr_references_params(expr, params: Set[str], local_assigns: dict,
                            _seen: "Set[str] | None" = None) -> bool:
    """判断表达式是否（直接或经赋值链）引用函数参数。"""
    if expr is None:
        return False
    if _seen is None:
        _seen = set()
    if any(isinstance(n, ast.Name) and n.id in params for n in ast.walk(expr)):
        return True
    for n in ast.walk(expr):
        if isinstance(n, ast.Name) and n.id in local_assigns and n.id not in _seen:
            _seen.add(n.id)
            if _expr_references_params(local_assigns[n.id], params, local_assigns, _seen):
                return True
    return False


def _scan_param_shadow(filepath: str, content: str) -> List[AgentSecurityRisk]:
    """AST 级扫描单个文件：检测函数参数被配置读取静默覆盖。"""
    risks: List[AgentSecurityRisk] = []
    try:
        tree = ast.parse(content)
    except SyntaxError:
        return risks
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            risks.extend(_scan_function_param_shadow(node, filepath, content))
    return risks


def _scan_function_param_shadow(node, filepath: str, content: str) -> List[AgentSecurityRisk]:
    """检测单个函数：参数是否被同名配置读取覆盖。"""
    risks: List[AgentSecurityRisk] = []
    params: Set[str] = {a.arg for a in node.args.args}
    params |= {a.arg for a in node.args.kwonlyargs}
    if node.args.vararg:
        params.add(node.args.vararg.arg)
    if node.args.kwarg:
        params.add(node.args.kwarg.arg)
    if not params:
        return risks

    source_lines = content.splitlines()
    for stmt in _iter_body_assigns(node.body):
        target = None
        value = None
        if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1:
            target = stmt.targets[0]
            value = stmt.value
        elif isinstance(stmt, ast.AnnAssign) and stmt.value is not None:
            target = stmt.target
            value = stmt.value
        if not isinstance(target, ast.Name) or target.id not in params:
            continue
        param = target.id

        # 排除 RHS 引用参数本身的兜底 + 配置覆盖判定，统一收敛到 _match_param_shadow
        match = _match_param_shadow(param, value)
        if not match:
            continue

        line_no = getattr(stmt, "lineno", 0)
        line_content = source_lines[line_no - 1].strip()[:150] if 0 < line_no <= len(source_lines) else ""
        risks.append(AgentSecurityRisk(
            risk_id="AGENT-SEC-27",
            risk_name="参数透传失效（被配置静默覆盖）",
            category="param_shadow",
            severity="medium",
            file_path=filepath,
            line_number=line_no,
            line_content=line_content,
            detail=(
                f"函数参数「{param}」从未使用，函数体从配置容器「{match}」读取配置值"
                f"（key 与参数同名或语义相关），调用方传入的实参被静默忽略。"
                f"父代理会基于错误前提做判断（如误以为派了某模型）。"
            ),
            suggestion=(
                f"要么删除未生效的参数「{param}」，要么让函数体真正使用参数值；"
                f"若确需配置优先，应显式声明优先级并在调用处提示参数被忽略，禁止静默覆盖。"
            ),
        ))
    return risks


def _match_param_shadow(param: str, value):
    """若参数被同名的配置容器读取静默覆盖，返回容器名；否则返回 None。

    排除 RHS 引用参数本身的合理兜底（如 `x = x or config["x"]` 的默认值兜底），
    避免把「参数 = 参数 or 配置默认」这一常规模式误判为覆盖。
    """
    if value is None:
        return None
    if _contains_name(value, param):
        return None
    return _match_config_shadow(value, param)


def _iter_body_assigns(body) -> List[ast.AST]:
    """深度遍历函数体，收集赋值语句，跳过嵌套函数/类定义子树（避免作用域混淆）。"""
    assigns: List[ast.AST] = []

    def walk_list(items):
        for item in items:
            if isinstance(item, ast.AST):
                walk(item)

    def walk(item: ast.AST):
        if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef)):
            return
        if isinstance(item, (ast.Assign, ast.AnnAssign)):
            assigns.append(item)
            return
        walk_list(list(ast.iter_child_nodes(item)))

    walk_list(body)
    return assigns


def _contains_name(value, name: str) -> bool:
    """判断 AST 子树中是否引用了指定变量名。"""
    if value is None:
        return False
    return any(isinstance(n, ast.Name) and n.id == name for n in ast.walk(value))


# 配置读取方法名（Call 形态 func.attr 命中即视为从配置容器读取值）
_CONFIG_READ_METHODS = frozenset({
    "get", "getenv", "read", "config_read", "get_config", "read_config",
    "load_config", "get_setting", "get_param", "get_value", "fetch_config",
})
# 强配置读取方法：方法名本身即表明配置读取语义，容器名可放宽
# （如 db.config_read("default_password")，容器 db 不含 config 特征）
_STRONG_CONFIG_READ_METHODS = frozenset({
    "config_read", "get_config", "read_config", "load_config",
    "get_setting", "get_param", "get_value", "fetch_config",
})


def _key_matches_param(key: str, param: str) -> bool:
    """判断配置 key 与参数名是否语义相关（同名或参数名为 key 后缀）。

    放宽"key 与参数同名"的严格要求：`db.config_read("default_password")`
    覆盖参数 `password` 时，key 含参数名作为后缀（default_password 的
    后缀是 password），视为同一语义字段的配置覆盖。
    """
    if not key or not param:
        return False
    if key == param:
        return True
    return key.endswith(param)


def _match_config_shadow(value, param: str):
    """判断 value 是否为「从配置容器读取同名参数」的表达式，命中返回容器标识，否则返回 None。

    匹配三种形态：
      - container["param"]          （Subscript）
      - container.param            （Attribute）
      - container.get("param")     （Call，含 os.environ.get / self.config.get）
    容器名需含配置来源特征（config/cred/settings/env/...），且 key/属性与参数
    同名或语义相关（参数名为 key 后缀）。强配置读取方法（config_read 等）本身
    即表明配置读取语义，容器名可放宽。容器名从 Name 或 Attribute 链取叶子名：
    self.config → config、os.environ → environ。
    """
    if isinstance(value, ast.Subscript):
        base = value.value
        key = None
        sl = value.slice
        if isinstance(sl, ast.Constant) and isinstance(sl.value, str):
            key = sl.value
        elif getattr(ast, 'Str', None) is not None and isinstance(sl, ast.Str):
            key = sl.s
        container = _container_leaf_name(base)
        if container and _key_matches_param(key, param) and _is_config_container(container):
            return container
    elif isinstance(value, ast.Attribute):
        base = value.value
        container = _container_leaf_name(base)
        if container and value.attr == param and _is_config_container(container):
            return container
    elif isinstance(value, ast.Call):
        func = value.func
        if isinstance(func, ast.Attribute):
            base = func.value
            container = _container_leaf_name(base)
            method = func.attr.lower()
            if method in _CONFIG_READ_METHODS:
                if value.args and isinstance(value.args[0], ast.Constant) \
                        and isinstance(value.args[0].value, str) \
                        and _key_matches_param(value.args[0].value, param):
                    # 强配置读取方法（config_read 等）容器判定放宽；通用读取
                    # 方法（get/getenv/read）仍要求容器名含配置来源特征
                    if method in _STRONG_CONFIG_READ_METHODS or _is_config_container(container):
                        return container
    return None


def _container_leaf_name(base) -> str:
    """从 Name 或 Attribute 链中提取容器叶子名。
    config → config; os.environ → environ; self.config → config; cfg.sub → sub
    """
    if isinstance(base, ast.Name):
        return base.id
    if isinstance(base, ast.Attribute):
        return base.attr
    return ""


def _is_config_container(name: str) -> bool:
    """判断变量名是否命中配置来源容器特征（config/cred/settings/env/...）。"""
    n = name.lower()
    return any(h in n for h in CONFIG_CONTAINER_HINTS)


def _check_resilience_gaps(project_path: str) -> List[AgentSecurityRisk]:
    """检查防御层级韧性缺口 —— 检测缺失的防御模式
    
    与逐行扫描不同，这是项目级检查：扫描所有 .py 文件，判断每种防御模式是否存在。
    如果某种防御模式在整个项目中都没有找到，则生成一个缺口风险。
    """
    risks = []

    # 收集所有 Python 文件内容
    all_content = ""
    for root, dirs, files in os.walk(project_path):
        dirs[:] = [d for d in dirs if not d.startswith(".") and d not in EXCLUDE_DIRS]
        for f in files:
            if not f.endswith(".py"):
                continue
            try:
                with open(os.path.join(root, f), "r", encoding="utf-8", errors="ignore") as fh:
                    all_content += fh.read() + "\n"
            except (OSError, IOError):
                continue
    
    if not all_content.strip():
        return risks

    # 缺陷 11：LLM 韧性缺口检查的前提是"项目确实调用 LLM"。
    # 若项目不含任何 LLM 调用信号（import openai/anthropic、completions.create、
    # chat.completions 等），则"缺少重试退避/模型回退/上下文截断"等缺口是无依据的
    # 误报，应跳过，避免对非 LLM 项目污染审计结论。
    LLM_SIGNAL = re.compile(
        r'\b(?:chat\.completions|completions\.create|chat_completions|'
        r'LLMRegistry|ModelRegistry)\b|'
        r'\bimport\s+(?:openai|anthropic)\b|'
        r'\bfrom\s+(?:openai|anthropic)\b|'
        r'\b(?:openai|anthropic)\.(?:OpenAI|AsyncOpenAI|Client|Anthropic)\b',
        re.IGNORECASE)
    has_llm = bool(LLM_SIGNAL.search(all_content))
    # 仅当项目使用 LLM 时才检查的 LLM 强相关韧性缺口
    LLM_ONLY_GAP_IDS = {
        "AGENT-RESILIENCE-01", "AGENT-RESILIENCE-02",
        "AGENT-RESILIENCE-03", "AGENT-RESILIENCE-04",
    }
    if not has_llm:
        logger.info(
            "[AgentSecurityAudit] 项目未检测到 LLM 调用信号，跳过 LLM 韧性缺口检查"
            "（避免对非 LLM 项目误报缺少重试退避等）")

    # 适用性门：这套缺口规则是给 Python AI 服务用的（asyncio/StreamingResponse/
    # AsyncPostgresSaver/structlog）。Node/DSH 插件即使带几个 .py 辅助脚本，也不该
    # 按 Python LLM 服务模板要求这些；无 LLM 调用信号时同样整体跳过。
    _py_manifests = ("requirements.txt", "pyproject.toml", "setup.py", "setup.cfg", "Pipfile")
    _is_node_project = (
        os.path.isfile(os.path.join(project_path, "package.json"))
        and not any(os.path.isfile(os.path.join(project_path, f)) for f in _py_manifests)
    )
    if _is_node_project or not has_llm:
        logger.info(
            "[AgentSecurityAudit] 非 Python LLM 服务（Node 项目或无 LLM 调用信号），"
            "跳过 AI 服务韧性缺口检查")
        return risks

    # 对每种防御模式，检查是否在项目中存在
    for check in RESILIENCE_GAP_CHECKS:
        # 无 LLM 项目：跳过 LLM 强相关缺口
        if not has_llm and check["id"] in LLM_ONLY_GAP_IDS:
            continue
        # AGENT-RESILIENCE-07 连接池探活：只对"实际使用数据库连接池"的项目打标。
        # 精确匹配导入/调用（create_engine( / import sqlalchemy / pool_pre_ping 等），
        # 避免 sqlalchemy/psycopg 等关键词出现在注释、字符串或文档里就误触发；
        # 纯 SQLite（sqlite3 标准库，无连接池概念）等项目直接跳过，不做机械打标。
        if check["id"] == "AGENT-RESILIENCE-07":
            if not re.search(
                r'create_engine\s*\(|import\s+sqlalchemy|from\s+sqlalchemy|'
                r'import\s+(psycopg|pymysql)|mysql\.connector|import\s+asyncpg|'
                r'DBUtils|pool_pre_ping|pool_recycle',
                all_content, re.IGNORECASE
            ):
                continue
        found = False
        for pattern in check["patterns"]:
            if pattern.search(all_content):
                found = True
                break
        
        if not found:
            # 该防御模式缺失，生成缺口风险
            risks.append(AgentSecurityRisk(
                risk_id=check["id"],
                risk_name=check["name"],
                category="resilience_gap",
                severity=check["severity"],
                file_path="",  # 项目级检查，无具体文件
                line_number=0,
                line_content="",
                detail=check["detail"],
                suggestion=check["suggestion"],
            ))
    
    return risks


def _collect_call_args(lines: List[str], start_idx: int, stripped: str, from_col: int,
                       keep_parens: bool = False) -> str:
    """从调用起点提取完整括号内的参数（平衡括号匹配，支持跨行/嵌套调用）。

    从 from_col 位置起扫描，遇到 '(' 深度+1，遇到 ')' 深度-1，深度归零即返回
    括号内完整内容。若参数跨行（调用写到下一行），自动续读后续行，避免
    `[^)]*` 在第一个 ')' 提前截断导致的漏判（如 requests.get(url, timeout=compute())）。

    keep_parens=True 时保留括号字符：默认剥括号会把 `os.path.join(pc, f)` 的
    内容压成 `os.path.joinpc, f`（标识符粘连），需要按标识符解析参数时必须保留。
    """
    depth = 0
    started = False
    buf = []
    col = from_col
    idx = start_idx
    while True:
        if idx >= len(lines):
            break
        line = lines[idx] if idx == start_idx else lines[idx].strip()
        while col < len(line):
            ch = line[col]
            if not started:
                if ch == '(':
                    started = True
                    depth = 1
                    if keep_parens:
                        buf.append(ch)
                col += 1
                continue
            if ch == '(':
                depth += 1
                if keep_parens:
                    buf.append(ch)
            elif ch == ')':
                depth -= 1
                if keep_parens:
                    buf.append(ch)
                if depth == 0:
                    return "".join(buf)
            elif ch not in ("\n", "\r", "\t"):
                buf.append(ch)
            col += 1
        idx += 1
        col = 0
    return "".join(buf)


def _is_pattern_definition(line: str, risk_name: str) -> bool:
    """检查是否匹配了工具自身的检测模式定义"""
    # 匹配 AGENT-SEC- 编号（含 LMEXEC/PT/SECRET/SSRF/AUTH/DESER 等非数字后缀）
    if re.search(r'AGENT-SEC-[A-Z0-9-]+', line, re.IGNORECASE):
        return True
    # 匹配规则描述字符串（如 "检测到 DEBUG=True" 或 "检测到使用 pickle"）
    if re.search(r'["\']检测到', line):
        return True
    # 匹配规则建议字符串（如 "使用 yaml.safe_load() 替代"）
    if re.search(r'["\']使用\s.*(?:替代|替换|避免)', line):
        return True
    # 匹配安全规则的正则表达式定义行（如 re.compile(r'...')）
    if re.search(r're\.compile\(', line):
        return True
    # 匹配 CWE 映射行
    if re.search(r'CWE-\d+', line):
        return True
    # 匹配字符串字面量中引用的危险 API 名（检测器用 'pickle.loads' in line 之类
    # 字符串匹配来检测目标代码，字符串名不是真实调用，不应被自身规则误报）
    if re.search(r'["\'](?:pickle\.loads|yaml\.load|json\.loads|eval|exec|subprocess)[`"\']', line):
        return True
    return False


def _report_severity_stats(risks: List[AgentSecurityRisk]) -> dict:
    """统计各级别风险数量，并计算扣分后的安全总分与等级。"""
    counts = defaultdict(int)
    for r in risks:
        counts[r.severity] += 1
    blocker = counts["blocker"]
    critical = counts["critical"]
    high = counts["high"]
    medium = counts["medium"]
    low = counts["low"]

    # 评分
    penalty = blocker * 30 + critical * 20 + high * 10 + medium * 3 + low * 1
    score = max(0, min(100, 100 - penalty))
    grade = "A" if score >= 90 else "B" if score >= 75 else "C" if score >= 60 else "D" if score >= 40 else "F"

    return {
        "blocker": blocker,
        "critical": critical,
        "high": high,
        "medium": medium,
        "low": low,
        "score": score,
        "grade": grade,
    }


def _render_report_header(risks: List[AgentSecurityRisk], project_path: str, stats: dict) -> List[str]:
    """渲染报告头部：标题、项目信息与安全评分表。"""
    return [
        "# Agent 系统安全审计",
        "",
        f"> 项目: `{project_path}`",
        f"> 检测到 {len(risks)} 个 Agent 安全风险",
        "",
        "## 安全评分",
        "",
        "| 评分 | 等级 | 阻断 | 严重 | 高危 | 中危 | 低危 |",
        "|------|------|------|------|------|------|------|",
        f"| {stats['score']:.0f}/100 | **{stats['grade']}** | {stats['blocker']} | {stats['critical']} | {stats['high']} | {stats['medium']} | {stats['low']} |",
        "",
    ]


def _render_category_summary(by_category: "defaultdict") -> List[str]:
    """渲染"风险类别汇总"段：每类风险一行的汇总表。"""
    lines = [
        "## 风险类别汇总",
        "",
        "| 类别 | 风险数 | 最高严重性 | 说明 |",
        "|------|--------|------------|------|",
    ]

    for cat_key in CATEGORY_ORDER:
        cat_risks = by_category.get(cat_key, [])
        if not cat_risks:
            continue
        max_sev = min(cat_risks, key=lambda r: SEVERITY_ORDER.get(r.severity, 99)).severity
        sev_icon = "🔴" if max_sev in ("blocker", "critical") else "🟠" if max_sev == "high" else "🟡" if max_sev == "medium" else "⚪"
        lines.append(f"| {CATEGORY_NAMES.get(cat_key, cat_key)} | {len(cat_risks)} | {sev_icon} {max_sev} | {CATEGORY_DETAILS.get(cat_key, '')} |")

    lines.append("")
    return lines


def _render_risk_details(by_category: "defaultdict") -> List[str]:
    """渲染"详细风险列表"段：每类风险一张明细表（单类别最多列 20 条）。"""
    lines = [
        "## 详细风险列表",
        "",
    ]

    for cat_key in CATEGORY_ORDER:
        cat_risks = by_category.get(cat_key, [])
        if not cat_risks:
            continue
        lines.append(f"### {CATEGORY_NAMES.get(cat_key, cat_key)}")
        lines.append("")
        lines.append("| ID | 严重性 | 文件 | 行号 | 描述 | 建议 |")
        lines.append("|----|--------|------|------|------|------|")
        for r in cat_risks[:20]:
            sev_icon = "🔴" if r.severity in ("blocker", "critical") else "🟠" if r.severity == "high" else "🟡" if r.severity == "medium" else "⚪"
            if r.file_path:
                fname = os.path.basename(r.file_path)
                file_col = f"`{fname}`"
                line_col = str(r.line_number)
            else:
                file_col = "项目全局"
                line_col = "-"
            lines.append(
                f"| {r.risk_id} | {sev_icon} {r.severity} | {file_col} | {line_col} | "
                f"{r.risk_name}: {r.detail[:80]} | {r.suggestion[:80]} |"
            )
        if len(cat_risks) > 20:
            lines.append(f"| ... | ... | ... | ... | （还有 {len(cat_risks) - 20} 条） | ... |")
        lines.append("")

    return lines


def _render_report_footer() -> List[str]:
    """渲染报告尾部：审计方法说明与 LLM 复查提示。"""
    return [
        "---",
        "",
        "### 关于 Agent 安全审计",
        "",
        "本报告基于 OWASP Top 10 for LLM Applications 和 Agent 安全最佳实践设计。",
        "传统 SAST 工具（如 SonarQube、Snyk）主要关注代码注入和依赖漏洞，",
        "但 AI Agent 系统引入了全新的攻击面：提示注入、上下文操纵、工具滥用、自主行为等。",
        "",
        "这些风险在传统安全扫描中完全不可见，需要专门的 Agent 安全审计。",
        "",
        "*扫描由 CodeRef Agent Security Auditor 执行*\n",
        "",
        "> **LLM 复查提示**：此报告可能包含误报。审查每条结果后，调用 `coderef_cache_whitelist` 工具将误报自动加入白名单，然后重新扫描。",
    ]


def to_report(risks: List[AgentSecurityRisk], project_path: str) -> str:
    """生成 Agent 安全审计报告"""
    # 统计
    by_category = defaultdict(list)
    for r in risks:
        by_category[r.category].append(r)

    stats = _report_severity_stats(risks)
    lines = _render_report_header(risks, project_path, stats)

    if not risks:
        lines.append("✅ 未发现 Agent 安全风险。")
        return "\n".join(lines)

    lines.extend(_render_category_summary(by_category))
    lines.extend(_render_risk_details(by_category))
    lines.extend(_render_report_footer())

    return "\n".join(lines)
