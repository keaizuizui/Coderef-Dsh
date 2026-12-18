# -*- coding: utf-8 -*-
"""DEAD-COMMENT 降噪：说明性注释不报，注释掉的代码仍报。

实测问题：DEAD-COMMENT 在全部 findings 中占比 3%–76%，噪声压过真问题；
原因是把合法表达式语句形态的说明文字（裸词、裸常量、工具指令、
英文惯用语）当成"注释掉的代码"。

正例 = 说明性注释块不上报；
反例 = 真正注释掉的代码块（赋值 / import / 条件语句）必须继续上报。
"""

import unittest
from types import SimpleNamespace

from core.code_models import CodeFile
from core.code_simplifier import CodeSimplifier


def _commented(path, content):
    cf = CodeFile(file_path=path, language="python", raw_content=content)
    return CodeSimplifier()._detect_commented_code(SimpleNamespace(files=[cf]))


class DeadCommentNoiseTest(unittest.TestCase):
    def test_narrative_comments_not_reported(self):
        """正例：裸词 / 惯用语 / 工具指令注释都不算死代码。"""
        items = _commented("/tmp/proj/notes.py", """\
# done
# allowed
# e.g. run(1)
# see: docs
# noqa: E501
# pylint: disable=missing-docstring
# NOTE: idempotent
# Author: Jane
VALUE = 1
""")
        self.assertEqual(items, [], [(i.title, i.line_range) for i in items])

    def test_commented_code_still_reported(self):
        """反例：注释掉的赋值 / import / 条件语句仍要报。"""
        items = _commented("/tmp/proj/old.py", """\
VALUE = 1
# result = compute(VALUE)
# import json
# if retry_count > 3:
""")
        ranges = [i.line_range for i in items]
        self.assertTrue(ranges, "注释掉的代码必须上报")
        # 三条连续代码注释应聚成一个块
        self.assertEqual(ranges[0], (2, 4))

    def test_mixed_block_only_code_reported(self):
        """正例：同一段里说明文字与代码混排时只报代码部分。"""
        items = _commented("/tmp/proj/mixed.py", """\
# NOTE: historical implementation
# result = compute(x)
""")
        ranges = [i.line_range for i in items]
        self.assertEqual(ranges, [(2, 2)], [(i.title, i.line_range) for i in items])

    def test_cjk_narrative_not_reported(self):
        """正例：中文说明性注释不算死代码。"""
        items = _commented("/tmp/proj/cn.py", """\
# 这一段说明检测口径
VALUE = 1
""")
        self.assertEqual(items, [])


if __name__ == "__main__":
    unittest.main()
