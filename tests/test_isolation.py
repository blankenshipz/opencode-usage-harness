import tests  # noqa: F401  isolation guard: fresh temp HARNESS_STATE_DIR, refuses a live one
import importlib.util
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class IsolationTests(unittest.TestCase):
    def test_state_dir_is_a_fresh_temp_dir(self):
        self.assertEqual(os.environ.get("HARNESS_TEST_ISOLATED"), "1")
        self.assertTrue(tests.under_temp(os.environ["HARNESS_STATE_DIR"]), os.environ["HARNESS_STATE_DIR"])
        self.assertEqual(os.environ["HARNESS_STATE_DIR"], tests.ISOLATED_STATE_DIR)

    def test_no_module_resolves_its_state_path_outside_temp(self):
        from src import paths
        configure = _load("configure_isolation_probe", ROOT / "configure.py")
        install = _load("install_isolation_probe", ROOT / "install.py")
        resolved = {
            "src.paths.state_dir": paths.state_dir(),
            "src.paths.quota_cache_path": paths.quota_cache_path(),
            "src.paths.ownership_dir": paths.ownership_dir(),
            "configure.default_state_dir": configure.default_state_dir(),
            "install.checked_state": install.checked_state(None),
        }
        for name, value in resolved.items():
            self.assertTrue(tests.under_temp(value), f"{name}={value} is outside {tempfile.gettempdir()}")

    def test_every_test_module_imports_the_guard_first(self):
        missing = []
        for path in sorted((ROOT / "tests").glob("test_*.py")):
            first = next((line for line in path.read_text().splitlines() if re.match(r"(import|from) ", line)), "")
            if not first.startswith("import tests "):
                missing.append(path.name)
        self.assertEqual(missing, [])

    def test_refuses_an_inherited_live_state_dir(self):
        outside = str(Path(tempfile.gettempdir()).anchor) + "harness-not-a-temp-state"
        for name in tests.GUARDED:
            env = {**os.environ, name: outside}
            run = subprocess.run([sys.executable, "-c", "import tests; print('ran')"], cwd=ROOT, env=env,
                                 capture_output=True, text=True, timeout=60)
            self.assertEqual(run.returncode, 2, run.stderr)
            self.assertIn("refusing to run tests", run.stderr)
            self.assertNotIn("ran", run.stdout)
        run = subprocess.run([sys.executable, "-c", "import tests, os; print(os.environ['HARNESS_STATE_DIR'])"], cwd=ROOT,
                             env=dict(os.environ), capture_output=True, text=True, timeout=60)
        self.assertEqual(run.returncode, 0, run.stderr)
        fresh = run.stdout.strip()
        self.assertTrue(tests.under_temp(fresh))
        self.assertNotEqual(fresh, os.environ["HARNESS_STATE_DIR"])
        self.assertFalse(Path(fresh).exists(), "the child removes its state dir at exit")


if __name__ == "__main__":
    unittest.main()
