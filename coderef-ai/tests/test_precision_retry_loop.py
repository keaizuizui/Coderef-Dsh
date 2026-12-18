# -*- coding: utf-8 -*-
"""重试识别精度：手写重试循环（计数 + 条件重入）也算"有重试逻辑"。

实测问题：AGENT-RESILIENCE 相关判定只 grep tenacity/retry/backoff 关键词，
项目手写了 5 次重试循环仍被判「缺少重试退避」。

正例 = 计数循环 + try/except 再入/放弃路径 → has_retry_logic=True；
反例 = 普通计数循环、无计数的异常跳过循环 → 不得误判为有重试。
"""

import unittest

from core.innovation_propagation_detector import _extract_capability_signature


def _sig(source):
    return _extract_capability_signature("/tmp/proj/mod.py", source)


class HandwrittenRetryTest(unittest.TestCase):
    def test_for_range_retry_with_sleep(self):
        """正例：for attempt in range(5) + except 后落空重入。"""
        sig = _sig("""\
import time


def call_api(client):
    for attempt in range(5):
        try:
            return client.request()
        except TimeoutError:
            time.sleep(0.2)
    raise RuntimeError("retries exhausted")
""")
        self.assertTrue(sig.has_retry_logic)

    def test_for_range_retry_with_continue(self):
        """正例：for i in range(max_retries) + except: continue。"""
        sig = _sig("""\
def run(fn, max_retries):
    for i in range(max_retries):
        try:
            return fn()
        except OSError:
            continue
    return None
""")
        self.assertTrue(sig.has_retry_logic)

    def test_while_counter_retry(self):
        """正例：while attempts < 5 + 计数自增 + except 条件判断。"""
        sig = _sig("""\
def run(fn):
    attempts = 0
    while attempts < 5:
        attempts += 1
        try:
            return fn()
        except ValueError:
            if attempts >= 5:
                raise
    return None
""")
        self.assertTrue(sig.has_retry_logic)

    def test_keyword_detection_still_works(self):
        """回归：库关键词形态（tenacity/retry）保持原判定。"""
        sig = _sig("""\
from tenacity import retry, stop_after_attempt


@retry(stop=stop_after_attempt(3))
def call():
    return 1
""")
        self.assertTrue(sig.has_retry_logic)

    def test_plain_range_loop_not_retry(self):
        """反例：普通计数循环（无异常再入）不是重试。"""
        sig = _sig("""\
def scan():
    for attempt in range(3):
        print(attempt)
    return None
""")
        self.assertFalse(sig.has_retry_logic)

    def test_item_loop_with_except_continue_not_retry(self):
        """反例：遍历数据、异常跳过的循环不是"重试计数"。"""
        sig = _sig("""\
def scan(items):
    for item in items:
        try:
            handle(item)
        except ValueError:
            continue
    return None
""")
        self.assertFalse(sig.has_retry_logic)


if __name__ == "__main__":
    unittest.main()
