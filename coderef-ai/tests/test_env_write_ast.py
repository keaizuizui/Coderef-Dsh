# -*- coding: utf-8 -*-
"""AGENT-SEC-SECRET 收窄后补回 .env 写入召回（issue #14 回归）。"""
import os
import sys
import unittest

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from core.asa_scan import _scan_file


def _secrets(code):
    return [
        (r.risk_id, r.severity)
        for r in _scan_file("/tmp/proj/env_writer.py", code, ".py")
        if r.risk_id == "AGENT-SEC-SECRET"
    ]


class EnvWriteAstTest(unittest.TestCase):
    def test_path_env_write_text_reported(self):
        code = 'from pathlib import Path\nPath(".env").write_text("API_KEY=x")\n'
        self.assertEqual(_secrets(code), [("AGENT-SEC-SECRET", "high")])

    def test_assigned_env_path_write_text_reported(self):
        code = (
            "from pathlib import Path\n"
            "\n"
            'env_path = Path(".env")\n'
            "env_path.write_text(payload)\n"
        )
        self.assertEqual(_secrets(code), [("AGENT-SEC-SECRET", "high")])

    def test_path_env_open_write_reported(self):
        code = (
            "from pathlib import Path\n"
            'Path(".env").open("w").write("API_KEY=x")\n'
        )
        self.assertEqual(_secrets(code), [("AGENT-SEC-SECRET", "high")])

    def test_open_wrapped_path_reported(self):
        code = (
            "from pathlib import Path\n"
            'f = open(Path(".env"), "w")\n'
        )
        self.assertEqual(_secrets(code), [("AGENT-SEC-SECRET", "high")])

    def test_open_literal_env_write_still_reported(self):
        code = (
            "def save(path, value):\n"
            '    with open(".env", "w") as f:\n'
            "        f.write(value)\n"
        )
        self.assertEqual(_secrets(code), [("AGENT-SEC-SECRET", "high")])

    def test_div_concatenated_env_path_reported(self):
        code = (
            "from pathlib import Path\n"
            'env_path = Path(config_dir) / ".env"\n'
            "env_path.write_text(payload)\n"
        )
        self.assertEqual(_secrets(code), [("AGENT-SEC-SECRET", "high")])

    def test_other_file_write_text_not_reported(self):
        code = (
            "from pathlib import Path\n"
            'conf = Path("redis.conf")\n'
            "conf.write_text('maxmemory 1gb')\n"
            'path = Path(tmp) / "Review.lean"\n'
            "path.write_text(text)\n"
        )
        self.assertEqual(_secrets(code), [])

    def test_template_string_not_reported(self):
        code = (
            "TEMPLATE = '''\n"
            'Path(".env").write_text("API_KEY=x")\n'
            "'''\n"
        )
        self.assertEqual(_secrets(code), [])

    def test_untraceable_variable_name_not_reported(self):
        code = "env_path.write_text(payload)\n"
        self.assertEqual(_secrets(code), [])

    def test_env_read_not_reported(self):
        code = (
            "from pathlib import Path\n"
            'Path(".env").read_text()\n'
        )
        self.assertEqual(_secrets(code), [])


if __name__ == "__main__":
    unittest.main()
