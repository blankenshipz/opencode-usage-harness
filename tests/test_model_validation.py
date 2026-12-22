import tests  # noqa: F401  isolation guard: fresh temp HARNESS_STATE_DIR, refuses a live one
import contextlib
import io
import json
import os
import unittest
from pathlib import Path

from src import model_validation as mv
from tests import test_deploy as td

ROOT = Path(__file__).resolve().parents[1]
MODELS = {"FAST": "openai/small#low", "BALANCED": "openai/mid#medium", "STRONG": "anthropic/big#high", "MAXIMUM": "anthropic/big#max"}
CATALOG = [{"providerID": "openai", "id": "small", "variants": [{"id": "low"}]},
           {"providerID": "openai", "id": "mid", "variants": ["medium"]},
           {"providerID": "anthropic", "id": "big", "variants": [{"id": "high"}, {"id": "max"}]}]


class CatalogRunner(td.FakeRunner):
    """Answers /api/model from `catalogs` (the last one repeats)."""
    def __init__(self, *catalogs, **kw):
        super().__init__(**kw)
        self.catalogs = list(catalogs)

    def __call__(self, argv, cwd=None, timeout=60):
        if "/api/model" in argv:
            self.calls.append(list(argv))
            reply = self.catalogs.pop(0) if len(self.catalogs) > 1 else self.catalogs[0]
            return reply if isinstance(reply, tuple) else (0, json.dumps({"location": {}, "data": reply}))
        return super().__call__(argv, cwd=cwd, timeout=timeout)

    def model_calls(self):
        return [c for c in self.calls if "/api/model" in c]


class ModelReferenceTests(unittest.TestCase):
    def test_missing_provider_model_and_variant_are_named(self):
        self.assertEqual(mv.missing_references(MODELS, CATALOG), [])
        self.assertIn("provider anthropic has no models", mv.missing_references(MODELS, CATALOG[:2])[0])
        self.assertIn("model mid is not in the catalog", mv.missing_references(MODELS, [CATALOG[0], CATALOG[2]])[0])
        found = mv.missing_references({**MODELS, "FAST": "openai/small#high", "BALANCED": "bad"}, CATALOG)
        self.assertEqual(len(found), 2)
        self.assertIn("variant high is not offered", found[0])
        self.assertIn("BALANCED: not a provider/model#variant", found[1])
        disabled = [{**CATALOG[0], "enabled": False}, *CATALOG[1:]]
        self.assertIn("model small", mv.missing_references(MODELS, disabled)[0])

    def test_catalog_shapes(self):
        self.assertEqual(mv.parse_catalog(json.dumps(CATALOG)), CATALOG)
        self.assertEqual(mv.parse_catalog(json.dumps({"data": CATALOG})), CATALOG)
        for bad in ("", "<html>", "{}", '{"data": [1]}', "null"):
            self.assertIsNone(mv.parse_catalog(bad))

    def test_bridge_model_drift(self):
        for model in ({"providerID": "anthropic", "id": "big", "variant": "high"}, {"id": "big"}):
            self.assertIsNone(mv.bridge_model_warning({"model": model}, MODELS))
        self.assertIsNone(mv.bridge_model_warning({}, MODELS))
        for model in ({"providerID": "anthropic", "id": "old", "variant": "high"}, {"providerID": "anthropic", "id": "big", "variant": "low"}):
            self.assertIn(model["id"], mv.bridge_model_warning({"model": model}, MODELS))

    def test_example_policy_is_valid_and_consistent(self):
        from configure import validate_routing_policy
        policy = json.loads((ROOT / "config/routing-policy.example.json").read_text())
        validate_routing_policy(policy)
        for candidates in policy["roles"].values():
            for candidate in candidates:
                self.assertEqual(mv.parse_reference(candidate["ref"])[1], policy["profiles"][candidate["profile"]]["model"])


class ModelPreflightTests(td.DeployTests):
    """Deploy preflight; only the tests defined here run (see load_tests)."""
    def setUp(self):
        super().setUp()
        (self.root / "models.json").write_text(json.dumps(MODELS))

    def current(self):
        return Path(os.readlink(self.prefix / "current")).name

    def test_missing_tier_refused_with_exit_7_before_any_change(self):
        for dry_run in (True, False):
            runner = CatalogRunner(CATALOG[:2])
            code, _, err, _ = self.run_deploy(lambda: self.fail("refused before the idle probe"), runner=runner, dry_run=dry_run)
            self.assertEqual(code, INSTALL_EXIT)
            self.assertIn("STRONG anthropic/big#high", err)
            self.assertEqual(self.current(), "0.3.9")
            self.assertEqual(json.loads(self.bridge.read_text())["guard_entry"], "old")
            self.assertEqual(len(runner.model_calls()), mv.CATALOG_ATTEMPTS)

    def test_full_catalog_deploys_and_cold_catalog_is_retried(self):
        for catalogs in ((CATALOG,), ([], CATALOG), ((1, ""), CATALOG)):
            runner = CatalogRunner(*catalogs)
            code, _, err, _ = self.run_deploy(lambda: {"busy": 0}, runner=runner)
            self.assertEqual(code, 0, err)
            self.assertNotIn("model references", err)
            self.assertEqual(len(runner.model_calls()), len(catalogs))
        self.assertIn("x-opencode-directory:%s" % self.project, runner.model_calls()[0])

    def test_stopped_service_only_warns_and_is_not_started(self):
        runner = CatalogRunner([], service_down=True)
        code, _, err, _ = self.run_deploy(lambda: {"busy": 0}, runner=runner, dry_run=True)
        self.assertEqual(code, 0)
        self.assertIn("service is not running; model references not checked", err)
        self.assertEqual(runner.model_calls(), [])

    def test_unreadable_status_catalog_or_models_only_warns(self):
        for runner in (CatalogRunner((1, "")), CatalogRunner((0, "<html>")), CatalogRunner([], status_reply=(127, ""))):
            code, _, err, _ = self.run_deploy(lambda: {"busy": 0}, runner=runner, dry_run=True)
            self.assertEqual(code, 0)
            self.assertIn("model references not checked", err)
        (self.root / "models.json").unlink()
        code, _, err, _ = self.run_deploy(lambda: {"busy": 0}, runner=CatalogRunner([]), dry_run=True)
        self.assertEqual(code, 0)
        self.assertIn("models.json is missing", err)

    def test_bridge_model_outside_tiers_warns(self):
        self.bridge.write_text(json.dumps({"guard_entry": "old", "model": {"providerID": "anthropic", "id": "old", "variant": "high"}}))
        code, _, err, _ = self.run_deploy(lambda: {"busy": 0}, runner=CatalogRunner(CATALOG), dry_run=True)
        self.assertEqual(code, 0)
        self.assertIn("bridge model anthropic/old#high is not one of", err)

    def test_allow_missing_models_warns_and_deploys(self):
        for dry_run in (True, False):
            code, _, err, _ = self.run_deploy(lambda: {"busy": 0}, runner=CatalogRunner(CATALOG[:2]), dry_run=dry_run,
                                              allow_missing_models=True)
            self.assertEqual(code, 0, err)
            self.assertIn("deploy: warning:", err)
            self.assertIn("STRONG anthropic/big#high", err)
            self.assertNotIn("deploy refused", err)
        self.assertEqual(self.current(), "0.4.0")

    def rollback(self, runner, **kw):
        out, err, clock = io.StringIO(), io.StringIO(), td.FakeClock()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = td.INSTALL.rollback(self.prefix, td.args(project=[self.project], **kw), probe=lambda: {"busy": 0},
                                       runner=runner, sleep=clock.sleep, clock=clock)
        return code, out.getvalue(), err.getvalue()

    def test_rollback_is_not_blocked_by_a_missing_tier_of_the_running_service(self):
        # 0.4.0 is live with a provider that failed to load: its catalog lacks the anthropic tiers.
        self.assertEqual(self.run_deploy(lambda: {"busy": 0}, runner=CatalogRunner(CATALOG))[0], 0)
        self.assertEqual(self.current(), "0.4.0")
        for catalog in (CATALOG[:2], []):
            code, _, err = self.rollback(CatalogRunner(catalog, release="0.3.9"), dry_run=True, restart=True)
            self.assertEqual(code, 0, err)
            self.assertEqual(self.current(), "0.4.0")
        code, out, err = self.rollback(CatalogRunner(CATALOG[:2], release="0.3.9"), restart=True)
        self.assertEqual(code, 0, err)
        self.assertIn("provider anthropic has no models", err)
        self.assertIn("rolled back to 0.3.9", out)
        self.assertEqual(self.current(), "0.3.9")

    def test_recovery_redeploy_of_current_under_a_missing_tier(self):
        # The command recover-live.sh runs: deploy CURRENT --restart --allow-missing-models.
        parsed = td.INSTALL.parser().parse_args(["--prefix", str(self.prefix), "deploy", "0.3.9", "--restart", "--allow-missing-models"])
        self.assertTrue(parsed.allow_missing_models)
        strict = td.INSTALL.parser().parse_args(["--prefix", str(self.prefix), "deploy", "0.3.9"])
        self.assertFalse(strict.allow_missing_models)
        for allow, expected in ((False, INSTALL_EXIT), (True, 0)):
            runner = CatalogRunner(CATALOG[:2], release="0.3.9")
            code, _, err, _ = self.run_deploy(lambda: {"busy": 0}, runner=runner, release="0.3.9", restart=True,
                                              allow_missing_models=allow)
            self.assertEqual(code, expected, err)
            self.assertEqual(any(c[-2:] == ["service", "start"] for c in runner.calls), allow)
            self.assertIn("STRONG anthropic/big#high", err)
        self.assertEqual(self.current(), "0.3.9")


INSTALL_EXIT = td.INSTALL.DEPLOY_PREFLIGHT_EXIT


def load_tests(loader, _standard, _pattern):
    suite = unittest.TestSuite(loader.loadTestsFromTestCase(ModelReferenceTests))
    # DeployTests is reused for its fixture only; its own tests run in test_deploy.py.
    suite.addTests(ModelPreflightTests(name) for name in vars(ModelPreflightTests) if name.startswith("test_"))
    return suite


if __name__ == "__main__":
    unittest.main()
