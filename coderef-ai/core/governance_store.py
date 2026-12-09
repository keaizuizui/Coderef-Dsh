# -*- coding: utf-8 -*-
"""
GovernanceStore v1.0 —— CodeRef 5.1 架构治理运营库

把"定期体检"从单次扫描升级为可追踪、可回顾、可自动化的治理循环。
本模块承载治理运营状态的持久层（SQLite），借鉴 plane 项目管理模型：

  HealthCycle（体检周期）  → plane 的 Cycle
  GovernanceIssue（治理工作项）→ plane 的 Work Item / Issue
  状态机 Detected→Confirmed→Fixing→Verified→Archived/Rejected → plane 的 Workflow State
  IssueEvent（活动日志）  → plane 的 Activity Log

存储位置：<project>/.coderef/governance.db（随项目进 git，作为决策资产）。
与知识图谱（cache/kg/，扫描产物）职责分离，治理库持续累积、图谱每次重建。
"""

import os, json, uuid, sqlite3
from datetime import datetime
from typing import Dict, List, Optional, Any, Tuple
from contextlib import contextmanager

from loguru import logger


# ═══════════════════════════════════════════════════════════════════
# 状态机定义
# ═══════════════════════════════════════════════════════════════════

STATUS_DETECTED = "Detected"      # 扫描发现
STATUS_CONFIRMED = "Confirmed"    # 人工确认要治理
STATUS_FIXING = "Fixing"          # 修复中
STATUS_VERIFIED = "Verified"      # 复验达标
STATUS_ARCHIVED = "Archived"      # 归档（终态）
STATUS_REJECTED = "Rejected"      # 人工豁免/确认无需改

ALL_STATUSES = (STATUS_DETECTED, STATUS_CONFIRMED, STATUS_FIXING,
                STATUS_VERIFIED, STATUS_ARCHIVED, STATUS_REJECTED)

# 合法流转表；Archived 前必须经过 Verified（由 transition 强制校验）
_ALLOWED_TRANSITIONS: Dict[str, set] = {
    STATUS_DETECTED: {STATUS_CONFIRMED, STATUS_REJECTED},
    STATUS_CONFIRMED: {STATUS_FIXING, STATUS_REJECTED, STATUS_DETECTED},
    STATUS_FIXING: {STATUS_VERIFIED, STATUS_REJECTED, STATUS_CONFIRMED},
    STATUS_VERIFIED: {STATUS_ARCHIVED, STATUS_FIXING, STATUS_REJECTED},
    STATUS_ARCHIVED: set(),   # 终态；复发走 import 重新激活为 Detected
    STATUS_REJECTED: {STATUS_DETECTED, STATUS_CONFIRMED},
}


# ═══════════════════════════════════════════════════════════════════
# 缺口定位键（去重 / 复发 / 豁免的关键）
# ═══════════════════════════════════════════════════════════════════

def _norm(s: Any) -> str:
    return str(s or "").strip().replace("\\", "/")


def gap_key(g: Dict[str, Any]) -> str:
    """从一条差距（arch_gap_analyzer 输出）生成稳定定位键。

    键必须对"同一处问题"稳定、对"不同位置"区分。基于各类 gap 的可定位字段：
      - cycle                 → 用成员模块（排序后取最小）做锚，避免依赖成员顺序
      - business_gap          → flow_id + step_id
      - dependency_violation  → from_module -> to_module
      - 其余（missing/unassigned/god_module/large_module）→ module（或 role_id 兜底）
    """
    t = _norm(g.get("type"))
    if t == "cycle":
        members = sorted(_norm(x) for x in (g.get("modules") or []))
        return f"cycle:{len(members)}:{members[0] if members else '?'}"
    if t == "business_gap":
        return f"business_gap:{_norm(g.get('flow_id'))}:{_norm(g.get('step_id'))}"
    if t == "dependency_violation":
        return (f"dependency_violation:{_norm(g.get('from_module'))}"
                f"->{_norm(g.get('to_module'))}")
    mod = _norm(g.get("module")) or _norm(g.get("role_id")) or "?"
    return f"{t}:{mod}"


def gap_snapshot(g: Dict[str, Any]) -> str:
    """把一条差距序列化为留痕快照（避免治理记录随图谱重建而漂移）。

    快照原样保留整条 gap（含 scan_id，供"本轮是否再现"对账使用）；
    "证据是否变化"的比较一律走 _evidence_key()，那里会忽略轮次等易漂字段。
    """
    return json.dumps(g, ensure_ascii=False, sort_keys=True)


def _evidence_key(snapshot: str) -> str:
    """快照的证据指纹：剔除易漂字段后的规范化 JSON，用于判断"证据是否变化"。

    scan_id 每轮都变，若参与比较，豁免项（Rejected）每轮都会被判"证据变化"而
    重新激活 → 豁免形同虚设。行号等真实证据变化不受影响，仍会触发复核。
    """
    try:
        d = json.loads(snapshot or "{}")
    except Exception:  # noqa: BLE001
        return snapshot or ""
    if not isinstance(d, dict):
        return snapshot or ""
    payload = {k: v for k, v in d.items() if k not in _SNAPSHOT_VOLATILE_KEYS}
    return json.dumps(payload, ensure_ascii=False, sort_keys=True)


# ═══════════════════════════════════════════════════════════════════
# 对象失效判定（过期记录清理的依据）
# ═══════════════════════════════════════════════════════════════════

# 比较证据时忽略的易漂字段（见 _evidence_key；快照本身仍完整保存）
_SNAPSHOT_VOLATILE_KEYS = ("scan_id",)

# 判定结论为"保留"时直接豁免、不进待人确认队列（与 arch_gap_analyzer.VERDICT_KEEP 对齐）
_VERDICT_KEEP = "keep"

# 可以用"文件/模块是否还在磁盘上"判定失效的差距类型。
# 反例（故意排除）：missing 的语义就是"该模块不存在"，它天然"文件不在"，
# 用存在性去判它会把所有职责缺失项一次性归档掉；business_gap 没有文件锚点。
_OBJECT_GONE_CHECKABLE = {
    "large_module", "god_module", "unassigned", "duplicate",
    "directory_duplicate", "twin_identity", "cycle",
}

# 非终态：这些状态才需要重新对账；Archived/Rejected 是终态，不碰
_NON_FINAL_STATUSES = (STATUS_DETECTED, STATUS_CONFIRMED, STATUS_FIXING)


# ═══════════════════════════════════════════════════════════════════
# 存储层
# ═══════════════════════════════════════════════════════════════════

def gov_db_path(project_path: str) -> str:
    pp = os.path.abspath(project_path)
    return os.path.join(pp, ".coderef", "governance.db")


class GovernanceStore:
    """架构治理运营库（SQLite）。"""

    SCHEMA_VERSION = 1

    def __init__(self, project_path: str, db_path: Optional[str] = None):
        self.project_path = os.path.abspath(project_path)
        self.db_path = os.path.abspath(db_path) if db_path else gov_db_path(
            self.project_path)
        os.makedirs(os.path.dirname(self.db_path), exist_ok=True)
        self._conn = None

    # ---------- 连接与建表 ----------

    def _ensure(self):
        if self._conn is None:
            self._conn = self._connect()
            self._init_schema()
        return self._conn

    def _connect(self):
        import sqlite3
        conn = sqlite3.connect(self.db_path)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        return conn

    def _init_schema(self):
        c = self._conn
        c.executescript("""
        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY, value TEXT
        );
        CREATE TABLE IF NOT EXISTS health_cycle (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          description TEXT DEFAULT '',
          start_date TEXT NOT NULL,
          end_date TEXT DEFAULT '',
          status TEXT NOT NULL DEFAULT 'open',
          note TEXT DEFAULT '',
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS gov_issue (
          id TEXT PRIMARY KEY,
          cycle_id TEXT DEFAULT '',
          gap_key TEXT NOT NULL,
          gap_type TEXT NOT NULL,
          severity TEXT DEFAULT 'low',
          title TEXT DEFAULT '',
          module TEXT DEFAULT '',
          role_id TEXT DEFAULT '',
          flow_id TEXT DEFAULT '',
          status TEXT NOT NULL,
          priority TEXT DEFAULT 'medium',
          assignee TEXT DEFAULT '',
          due_date TEXT DEFAULT '',
          note TEXT DEFAULT '',
          snapshot TEXT DEFAULT '',
          recurred INTEGER DEFAULT 0,
          first_detected TEXT NOT NULL,
          last_seen TEXT NOT NULL,
          UNIQUE(gap_key)
        );
        CREATE TABLE IF NOT EXISTS issue_event (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          issue_id TEXT NOT NULL,
          at TEXT NOT NULL,
          action TEXT NOT NULL,
          actor TEXT DEFAULT '',
          detail TEXT DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_issue_status ON gov_issue(status);
        CREATE INDEX IF NOT EXISTS idx_issue_cycle ON gov_issue(cycle_id);
        CREATE INDEX IF NOT EXISTS idx_issue_key ON gov_issue(gap_key);
        CREATE INDEX IF NOT EXISTS idx_event_issue ON issue_event(issue_id);
        """)
        cur = c.execute("SELECT value FROM meta WHERE key='schema_version'")
        if cur.fetchone() is None:
            c.execute("INSERT INTO meta(key,value) VALUES(?,?)",
                      ("schema_version", str(self.SCHEMA_VERSION)))
        self._conn.commit()

    def close(self):
        if self._conn is not None:
            self._conn.close()
            self._conn = None

    # ---------- 事务原子性（外部 C：多 Agent 协作保险，写操作要么全成要么全回滚） ----------

    @contextmanager
    def _tx(self):
        """显式事务：写操作包进 BEGIN/COMMIT，异常时 ROLLBACK 不留半截状态。"""
        c = self._ensure()
        try:
            c.execute("BEGIN")
            yield c
            c.execute("COMMIT")
        except Exception:
            try:
                c.execute("ROLLBACK")
            except Exception:  # noqa: BLE001
                pass
            raise

    # ---------- 对象失效判定（过期记录清理） ----------
    # 背景：upsert_issue 只处理"问题还出现"，对象被删掉后旧记录永远挂在 Detected
    # 等人确认（真实台账里 src/resident/innovation-probe 已删，记录还在）。
    # 这里补"反向对账"：对象不成立 → 自动归档（Archived），事件留痕，绝不删记录。

    @staticmethod
    def _copy_file_of(entry: Any) -> str:
        """从 duplicate 副本描述 'mod:file:line' 中取出文件路径。

        格式由 arch_gap_analyzer._detect_duplicates 决定；file 可能是相对路径，
        也可能带盘符的绝对路径（真实台账里就是绝对路径），故先剥行号、再剥首个
        ':' 前的模块名，剩余整体视为路径。
        """
        s = str(entry or "").strip()
        if not s:
            return ""
        head, _, tail = s.rpartition(":")
        if head and tail.isdigit():
            s = head                      # 去掉行号
        if ":" in s:
            s = s.split(":", 1)[1]        # 去掉 "mod:" 前缀
        return s.replace("\\", "/").strip()

    def _file_on_disk(self, path: str) -> bool:
        """路径是否仍在项目里（相对路径按项目根解析，绝对路径原样判断）。"""
        p = str(path or "").strip().replace("\\", "/")
        if not p:
            return True                       # 无锚点 → 不断言失效（保守）
        cand = p if os.path.isabs(p) else os.path.join(
            self.project_path, p.replace("/", os.sep))
        return os.path.isfile(cand) or os.path.isdir(cand)

    def _module_on_disk(self, module: str) -> bool:
        """模块（相对路径、无扩展名）是否还在磁盘上。

        模块名不带扩展名（module_of 的产物），所以不能只猜 .py/.js：
        先精确探测，再用"同目录同名主干"兜底（覆盖 .rb/.vue 等任意扩展名），
        避免因为不认识扩展名把真存在的模块误判成"已消失"。
        目录读不了（权限/IO 异常）时保守返回 True —— 归档有后果，证据不足不做。
        """
        rel = _norm(module)
        if not rel:
            return True
        p = os.path.join(self.project_path, rel.replace("/", os.sep))
        if os.path.exists(p):
            return True
        d, base = os.path.split(p)
        if not base:
            return True
        try:
            names = os.listdir(d)
        except OSError:
            return True
        return any(n == base or n.startswith(base + ".") for n in names)

    def _object_gone(self, gap: Dict[str, Any]) -> bool:
        """该差距所指的对象是否已经不成立（模块/文件/目录已从项目消失）。

        只对能落到磁盘路径的类型下结论；其余类型一律返回 False ——
        宁可留一条让人看一眼，也不误归档。
        """
        gtype = _norm(gap.get("type"))
        if gtype not in _OBJECT_GONE_CHECKABLE:
            return False
        if gtype in ("duplicate", "twin_identity"):
            # 副本簇：只要还有一份实现在，重复问题就仍成立；全部消失才算对象没了
            files = [self._copy_file_of(c) for c in (gap.get("copies") or [])
                     if isinstance(c, str)]
            left = [f for f in files if f]
            if not left:
                mods = [_norm(c.get("module")) for c in (gap.get("copies") or [])
                        if isinstance(c, dict)]
                mods = [m for m in mods if m]
                return bool(mods) and not any(self._module_on_disk(m) for m in mods)
            return not any(self._file_on_disk(f) for f in left)
        if gtype == "cycle":
            mods = [_norm(m) for m in (gap.get("modules") or []) if _norm(m)]
            return bool(mods) and not any(self._module_on_disk(m) for m in mods)
        if gtype == "directory_duplicate":
            dirs = [_norm(d) for d in (gap.get("dir_a"), gap.get("dir_b")) if _norm(d)]
            return bool(dirs) and not any(self._module_on_disk(d) for d in dirs)
        # god_module / large_module / unassigned：模块本身就是锚点
        return not self._module_on_disk(gap.get("module") or "")

    @staticmethod
    def _load_snapshot(row: Dict[str, Any]) -> Dict[str, Any]:
        """把库里的 snapshot 文本还原成 gap dict（坏数据当空 dict，不抛）。"""
        try:
            snap = json.loads(row.get("snapshot") or "{}")
            return snap if isinstance(snap, dict) else {}
        except Exception:  # noqa: BLE001
            return {}

    def _auto_archive(self, issue_id: str, cur_status: str, reason: str,
                      now: str = "") -> bool:
        """把一条在途工作项直接归档，并写事件留痕。

        为什么不复用 transition()：状态机要求 Archived 前必须 Verified，那是
        「人工修复流程」的护栏；本路径不是"修好了"，而是"问题对象没了"，
        属于外部事实导致记录失效。若绕道 Confirmed→Fixing→Verified 会伪造一整套
        修复流水线事件，反而污染历史。故单独开口，但仍做条件更新 + 事件留痕，
        且不删除记录（历史要可追溯）。
        """
        now = now or datetime.now().strftime("%Y-%m-%d %H:%M")
        with self._tx() as c:
            n = c.execute("UPDATE gov_issue SET status=?, last_seen=? "
                          "WHERE id=? AND status=?",
                          (STATUS_ARCHIVED, now, issue_id, cur_status)).rowcount
            if n != 1:
                return False                  # 状态已被别的 agent 改走，放弃
            c.execute("INSERT INTO issue_event(issue_id,at,action,actor,detail) "
                      "VALUES(?,?,?,?,?)",
                      (issue_id, now, "auto_archive", "system",
                       f"对象已消失，自动归档（原状态 {cur_status}）: {reason}"))
        logger.info(f"工作项 {issue_id} 对象已消失，自动归档（原 {cur_status}）")
        return True

    def _auto_reject(self, issue_id: str, cur_status: str, advice: str,
                     now: str = "") -> bool:
        """按分析器判定把在途工作项直接置为 Rejected（豁免），并写事件留痕。

        为什么需要：分析器已判"设计并存、保留"的项若照常进 Detected，
        人工只会原样点一遍豁免——既浪费确认位，也让"为什么没问我"无从追查。
        仅从 Detected 收口：Confirmed/Fixing 说明人已接手，不替人降级。
        """
        now = now or datetime.now().strftime("%Y-%m-%d %H:%M")
        with self._tx() as c:
            n = c.execute("UPDATE gov_issue SET status=?, note=?, last_seen=? "
                          "WHERE id=? AND status=?",
                          (STATUS_REJECTED, advice, now, issue_id,
                           cur_status)).rowcount
            if n != 1:
                return False                  # 状态已被别的 agent 改走，放弃
            c.execute("INSERT INTO issue_event(issue_id,at,action,actor,detail) "
                      "VALUES(?,?,?,?,?)",
                      (issue_id, now, "auto_reject", "system",
                       f"分析器判定保留（设计并存），自动豁免、不进入待人确认: {advice}"))
        logger.info(f"工作项 {issue_id} 分析器判定保留，自动豁免")
        return True

    def reconcile_vanished(self, scan_id: str = "",
                           cycle_id: str = "") -> Dict[str, Any]:
        """对账：把"本轮没再出现且对象已消失"的在途记录推进到终态。

        判定口径（两项同时满足才归档，证据不足一律不动）：
          1) 本轮没再出现 —— 记录里的 scan_id 与传入的不一致（同轮出现的不可能失效）；
          2) 对象已消失   —— 按 gap 类型落到磁盘上确认模块/文件/目录真的没了。
        返回 {checked, archived, skipped}，供调用方观测（archived 为本次归档明细）。

        幂等：同一 scan_id 只对账一次（meta.last_scan_id 记录），避免每次 upsert
        都全表扫一遍；不传 scan_id 时强制对账一次（手工清理入口）。
        """
        c = self._ensure()
        now = datetime.now().strftime("%Y-%m-%d %H:%M")
        last = ""
        row = c.execute("SELECT value FROM meta WHERE key='last_scan_id'").fetchone()
        if row is not None:
            last = row["value"] or ""
        if scan_id and scan_id == last:
            return {"checked": 0, "archived": [], "skipped": 0}
        rows = c.execute(
            "SELECT * FROM gov_issue WHERE status IN (?,?,?)"
            + (" AND cycle_id=?" if cycle_id else ""),
            (*_NON_FINAL_STATUSES, cycle_id) if cycle_id else _NON_FINAL_STATUSES
        ).fetchall()
        archived, skipped = [], 0
        for r in rows:
            d = dict(r)
            snap = self._load_snapshot(d)
            # 本轮出现过（scan_id 相同）→ 仍在，不是过期记录
            if scan_id and _norm(snap.get("scan_id")) == scan_id:
                continue
            if d["gap_type"] not in _OBJECT_GONE_CHECKABLE:
                continue
            if not self._object_gone(snap):
                continue
            anchor = _norm(snap.get("module")) or _norm(d.get("module")) or d["gap_key"]
            if self._auto_archive(d["id"], d["status"],
                                  f"{d['gap_type']} @ {anchor} 已从项目中消失",
                                  now):
                archived.append({"id": d["id"], "gap_type": d["gap_type"],
                                 "anchor": anchor, "from": d["status"]})
            else:
                skipped += 1
        if scan_id:
            # INSERT OR REPLACE 兼容低版本 sqlite（避免依赖 ON CONFLICT DO UPDATE 语法）
            with self._tx() as c:
                c.execute("INSERT OR REPLACE INTO meta(key,value) "
                          "VALUES('last_scan_id',?)", (scan_id,))
        return {"checked": len(rows), "archived": archived, "skipped": skipped}

    # ---------- HealthCycle ----------

    def create_cycle(self, name: str, description: str = "",
                     start_date: str = "", end_date: str = "") -> Dict[str, Any]:
        cid = "cyc_" + uuid.uuid4().hex[:12]
        today = datetime.now().strftime("%Y-%m-%d")
        row = {
            "id": cid, "name": name, "description": description,
            "start_date": start_date or today, "end_date": end_date,
            "status": "open", "note": "", "created_at": datetime.now().isoformat(
                timespec="seconds"),
        }
        c = self._ensure()
        with self._tx() as c:
            c.execute(
                "INSERT INTO health_cycle(id,name,description,start_date,end_date,"
                "status,note,created_at) VALUES(:id,:name,:description,"
                ":start_date,:end_date,:status,:note,:created_at)", row)
        logger.info(f"体检周期建档 {cid} {name}")
        return self.get_cycle(cid)

    def get_cycle(self, cid: str) -> Optional[Dict[str, Any]]:
        c = self._ensure()
        row = c.execute("SELECT * FROM health_cycle WHERE id=?",
                        (cid,)).fetchone()
        return dict(row) if row else None

    def open_cycle(self) -> Optional[Dict[str, Any]]:
        c = self._ensure()
        row = c.execute("SELECT * FROM health_cycle WHERE status='open' "
                        "ORDER BY created_at DESC LIMIT 1").fetchone()
        return dict(row) if row else None

    def close_cycle(self, cid: str, note: str = "") -> Optional[Dict[str, Any]]:
        c = self._ensure()
        if not self.get_cycle(cid):
            return None
        today = datetime.now().strftime("%Y-%m-%d")
        with self._tx() as c:
            c.execute("UPDATE health_cycle SET status='closed', end_date=?, note=? "
                      "WHERE id=? AND status='open'",
                      (today, note, cid))
        return self.get_cycle(cid)

    def list_cycles(self) -> List[Dict[str, Any]]:
        c = self._ensure()
        rows = c.execute("SELECT * FROM health_cycle ORDER BY created_at").fetchall()
        return [dict(r) for r in rows]

    # ---------- GovernanceIssue ----------

    def upsert_issue(self, gap: Dict[str, Any], cycle_id: str = "") -> Tuple[str, str]:
        """按 gap_key 去重导入一条差距为治理工作项。

        Returns: (issue_id, action) action ∈ {created, kept, reactivate, recurred, skipped}
          - created  : 新发现，状态 Detected
          - kept     : 已存在且仍 open（仅刷新 last_seen，不改变人工状态）
          - recurred : 曾 Archived 又出现 → 重开为 Detected 并标记复发
          - reactivate: 曾 Rejected 且证据变化 → 重新激活为 Detected（提示复核）
          - skipped  : 不进待人确认队列。三种来源：①曾 Rejected 且证据未变（豁免生效）；
                       ②分析器已判 verdict=keep（设计并存），落定为 Rejected；
                       ③gap 所指对象已消失，旧记录被自动归档
        事件日志用不同 action 区分来源：auto_reject / auto_archive，便于回答
        "这条为什么没问我"。
        """
        key = gap_key(gap)
        now = datetime.now().strftime("%Y-%m-%d %H:%M")
        snap = gap_snapshot(gap)
        gtype = _norm(gap.get("type")) or "unknown"
        sev = _norm(gap.get("severity")) or "low"
        title = _norm(gap.get("detail")) or _norm(gap.get("module")) or gtype
        mod = _norm(gap.get("module"))
        rid = _norm(gap.get("role_id")) or _norm(gap.get("from_role"))
        fid = _norm(gap.get("flow_id")) or _norm(gap.get("step_id"))
        keep = _norm(gap.get("verdict")) == _VERDICT_KEEP
        advice = _norm(gap.get("advice")) or "分析器判定保留（设计并存）"
        scan_id = _norm(gap.get("scan_id"))
        c = self._ensure()

        # 只有带 scan_id 的 gap（analyze_gap 产物）才做磁盘失效判定：它代表"一次真实扫描"，
        # 其 module 路径相对本项目可信。第三方/手工构造的 gap 无此标识，不臆测失效。
        if scan_id:
            # ① 轮次对账：本轮首条 gap 进来时，先把"本轮没再出现、且对象已消失"的在途
            #    记录归档（同 scan_id 只做一次，见 reconcile_vanished）。必须放在处理
            #    本条之前：否则已消失的旧记录会被下面的"复发/重新激活"逻辑误重开。
            self.reconcile_vanished(scan_id)

            # ② 本条 gap 自己的对象若不成立（典型：文件已删但知识图谱还是旧的），
            #    不新建、不重开，只把历史记录推进终态并留痕——这种项永远不该问人。
            if self._object_gone(gap):
                gone = c.execute("SELECT * FROM gov_issue WHERE gap_key=?",
                                 (key,)).fetchone()
                if gone is None:
                    return "", "skipped"      # 无历史可留痕，不入库
                gd = dict(gone)
                if gd["status"] in _NON_FINAL_STATUSES:
                    self._auto_archive(gd["id"], gd["status"],
                                       f"{gtype} @ {mod or key} 已从项目中消失", now)
                return gd["id"], "skipped"

        row = c.execute("SELECT * FROM gov_issue WHERE gap_key=?",
                        (key,)).fetchone()
        if row is None:
            iid = "iss_" + uuid.uuid4().hex[:12]
            # 分析器已判"保留"的项：建档即 Rejected，不占用人待确认位
            init_status = STATUS_REJECTED if keep else STATUS_DETECTED
            init_note = advice if keep else ""
            try:
                with self._tx() as c:
                    c.execute(
                        "INSERT INTO gov_issue(id,cycle_id,gap_key,gap_type,severity,"
                        "title,module,role_id,flow_id,status,priority,assignee,due_date,"
                        "note,snapshot,recurred,first_detected,last_seen) "
                        "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                        (iid, cycle_id, key, gtype, sev, title[:500], mod, rid, fid,
                         init_status, "medium", "", "", init_note, snap, 0, now, now))
                    c.execute("INSERT INTO issue_event(issue_id,at,action,actor,detail) "
                              "VALUES(?,?,?,?,?)",
                              (iid, now, "created", "system",
                               f"体检导入: {gtype} @ {key}"))
                    if keep:
                        # 建档的同时把"为什么不进待人确认"写进事件，可追溯
                        c.execute("INSERT INTO issue_event(issue_id,at,action,actor,detail) "
                                  "VALUES(?,?,?,?,?)",
                                  (iid, now, "auto_reject", "system",
                                   f"分析器判定保留（设计并存），自动豁免、不进入待人确认: {advice}"))
            except sqlite3.IntegrityError:
                # 并发下同 gap_key 已被另一 agent 插入：重读走 kept，不抛裸 UNIQUE 错误
                row2 = c.execute("SELECT * FROM gov_issue WHERE gap_key=?",
                                 (key,)).fetchone()
                if row2 is not None:
                    d2 = dict(row2)
                    with self._tx() as c:
                        c.execute("UPDATE gov_issue SET last_seen=?, snapshot=? "
                                  "WHERE gap_key=?",
                                  (now, snap, key))
                        c.execute("INSERT INTO issue_event(issue_id,at,action,actor,detail) "
                                  "VALUES(?,?,?,?,?)",
                                  (d2["id"], now, "seen", "system",
                                   "并发导入同 key 冲突，重读为 kept"))
                    return d2["id"], "kept"
                return iid, ("skipped" if keep else "created")
            # keep 项虽然建档，但按"未进入待人确认"计入 skipped，避免统计把
            # 自动豁免项算成新增待治理工作量（记录与事件仍然完整留痕）
            return iid, ("skipped" if keep else "created")

        d = dict(row)
        if keep:
            # 分析器已判"保留"（设计并存等）：不该占用人工确认位。
            # 注意与 Rejected 分支的区别——这里不因快照漂移（行号/轮次变化）重新激活。
            if d["status"] == STATUS_ARCHIVED:
                return d["id"], "skipped"     # 终态：分析器说保留，无需重开
            if d["status"] == STATUS_REJECTED:
                with self._tx() as c:
                    c.execute("UPDATE gov_issue SET last_seen=?, snapshot=? "
                              "WHERE gap_key=?", (now, snap, key))
                return d["id"], "skipped"
            if d["status"] == STATUS_DETECTED:
                # 历史遗留的"待人确认"记录（本次改造前的 Detected）：就地收口为豁免
                if self._auto_reject(d["id"], d["status"], advice, now):
                    return d["id"], "skipped"
            # Confirmed/Fixing：人已接手，不替人降级，只刷新证据
            with self._tx() as c:
                c.execute("UPDATE gov_issue SET last_seen=?, snapshot=? "
                          "WHERE gap_key=?", (now, snap, key))
            return d["id"], "kept"
        if d["status"] == STATUS_ARCHIVED:
            # 复发：归档项再次出现 → 重开并打复发标记（条件更新防并发覆盖新状态）
            with self._tx() as c:
                n = c.execute("UPDATE gov_issue SET status=?, cycle_id=?, recurred=1, "
                              "snapshot=?, last_seen=? WHERE gap_key=? AND status=?",
                              (STATUS_DETECTED, cycle_id, snap, now, key,
                               STATUS_ARCHIVED)).rowcount
                if n != 1:
                    return d["id"], "skipped"
                c.execute("INSERT INTO issue_event(issue_id,at,action,actor,detail) "
                          "VALUES(?,?,?,?,?)",
                          (d["id"], now, "recurred", "system",
                           "已归档差距再次出现，复发重开为 Detected"))
            return d["id"], "recurred"
        if d["status"] == STATUS_REJECTED:
            # 豁免项：证据变化则重开提请复核，未变化则跳过（条件更新防并发覆盖）。
            # 比较用 _evidence_key：忽略 scan_id 等易漂字段，否则每轮都会被判"证据变化"。
            if _evidence_key(snap) != _evidence_key(d.get("snapshot") or ""):
                with self._tx() as c:
                    n = c.execute("UPDATE gov_issue SET status=?, cycle_id=?, snapshot=?, "
                                  "last_seen=? WHERE gap_key=? AND status=?",
                                  (STATUS_DETECTED, cycle_id, snap, now, key,
                                   STATUS_REJECTED)).rowcount
                    if n != 1:
                        return d["id"], "skipped"
                    c.execute("INSERT INTO issue_event(issue_id,at,action,actor,detail) "
                              "VALUES(?,?,?,?,?)",
                              (d["id"], now, "reactivate", "system",
                               "豁免差距证据变化，重新激活提请复核"))
                return d["id"], "reactivate"
            return d["id"], "skipped"
        # 其余 open 状态：刷新 last_seen，保持人工状态/优先级/负责人
        with self._tx() as c:
            c.execute("UPDATE gov_issue SET last_seen=?, snapshot=? WHERE gap_key=?",
                      (now, snap, key))
            c.execute("INSERT INTO issue_event(issue_id,at,action,actor,detail) "
                      "VALUES(?,?,?,?,?)", (d["id"], now, "seen", "system",
                                            "本轮体检仍存在"))
        return d["id"], "kept"

    def get_issue(self, issue_id: str) -> Optional[Dict[str, Any]]:
        c = self._ensure()
        row = c.execute("SELECT * FROM gov_issue WHERE id=?",
                        (issue_id,)).fetchone()
        return dict(row) if row else None

    def transition(self, issue_id: str, to_state: str, actor: str = "",
                   detail: str = "") -> Tuple[bool, str]:
        """工作项状态流转，返回 (ok, message)。"""
        if to_state not in ALL_STATUSES:
            return False, f"未知状态: {to_state}"
        iss = self.get_issue(issue_id)
        if iss is None:
            return False, "工作项不存在"
        cur = iss["status"]
        if to_state == cur:
            return False, f"已是 {cur}，无需流转"
        allowed = _ALLOWED_TRANSITIONS.get(cur, set())
        if to_state not in allowed:
            return False, (f"非法流转: {cur} → {to_state}（允许: "
                           f"{sorted(allowed) or '终态'}）")
        if to_state == STATUS_ARCHIVED and cur != STATUS_VERIFIED:
            return False, "仅可在 Verified 后归档（Archived 前须复验达标）"
        now = datetime.now().strftime("%Y-%m-%d %H:%M")
        with self._tx() as c:
            # 条件更新（WHERE status=cur）：并发下状态被另一 agent 改动则 rowcount=0，
            # 放弃本次流转并如实返回，事件只记录真实发生的流转（CodeRabbit 评审）
            n = c.execute("UPDATE gov_issue SET status=? WHERE id=? AND status=?",
                          (to_state, issue_id, cur)).rowcount
            if n != 1:
                return False, f"状态已变更（当前非 {cur}），请刷新后重试"
            c.execute("INSERT INTO issue_event(issue_id,at,action,actor,detail) "
                      "VALUES(?,?,?,?,?)",
                      (issue_id, now, f"{cur}->{to_state}", actor, detail))
        logger.info(f"工作项 {issue_id} 状态 {cur} → {to_state}")
        return True, f"{cur} → {to_state}"

    def reject(self, issue_id: str, reason: str = "", actor: str = "",
               detail: str = "") -> Tuple[bool, str]:
        """豁免：置为 Rejected 并记录 reason（必留）。"""
        iss = self.get_issue(issue_id)
        if iss is None:
            return False, "工作项不存在"
        if iss["status"] == STATUS_REJECTED:
            return False, "已是豁免状态"
        now = datetime.now().strftime("%Y-%m-%d %H:%M")
        cur = iss["status"]
        with self._tx() as c:
            # 条件更新（WHERE status=cur）：并发下状态被另一 agent 改动则 rowcount=0，
            # 放弃本次豁免并如实返回，避免覆盖新状态 / 重复 reject 事件（CodeRabbit 评审）
            n = c.execute("UPDATE gov_issue SET status=?, note=? WHERE id=? AND status=?",
                          (STATUS_REJECTED, reason, issue_id, cur)).rowcount
            if n != 1:
                return False, f"状态已变更（当前非 {cur}），请刷新后重试"
            c.execute("INSERT INTO issue_event(issue_id,at,action,actor,detail) "
                      "VALUES(?,?,?,?,?)",
                      (issue_id, now, "reject", actor,
                       f"豁免: {reason or '(超时)'} {detail}".strip()))
        return True, "已豁免 (Rejected)"

    def set_issue_meta(self, issue_id: str, priority: str = None,
                       assignee: str = None, due_date: str = None,
                       note: str = None, actor: str = "") -> Tuple[bool, str]:
        """更新工作项的可选治理元字段（优先级/负责人/截止/备注）。"""
        iss = self.get_issue(issue_id)
        if iss is None:
            return False, "工作项不存在"
        ups: Dict[str, Any] = {}
        for k, v in (("priority", priority), ("assignee", assignee),
                     ("due_date", due_date), ("note", note)):
            if v is not None:
                ups[k] = v
        if not ups:
            return True, "无字段更新"
        cols = ", ".join(f"{k}=?" for k in ups)
        vals = list(ups.values()) + [issue_id]
        with self._tx() as c:
            c.execute(f"UPDATE gov_issue SET {cols} WHERE id=?", vals)
            now = datetime.now().strftime("%Y-%m-%d %H:%M")
            c.execute("INSERT INTO issue_event(issue_id,at,action,actor,detail) "
                      "VALUES(?,?,?,?,?)",
                      (issue_id, now, "meta", actor, json.dumps(ups, ensure_ascii=False)))
        return True, "已更新: " + ", ".join(f"{k}={v}" for k, v in ups.items())

    # ---------- 查询 ----------

    def list_issues(self, cycle_id: str = "", status: str = "",
                    view: str = "", assignee: str = "",
                    limit: int = 500) -> List[Dict[str, Any]]:
        """按预置 view 或显式过滤查询治理工作项。"""
        c = self._ensure()
        sql = "SELECT * FROM gov_issue WHERE 1=1"
        args: list = []
        if cycle_id:
            sql += " AND cycle_id=?"
            args.append(cycle_id)
        if status:
            sql += " AND status=?"
            args.append(status)
        elif view == "all":
            pass
        elif view == "open":
            # open = 尚未终结（Archived / Rejected 之外的都算），不是"不过滤"
            sql += " AND status NOT IN (?,?)"
            args += [STATUS_ARCHIVED, STATUS_REJECTED]
        elif view == "rejected":
            sql += " AND status=?"
            args.append(STATUS_REJECTED)
        elif view == "archived":
            sql += " AND status=?"
            args.append(STATUS_ARCHIVED)
        elif view == "recurred":
            sql += " AND recurred=1"
        elif view == "overdue":
            sql += " AND due_date!='' AND due_date < date('now') AND status NOT IN (?,?)"
            args += [STATUS_ARCHIVED, STATUS_REJECTED]
        elif view == "assigned":
            sql += " AND assignee!=''"
        elif view == "high":
            # 高优先级队列：仅真实 high 严重度、排除终态（CodeRabbit 评审补分支）
            sql += " AND severity='high' AND status NOT IN (?,?)"
            args += [STATUS_ARCHIVED, STATUS_REJECTED]
        elif view == "recent":
            pass
        else:
            # 默认 open：所有非终结态
            sql += " AND status NOT IN (?,?)"
            args += [STATUS_ARCHIVED, STATUS_REJECTED]
        if assignee:
            sql += " AND assignee=?"
            args.append(assignee)
        if view == "recent":
            sql += " ORDER BY last_seen DESC"
        else:
            # 视图排序增强：high/open/all 默认视图按真实 severity 排序、unassigned 置底。
            # 避免封面被游离/噪声刷屏、治理重点（god/cycle/duplicate）被埋没。
            # severity 序 high>medium>low；gap_type=unassigned 一律置底；其余按 last_seen 稳定。
            sql += (
                " ORDER BY "
                "  CASE gap_type WHEN 'unassigned' THEN 3 ELSE 0 END,"
                "  CASE severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,"
                "  last_seen DESC")
        sql += " LIMIT ?"
        args.append(min(int(limit or 500), 5000))
        rows = c.execute(sql, args).fetchall()
        return [dict(r) for r in rows]

    def issue_events(self, issue_id: str, limit: int = 50) -> List[Dict[str, Any]]:
        c = self._ensure()
        rows = c.execute("SELECT * FROM issue_event WHERE issue_id=? "
                         "ORDER BY id DESC LIMIT ?", (issue_id, limit)).fetchall()
        return [dict(r) for r in rows]

    # ---------- 统计 ----------

    def status_counts(self, cycle_id: str = "") -> Dict[str, int]:
        c = self._ensure()
        sql = "SELECT status, COUNT(*) n FROM gov_issue WHERE 1=1"
        args: list = []
        if cycle_id:
            sql += " AND cycle_id=?"
            args.append(cycle_id)
        sql += " GROUP BY status"
        counts = {s: 0 for s in ALL_STATUSES}
        for r in c.execute(sql, args):
            counts[r["status"]] = r["n"]
        return counts

    def cycle_summary(self, cid: str) -> Dict[str, Any]:
        """单期体检统计（完成率/剩余/新增/复发/豁免）。"""
        c = self._ensure()
        total = c.execute(
            "SELECT COUNT(*) n FROM gov_issue WHERE cycle_id=?", (cid,)).fetchone()["n"]
        closed = c.execute(
            "SELECT COUNT(*) n FROM gov_issue WHERE cycle_id=? AND status=?",
            (cid, STATUS_ARCHIVED)).fetchone()["n"]
        verified = c.execute(
            "SELECT COUNT(*) n FROM gov_issue WHERE cycle_id=? AND status=?",
            (cid, STATUS_VERIFIED)).fetchone()["n"]
        rejected = c.execute(
            "SELECT COUNT(*) n FROM gov_issue WHERE cycle_id=? AND status=?",
            (cid, STATUS_REJECTED)).fetchone()["n"]
        recurred = c.execute(
            "SELECT COUNT(*) n FROM gov_issue WHERE cycle_id=? AND recurred=1",
            (cid,)).fetchone()["n"]
        closed += verified  # Verified 视为已达标待归档
        return {
            "cycle_id": cid,
            "total": total,
            "done": closed,
            "rejected": rejected,
            "recurred": recurred,
            "completion_rate": round(closed / total, 2) if total else 0.0,
            "remaining": total - closed - rejected,
        }

    def trend(self) -> List[Dict[str, Any]]:
        """跨周期趋势：各 closed cycle 的 done/remaining/recurred。"""
        out = []
        for cyc in self.list_cycles():
            if cyc["status"] != "closed":
                continue
            s = self.cycle_summary(cyc["id"])
            out.append({
                "cycle_id": cyc["id"], "name": cyc["name"],
                "end_date": cyc["end_date"],
                "done": s["done"], "remaining": s["remaining"],
                "recurred": s["recurred"],
                "completion_rate": s["completion_rate"],
            })
        return out