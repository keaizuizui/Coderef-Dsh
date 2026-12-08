"""测试环境路由接口：分层决定「这条输入属于哪个项目」。

路由不切换已有会话。dsh 的 SessionHeader.cwd 创建即冻结，一个会话终身
属于一个 workspace；跨项目只能新开会话，所以响应用 action 表达该怎么做。


启动：
    D:/CodeRef-Dsh/yilai/pyenv/kev/Scripts/python.exe mods/route/route_server.py

接口：
    POST /route      {"text": "...", "current_project": "dev|test", "session_id": "可选"}
                     → 目标项目 + action + 命中层级 + 完整判据轨迹
    GET  /state                                  → 开关状态 + 各层启用情况
    POST /toggle     {"enabled": true|false}     → 切换测试环境开关
    POST /feedback   {"decision_id": "...", "expected": "dev"|"test"}
                     → 给历史决策补标注，供 eval 统计

为什么不直接让 Kev 做路由（2026 复盘）：
    8 条样本上调出来的阈值不是校准，是过拟合；0.8B 的概率分数也不是可信度。
    错误的落点代价很高（测试 AI 碰到源码 / 开发 AI 跑回归），所以决策权按可靠性排序：

      L0 开关      关闭 → 一律 dev，不调用任何模型
      L1 显式指令  /dev、/test、测试模式、开发模式；或灰区后的一词确认
      L2 会话归属  同一 session_id 沿用已记录的项目；归属不可变，跨项目要新会话
      L3 规则      正则打分；分差给的是启发式置信度，不是概率
      L4 主 LLM    可选，OpenAI 兼容 /chat/completions，要求严格 JSON
      L5 Kev       只在上面都判不准时问一次是非题；仍不准 → ambiguous

    规则判 dev/test 和 Kev 判 dev/test 不会合并：先命中者胜出，trace 里能看到全过程。
"""
import json
import os
import re
import sys
import time
import uuid
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")

ENV_DIR = Path(os.environ.get("DSH_TEST_ENV_DIR", "D:/CodeRef-Dsh/测试环境"))
CONFIG_PATH = ENV_DIR / "config.json"
STATE_PATH = ENV_DIR / "state.json"
LOG_PATH = ENV_DIR / "route-log.jsonl"
FEEDBACK_PATH = ENV_DIR / "route-feedback.jsonl"
PORT = int(os.environ.get("DSH_ROUTE_PORT", "8010"))

# 绕过系统代理：本机 127.0.0.1 走代理会 502（踩过一次）
_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))

QUESTION = {
    "is_test": {
        "type": "noul",
        "instructions": "Is the user asking about testing or verifying the software?",
    }
}

DEFAULT_CONFIG = {
    "kev": {
        "endpoint": "http://127.0.0.1:8009/v1/systemone",
        "model": "kev-latest",
    },
    "thresholds": {
        "dev_at_or_below": 0.35,
        "test_at_or_above": 0.45,
    },
    "routing": {
        "session_ttl_seconds": 1800,
        "explicit": {
            "/dev": "dev",
            "/test": "test",
            "开发模式": "dev",
            "测试模式": "test",
        },
        "confirmations": {
            "改代码": "dev",
            "开发": "dev",
            "前者": "dev",
            "跑测试": "test",
            "测试": "test",
            "后者": "test",
        },
        "rules": [
            {
                "route": "test",
                "weight": 3,
                "patterns": [
                    r"(?i)\b(pytest|vitest|jest|mocha|playwright)\b",
                    r"(npm|pnpm|yarn)\s+(run\s+)?test\b",
                    r"(跑|执行|运行|做).{0,8}(回归|测试|用例)",
                    r"复现",
                    r"(验证|检查).{0,8}(改动|修复|补丁|功能)",
                    r"^(跑|运行|执行|验证|复现|测)",
                ],
            },
            {
                "route": "dev",
                "weight": 3,
                "patterns": [
                    r"(?i)\b(refactor|implement|rewrite|fix|hotfix)\b",
                    r"(改|修|新增|删除|重构|实现|优化|写).{0,10}(代码|函数|逻辑|接口|脚本|模块|方法|bug|Bug|BUG)",
                    r"把.{0,40}(改|换)(成|为|回|掉)",
                    r"(改|换)(成|为|回)",
                ],
            },
            {
                "route": "dev",
                "weight": 2,
                "patterns": [
                    r"^(改|修|新增|加|写|删|重构|实现|优化|升级|替换)",
                    r"(?i)^(please\s+)?(fix|add|update|change|refactor|implement)\b",
                ],
            },
        ],
        "llm": {
            "enabled": False,
            "endpoint": "http://127.0.0.1:8009/v1/chat/completions",
            "model": "your-chat-model",
            "timeout_seconds": 10,
            "system": (
                "You route a user message to exactly one of two projects. "
                "dev = the user wants to read or change source code. "
                "test = the user wants to run tests, reproduce, or verify behavior. "
                'Reply with strict JSON only: {"project":"dev"|"test","confidence":0..1,"reason":"short"}.'
            ),
        },
        "kev_enabled": True,
        "log_path": str(LOG_PATH).replace("\\", "/"),
    },
    "dispatch": {},
}

SESSIONS = {}


def load_json(path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def save_json(path, payload):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def append_jsonl(path, payload):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(payload, ensure_ascii=False) + "\n")


def resolve_api_key(env_name):
    """解析凭据引用：进程环境 > 启动目录 .env > $DSH_HOME/.env。

    与 dsh 的凭据回退顺序一致，密钥只存一份，仓库配置里只写引用名。
    """
    if not env_name:
        return None
    value = os.environ.get(env_name)
    if value:
        return value
    home = Path(os.environ.get("DSH_HOME") or (Path.home() / ".dsh"))
    for path in (Path.cwd() / ".env", home / ".env"):
        try:
            lines = path.read_text(encoding="utf-8").splitlines()
        except OSError:
            continue
        for line in lines:
            if "=" not in line:
                continue
            key, val = line.split("=", 1)
            if key.strip() == env_name:
                return val.strip().strip('"').strip("'")
    return None


def deep_merge(base, override):
    result = dict(base)
    for key, value in override.items():
        if isinstance(value, dict) and isinstance(result.get(key), dict):
            result[key] = deep_merge(result[key], value)
        else:
            result[key] = value
    return result


def merged_config():
    return deep_merge(DEFAULT_CONFIG, load_json(CONFIG_PATH, {}))


def match_declared(text, mapping):
    """前缀匹配显式声明。斜杠命令要求词边界，避免 /test 命中 /testing。"""
    lowered = text.strip().lower()
    for phrase, route in mapping.items():
        needle = str(phrase).lower()
        if needle.startswith("/"):
            hit = lowered == needle or (
                lowered.startswith(needle)
                and (len(lowered) == len(needle) or not lowered[len(needle)].isalnum())
            )
        else:
            hit = lowered.startswith(needle)
        if hit:
            return str(phrase), route
    return None, None


LEADING_FILLERS = (
    "请帮我", "麻烦你", "麻烦", "帮我", "帮忙", "请",
    "再", "先", "接着", "然后", "顺便", "能否", "可以",
)


def strip_leading_fillers(text):
    """去掉「帮我 / 请 / 再 / 先」这类前缀，否则 ^ 锚定的规则全部失效。

    只处理句首虚词，不猜语义：剥完还判不出来，就交给 L4。
    """
    current = text.strip()
    for _ in range(3):
        for filler in LEADING_FILLERS:
            if current.startswith(filler) and len(current) > len(filler):
                current = current[len(filler):].lstrip(" ，,、")
                break
        else:
            break
    return current


def score_variant(text, rules):
    scores = {"dev": 0, "test": 0}
    matched = []
    for rule in rules:
        route = rule.get("route")
        if route not in scores:
            continue
        weight = int(rule.get("weight", 1))
        for pattern in rule.get("patterns", []):
            try:
                hit = re.search(pattern, text, re.IGNORECASE)
            except re.error:
                continue
            if hit:
                scores[route] += weight
                matched.append(f"{route}:{hit.group(0)}")
    return scores, matched


def rule_scores(text, rules):
    """原文与去前缀文本各打一次分，取信号更强的那个，避免重复计数。"""
    variants = [text]
    normalized = strip_leading_fillers(text)
    if normalized and normalized != text:
        variants.append(normalized)
    best_scores, best_matched = score_variant(variants[0], rules)
    for variant in variants[1:]:
        scores, matched = score_variant(variant, rules)
        if max(scores.values()) > max(best_scores.values()):
            best_scores, best_matched = scores, matched
    return best_scores, best_matched


def ask_kev(text, endpoint, model):
    """向 Kev 问一个是非题，返回 (p_test, latency_ms)。"""
    body = json.dumps({"state": text, "model": model, "questions": QUESTION}).encode("utf-8")
    req = urllib.request.Request(endpoint, data=body, headers={"content-type": "application/json"})
    started = time.perf_counter()
    with _OPENER.open(req, timeout=30) as response:
        payload = json.loads(response.read())
    return float(payload["answers"]["is_test"]["noul"]), (time.perf_counter() - started) * 1000


def open_with_retry(req, timeout):
    """远端网关偶发 429（SenseNova 实测遇到过），只重试一次，不掩盖其他错误。"""
    for attempt in range(2):
        try:
            return _OPENER.open(req, timeout=timeout)
        except urllib.error.HTTPError as error:
            if error.code != 429 or attempt == 1:
                raise
            time.sleep(2)


def ask_llm(text, llm):
    """可选的主 LLM 分流：要求返回严格 JSON，不做自由文本解析。"""
    body = json.dumps(
        {
            "model": llm.get("model", ""),
            "temperature": 0,
            "messages": [
                {"role": "system", "content": llm.get("system", DEFAULT_CONFIG["routing"]["llm"]["system"])},
                {"role": "user", "content": text},
            ],
        }
    ).encode("utf-8")
    headers = {"content-type": "application/json"}
    env_name = llm.get("apiKeyEnv")
    if env_name:
        api_key = resolve_api_key(env_name)
        if not api_key:
            raise ValueError(f"missing credential: {env_name}")
        headers["Authorization"] = f"Bearer {api_key}"
    req = urllib.request.Request(
        llm.get("endpoint", ""),
        data=body,
        headers=headers,
    )
    started = time.perf_counter()
    with open_with_retry(req, float(llm.get("timeout_seconds", 10))) as response:
        payload = json.loads(response.read())
    content = payload["choices"][0]["message"]["content"].strip()
    if content.startswith("```"):
        content = content.split("```", 2)[1].strip()
        if content.startswith("json"):
            content = content[4:].strip()
    answer = json.loads(content)
    project = answer.get("project", answer.get("route"))
    if project not in PROJECTS:
        raise ValueError(f"bad project from llm: {project!r}")
    confidence = max(0.0, min(1.0, float(answer.get("confidence", 0.5))))
    return project, confidence, str(answer.get("reason", "")), (time.perf_counter() - started) * 1000


PROJECTS = ("dev", "test")


def decide(text, *, config=None, state=None, sessions=None, session_id=None,
           current_project=None, expected=None):
    """决定这条输入该进哪个项目；不改变已有会话的项目归属。

    dsh 的 SessionHeader.cwd 创建即冻结，一个会话不能换 workspace。
    所以这里只回答三件事：目标项目、当前会话能不能复用、要不要新开会话。
    """
    cfg = deep_merge(DEFAULT_CONFIG, config if config is not None else load_json(CONFIG_PATH, {}))
    state = state if state is not None else load_json(STATE_PATH, {"enabled": False})
    sessions = sessions if sessions is not None else SESSIONS
    routing = cfg.get("routing", {})
    ttl = float(routing.get("session_ttl_seconds", 1800))
    now = time.time()

    bound = sessions.get(session_id) if session_id else None
    if bound and now - bound.get("at", 0) > ttl:
        sessions.pop(session_id, None)
        bound = None

    known = (bound or {}).get("project")
    active = current_project if current_project in PROJECTS else (known if known in PROJECTS else None)

    decision_id = uuid.uuid4().hex[:8]
    trace = []
    dispatch_table = cfg.get("dispatch", {})

    def render(
        project,
        source,
        reasons,
        confidence=1.0,
        basis="deterministic",
        p_test=None,
        degraded=False,
        latency_ms=None,
        clarify=None,
        bind=False,
    ):
        # 只在「会话还没有项目归属」时落账；已有归属绝不改写，对应 dsh 的不可变 cwd
        if bind and session_id and known not in PROJECTS:
            sessions[session_id] = {"project": project, "at": time.time(), "reason": source}
        elif project == "ambiguous" and session_id:
            pending = dict(bound or {})
            pending.update({"pending": True, "at": time.time()})
            sessions[session_id] = pending

        if project in PROJECTS:
            action = "create" if active is None else ("continue" if active == project else "switch_required")
        else:
            action = "ask"

        target = dispatch_table.get(project, {})
        session_project = (sessions.get(session_id) or {}).get("project") if session_id else None
        body = {
            "decision_id": decision_id,
            "project": project,
            "route": project,
            "action": action,
            "active_project": active,
            "new_session_required": action in ("create", "switch_required"),
            "source": source,
            "confidence": round(confidence, 3),
            "confidence_basis": basis,
            "reasons": reasons,
            "trace": trace,
            "p_test": p_test,
            "dispatch": dict(target),
            "switch_enabled": bool(state.get("enabled")),
            "degraded": degraded,
            "latency_ms": None if latency_ms is None else round(latency_ms),
            "session_id": session_id,
            "session_project": session_project,
            "session_bound": session_project in PROJECTS,
        }
        if clarify:
            body["clarify"] = clarify
        return body

    # L0：开关关闭时行为与加装前完全一致，连模型都不碰
    if not state.get("enabled"):
        trace.append({"layer": "switch", "result": "dev", "detail": "disabled"})
        return render("dev", "switch", ["switch:off"])

    # L1a：灰区后的一词确认（只对新会话落账，已属某项目的会话不改属）
    if session_id and (bound or {}).get("pending"):
        phrase, project = match_declared(text, routing.get("confirmations", {}))
        if project:
            trace.append({"layer": "confirm", "result": project, "detail": phrase})
            return render(project, "confirm", [f"confirm:{phrase}"], bind=True)

    # L1b：显式声明项目。跨项目时只能新开会话，不能改当前会话的归属
    phrase, project = match_declared(text, routing.get("explicit", {}))
    if project:
        trace.append({"layer": "explicit", "result": project, "detail": phrase})
        return render(project, "explicit", [f"explicit:{phrase}"], bind=True)

    # L2：会话已有项目归属，沿用它。规则和模型都不改归属
    if known in PROJECTS:
        bound.pop("pending", None)
        trace.append({"layer": "session", "result": known, "detail": bound.get("reason", "")})
        return render(known, "session", [f"session:{bound.get('reason', '')}"])

    # L3：确定性规则打分。同分不硬选边，留给后面的语义层
    scores, matched = rule_scores(text, routing.get("rules", []))
    trace.append({"layer": "rules", "result": scores, "detail": matched})
    if scores["dev"] != scores["test"] and max(scores.values()) > 0:
        route = "test" if scores["test"] > scores["dev"] else "dev"
        margin = abs(scores["test"] - scores["dev"])
        confidence = min(0.9, 0.5 + 0.1 * margin)
        return render(route, "rules", matched[:6], confidence, basis="heuristic")

    # L4：主 LLM 的结构化判断（默认关闭；打开后能读多轮上下文）
    llm = routing.get("llm", {})
    if llm.get("enabled"):
        try:
            project, confidence, reason, latency_ms = ask_llm(text, llm)
            trace.append({"layer": "llm", "result": project, "detail": reason})
            return render(
                project,
                "llm",
                [f"llm:{reason}"],
                confidence,
                basis="model",
                latency_ms=latency_ms,
            )
        except Exception as error:
            trace.append({"layer": "llm", "result": "unavailable", "detail": type(error).__name__})

    # L5：Kev 只做仲裁。判不准就追问，不硬选边
    clarify = "自动判断没把握：这条要进开发项目还是测试项目？回「开发」或「测试」；跨项目会新开会话。"
    if routing.get("kev_enabled", True):
        kev = cfg.get("kev", {})
        try:
            p_test, latency_ms = ask_kev(text, kev.get("endpoint", ""), kev.get("model", ""))
            thresholds = cfg.get("thresholds", {})
            high = float(thresholds.get("test_at_or_above", 0.6))
            low = float(thresholds.get("dev_at_or_below", 0.4))
            trace.append({"layer": "kev", "result": round(p_test, 3), "detail": f"{low}~{high}"})
            if p_test >= high:
                return render("test", "kev", ["kev:noul"], p_test, basis="model-uncalibrated",
                              p_test=p_test, latency_ms=latency_ms)
            if p_test <= low:
                return render("dev", "kev", ["kev:noul"], 1.0 - p_test, basis="model-uncalibrated",
                              p_test=p_test, latency_ms=latency_ms)
        except Exception as error:
            trace.append({"layer": "kev", "result": "unavailable", "detail": type(error).__name__})
            return render("ambiguous", "fallback", [f"kev:unavailable:{type(error).__name__}"],
                          degraded=True, clarify=clarify)

    trace.append({"layer": "fallback", "result": "ambiguous", "detail": "no layer decided"})
    return render("ambiguous", "fallback", ["no-layer-decided"], clarify=clarify)


class Handler(BaseHTTPRequestHandler):
    server_version = "dsh-route/2.0"

    def _send(self, code, payload):
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _read_json(self):
        length = int(self.headers.get("content-length") or 0)
        if not length:
            return {}
        return json.loads(self.rfile.read(length) or b"{}")

    def do_GET(self):
        if self.path.split("?")[0] == "/state":
            routing = merged_config().get("routing", {})
            self._send(200, {
                "state": load_json(STATE_PATH, {"enabled": False}),
                "env_dir": str(ENV_DIR),
                "layers": {
                    "llm": bool(routing.get("llm", {}).get("enabled")),
                    "kev": bool(routing.get("kev_enabled", True)),
                    "rules": len(routing.get("rules", [])),
                },
                "active_sessions": len(SESSIONS),
            })
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):
        path = self.path.split("?")[0]
        try:
            body = self._read_json()
        except ValueError:
            self._send(400, {"error": "invalid json"})
            return

        if path == "/route":
            text = str(body.get("text", "")).strip()
            if not text:
                self._send(400, {"error": "text is required"})
                return
            session_id = body.get("session_id")
            session_id = str(session_id) if session_id else None
            current_project = body.get("current_project")
            current_project = current_project if current_project in PROJECTS else None
            expected = body.get("expected")
            expected = str(expected) if expected in ("dev", "test") else None
            result = decide(
                text,
                session_id=session_id,
                current_project=current_project,
                expected=expected,
            )
            routing = merged_config().get("routing", {})
            append_jsonl(routing.get("log_path", LOG_PATH), {
                "decision_id": result["decision_id"],
                "ts": time.strftime("%Y-%m-%dT%H:%M:%S"),
                "text": text,
                "project": result["project"],
                "action": result["action"],
                "active_project": result["active_project"],
                "source": result["source"],
                "confidence": result["confidence"],
                "expected": expected,
                "trace": result["trace"],
            })
            self._send(200, result)
        elif path == "/toggle":
            enabled = bool(body.get("enabled"))
            state = load_json(STATE_PATH, {})
            state["enabled"] = enabled
            state["updated_at"] = time.strftime("%Y-%m-%dT%H:%M:%S")
            save_json(STATE_PATH, state)
            self._send(200, {"state": state})
        elif path == "/feedback":
            decision_id = str(body.get("decision_id", ""))
            expected = body.get("expected")
            if not decision_id or expected not in ("dev", "test"):
                self._send(400, {"error": "decision_id and expected(dev|test) are required"})
                return
            append_jsonl(FEEDBACK_PATH, {
                "decision_id": decision_id,
                "ts": time.strftime("%Y-%m-%dT%H:%M:%S"),
                "expected": expected,
            })
            self._send(200, {"ok": True})
        else:
            self._send(404, {"error": "not found"})

    def log_message(self, fmt, *args):
        sys.stderr.write("[route] " + (fmt % args) + "\n")


def main():
    ENV_DIR.mkdir(parents=True, exist_ok=True)
    if not STATE_PATH.exists():
        save_json(STATE_PATH, {"enabled": False})
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"dsh-route listening on http://127.0.0.1:{PORT} (env={ENV_DIR})")
    server.serve_forever()


if __name__ == "__main__":
    main()
