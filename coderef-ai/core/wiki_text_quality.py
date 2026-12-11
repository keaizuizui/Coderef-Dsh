# -*- coding: utf-8 -*-
"""
Wiki 正文质量门禁：元话语泄漏清洗与截断判定。

自 core/wiki_generator.py 第 4 批上帝模块拆解中外置；函数与常量保持原样，
wiki_generator.py 以 re-export 方式引用，对外符号面与行为不变。
"""

import re


# 正文门禁：模型偶尔把「思考过程」当成正文返回。这类文本不是文档，
# 落盘会产出「用户要求我为…嗯，这有点矛盾」这种草稿（外部实测 chonggou.md）。
_META_TALK_MARKERS = (
    "用户要求我", "用户希望我", "用户让我", "让我仔细", "让我先", "让我看看",
    "我需要为", "这有点矛盾", "我注意到", "我先分析", "好的，我需要",
    # 模型把「写作指令」原样当正文复述（外部实测 OVERVIEW.md 开头）
    "我们需要写", "需要遵守规则", "必须原样引用",
    # 中文自我对话 / 校对残留（外部实测 INSTALLATION.md）
    "作为校对专家", "我们应", "需要想",
)

# 英文推理链标记：外部实测 ARCHITECTURE / MODULES 正文出现
# "We shouldn't claim…"、"Must only use class/function names from data"。
_META_TALK_MARKERS_EN = (
    "we shouldn't claim", "we should not claim", "we must not claim",
    "let me write", "let me check", "let me see", "i need to write",
    "i'll write", "must only use", "hmm,",
    # 不收录 "must not use"：正常使用说明也可能出现该短语，行级清洗会误删
    # 合法正文（CodeRabbit minor）。
)

# 强特征：即使正文以 # 开头也要拦（推理链常出现在正文中段）
_META_TALK_STRONG = (
    "we shouldn't claim", "we should not claim", "作为校对专家",
    "must only use", "用户要求我", "我需要为", "让我仔细",
    # 外部 v5.21.22 实测 FLOWS 泄漏的推理链
    "我们作为", "只能猜测", "我们需要选择", "需要保留文档结构",
    "we can remove", "better remove", "hmm.",
    # 回归记录：校对环节的提示词被模型当正文回传（整段系统提示词落盘）
    "任务：文档校对专家", "文档校对专家", "输出修正后的全文", "输出修正后全文",
    "不存在的标识符", "请将它们替换为文中合理", "我们需要回答中文",
    "不要改变文章的整体结构", "不要改变整体结构和写作风格",
)


# 行级清洗额外覆盖：只收录明确是模型自我对话、且不会出现在正常正文中的
# 中文短语。不并入「我们应 / 需要想 / 必须原样引用」等宽泛表达，避免把
# 合法说明误删（CodeRabbit minor / Brooks Knowledge Duplication）。
_META_TALK_LINE_EXTRA = (
    "用户希望我", "用户让我", "让我先", "让我看看", "我注意到",
    "我先分析", "好的，我需要", "这有点矛盾",
)

# 行级清洗的唯一词表：强特征 + 英文推理链 + 安全的中文自我对话。
# 整篇判定仍用 _META_TALK_MARKERS（可含更宽的中文短语，因为只在前 2000 字
# 且不以 # 开头时生效，误伤面更小）。
_META_TALK_LINE_MARKERS = (_META_TALK_STRONG + _META_TALK_MARKERS_EN
                           + _META_TALK_LINE_EXTRA)


def _looks_like_meta_talk(text: str) -> bool:
    """整篇判定：开头是否就是思考过程（命中则整篇重试）。

    只看前 2000 字：中段零散泄漏由 _sanitize_meta_talk 行级清洗，
    避免因一句残留就重试整篇、把耗时翻倍。
    """
    body = (text or "").lstrip()
    if not body:
        return False
    head = body[:2000]
    lower = head.lower()
    if any(m in head for m in _META_TALK_STRONG) or any(m in lower for m in _META_TALK_STRONG):
        return True
    if body.startswith("#"):
        return False
    if any(marker in head for marker in _META_TALK_MARKERS):
        return True
    return any(marker in lower for marker in _META_TALK_MARKERS_EN)


def _sanitize_meta_talk(text: str) -> str:
    """行级清洗：删掉泄漏推理链的行，保留正文其余部分。

    统一输出后处理：所有生成入口（根级/FLOWS/MODULES/子项目）都过这道门，
    而不是只在 _llm_ask 里按入口逐个接入（外部 v5.21.21：FLOWS 未接入）。
    清洗后正文过短（<200 字）视为整篇不可用，返回空串走失败占位。
    """
    if not text:
        return text
    kept, removed = [], 0
    for line in text.splitlines():
        low = line.lower()
        # 统一按小写比较：外部实测 `Hmm.` 大写 H 漏检，因为它和业务内容同行，
        # 按原样大小写比较时命不中强特征。
        if any(m in low for m in _META_TALK_LINE_MARKERS):
            removed += 1
            continue
        kept.append(line)
    if not removed:
        return text
    body = "\n".join(kept).strip()
    return body if len(body) >= 200 else ""


def _unfenced_text(text: str) -> str:
    """去掉代码围栏块（含围栏行）后的正文，用于统计行内标记。

    围栏内的孤立括号、单反引号属于示例语法，不参与截断判定，否则代码示例
    会把完整文档误判成截断。
    """
    kept, in_fence = [], False
    for line in (text or "").splitlines():
        stripped = line.lstrip()
        if stripped.startswith("```") or stripped.startswith("~~~"):
            in_fence = not in_fence
            continue
        if not in_fence:
            kept.append(line)
    return "\n".join(kept)


# 列表/编号前缀剥离后，句末落在这些虚词上几乎必然是被模型切断的半句；
# 只收「正常中文句子结尾不会出现」的连接/助动词，方位时间词（中/里/后/前/时）
# 在完整短句末尾很常见，不能作为截断证据（CodeRabbit major：
# `- 所有任务均在运行中` 曾被误判）。
_HALF_SENTENCE_TAILS = (
    "并", "和", "与", "或", "但", "而", "则", "因", "由", "把", "被", "让",
    "使", "给", "向", "往", "于", "的", "地", "得", "能", "可", "会", "要",
    "是",
)


def _ends_half_sentence(text: str) -> bool:
    """末行（已剥列表/引用前缀）是否断在半句：半句标点或句末虚词。

    行内代码先剥掉再看结构：`…；\\`测试\\`` 的 `；` 才是真正的句子断点。
    """
    t = (text or "").rstrip()
    if not t:
        return False
    half_punct = ("，", "、", "：", "；", "…", ",", ":", ";")
    if t.endswith(half_punct):
        return True
    bare = re.sub(r"`[^`]*`", "", t).rstrip()
    if not bare:
        return False
    if bare.endswith(half_punct):
        return True
    return any(bare.endswith(w) for w in _HALF_SENTENCE_TAILS)


def _looks_truncated(text: str) -> bool:
    """判定模型输出是否在结尾被截断。

    只认确定性特征，避免误伤正常文档：
      1. 代码围栏（``` / ~~~）行数为奇数 → 未闭合；
      2. 围栏外的行内反引号数为奇数 → 未闭合行内代码；
      3. 围栏外成对符号左多于右（圆括号/方括号/中文引号书名号）→ 句子断开；
      4. 末行以半句标点结尾（，、：等）；
      5. 末行是空标题 / 空列表项（`###`、`1.`、`-`）→ 正文被切断；
      6. 末行是叙事半句：普通行/引用行无句末闭合即判；列表行剥掉
         `- / * / 1.` 前缀后按「半句标点 / 句末虚词」判。
    """
    body = (text or "").rstrip()
    if not body:
        return False
    lines = body.splitlines()
    fence_lines = sum(1 for ln in lines
                      if ln.lstrip().startswith(("```", "~~~")))
    if fence_lines % 2 == 1:
        return True
    outside = _unfenced_text(body)
    if outside.count("`") % 2 == 1:
        return True
    # 括号平衡只看散文：行内代码里的 `[`、`(` 是字面量，不是 Markdown 结构
    # （CodeRabbit major：`使用 `[` 表示左方括号。` 曾被误判为截断）。
    prose = re.sub(r"`[^`]*`", "", outside)
    for left, right in (("(", ")"), ("[", "]"), ("（", "）"),
                        ("「", "」"), ("“", "”"), ("《", "》")):
        if prose.count(left) > prose.count(right):
            return True
    last = lines[-1].rstrip()
    # 末行是闭合围栏（``` / ~~~）：围栏已在上面确认成对，文档结构完整。
    # `~~~` 不以正文标点收尾，若不提前放行会被当成叙事半句（CodeRabbit major）。
    if last.lstrip().startswith(("```", "~~~")):
        return False
    if last.endswith(("，", ",", "、", "：", ":", "（", "(", "…")):
        return True
    if re.fullmatch(r"#{1,6}\s*", last) or re.fullmatch(r"[-*+]\s*", last) \
            or re.fullmatch(r"\d+[.、)]\s*", last):
        return True
    # 6) 末行是叙事半句：先剥引用/列表前缀，再对正文内容判闭合。
    tail = last.strip()
    if tail:
        if tail.count("**") % 2 == 1:      # 未闭合的加粗（如 `**调研相关入口`）
            return True
        quote = re.match(r"^(?:>\s*)+", tail)
        listp = None if quote else re.match(r"^(?:[-*+]\s+|\d+[.、)]\s+)", tail)
        if quote:
            content_tail = tail[quote.end():]
        elif listp:
            content_tail = tail[listp.end():]
        else:
            content_tail = tail
        structured = tail.startswith(("#", "|"))
        if content_tail and not structured:
            if listp:
                # 列表行：短列表项本身可以无句号，只有断在半句才判
                if _ends_half_sentence(content_tail):
                    return True
            elif content_tail.endswith("`"):
                # 行内代码收尾：剥掉代码后若停在半句标点，说明句子被切断
                # ；其余视为正常收尾。
                bare = re.sub(r"`[^`]*`", "", content_tail).rstrip()
                if bare.endswith(("，", "、", "：", "；", "…", ",", ":", ";")):
                    return True
            else:
                closed = re.search(
                    r"[。！？.!?|）)\]】》”’\"'`*]$", content_tail) is not None
                if not closed:
                    return True
    return False
