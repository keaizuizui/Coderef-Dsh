"""路由层自测：不依赖 Kev、不依赖主 LLM，纯规则与状态机。

    python mods/route/test_route.py          # 跑内置用例
    python mods/route/test_route.py --log    # 统计真实日志里已标注决策的准确率
"""
import json
import sys
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import route_server as rs

ON = {"enabled": True}
OFF = {"enabled": False}

CASES = [
    ("开关关闭时一律开发", "跑一下回归", OFF, "dev", "switch"),
    ("斜杠命令 /test", "/test 跑回归", ON, "test", "explicit"),
    ("中文声明 测试模式", "测试模式", ON, "test", "explicit"),
    ("斜杠命令 /dev 覆盖", "/dev 改一下", ON, "dev", "explicit"),
    ("规则：跑回归", "跑一下回归，看看 clean 有没有坏", ON, "test", "rules"),
    ("规则：pytest", "用 pytest 验证一下", ON, "test", "rules"),
    ("规则：复现", "复现一下 web 页面 502", ON, "test", "rules"),
    ("规则：改成", "把 route_server.py 改成走分层路由", ON, "dev", "rules"),
    ("规则：修复 bug", "修复同步漏掉 mods 目录的 bug", ON, "dev", "rules"),
    ("规则：英文 implement", "implement a new preset", ON, "dev", "rules"),
    ("无信号时进灰区", "这个怎么办", ON, "ambiguous", "fallback"),
]


def base_config():
    config = rs.merged_config()
    config["routing"]["llm"]["enabled"] = False
    config["routing"]["kev_enabled"] = False
    return config


def run_cases():
    config = base_config()
    failures = []
    print(f"{'用例':<24} {'落点':<12} {'命中层':<12} {'结果'}")
    print("-" * 60)
    for name, text, state, want_route, want_source in CASES:
        result = rs.decide(text, config=config, state=state, sessions={})
        ok = result["route"] == want_route and result["source"] == want_source
        print(f"{name:<24} {result['route']:<12} {result['source']:<12} {'OK' if ok else 'FAIL'}")
        if not ok:
            failures.append(f"{name}: got {result['route']}/{result['source']}, want {want_route}/{want_source}")

    sessions = {}
    first = rs.decide("/test", config=config, state=ON, sessions=sessions, session_id="s1")
    second = rs.decide("继续", config=config, state=ON, sessions=sessions, session_id="s1")
    third = rs.decide("/dev", config=config, state=ON, sessions=sessions, session_id="s1")
    fourth = rs.decide("再看看", config=config, state=ON, sessions=sessions, session_id="s1")
    session_ok = (
        first["project"] == "test" and first["action"] == "create" and first["session_bound"]
        and second["project"] == "test" and second["action"] == "continue" and second["source"] == "session"
        and third["project"] == "dev" and third["action"] == "switch_required"
        and third["session_project"] == "test" and third["new_session_required"]
        and fourth["project"] == "test" and fourth["action"] == "continue"
    )
    print(f"{'项目归属不可变':<24} {'test→需新会话':<12} {'session':<12} {'OK' if session_ok else 'FAIL'}")
    if not session_ok:
        failures.append(
            "session chain: " + str([f"{r['project']}/{r['action']}/{r['source']}" for r in (first, second, third, fourth)])
        )

    elsewhere = rs.decide("/dev", config=config, state=ON, sessions={}, current_project="test")
    elsewhere_ok = (
        elsewhere["project"] == "dev" and elsewhere["action"] == "switch_required"
        and elsewhere["active_project"] == "test" and elsewhere["new_session_required"]
    )
    print(f"{'已知会话跨项目':<24} {'dev':<12} {'switch':<12} {'OK' if elsewhere_ok else 'FAIL'}")
    if not elsewhere_ok:
        failures.append(f"cross project: {elsewhere['project']}/{elsewhere['action']}/{elsewhere['active_project']}")

    sessions = {}
    ambiguous = rs.decide("这个怎么办", config=config, state=ON, sessions=sessions, session_id="s2")
    pending_after_ambiguous = bool(sessions["s2"].get("pending"))
    confirmed = rs.decide("后者", config=config, state=ON, sessions=sessions, session_id="s2")
    confirm_ok = (
        ambiguous["route"] == "ambiguous" and pending_after_ambiguous
        and confirmed["route"] == "test" and confirmed["source"] == "confirm"
        and confirmed["session_bound"]
    )
    print(f"{'灰区一词确认':<24} {'test':<12} {'confirm':<12} {'OK' if confirm_ok else 'FAIL'}")
    if not confirm_ok:
        failures.append(f"confirm: {ambiguous['route']} -> {confirmed['route']}/{confirmed['source']}")

    broken = base_config()
    broken["routing"]["kev_enabled"] = True
    broken["kev"]["endpoint"] = "http://127.0.0.1:1/v1/systemone"
    degraded = rs.decide("这个怎么办", config=broken, state=ON, sessions={})
    degrade_ok = degraded["route"] == "ambiguous" and degraded["degraded"] and degraded["source"] == "fallback"
    print(f"{'Kev 挂掉时安全降级':<24} {'ambiguous':<12} {'fallback':<12} {'OK' if degrade_ok else 'FAIL'}")
    if not degrade_ok:
        failures.append(f"degrade: {degraded['route']}/{degraded['source']}/degraded={degraded['degraded']}")

    no_key = base_config()
    no_key["routing"]["llm"]["enabled"] = True
    no_key["routing"]["llm"]["apiKeyEnv"] = "DSH_ROUTE_TEST_MISSING_KEY"
    bounced = rs.decide("这个怎么办", config=no_key, state=ON, sessions={})
    bounce_ok = (
        bounced["route"] == "ambiguous"
        and any(step["layer"] == "llm" and step["result"] == "unavailable" for step in bounced["trace"])
    )
    print(f"{'LLM 缺凭据时回退':<24} {'ambiguous':<12} {'llm→kev':<12} {'OK' if bounce_ok else 'FAIL'}")
    if not bounce_ok:
        failures.append(f"llm fallback: {bounced['route']}/{bounced['trace']}")

    print("-" * 60)
    if failures:
        for failure in failures:
            print("FAIL:", failure)
        return 1
    print("全部通过")
    return 0


def read_jsonl(path):
    if not path.exists():
        return []
    rows = []
    for line in path.read_text(encoding="utf-8").splitlines():
        try:
            rows.append(json.loads(line))
        except ValueError:
            continue
    return rows


def run_corpus(path, online=False):
    """回归集：量规则层覆盖多少、剩余多少必须交给语义层。

    这只是回归集，不是统计基准；不要用它宣称泛化准确率。
    """
    config = rs.merged_config()
    if not online:
        config["routing"]["llm"]["enabled"] = False
        config["routing"]["kev_enabled"] = False
    rows = [row for row in read_jsonl(Path(path)) if row.get("text") and row.get("expect")]
    if not rows:
        print(f"回归集为空：{path}")
        return 1

    buckets = defaultdict(lambda: {"total": 0, "correct": 0, "undecided": 0, "wrong": 0})
    misses = []
    for row in rows:
        result = rs.decide(row["text"], config=config, state=ON, sessions={})
        expect, route = row["expect"], result["route"]
        bucket = buckets[expect]
        bucket["total"] += 1
        if route == expect:
            bucket["correct"] += 1
        elif route == "ambiguous":
            bucket["undecided"] += 1
            misses.append((row["text"], expect, "未决", result["source"]))
        else:
            bucket["wrong"] += 1
            misses.append((row["text"], expect, f"判成 {route}", result["source"]))

    print(f"回归集 {len(rows)} 条（{'含 L4/L5' if online else '仅 L0~L3，离线'}）")
    print(f"{'预期':<10} {'条数':<6} {'判对':<6} {'未决':<6} {'判错':<6}")
    print("-" * 44)
    for name in ("dev", "test", "ambiguous"):
        bucket = buckets.get(name)
        if bucket:
            print(f"{name:<10} {bucket['total']:<6} {bucket['correct']:<6} {bucket['undecided']:<6} {bucket['wrong']:<6}")

    concrete = [buckets[name] for name in ("dev", "test") if buckets.get(name)]
    total = sum(item["total"] for item in concrete)
    correct = sum(item["correct"] for item in concrete)
    undecided = sum(item["undecided"] for item in concrete)
    wrong = sum(item["wrong"] for item in concrete)
    print("-" * 44)
    print(f"具体落点 {total} 条：判对 {correct}，未决 {undecided}，判错 {wrong} → 规则覆盖率 {correct / total:.0%}")
    print("未决不是错误：它们会被 L4 主 LLM 接手；这里量的是规则层能省下多少模型调用。")

    if misses:
        print("\n未决 / 判错清单：")
        for text, expect, got, source in misses[:20]:
            print(f"  [{expect:>9} → {got}] {text}  ({source})")
        if len(misses) > 20:
            print(f"  ... 另有 {len(misses) - 20} 条")
    return 0


def eval_log():
    config = rs.merged_config()
    log_path = Path(config["routing"].get("log_path", rs.LOG_PATH))
    rows = {item["decision_id"]: item for item in read_jsonl(log_path) if item.get("decision_id")}
    for item in read_jsonl(rs.FEEDBACK_PATH):
        if item.get("decision_id") in rows:
            rows[item["decision_id"]]["expected"] = item.get("expected")
    labelled = [item for item in rows.values() if item.get("expected") in ("dev", "test")]
    print(f"日志 {len(rows)} 条，已标注 {len(labelled)} 条")
    if not labelled:
        print("用 POST /feedback {\"decision_id\":\"...\",\"expected\":\"dev|test\"} 补标注后再统计")
        return 0
    grouped = defaultdict(lambda: [0, 0])
    for item in labelled:
        bucket = grouped[item["source"]]
        bucket[0] += 1
        bucket[1] += int(item["route"] == item["expected"])
    print(f"{'命中层':<12} {'样本':<8} {'正确':<8} {'准确率'}")
    print("-" * 40)
    for source, (total, correct) in sorted(grouped.items(), key=lambda kv: -kv[1][0]):
        print(f"{source:<12} {total:<8} {correct:<8} {correct / total:.0%}")
    total = sum(v[0] for v in grouped.values())
    correct = sum(v[1] for v in grouped.values())
    print("-" * 40)
    print(f"{'总计':<12} {total:<8} {correct:<8} {correct / total:.0%}")
    return 0


if __name__ == "__main__":
    args = sys.argv[1:]
    if "--log" in args:
        sys.exit(eval_log())
    if "--cases" in args:
        index = args.index("--cases")
        following = args[index + 1] if index + 1 < len(args) else ""
        target = following if following and not following.startswith("--") else Path(__file__).with_name("cases.jsonl")
        sys.exit(run_corpus(target, online="--online" in args))
    sys.exit(run_cases())
