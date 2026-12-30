# -*- coding: utf-8 -*-
"""启发式 actor 归类回归（issue #35）。

背景：没有 target_arch 时，业务画布会退化成 business_semantics 的启发式 actor
分组。旧实现只按路径关键字匹配，把 `skills/**/assets/templates/playwright-*`、
测试、示例、文档路径误归进「用户界面」等业务板，并把只叫 data/client 的模块
按目录名归成「数据存储 / 用户界面」。

这里锁三件事：
  1. 测试 / 模板 / 示例 / 文档 / 资产路径一律不参与业务角色归类（落 unlabeled）；
  2. `playwright-*`、`*.test.*` / `*.spec.*` 不得归为 user_ui；
  3. `data` / `client` 这类通用 basename 不能仅凭自身进入 storage / user_ui，
     只有父目录给出业务上下文时才按上下文归类。
"""
import os
import sys
import tempfile
import unittest

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)


class HeuristicExclusionTest(unittest.TestCase):
    def test_assets_templates_playwright_are_excluded(self):
        from core.business_semantics import _classify_actor, _classify_stage, _is_excluded_module
        samples = [
            "dsh-traeskill/skills/build-web-data-visualization/pack/assets/templates/playwright-pdf-starter",
            "dsh-traeskill/skills/ui-kit/assets/templates/playwright-visual-regression-starter/index.ts",
            "tools/playwright-visual-regression-starter",
            "tools/playwright-starters.test",
            "docs/guide/getting-started",
            "tests/integration/flow",
            "src/__tests__/button",
            "fixtures/sample-data",
            "examples/demo-app/main",
            "packages/ui/templates/page.html",
        ]
        for module in samples:
            with self.subTest(module=module):
                self.assertTrue(_is_excluded_module(module), module)
                self.assertIsNone(_classify_actor(module), module)
                self.assertIsNone(_classify_stage(module), module)

    def test_test_files_never_user_ui(self):
        from core.business_semantics import _classify_actor
        for module in [
            "apps/dashboard/web/pages/overview.test.ts",
            "apps/dashboard/web/components/Button.spec.tsx",
            "web/views/home.spec.js",
            "tests/web/ui.spec.ts",
        ]:
            with self.subTest(module=module):
                self.assertNotEqual(_classify_actor(module), "user_ui")

    def test_generic_basenames_do_not_classify_alone(self):
        from core.business_semantics import _classify_actor
        self.assertIsNone(_classify_actor("dsh-opencode-dashboard/data"))
        self.assertIsNone(_classify_actor("dsh-traeskill/packages/dsh-skill-center/client"))
        # 父目录有业务上下文时，仍按上下文归类，而不是按 basename。
        self.assertEqual(_classify_actor("pipelines/ingest/data"), "core_logic")
        self.assertEqual(_classify_actor("web/client"), "user_ui")

    def test_annotate_modules_keeps_excluded_unlabeled(self):
        from core.business_semantics import _annotate_modules, UNLABELED_ACTOR, UNLABELED_STAGE
        modules = [
            "dsh-traeskill/skills/build-web-data-visualization/pack/assets/templates/playwright-pdf-starter",
            "tools/playwright-starters.test",
            "docs/guide/getting-started",
            "tests/integration/flow.test.ts",
            "dsh-opencode-dashboard/data",
            "dsh-skill-center/client",
            "apps/dashboard/web/pages/overview.ts",
            "services/order-service/index.ts",
            "storage/order_repository.py",
        ]
        with tempfile.TemporaryDirectory() as tmp:
            rows = {row["module"]: row for row in _annotate_modules(tmp, modules)}
        for module in modules[:6]:
            with self.subTest(module=module):
                self.assertEqual(rows[module]["actor"], UNLABELED_ACTOR)
                self.assertEqual(rows[module]["stage"], UNLABELED_STAGE)
                self.assertFalse(rows[module]["value_node"])
        self.assertEqual(rows["apps/dashboard/web/pages/overview.ts"]["actor"], "user_ui")
        self.assertEqual(rows["services/order-service/index.ts"]["actor"], "core_logic")
        self.assertEqual(rows["storage/order_repository.py"]["actor"], "storage")


if __name__ == "__main__":
    unittest.main()
