# -*- coding: utf-8 -*-
"""DEAD-IMPORT 精度：`__future__` 与 TYPE_CHECKING 块不判死。

实测问题：`from __future__ import annotations` 被判「未使用导入」共 447 次，
并建议「删除此导入」。它绑定名（annotations）本来就不会出现在代码里，
删除还会改变注解求值语义，属于必然误报。

正例 = `__future__` / `if TYPE_CHECKING:` 内的导入不上报；
反例 = 普通未使用导入与 TYPE_CHECKING 之外的未使用导入仍必须上报。
"""

import unittest
from types import SimpleNamespace

from core.code_models import CodeFile
from core.code_simplifier import CodeSimplifier


def _analysis(files):
    return SimpleNamespace(files=files)


def _dead_imports(path, content):
    cf = CodeFile(file_path=path, language="python", raw_content=content)
    return CodeSimplifier()._detect_dead_imports(_analysis([cf]))


class FutureImportTest(unittest.TestCase):
    def test_future_annotations_not_dead(self):
        """正例：`from __future__ import annotations` 不判死。"""
        items = _dead_imports("/tmp/proj/a.py", """\
from __future__ import annotations

def build() -> list[int]:
    return [1]
""")
        self.assertEqual(items, [])
        self.assertFalse(any("__future__" in i.title for i in items))

    def test_type_checking_imports_not_dead(self):
        """正例：`if TYPE_CHECKING:` 块内只在类型检查期使用的导入不判死。"""
        items = _dead_imports("/tmp/proj/b.py", """\
from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Iterator


def walk() -> Iterator[int]:
    return iter([1])
""")
        self.assertEqual(items, [], [i.title for i in items])

    def test_qualified_type_checking_not_dead(self):
        """正例：`if typing.TYPE_CHECKING:` 同样跳过。"""
        items = _dead_imports("/tmp/proj/c.py", """\
import typing

if typing.TYPE_CHECKING:
    from pathlib import Path


def name() -> str:
    return "x"
""")
        self.assertFalse(any("pathlib.Path" in i.title for i in items),
                         [i.title for i in items])

    def test_plain_unused_import_still_reported(self):
        """反例：普通未使用导入仍要报。"""
        items = _dead_imports("/tmp/proj/d.py", """\
from __future__ import annotations

import json
import os

def util():
    return os.getcwd()
""")
        titles = [i.title for i in items]
        self.assertTrue(any("json" in t for t in titles), titles)
        self.assertFalse(any("os" in t for t in titles), titles)
        self.assertFalse(any("__future__" in t for t in titles), titles)

    def test_unused_import_outside_type_checking_still_reported(self):
        """反例：TYPE_CHECKING 块之外的未使用导入不能被顺带豁免。"""
        items = _dead_imports("/tmp/proj/e.py", """\
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from pathlib import Path

import pathlib

def util():
    return 1
""")
        titles = [i.title for i in items]
        self.assertTrue(any("pathlib" in t for t in titles), titles)


if __name__ == "__main__":
    unittest.main()
