# -*- coding: utf-8 -*-
"""tree-sitter 解析器兼容层。

内核原先依赖 `tree_sitter_languages`（单包聚合），该包没有 CPython 3.13 的
预编译轮子，于是在 3.13 上安装失败、`_init_parsers` 静默降级为「无解析器」，
结果是图谱只有文件节点、零条边，audit 也失去符号级能力——而这一切对外表现
为「正常运行」。

本模块提供统一入口：先试旧包，失败则回退到新版 `tree-sitter` + 按语言拆分的
语法包（两者都提供 `Parser.parse(bytes)`，调用方无需改动）。
"""
import logging
from typing import Any, Dict, Optional

logger = logging.getLogger(__name__)

# 旧包语言名 -> (语法包名, 语言工厂函数名)
_NEW_API: Dict[str, tuple] = {
    "javascript": ("tree_sitter_javascript", "language"),
    "typescript": ("tree_sitter_typescript", "language_typescript"),
    "tsx": ("tree_sitter_typescript", "language_tsx"),
    "python": ("tree_sitter_python", "language"),
    "go": ("tree_sitter_go", "language"),
    "rust": ("tree_sitter_rust", "language"),
    "java": ("tree_sitter_java", "language"),
    "cpp": ("tree_sitter_cpp", "language"),
    "c": ("tree_sitter_c", "language"),
}


def get_parser(lang: str) -> Optional[Any]:
    """返回某语言的 Parser；两条通道都不可用时返回 None。

    调用方据此判断「有没有解析能力」，而不是拿到一个假对象继续跑。
    """
    try:
        from tree_sitter_languages import get_parser as _legacy

        return _legacy(lang)
    except Exception:  # noqa: BLE001 —— 旧包不存在或该语言不支持，继续走新 API
        pass

    spec = _NEW_API.get(lang)
    if spec is None:
        return None
    module_name, factory = spec
    try:
        import importlib

        module = importlib.import_module(module_name)
        from tree_sitter import Language, Parser

        return Parser(Language(getattr(module, factory)()))
    except Exception as e:  # noqa: BLE001
        logger.debug(f"[ts_compat] {lang} 解析器不可用: {e}")
        return None


def available_languages() -> list:
    """当前环境真正可用的语言列表（不做猜测，逐个试）。"""
    return [lang for lang in _NEW_API if get_parser(lang) is not None]
