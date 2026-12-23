import tests  # noqa: F401  isolation guard: fresh temp HARNESS_STATE_DIR, refuses a live one
import argparse
import contextlib
import hashlib
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("harness_installer_deploy", ROOT / "install.py")
INSTALL = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(INSTALL)


def args(**overrides):
    base = dict(release="0.4.0", wait=0, restart=False, dry_run=False, force=False, project=None, root=None,
                env_file=None, bridge=None, gateway_dir=None, opencode_db=None, backup_dir=None,
                resume_command="", skip_validate=True)
    base.update(overrides)
    return argparse.Namespace(**base)


def plugin_list(*entries):
    return json.dumps({"data": list(entries)})


def guard_plugin(release, status="active"):
    path = "/p/releases/%s/plugins/v2/subscription-guard/index.mjs" % release
    return {"id": "subscription.guard", "source": {"type": "local", "path": path}, "state": {"status": status}}


class FakeRunner:
    """`plugin_down` scripts the first /api/plugin replies while the service starts (e.g. [(1, ""), (0, "<html>")]);
    `never_up=True` keeps it down for good; `stale_reports` answers JSON without the release path that many times
    (an int counts across all projects, a dict {project: n} counts per project)."""
    def __init__(self, release="0.4.0", resume_available=False, fail_on=None, plugin_down=(), never_up=False, stale_reports=0,
                 service_down=False, plugin_body=None, status_reply=None, resume_reply=(0, "[]")):
        self.calls, self.release, self.resume_available, self.fail_on = [], release, resume_available, fail_on
        self.plugin_down, self.never_up, self.stale_reports = list(plugin_down), never_up, stale_reports
        self.service_down, self.plugin_body = service_down, plugin_body
        self.plugin_calls, self.cwds = 0, []
        self.status_reply, self.resume_reply = status_reply, resume_reply

    def __call__(self, argv, cwd=None, timeout=60):
        self.calls.append(list(argv))
        self.cwds.append(cwd)
        if self.fail_on and self.fail_on in " ".join(argv):
            return 1, ""
        if argv[-2:] == ["service", "status"]:
            # Real opencode 2.0.30 output (Fable L1): exit 0 with "stopped" or the service URL.
            if self.status_reply is not None:
                return self.status_reply
            return (0, "stopped\n") if self.service_down else (0, "http://127.0.0.1:4096\n")
        if "/api/plugin" in argv and self.plugin_body is not None:
            self.plugin_calls += 1
            return 0, self.plugin_body
        if "/api/plugin" in argv:
            self.plugin_calls += 1
            if self.never_up:
                return 1, "connection refused"
            if self.plugin_down:
                return self.plugin_down.pop(0)
            # The project comes from the x-opencode-directory header (calls run with cwd=<root>, Fable L5).
            project = next((a.split(":", 1)[1] for a in argv if a.startswith("x-opencode-directory:")), cwd)
            stale = self.stale_reports.get(project, 0) if isinstance(self.stale_reports, dict) else self.stale_reports
            if stale:  # up, but still reporting the previous release's plugins
                if isinstance(self.stale_reports, dict):
                    self.stale_reports[project] -= 1
                else:
                    self.stale_reports -= 1
                return 0, plugin_list(guard_plugin("0.3.9"))
            return 0, plugin_list(guard_plugin(self.release))
        if "--help" in argv:
            return (0 if self.resume_available else 2), ""
        if "--all-interrupted" in argv or argv[-1:] == ["resume"]:
            return self.resume_reply
        return 0, ""


class FakeClock:
    """Monotonic clock that only advances when the code under test sleeps."""
    def __init__(self):
        self.now, self.sleeps = 0.0, []

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.now += seconds


GIT_ENV = {"GIT_AUTHOR_NAME": "fixture", "GIT_AUTHOR_EMAIL": "fixture@example.invalid", "GIT_COMMITTER_NAME": "fixture",
           "GIT_COMMITTER_EMAIL": "fixture@example.invalid", "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1"}


def git_env():
    return {**{k: v for k, v in os.environ.items() if not k.startswith("GIT_")}, **GIT_ENV}


def git(*argv, cwd=None):
    return subprocess.run(["git", *argv], cwd=cwd, capture_output=True, text=True, env=git_env(), check=True).stdout.strip()


class GitFixture:
    """origin (bare) with commits v1 -> v2 on main; `work` is a clone whose HEAD is v1 (origin/main = v2)."""
    def __init__(self, root: Path):
        seed, self.origin, self.work = root / "wr-seed", root / "wr-origin.git", root / "wr"
        git("init", "-q", "-b", "main", str(seed))
        (seed / "f").write_text("1")
        git("add", "f", cwd=seed)
        git("commit", "-qm", "v1", cwd=seed)
        self.v1 = git("rev-parse", "HEAD", cwd=seed)
        (seed / "f").write_text("2")
        git("commit", "-qam", "v2", cwd=seed)
        self.v2 = git("rev-parse", "HEAD", cwd=seed)
        git("clone", "-q", "--bare", str(seed), str(self.origin))
        git("clone", "-q", str(self.origin), str(self.work))
        git("reset", "-q", "--hard", self.v1, cwd=self.work)

    def head(self):
        return git("rev-parse", "HEAD", cwd=self.work)


class GitRunner(FakeRunner):
    """FakeRunner that runs `git` for real (fixture repos only), so merge/checkout/rev-parse semantics are real."""
    def __call__(self, argv, cwd=None, timeout=60):
        if argv and argv[0] == "git" and not (self.fail_on and self.fail_on in " ".join(argv)):
            self.calls.append(list(argv))
            self.cwds.append(cwd)
            done = subprocess.run(argv, cwd=cwd, capture_output=True, text=True, timeout=timeout, env=git_env())
            return done.returncode, done.stdout
        return super().__call__(argv, cwd=cwd, timeout=timeout)


class StateRunner(GitRunner):
    """Mutates and observes live state like the real commands would (Fable dec8 a5 M2).

    configure.py rewrites opencode.json and routing-policy.json before `configure_code` is returned;
    `configure.py --check` writes nothing and returns `check_reply`;
    each `service start` / gateway start records which release `current` names at that moment;
    `start_fails` / `gateway_fails` fail that many calls; `on_start` / `on_configure` may raise or signal."""
    def __init__(self, prefix, state_config, start_fails=0, gateway_fails=0, configure_code=0, on_start=None, on_configure=None,
                 check_reply=(0, "Check passed; nothing was written.\n"), **kw):
        super().__init__(**kw)
        self.prefix, self.state_config = prefix, state_config
        self.start_fails, self.gateway_fails, self.configure_code = start_fails, gateway_fails, configure_code
        self.on_start, self.on_configure, self.check_reply = on_start, on_configure, check_reply
        self.starts, self.gateway_starts = [], []

    def live(self):
        return Path(os.readlink(self.prefix / "current")).name

    def __call__(self, argv, cwd=None, timeout=60):
        joined = " ".join(argv)
        if "configure.py" in joined:
            self.calls.append(list(argv))
            if argv[-1] == "--check":
                return self.check_reply
            (self.state_config / "opencode.json").write_text('{"generated":"new"}')
            (self.state_config / "routing-policy.json").write_text('{"policy":"new"}')
            if self.on_configure:
                self.on_configure()
            return self.configure_code, ""
        if argv[-2:] == ["service", "start"]:
            self.calls.append(list(argv))
            self.starts.append(self.live())
            if self.on_start:
                self.on_start()
            if self.start_fails:
                self.start_fails -= 1
                return 1, ""
            return 0, ""
        if joined.endswith("start-gateway.sh"):
            self.calls.append(list(argv))
            self.gateway_starts.append(self.live())
            if self.gateway_fails:
                self.gateway_fails -= 1
                return 1, ""
            return 0, ""
        return super().__call__(argv, cwd=cwd, timeout=timeout)


class DeployTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.prefix = self.root / "harness"
        for name in ("0.3.9", "0.4.0"):
            (self.prefix / "releases" / name / "plugins/v2").mkdir(parents=True)
        os.symlink(self.prefix / "releases/0.3.9", self.prefix / "current")
        (self.root / "state/config").mkdir(parents=True)
        (self.root / "state/config/opencode.json").write_text('{"secret":"do-not-print"}')
        self.bridge = self.root / "workrelay-bridge.json"
        self.bridge.write_text(json.dumps({"guard_entry": "old", "other": 1}))
        os.chmod(self.bridge, 0o600)
        self.project = str(self.root / "proj")
        os.mkdir(self.project)
        floor = mock.patch.object(INSTALL, "ANCESTOR_FLOOR", self.root)  # /tmp itself is 1777
        floor.start()
        self.addCleanup(floor.stop)

    def tearDown(self):
        self.temp.cleanup()

    def run_deploy(self, probe, **kw):
        out, err = io.StringIO(), io.StringIO()
        runner = kw.pop("runner", FakeRunner())
        clock = kw.pop("clock", FakeClock())
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = INSTALL.deploy(self.prefix, args(project=[self.project], **kw), probe=probe, runner=runner,
                                  sleep=clock.sleep, clock=clock)
        return code, out.getvalue(), err.getvalue(), runner

    def test_refuses_when_busy_with_exit_3(self):
        code, out, err, _ = self.run_deploy(lambda: {"pending": {self.project: 2}, "busy": 1})
        self.assertEqual(code, 3)
        self.assertIn("2 pending permission ask(s)", err)
        self.assertIn("1 busy session(s)", err)
        self.assertEqual(os.readlink(self.prefix / "current"), str(self.prefix / "releases/0.3.9"))
        self.assertEqual(json.loads(self.bridge.read_text())["guard_entry"], "old")

    def test_wait_polls_until_idle(self):
        states = iter([{"pending": {}, "busy": 1}, {"pending": {}, "busy": 1}, {"pending": {}, "busy": 0}, {"busy": 0}])
        ticks = iter(range(100))
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = INSTALL.deploy(self.prefix, args(project=[self.project], wait=60), probe=lambda: next(states),
                                  runner=FakeRunner(), sleep=lambda s: None, clock=lambda: next(ticks))
        self.assertEqual(code, 0, err.getvalue())
        self.assertIn("waiting", out.getvalue())

    def test_wait_gives_up(self):
        ticks = iter(range(0, 1000, 30))
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = INSTALL.deploy(self.prefix, args(project=[self.project], wait=60), probe=lambda: {"busy": 2},
                                  runner=FakeRunner(), sleep=lambda s: None, clock=lambda: next(ticks))
        self.assertEqual(code, 3)

    def test_idle_deploy_switches_links_backs_up_and_updates_bridge(self):
        code, out, err, runner = self.run_deploy(lambda: {"pending": {self.project: 0}, "busy": 0})
        self.assertEqual(code, 0, err)
        self.assertEqual(Path(os.readlink(self.prefix / "current")).name, "0.4.0")
        self.assertEqual(Path(os.readlink(self.prefix / "previous")).name, "0.3.9")
        bridge = json.loads(self.bridge.read_text())
        self.assertTrue(bridge["guard_entry"].endswith("releases/0.4.0/plugins/v2/subscription-guard/index.mjs"))
        self.assertEqual(bridge["other"], 1)
        self.assertEqual(self.bridge.stat().st_mode & 0o777, 0o600)
        backups = list((self.root / "backups").iterdir())
        self.assertEqual(len(backups), 1)
        self.assertTrue((backups[0] / "opencode.json").is_file())
        self.assertEqual((backups[0] / "harness-current.txt").read_text().strip(), "0.3.9")
        self.assertNotIn("do-not-print", out + err)
        self.assertFalse(any(c[-3:] == ["service", "stop"] or c[-2:] == ["service", "stop"] for c in runner.calls))
        self.assertIn("resume hook disabled", out)

    def test_not_loaded_exit_4(self):
        clock = FakeClock()
        code, out, err, runner = self.run_deploy(lambda: {"busy": 0}, runner=FakeRunner(release="other"), clock=clock)
        self.assertEqual(code, 4)
        self.assertIn("not loaded", err)
        # The service answered, but never with the release path: polled until the deadline, then exit 4.
        self.assertGreaterEqual(clock.now, INSTALL.WARM_WAIT_SECONDS)
        self.assertGreater(runner.plugin_calls, 2)

    def test_warm_check_waits_for_service_after_restart(self):
        # 0.4.1 deploy: the first /api/plugin calls after the restart failed or were not JSON.
        clock = FakeClock()
        runner = FakeRunner(plugin_down=[(1, ""), (0, ""), (0, "<html>starting</html>"), (7, "connection refused")])
        code, out, err, _ = self.run_deploy(lambda: {"busy": 0}, restart=True, runner=runner, clock=clock)
        self.assertEqual(code, 0, err)
        self.assertNotIn("not loaded", err)
        self.assertIn("waiting up to", out)
        self.assertIn("1 plugin(s) from 0.4.0", out)
        self.assertEqual(runner.plugin_calls, 6)  # 4 down, 1 that loads plugins, 1 that reports them
        self.assertEqual(clock.sleeps[-4:], [INSTALL.WARM_POLL_SECONDS] * 4)  # one poll interval per failed call

    def test_warm_check_retries_until_release_is_reported(self):
        clock = FakeClock()
        runner = FakeRunner(stale_reports=3)
        code, out, err, _ = self.run_deploy(lambda: {"busy": 0}, runner=runner, clock=clock)
        self.assertEqual(code, 0, err)
        self.assertEqual(runner.plugin_calls, 4)
        self.assertNotIn("waiting up to", out)  # the service was up; only the plugin report lagged

    def test_warm_check_exit_4_when_service_never_comes_up(self):
        clock = FakeClock()
        runner = FakeRunner(never_up=True)
        code, out, err, _ = self.run_deploy(lambda: {"busy": 0}, runner=runner, clock=clock)
        self.assertEqual(code, 4)
        self.assertIn("not loaded", err)
        self.assertGreaterEqual(clock.now, INSTALL.WARM_WAIT_SECONDS)
        self.assertLess(clock.now, INSTALL.WARM_WAIT_SECONDS + INSTALL.WARM_POLL_SECONDS + 1)
        self.assertTrue(all(s <= INSTALL.WARM_POLL_SECONDS for s in clock.sleeps))

    def test_warm_check_deadline_is_shared_across_projects(self):
        other = str(self.root / "proj2")
        os.mkdir(other)
        clock = FakeClock()
        runner = FakeRunner(never_up=True)
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = INSTALL.deploy(self.prefix, args(project=[self.project, other]), probe=lambda: {"busy": 0},
                                  runner=runner, sleep=clock.sleep, clock=clock)
        self.assertEqual(code, 4)
        self.assertIn(other, err.getvalue())
        self.assertLess(clock.now, INSTALL.WARM_WAIT_SECONDS + INSTALL.WARM_POLL_SECONDS + 1)
        self.assertNotIn("waiting up to 0s", out.getvalue())
        self.assertIn("no wait budget left", out.getvalue())

    def test_warm_check_late_service_still_gives_later_projects_a_report_budget(self):
        # Fable M1: the service answers only ~58 s into the 60 s window; a later project still needs
        # a couple of stale plugin reports.  It must get its own report budget, not just the shared leftover.
        projects = [self.project]
        for name in ("proj2", "proj3"):
            projects.append(str(self.root / name))
            os.mkdir(projects[-1])
        clock = FakeClock()
        down = int(INSTALL.WARM_WAIT_SECONDS / INSTALL.WARM_POLL_SECONDS) - 1  # up at t=58 with 2 s polls
        runner = FakeRunner(plugin_down=[(1, "")] * down, stale_reports={projects[1]: 3, projects[2]: 2})
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = INSTALL.deploy(self.prefix, args(project=projects), probe=lambda: {"busy": 0},
                                  runner=runner, sleep=clock.sleep, clock=clock)
        self.assertEqual(code, 0, err.getvalue())
        for project in projects:
            self.assertIn("%s: 1 plugin(s) from 0.4.0" % project, out.getvalue())
        self.assertGreater(clock.now, INSTALL.WARM_WAIT_SECONDS)  # past the shared window, on the report budget
        self.assertLess(clock.now, INSTALL.WARM_WAIT_SECONDS + 3 * INSTALL.WARM_REPORT_SECONDS)

    def test_warm_check_report_budget_is_bounded_after_late_start(self):
        # Service up at t=58 but the release never shows: exit 4 after the per-project report budget, no hang.
        other = str(self.root / "proj2")
        os.mkdir(other)
        clock = FakeClock()
        down = int(INSTALL.WARM_WAIT_SECONDS / INSTALL.WARM_POLL_SECONDS) - 1
        runner = FakeRunner(release="other", plugin_down=[(1, "")] * down)
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = INSTALL.deploy(self.prefix, args(project=[self.project, other]), probe=lambda: {"busy": 0},
                                  runner=runner, sleep=clock.sleep, clock=clock)
        self.assertEqual(code, 4)
        self.assertLessEqual(clock.now, INSTALL.WARM_WAIT_SECONDS + 2 * (INSTALL.WARM_REPORT_SECONDS + INSTALL.WARM_POLL_SECONDS))

    def test_restart_and_resume_hook(self):
        runner = FakeRunner(resume_available=True)
        code, out, err, _ = self.run_deploy(lambda: {"busy": 0}, restart=True, runner=runner, resume_command="wr resume")
        self.assertEqual(code, 0, err)
        flat = [" ".join(c) for c in runner.calls]
        self.assertTrue(any(c.endswith("opencode service stop") for c in flat))
        self.assertTrue(any(c.endswith("opencode service start") for c in flat))
        self.assertTrue(any(c.endswith("wr resume") for c in flat))
        self.assertIn("resume hook exit 0", out)

    def test_resume_hook_skipped_without_restart(self):
        runner = FakeRunner(resume_available=True)
        code, out, err, _ = self.run_deploy(lambda: {"busy": 0}, resume_command="wr resume", runner=runner)
        self.assertEqual(code, 0, err)
        self.assertIn("resume hook skipped: nothing was restarted", out)
        self.assertFalse(any("wr" in c for c in runner.calls))

    # --- 0.4.7 resume hook result (Fable dec6 M1) ----------------------------------------
    def test_resume_hook_absent_after_restart_exits_6(self):
        code, out, err, _ = self.run_deploy(lambda: {"busy": 0}, resume_command="wr resume", restart=True)
        self.assertEqual(code, INSTALL.DEPLOY_RESUME_FAILED_EXIT)
        self.assertEqual(code, 6)
        self.assertIn("resume hook unavailable", err)
        self.assertNotIn("\ndeployed 0.4.0\n", "\n" + out)
        self.assertIn("deployed 0.4.0, but the resume hook failed (exit 6)", err)
        self.assertEqual(os.readlink(self.prefix / "current"), str(self.prefix / "releases/0.4.0"), "not rolled back")

    def test_resume_hook_exit_codes_are_explained_and_fail_the_deploy(self):
        rows = json.dumps([{"session": "ses_secret_a", "kind": "managed", "status": "resumed"},
                           {"session": "ses_secret_b", "kind": "legacy", "status": "scope_denied", "denial_code": "x"}])
        for exit_code, meaning in ((2, "error before any root ran"), (3, "scope denied"), (4, "service unavailable"), (5, "partial")):
            runner = FakeRunner(resume_available=True, resume_reply=(exit_code, rows))
            code, out, err, _ = self.run_deploy(lambda: {"busy": 0}, restart=True, runner=runner, resume_command="wr resume")
            self.assertEqual(code, 6, (exit_code, err))
            self.assertIn("resume hook failed: exit %d = %s" % (exit_code, meaning), err)
            self.assertIn("1 resumed, 1 scope_denied", err)
            self.assertIn("Re-run with the same restart id", err)
            self.assertNotIn("ses_secret", out + err)

    def test_resume_hook_success_after_restart_exits_0_and_warm_failure_wins(self):
        rows = json.dumps([{"session": "s", "kind": "managed", "status": "no_interrupted_children"}])
        runner = FakeRunner(resume_available=True, resume_reply=(0, rows))
        code, out, err, _ = self.run_deploy(lambda: {"busy": 0}, restart=True, runner=runner, resume_command="wr resume")
        self.assertEqual(code, 0, err)
        self.assertIn("resume hook exit 0 (1 no_interrupted_children)", out)
        # A release that is not loaded (exit 4) is reported before a failed hook.
        runner = FakeRunner(resume_available=True, resume_reply=(4, "[]"), never_up=True)
        code, out, err, _ = self.run_deploy(lambda: {"busy": 0}, restart=True, runner=runner, resume_command="wr resume")
        self.assertEqual(code, 4)
        self.assertIn("resume hook failed: exit 4 = service unavailable", err)

    def test_resume_hook_disabled_or_no_owner_does_not_fail(self):
        code, out, err, _ = self.run_deploy(lambda: {"busy": 0}, restart=True, resume_command="")
        self.assertEqual(code, 0, err)
        self.assertIn("resume hook disabled", out)
        code, out, err, _ = self.run_deploy(lambda: {"busy": 0}, restart=True, resume_command=None)
        self.assertEqual(code, 0, err)
        self.assertIn("no workrelay owner", out)

    def test_rollback_reports_resume_failure(self):
        os.symlink(self.prefix / "releases/0.3.9", self.prefix / "previous")
        os.unlink(self.prefix / "current")
        os.symlink(self.prefix / "releases/0.4.0", self.prefix / "current")
        out, err = io.StringIO(), io.StringIO()
        runner = FakeRunner(release="0.3.9", resume_available=True, resume_reply=(3, "[]"))
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = INSTALL.rollback(self.prefix, args(project=[self.project], restart=True, resume_command="wr resume"),
                                    probe=lambda: {"busy": 0}, runner=runner, sleep=lambda s: None, clock=lambda: 0)
        self.assertEqual(code, 6, err.getvalue())
        self.assertIn("resume hook failed (exit 6)", err.getvalue())

    def test_dry_run_changes_nothing(self):
        code, out, err, _ = self.run_deploy(lambda: self.fail("probe must not run"), dry_run=True, restart=True)
        self.assertEqual(code, 0)
        self.assertIn("opencode service stop", out)
        self.assertEqual(Path(os.readlink(self.prefix / "current")).name, "0.3.9")

    def test_missing_release(self):
        with self.assertRaises(INSTALL.InstallError):
            INSTALL.deploy(self.prefix, args(release="9.9.9"), probe=lambda: {})

    def test_cli_dispatch_refuses_busy_via_force_false(self):
        parsed = INSTALL.parser().parse_args(["--prefix", str(self.prefix), "deploy", "0.4.0", "--wait", "5", "--restart", "--dry-run"])
        self.assertEqual((parsed.release, parsed.wait, parsed.restart, parsed.dry_run), ("0.4.0", 5.0, True, True))

    def flat(self, runner):
        return [" ".join(c) for c in runner.calls]

    def test_configure_runs_new_release_with_models_and_state(self):
        code, out, err, runner = self.run_deploy(lambda: {"busy": 0})
        self.assertEqual(code, 0, err)
        cmd = [c for c in self.flat(runner) if "configure.py" in c][0]
        self.assertIn(str(self.prefix / "releases/0.4.0/configure.py"), cmd)
        self.assertIn("--models %s" % (self.root / "models.json"), cmd)
        self.assertIn("--state-dir %s" % (self.root / "state"), cmd)
        self.assertTrue(cmd.endswith("--replace"))

    def test_configure_failure_rolls_back(self):
        code, out, err, _ = self.run_deploy(lambda: {"busy": 0}, runner=FakeRunner(fail_on="configure.py"))
        self.assertEqual(code, 5)
        self.assertEqual(Path(os.readlink(self.prefix / "current")).name, "0.3.9")
        self.assertEqual(json.loads(self.bridge.read_text())["guard_entry"], "old")

    def test_idle_recheck_before_switch_aborts(self):
        states = iter([{"busy": 0}, {"busy": 1}])
        code, out, err, runner = self.run_deploy(lambda: next(states))
        self.assertEqual(code, 3)
        self.assertIn("before switch", err)
        self.assertEqual(Path(os.readlink(self.prefix / "current")).name, "0.3.9")
        self.assertFalse(any("configure.py" in c for c in self.flat(runner)))

    def test_idle_recheck_before_restart_reverts_switch(self):
        states = iter([{"busy": 0}, {"busy": 0}, {"pending": {self.project: 1}}])
        code, out, err, runner = self.run_deploy(lambda: next(states), restart=True)
        self.assertEqual(code, 3)
        self.assertIn("before restart", err)
        self.assertEqual(Path(os.readlink(self.prefix / "current")).name, "0.3.9")
        self.assertFalse((self.prefix / "previous").is_symlink())
        self.assertEqual(json.loads(self.bridge.read_text())["guard_entry"], "old")
        self.assertFalse(any("service" in c for c in self.flat(runner)))

    def test_restart_failure_rolls_back_to_previous(self):
        # Every start fails: the restore restart fails too, so the services are reported DOWN (exit 8).
        code, out, err, _ = self.run_deploy(lambda: {"busy": 0}, restart=True, runner=FakeRunner(fail_on="service start"))
        self.assertEqual(code, INSTALL.DEPLOY_DOWN_EXIT)
        self.assertIn("rolled current back to 0.3.9", err)
        self.assertIn("restored 0.3.9 but it is DOWN", err)
        self.assertEqual(Path(os.readlink(self.prefix / "current")).name, "0.3.9")

    def test_workrelay_fast_forward_step(self):
        repo = GitFixture(self.root)
        runner = GitRunner()
        code, out, err, runner = self.run_deploy(lambda: {"busy": 0}, workrelay_dir=str(repo.work), workrelay_ref="origin/main", runner=runner)
        self.assertEqual(code, 0, err)
        flat = self.flat(runner)
        self.assertIn("git -C %s fetch origin" % repo.work, flat)
        self.assertIn("git -C %s merge --ff-only origin/main" % repo.work, flat)
        self.assertFalse(any("stash" in c or "reset" in c or "checkout" in c for c in flat))
        self.assertIn("workrelay fast-forwarded to origin/main (%s)" % repo.v2, out)
        self.assertEqual(repo.head(), repo.v2)

    def test_workrelay_conflict_fails_the_deploy_before_restart(self):
        # Fable dec8 a2 M2: a requested update that fails is a failed deploy (exit 5) and nothing is restarted.
        repo = GitFixture(self.root)
        runner = GitRunner(fail_on="--ff-only")
        code, out, err, runner = self.run_deploy(lambda: {"busy": 0}, workrelay_dir=str(repo.work), workrelay_ref="origin/main",
                                                 runner=runner, restart=True)
        self.assertEqual(code, INSTALL.DEPLOY_FAILED_EXIT)
        self.assertIn("workrelay update aborted", err)
        self.assertIn("nothing was discarded", err)
        self.assertIn("nothing restarted", err)
        self.assertNotIn("deployed", out)
        self.assertFalse(any("service" in c for c in self.flat(runner)))
        self.assertEqual(Path(os.readlink(self.prefix / "current")).name, "0.3.9")
        self.assertEqual(json.loads(self.bridge.read_text())["guard_entry"], "old")

    def test_default_resume_calls_resume_interrupted_all(self):
        (self.root / "workrelay/src/workrelay").mkdir(parents=True)
        self.bridge.write_text(json.dumps({"guard_entry": "old", "authorized_owner": "owner1"}))
        runner = FakeRunner(resume_available=True)
        code, out, err, _ = self.run_deploy(lambda: {"busy": 0}, resume_command=None, runner=runner, restart=True)
        self.assertEqual(code, 0, err)
        flat = self.flat(runner)
        self.assertTrue(any(c.endswith("workrelay.cli --config %s resume-interrupted --help" % self.bridge) for c in flat))
        run = [c for c in flat if "--all-interrupted" in c][0]
        self.assertIn("resume-interrupted --owner owner1 --restart-id deploy-", run)
        self.assertIn("PYTHONPATH=%s" % (self.root / "workrelay/src"), run)
        self.assertIn("resume hook exit 0", out)

    def test_projects_from_full_auto_config(self):
        (self.root / "state/config/configure-choices.json").write_text(json.dumps(
            {"full_auto_projects": [{"directory": self.project}, "/abs/other"]}))
        context = INSTALL.DeployContext(self.prefix, args())
        self.assertEqual(context.projects, [self.project, "/abs/other"])

    def test_no_projects_refused_without_force(self):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = INSTALL.deploy(self.prefix, args(), probe=lambda: {"busy": 0}, runner=FakeRunner(), sleep=lambda s: None)
        self.assertEqual(code, 3)
        self.assertIn("no projects", err.getvalue())

    def test_count_pending_parses_json(self):
        self.assertEqual(INSTALL.count_pending('[{"id": "per_1"}, {"id":"per_2"}, {"id": "x"}]'), 2)
        self.assertEqual(INSTALL.count_pending('{"data": [{"id": "per_1"}]}'), 1)
        self.assertEqual(INSTALL.count_pending(''), 0)
        with self.assertRaises(INSTALL.InstallError):
            INSTALL.count_pending("not json")

    # --- 0.4.4 gateway permission preflight ---------------------------------
    def gateway(self, mode=0o700, parts=("issuer", "secrets")):
        gateway = self.root / "gateway"
        gateway.mkdir(mode=0o700)
        for part in parts:
            (gateway / part).mkdir(mode=0o700)
            (gateway / part / "key").write_text("do-not-print")
        (gateway / "mcp.json").write_text('{"secret":"do-not-print"}')
        os.chmod(gateway / "mcp.json", 0o600)
        os.chmod(gateway, mode)
        return gateway

    # --- 0.4.7 Fable 0.4.5 review: idle gate fails closed (M1), preflight Lows (L2, L3, L6) ---
    def test_failing_service_status_refuses_deploy(self):
        (self.root / "xdg/data/opencode").mkdir(parents=True)
        import sqlite3
        db = sqlite3.connect(self.root / "xdg/data/opencode/opencode.db")
        db.execute("create table session_v2 (time_archived, time_idle, time_updated)")
        db.commit()
        db.close()
        for reply in ((127, ""), (124, ""), (125, ""), (1, "error"), (0, "something else\n"), (0, "")):
            runner = FakeRunner(status_reply=reply)
            out, err = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                code = INSTALL.deploy(self.prefix, args(project=[self.project], restart=True), runner=runner,
                                      sleep=lambda s: None, clock=lambda: 0)
            self.assertEqual(code, INSTALL.DEPLOY_BUSY_EXIT, (reply, err.getvalue()))
            self.assertIn("idle state unknown", err.getvalue())
            self.assertIn("could not determine opencode service status", err.getvalue())
            self.assertIn("exit %d" % reply[0], err.getvalue())
            self.assertFalse(any("api" in c or c[-1] in ("stop", "start") for c in runner.calls), reply)
            self.assertEqual(os.readlink(self.prefix / "current"), str(self.prefix / "releases/0.3.9"))
        # Real 2.0.30 output: "stopped" is idle (no pending asks, API not called), a URL is running.
        context = INSTALL.DeployContext(self.prefix, args(project=[self.project]))
        self.assertEqual(INSTALL.service_status(context, FakeRunner(status_reply=(0, "stopped\n"))), "stopped")
        self.assertEqual(INSTALL.service_status(context, FakeRunner(status_reply=(0, "http://127.0.0.1:4096\n"))), "running")
        with self.assertRaises(INSTALL.InstallError):
            INSTALL.default_probe(context, FakeRunner(status_reply=(127, "")))
        # --force still overrides, as for any busy result.
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = INSTALL.deploy(self.prefix, args(project=[self.project], force=True), runner=FakeRunner(status_reply=(0, "http://x")),
                                  probe=lambda: (_ for _ in ()).throw(INSTALL.InstallError("could not determine opencode service status (exit 127)")),
                                  sleep=lambda s: None, clock=lambda: 0)
        self.assertEqual(code, 0, err.getvalue())

    # --- 0.4.8 Fable 0.4.7 M6: a session-DB error is "unknown" (busy), never a traceback ---
    def test_session_db_error_fails_closed(self):
        import sqlite3
        for error in (sqlite3.OperationalError("database is locked"), sqlite3.DatabaseError("file is not a database"), PermissionError("denied")):
            def probe(error=error):
                raise error
            code, out, err, runner = self.run_deploy(probe)
            self.assertEqual(code, INSTALL.DEPLOY_BUSY_EXIT, (error, err))
            self.assertIn("idle state unknown", err)
            self.assertIn("could not read the opencode session database (%s" % type(error).__name__, err)
            self.assertNotIn("Traceback", err)
            self.assertEqual(os.readlink(self.prefix / "current"), str(self.prefix / "releases/0.3.9"))
        # The "before switch" re-check fails closed too: idle first, then the DB breaks.
        states = iter([{"pending": {}, "busy": 0}])
        def flaky():
            try:
                return next(states)
            except StopIteration:
                raise sqlite3.OperationalError("no such table: session_v2") from None
        code, out, err, runner = self.run_deploy(flaky)
        self.assertEqual(code, INSTALL.DEPLOY_BUSY_EXIT, err)
        self.assertIn("deploy refused before switch", err)
        self.assertEqual(os.readlink(self.prefix / "current"), str(self.prefix / "releases/0.3.9"))
        # Real DB without the table: count_busy_sessions raises sqlite3.Error, which the gate maps to unknown.
        db = self.root / "broken.db"
        sqlite3.connect(db).close()
        with self.assertRaises(sqlite3.Error):
            INSTALL.count_busy_sessions(db)

    def test_warm_check_with_unknown_status_does_not_call_api(self):
        runner = FakeRunner(status_reply=(127, ""))
        code, out, err, _ = self.run_deploy(lambda: {"busy": 0}, runner=runner)
        self.assertEqual(code, 4)
        self.assertIn("could not determine opencode service status", err)
        self.assertFalse(any("api" in c for c in runner.calls))

    def test_api_calls_run_from_root(self):
        runner = FakeRunner()
        code, out, err, _ = self.run_deploy(lambda: {"busy": 0}, runner=runner)
        self.assertEqual(code, 0, err)
        api = [cwd for c, cwd in zip(runner.calls, runner.cwds) if "api" in c]
        self.assertTrue(api)
        self.assertEqual(set(api), {str(self.root)})

    def test_symlinked_root_owned_by_user_is_refused(self):
        real = self.root / "real-root"
        real.mkdir(mode=0o700)
        os.symlink(real, self.root / "link-root")
        (real / "gateway").mkdir(mode=0o700)
        for part in ("issuer", "secrets"):
            (real / "gateway" / part).mkdir(mode=0o700)
        (real / "gateway/mcp.json").write_text("{}")
        os.chmod(real / "gateway/mcp.json", 0o600)
        context = INSTALL.DeployContext(self.prefix, args(project=[self.project], root=str(self.root / "link-root")))
        problems = INSTALL.gateway_permission_problems(context)
        self.assertTrue(any("link-root: ancestor is a symlink not owned by root" in line for line in problems), problems)

    def test_managed_capability_file_mode_is_checked(self):
        gateway = self.gateway()
        (gateway / "managed").mkdir(mode=0o700)
        capability = gateway / "managed" / "capability.json"
        capability.write_text("do-not-print")
        os.chmod(capability, 0o644)
        self.bridge.write_text(json.dumps({"guard_entry": "old", "managed_supervisor_file": str(capability)}))
        code, out, err, runner = self.run_deploy(lambda: {"busy": 0}, dry_run=True)
        self.assertEqual(code, INSTALL.DEPLOY_PREFLIGHT_EXIT)
        self.assertIn("%s: mode 0644" % capability, err)
        self.assertIn("chmod 600 %s" % capability, err)
        self.assertNotIn("do-not-print", out + err)
        self.assertEqual(capability.stat().st_mode & 0o777, 0o644)
        os.chmod(capability, 0o600)
        code, out, err, _ = self.run_deploy(lambda: {"busy": 0}, dry_run=True)
        self.assertEqual(code, 0, err)
        capability.unlink()  # optional: a missing capability is the gateway's own report
        code, out, err, _ = self.run_deploy(lambda: {"busy": 0}, dry_run=True)
        self.assertEqual(code, 0, err)

    def test_ancestor_walk_reaches_filesystem_root_without_floor(self):
        gateway = self.gateway()
        context = INSTALL.DeployContext(self.prefix, args(project=[self.project]))
        real_lstat, seen = os.lstat, []
        outside = {"mode": 0o40755}

        def fake_lstat(path):
            path = Path(path)
            seen.append(path)
            if path == self.root or self.root in path.parents:
                return real_lstat(path)
            return os.stat_result((outside["mode"], 0, 0, 1, 0, 0, 0, 0, 0, 0))

        with mock.patch.object(INSTALL, "ANCESTOR_FLOOR", None), mock.patch("os.lstat", side_effect=fake_lstat):
            self.assertEqual(INSTALL.gateway_permission_problems(context), [])
            self.assertIn(Path("/"), seen)
            outside["mode"] = 0o40777
            problems = INSTALL.gateway_permission_problems(context)
        self.assertTrue(any(line.startswith("/: ancestor mode 0777") for line in problems), problems)
        self.assertTrue(any(line.startswith("%s: ancestor mode 0777" % self.root.parent) for line in problems), problems)

    def test_gateway_dirs_0755_refuse_deploy_and_dry_run_naming_each(self):
        gateway = self.gateway()
        for path in (self.root, gateway, gateway / "secrets"):
            os.chmod(path, 0o755)
        try:
            for dry in (True, False):
                code, out, err, runner = self.run_deploy(lambda: {"busy": 0}, dry_run=dry)
                self.assertEqual(code, INSTALL.DEPLOY_PREFLIGHT_EXIT)
                self.assertIn("private MCP configuration unavailable", err)
                for path in (self.root, gateway, gateway / "secrets"):
                    self.assertIn("%s: mode 0755" % path, err)
                    self.assertIn("chmod 700 %s" % path, err)
                self.assertNotIn("%s: mode" % (gateway / "issuer"), err)
                self.assertNotIn("do-not-print", out + err)
                self.assertEqual(runner.calls, [])
            # Modes are reported, never changed; nothing was switched.
            for path in (self.root, gateway, gateway / "secrets"):
                self.assertEqual(path.stat().st_mode & 0o777, 0o755)
            self.assertEqual(Path(os.readlink(self.prefix / "current")).name, "0.3.9")
            self.assertEqual(json.loads(self.bridge.read_text())["guard_entry"], "old")
        finally:
            os.chmod(self.root, 0o700)

    def test_gateway_group_bit_alone_is_refused(self):
        gateway = self.gateway()
        os.chmod(gateway / "issuer", 0o710)
        code, out, err, _ = self.run_deploy(lambda: {"busy": 0}, dry_run=True)
        self.assertEqual(code, INSTALL.DEPLOY_PREFLIGHT_EXIT)
        self.assertIn("%s: mode 0710" % (gateway / "issuer"), err)

    def test_gateway_private_dirs_pass_and_dry_run_reports_them(self):
        gateway = self.gateway()
        code, out, err, _ = self.run_deploy(lambda: {"busy": 0}, dry_run=True)
        self.assertEqual(code, 0, err)
        self.assertIn("gateway directories private (0700)", out)
        self.assertIn(str(gateway / "secrets"), out)
        code, out, err, _ = self.run_deploy(lambda: {"busy": 0})
        self.assertEqual(code, 0, err)

    def test_configured_gateway_missing_private_dir_is_refused(self):
        gateway = self.gateway(parts=("issuer",))
        code, out, err, _ = self.run_deploy(lambda: {"busy": 0}, dry_run=True)
        self.assertEqual(code, INSTALL.DEPLOY_PREFLIGHT_EXIT)
        self.assertIn("%s: missing" % (gateway / "secrets"), err)

    def test_unconfigured_gateway_missing_dirs_are_skipped(self):
        self.assertFalse((self.root / "gateway").exists())
        context = INSTALL.DeployContext(self.prefix, args(project=[self.project]))
        self.assertEqual(INSTALL.gateway_permission_problems(context), [])
        # An explicit --gateway-dir counts as configured.
        context = INSTALL.DeployContext(self.prefix, args(project=[self.project], gateway_dir=str(self.root / "gw")))
        self.assertTrue(any("gw: missing" in line for line in INSTALL.gateway_permission_problems(context)))

    def test_gateway_check_only_stats(self):
        gateway = self.gateway(mode=0o755)
        (gateway / "managed").mkdir(mode=0o755)
        os.chmod(gateway / "mcp.json", 0o644)
        context = INSTALL.DeployContext(self.prefix, args(project=[self.project]))
        opened = AssertionError("opened a file")
        # Fable L3: every way to read a file is blocked, not only builtins.open/os.open.
        with mock.patch("builtins.open", side_effect=opened), mock.patch("io.open", side_effect=opened), \
                mock.patch("os.open", side_effect=opened), mock.patch("os.fdopen", side_effect=opened), \
                mock.patch.object(Path, "open", side_effect=opened), mock.patch.object(Path, "read_text", side_effect=opened), \
                mock.patch.object(Path, "read_bytes", side_effect=opened), \
                mock.patch("os.chmod", side_effect=AssertionError("changed a mode")), \
                mock.patch.object(Path, "chmod", side_effect=AssertionError("changed a mode")):
            problems = INSTALL.gateway_permission_problems(context)
        self.assertEqual(len(problems), 3, problems)
        self.assertIn("%s: mode 0755" % gateway, problems[0])
        self.assertTrue(any("%s: mode 0755" % (gateway / "managed") in line for line in problems))
        self.assertTrue(any("%s: mode 0644" % (gateway / "mcp.json") in line and "chmod 600" in line for line in problems))
        self.assertEqual((gateway / "managed").stat().st_mode & 0o777, 0o755)

    # --- 0.4.5 preflight: managed, bridge state dir, mcp.json, symlinks, ancestors, no gateway ---
    def test_managed_and_bridge_state_dir_0755_are_refused(self):
        gateway = self.gateway()
        (gateway / "managed").mkdir(mode=0o755)
        (gateway / "managed" / "capability.json").write_text("do-not-print")
        state = self.root / "workrelay-state"
        state.mkdir(mode=0o755)
        for path in (gateway / "managed", state):
            os.chmod(path, 0o755)
        for dry in (True, False):
            code, out, err, runner = self.run_deploy(lambda: {"busy": 0}, dry_run=dry)
            self.assertEqual(code, INSTALL.DEPLOY_PREFLIGHT_EXIT)
            for path in (gateway / "managed", state):
                self.assertIn("%s: mode 0755" % path, err)
                self.assertIn("chmod 700 %s" % path, err)
            self.assertIn("managed control would be denied", err)
            self.assertNotIn("do-not-print", out + err)
            self.assertEqual(runner.calls, [])
        self.assertEqual((gateway / "managed").stat().st_mode & 0o777, 0o755)
        self.assertEqual(Path(os.readlink(self.prefix / "current")).name, "0.3.9")
        for path in (gateway / "managed", state):
            os.chmod(path, 0o700)
        code, out, err, _ = self.run_deploy(lambda: {"busy": 0}, dry_run=True)
        self.assertEqual(code, 0, err)
        self.assertIn(str(state), out)

    def test_bridge_state_dir_comes_from_bridge_config(self):
        self.gateway()
        custom = self.root / "wr" / "state"
        custom.mkdir(parents=True, mode=0o700)
        os.chmod(custom, 0o750)
        self.bridge.write_text(json.dumps({"guard_entry": "old", "state_dir": str(custom)}))
        code, out, err, _ = self.run_deploy(lambda: {"busy": 0}, dry_run=True)
        self.assertEqual(code, INSTALL.DEPLOY_PREFLIGHT_EXIT)
        self.assertIn("%s: mode 0750" % custom, err)
        # Fable L4: a relative state_dir is ambiguous (workrelay resolves it against its cwd): default used.
        self.bridge.write_text(json.dumps({"guard_entry": "old", "state_dir": "wr/state"}))
        self.assertEqual(INSTALL.DeployContext(self.prefix, args()).bridge_state, self.root / "workrelay-state")

    def test_no_gateway_skips_check_even_with_shared_root(self):
        # Fable M2: bridge config but no gateway, <root> 0755 (e.g. ~/.local/share): deploy and rollback proceed.
        os.chmod(self.root, 0o755)
        try:
            code, out, err, _ = self.run_deploy(lambda: {"busy": 0}, dry_run=True)
            self.assertEqual(code, 0, err)
            self.assertIn("no gateway configured", out)
            code, out, err, _ = self.run_deploy(lambda: {"busy": 0})
            self.assertEqual(code, 0, err)
            out_io, err_io = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out_io), contextlib.redirect_stderr(err_io):
                code = INSTALL.rollback(self.prefix, args(project=[self.project]), probe=lambda: {"busy": 0},
                                        runner=FakeRunner(release="0.3.9"), sleep=lambda s: None, clock=lambda: 0)
            self.assertEqual(code, 0, err_io.getvalue())
        finally:
            os.chmod(self.root, 0o700)

    def test_symlinked_gateway_and_mcp_json_bits_are_refused(self):
        real = self.root / "real-gateway"
        real.mkdir(mode=0o700)
        for part in ("issuer", "secrets"):
            (real / part).mkdir(mode=0o700)
        (real / "mcp.json").write_text("{}")
        os.chmod(real / "mcp.json", 0o640)
        os.symlink(real, self.root / "gateway")
        problems = INSTALL.gateway_permission_problems(INSTALL.DeployContext(self.prefix, args()))
        self.assertTrue(any("%s: is a symlink" % (self.root / "gateway") in line for line in problems), problems)
        os.unlink(self.root / "gateway")
        real.rename(self.root / "gateway")
        problems = INSTALL.gateway_permission_problems(INSTALL.DeployContext(self.prefix, args()))
        self.assertEqual(len(problems), 1, problems)
        self.assertIn("mcp.json: mode 0640", problems[0])
        self.assertIn("chmod 600", problems[0])

    def test_missing_mcp_json_is_refused(self):
        gateway = self.gateway()
        (gateway / "mcp.json").unlink()
        problems = INSTALL.gateway_permission_problems(INSTALL.DeployContext(self.prefix, args()))
        self.assertEqual(problems, ["%s: missing; the gateway reads its private MCP config there" % (gateway / "mcp.json")])

    def test_group_writable_ancestor_is_refused(self):
        # The gateway rejects any group/other-writable ancestor; the 0700 rule is only for <root> and below.
        shared = self.root / "shared"
        root = shared / "box"
        (root / "gateway").mkdir(parents=True, mode=0o700)
        for part in ("issuer", "secrets"):
            (root / "gateway" / part).mkdir(mode=0o700)
        (root / "gateway" / "mcp.json").write_text("{}")
        os.chmod(root / "gateway" / "mcp.json", 0o600)
        os.chmod(root, 0o700)
        os.chmod(shared, 0o755)  # readable ancestor: fine
        context = INSTALL.DeployContext(self.prefix, args(root=str(root)))
        self.assertEqual(INSTALL.gateway_permission_problems(context), [])
        os.chmod(shared, 0o775)
        try:
            problems = INSTALL.gateway_permission_problems(context)
        finally:
            os.chmod(shared, 0o755)
        self.assertEqual(problems, ["%s: ancestor mode 0775 is group/other-writable (fix: chmod go-w %s)" % (shared, shared)])

    # --- 0.4.4 warm check ---------------------------------------------------
    def test_warm_check_release_name_is_not_a_prefix_match(self):
        # Loaded releases/0.4.0.1/... must not count as releases/0.4.0.
        code, out, err, _ = self.run_deploy(lambda: {"busy": 0}, runner=FakeRunner(release="0.4.0.1"))
        self.assertEqual(code, 4)
        self.assertIn("not loaded in: %s" % self.project, err)

    def test_warm_check_one_missing_project_exits_4(self):
        other = str(self.root / "proj2")
        os.mkdir(other)
        clock = FakeClock()
        runner = FakeRunner(stale_reports={other: 10 ** 6})
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = INSTALL.deploy(self.prefix, args(project=[self.project, other], restart=True), probe=lambda: {"busy": 0},
                                  runner=runner, sleep=clock.sleep, clock=clock)
        self.assertEqual(code, 4)
        self.assertIn("not loaded in: %s" % other, err.getvalue())
        self.assertNotIn("deployed 0.4.0", out.getvalue())

    def test_warm_check_mixed_load_exits_4(self):
        # Fable M4: one plugin from the target release and three from another is a half-switched load.
        body = json.dumps([{"path": "/p/releases/0.4.0/plugins/v2/a/index.mjs"}] +
                          [{"path": "/p/releases/0.3.9/plugins/v2/%s/index.mjs" % n} for n in "bcd"])
        code, out, err, _ = self.run_deploy(lambda: {"busy": 0}, runner=FakeRunner(plugin_body=body))
        self.assertEqual(code, 4)
        self.assertIn("also loads plugins from release(s) 0.3.9 (mixed load)", err)
        self.assertIn("not loaded in: %s" % self.project, err)
        clean = plugin_list(guard_plugin("0.4.0"), *({"path": "/p/releases/0.4.0/plugins/v2/%s/index.mjs" % n} for n in "abc"))
        code, out, err, _ = self.run_deploy(lambda: {"busy": 0}, runner=FakeRunner(plugin_body=clean))
        self.assertEqual(code, 0, err)
        self.assertIn("4 plugin(s) from 0.4.0", out)

    def test_release_plugin_counts_exact_names(self):
        body = json.dumps({"data": [{"path": "file:///x/releases/0.4.10/plugins/v2/a"}, {"id": "releases/0.4.1/plugins"}]})
        self.assertEqual(INSTALL.release_plugin_counts(body), {"0.4.10": 1, "0.4.1": 1})

    # --- 0.4.5 clean service environment ----------------------------------
    def test_restart_runs_service_and_gateway_in_clean_env_from_root(self):
        gateway = self.gateway()
        (gateway / "start-gateway.sh").write_text("exit 0\n")
        (self.root / "env.sh").write_text("export FROM_ENV_SH=1\n")
        runner = FakeRunner()
        with mock.patch.dict(os.environ, {"POLLUTED_CALLER_VAR": "1", "HOME": "/elsewhere"}):
            code, out, err, _ = self.run_deploy(lambda: {"busy": 0}, restart=True, runner=runner)
        self.assertEqual(code, 0, err)
        starts = [(c, cwd) for c, cwd in zip(runner.calls, runner.cwds)
                  if c[-3:] in (["opencode", "service", "start"], ["opencode", "service", "stop"]) or c[-1].endswith("start-gateway.sh")]
        self.assertEqual(len(starts), 3)
        for argv, cwd in starts:
            self.assertEqual(Path(argv[0]).name, "env")
            self.assertEqual(argv[1], "-i")
            names = []
            for a in argv[2:]:
                if Path(a).name == "bash":
                    break
                names.append(a.split("=", 1)[0])
            self.assertEqual(sorted(names), sorted(INSTALL.CLEAN_ENV_KEYS))
            self.assertNotIn("POLLUTED_CALLER_VAR", " ".join(argv))
            self.assertNotIn("HOME=/elsewhere", argv)
            self.assertEqual(cwd, str(self.root))
            self.assertIn(str(self.root), argv)  # the wrapper cds to <root>
            self.assertIn(str(self.root / "env.sh"), argv)

    def test_clean_wrapper_really_drops_caller_env(self):
        (self.root / "env.sh").write_text("export FROM_ENV_SH=yes\n")
        context = INSTALL.DeployContext(self.prefix, args())
        argv = context.clean_wrapped(["/bin/sh", "-c", 'pwd; env'])
        env = {**os.environ, "POLLUTED_CALLER_VAR": "1"}
        done = subprocess.run(argv, cwd="/", env=env, capture_output=True, text=True, timeout=30)
        self.assertEqual(done.returncode, 0, done.stderr)
        lines = done.stdout.splitlines()
        self.assertEqual(lines[0], str(self.root))
        names = {line.split("=", 1)[0] for line in lines[1:] if "=" in line}
        self.assertIn("FROM_ENV_SH", names)
        self.assertNotIn("POLLUTED_CALLER_VAR", names)
        self.assertLessEqual(names, set(INSTALL.CLEAN_ENV_KEYS) | {"FROM_ENV_SH", "PWD", "SHLVL", "_", "OLDPWD"})

    # --- 0.4.5 probes never start the service -------------------------------
    def test_probe_checks_status_and_skips_api_when_not_running(self):
        (self.root / "xdg/data/opencode").mkdir(parents=True)
        import sqlite3
        db = sqlite3.connect(self.root / "xdg/data/opencode/opencode.db")
        db.execute("create table session_v2 (time_archived, time_idle, time_updated)")
        db.commit()
        db.close()
        context = INSTALL.DeployContext(self.prefix, args(project=[self.project]))
        runner = FakeRunner(service_down=True)
        probe = INSTALL.default_probe(context, runner)
        self.assertEqual(probe["pending"], {})
        self.assertEqual(probe["service"], "not running")
        self.assertEqual(len(runner.calls), 1)
        self.assertEqual(runner.calls[0][-3:], ["opencode", "service", "status"])
        self.assertEqual(runner.calls[0][1], "-i")
        self.assertFalse(any("api" in c for c in runner.calls))
        runner = FakeRunner(plugin_body="[]")
        with mock.patch.object(FakeRunner, "__call__", lambda self, argv, cwd=None, timeout=60: (
                self.calls.append(list(argv)) or ((0, "http://127.0.0.1:4096") if argv[-1] == "status" else (0, "[]")))):
            probe = INSTALL.default_probe(context, runner)
        self.assertEqual(probe["pending"], {self.project: 0})
        self.assertEqual([c[-3:] for c in runner.calls][0], ["opencode", "service", "status"])
        self.assertIn("/api/permission/request", runner.calls[1])

    def test_warm_check_without_restart_does_not_start_a_stopped_service(self):
        runner = FakeRunner(service_down=True)
        code, out, err, _ = self.run_deploy(lambda: {"busy": 0}, runner=runner)
        self.assertEqual(code, 4)
        self.assertIn("service is not running; warm check not run", err)
        self.assertFalse(any("api" in c for c in runner.calls))
        self.assertTrue(any(c[-1] == "status" for c in runner.calls))
        # With --restart the service was just (cleanly) started: no status gate.
        code, out, err, runner = self.run_deploy(lambda: {"busy": 0}, restart=True)
        self.assertEqual(code, 0, err)
        self.assertFalse(any(c[-1] == "status" for c in runner.calls))

    def test_main_returns_warm_check_exit_code(self):
        with mock.patch.object(INSTALL, "deploy", return_value=4):
            self.assertEqual(INSTALL.main(["--prefix", str(self.prefix), "deploy", "0.4.0"]), 4)
        with mock.patch.object(INSTALL, "rollback", return_value=4):
            self.assertEqual(INSTALL.main(["--prefix", str(self.prefix), "rollback", "--restart"]), 4)


MODELS = {k: "openai/fixture#medium" for k in ("FAST", "BALANCED", "STRONG", "MAXIMUM")}


class ConfigureRunner(FakeRunner):
    """FakeRunner that runs the release's real configure.py (no env.sh, private temp state dir)."""
    def __call__(self, argv, cwd=None, timeout=60):
        if any(str(a).endswith("/configure.py") for a in argv):
            self.calls.append(list(argv))
            env = {k: v for k, v in os.environ.items() if not k.startswith("HARNESS_")}
            done = subprocess.run(argv, cwd=cwd, capture_output=True, text=True, timeout=timeout, env=env)
            return done.returncode, done.stdout
        return super().__call__(argv, cwd=cwd, timeout=timeout)


class RollbackTests(unittest.TestCase):
    """Fable H3: rollback must switch what the service loads, not just the symlinks."""
    PLUGINS = ("subscription-guard", "model-status", "task-outcomes", "large-file-context")

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.prefix = self.root / "harness"
        for name in ("0.3.9", "0.4.0"):
            release = self.prefix / "releases" / name
            for plugin in self.PLUGINS:
                (release / "plugins/v2" / plugin).mkdir(parents=True)
            shutil.copy2(ROOT / "configure.py", release / "configure.py")
            shutil.copytree(ROOT / "config", release / "config")
        (self.root / "models.json").write_text(json.dumps(MODELS))
        self.project = str(self.root / "proj")
        os.mkdir(self.project)
        self.bridge = self.root / "workrelay-bridge.json"
        self.bridge.write_text(json.dumps({"guard_entry": "x"}))
        os.chmod(self.bridge, 0o600)
        floor = mock.patch.object(INSTALL, "ANCESTOR_FLOOR", self.root)
        floor.start()
        self.addCleanup(floor.stop)
        # 0.3.9 was live, then 0.4.0 was deployed: current=0.4.0, previous=0.3.9, config names 0.4.0.
        os.symlink(self.prefix / "releases/0.3.9", self.prefix / "current")
        code, _, err = self.call(INSTALL.deploy, release="0.4.0", runner=ConfigureRunner(release="0.4.0"))
        self.assertEqual(code, 0, err)
        self.assertIn("releases/0.4.0/", (self.root / "state/config/opencode.json").read_text())

    def tearDown(self):
        self.temp.cleanup()

    def call(self, function, runner=None, **kw):
        out, err = io.StringIO(), io.StringIO()
        clock = FakeClock()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = function(self.prefix, args(**{"project": [self.project], **kw}), probe=lambda: {"busy": 0},
                            runner=runner or ConfigureRunner(release="0.3.9"), sleep=clock.sleep, clock=clock)
        self.out = out.getvalue()
        return code, out.getvalue(), err.getvalue()

    def links(self):
        return Path(os.readlink(self.prefix / "current")).name, Path(os.readlink(self.prefix / "previous")).name

    def plugin_paths(self):
        return json.loads((self.root / "state/config/opencode.json").read_text())["plugins"]

    def test_rollback_regenerates_config_and_guard_for_previous_and_swaps_links(self):
        self.assertEqual(self.links(), ("0.4.0", "0.3.9"))
        runner = ConfigureRunner(release="0.3.9")
        code, out, err = self.call(INSTALL.rollback, runner=runner, restart=True)
        self.assertEqual(code, 0, err)
        self.assertEqual(self.links(), ("0.3.9", "0.4.0"))
        plugins = self.plugin_paths()
        self.assertEqual(len(plugins), len(self.PLUGINS))
        for plugin in plugins:
            self.assertIn("/releases/0.3.9/plugins/v2/", plugin)
        self.assertNotIn("releases/0.4.0", (self.root / "state/config/opencode.json").read_text())
        self.assertEqual(json.loads(self.bridge.read_text())["guard_entry"],
                         str(self.prefix / "releases/0.3.9/plugins/v2/subscription-guard/index.mjs"))
        flat = [" ".join(c) for c in runner.calls]
        self.assertTrue(any(c.endswith("opencode service stop") for c in flat))
        self.assertTrue(any(c.endswith("opencode service start") for c in flat))
        self.assertIn(str(self.prefix / "releases/0.3.9/configure.py"), " ".join(flat))
        self.assertIn("rollback: 0.4.0 -> 0.3.9", out)
        self.assertIn("rolled back to 0.3.9", out)
        self.assertNotIn("not restarted", out)
        # Rolling back again returns to 0.4.0, config included.
        code, out, err = self.call(INSTALL.rollback, runner=ConfigureRunner(release="0.4.0"), restart=True)
        self.assertEqual(code, 0, err)
        self.assertEqual(self.links(), ("0.4.0", "0.3.9"))
        self.assertTrue(all("/releases/0.4.0/plugins/v2/" in p for p in self.plugin_paths()))

    def test_invalid_installed_policy_is_refused_before_the_switch(self):
        policy = self.root / "state/config/routing-policy.json"
        policy.write_text('{"version": 1, "enabled": true}')
        before = (self.root / "state/config/opencode.json").read_text(), self.bridge.read_text()
        backups = sorted((self.root / "backups").iterdir())
        for function, dry_run in ((INSTALL.deploy, False), (INSTALL.deploy, True), (INSTALL.rollback, False)):
            # A dry run checks a verified release only; these fixtures have no manifest.
            with mock.patch.object(INSTALL, "validate_release") as validate:
                code, out, err = self.call(function, release="0.3.9", dry_run=dry_run, skip_validate=not dry_run,
                                           runner=ConfigureRunner(release="0.3.9"))
            self.assertEqual(mock.call(self.prefix / "releases/0.3.9") in validate.mock_calls, dry_run)
            self.assertEqual(code, INSTALL.DEPLOY_PREFLIGHT_EXIT)
            # The real configure.py message (argparse writes it to stderr) reaches the user.
            self.assertIn("deploy refused: configure.py would fail (exit 2): configure.py: error: installed %s is invalid" % policy, err)
            self.assertIn("Nothing was changed.", err)
        self.assertEqual(sorted((self.root / "backups").iterdir()), backups, "no backup was made")
        self.assertEqual(list((self.prefix / "releases").rglob("__pycache__")), [], "no bytecode in a release")
        self.assertEqual(self.links()[0], "0.4.0")
        self.assertEqual(((self.root / "state/config/opencode.json").read_text(), self.bridge.read_text()), before)
        self.assertEqual(policy.read_text(), '{"version": 1, "enabled": true}', "never dropped")

    def test_rollback_dry_run_changes_nothing(self):
        before = (self.root / "state/config/opencode.json").read_text(), self.bridge.read_text()
        runner = ConfigureRunner(release="0.3.9")
        with mock.patch.object(INSTALL, "validate_release") as validate:  # these fixtures have no manifest
            code, out, err = self.call(INSTALL.rollback, runner=runner, dry_run=True, restart=True, skip_validate=False)
        validate.assert_any_call(self.prefix / "releases/0.3.9")
        self.assertEqual(code, 0, err)
        self.assertIn("same steps as `harness-manage deploy 0.3.9 --restart` (dry run)", out)
        self.assertIn("switch current -> releases/0.3.9", out)
        self.assertIn("releases/0.3.9/configure.py", out)
        self.assertIn("opencode service stop", out)
        self.assertIn("0. preflight: configuration checked (configure.py --check of 0.3.9)", out)
        checks = [call for call in runner.calls if call[-1] == "--check"]
        self.assertEqual(len(checks), 1)
        # Otherwise only the read-only model preflight talks to the service; nothing is started, stopped or written.
        for call in (call for call in runner.calls if call not in checks):
            self.assertTrue(call[-3:] == ["opencode", "service", "status"] or ["api", "GET", "/api/model"] == call[call.index("opencode") + 1:][:3], call)
        self.assertEqual(self.links(), ("0.4.0", "0.3.9"))
        self.assertEqual(((self.root / "state/config/opencode.json").read_text(), self.bridge.read_text()), before)

    def test_rollback_without_restart_prints_restart_guidance(self):
        code, out, err = self.call(INSTALL.rollback)
        self.assertEqual(code, 0, err)
        self.assertEqual(self.links(), ("0.3.9", "0.4.0"))
        self.assertIn("not restarted", out)
        self.assertIn("harness-manage deploy 0.3.9 --restart", out)

    def test_rollback_busy_is_refused_and_changes_nothing(self):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = INSTALL.rollback(self.prefix, args(project=[self.project], restart=True), probe=lambda: {"busy": 1},
                                    runner=ConfigureRunner(), sleep=lambda s: None, clock=lambda: 0)
        self.assertEqual(code, INSTALL.DEPLOY_BUSY_EXIT)
        self.assertIn("rollback: failed (exit 3)", err.getvalue())
        self.assertEqual(self.links(), ("0.4.0", "0.3.9"))
        self.assertTrue(all("/releases/0.4.0/" in p for p in self.plugin_paths()))

    def test_rollback_refused_on_gateway_permissions(self):
        (self.root / "gateway").mkdir(mode=0o755)
        os.chmod(self.root / "gateway", 0o755)
        code, out, err = self.call(INSTALL.rollback, restart=True)
        self.assertEqual(code, INSTALL.DEPLOY_PREFLIGHT_EXIT)
        self.assertIn("chmod 700 %s" % (self.root / "gateway"), err)
        self.assertEqual(self.links(), ("0.4.0", "0.3.9"))

    def test_rollback_without_deployment_swaps_pointers_only(self):
        for path in (self.bridge, self.root / "state/config/opencode.json", self.root / "state/config/configure-choices.json"):
            path.unlink(missing_ok=True)
        code, out, err = self.call(INSTALL.rollback, dry_run=True)
        self.assertEqual(code, 0, err)
        self.assertIn("would swap current/previous only", out)
        self.assertEqual(self.links(), ("0.4.0", "0.3.9"))
        code, out, err = self.call(INSTALL.rollback)
        self.assertEqual(code, 0, err)
        self.assertIn("pointers only", out)
        self.assertEqual(self.links(), ("0.3.9", "0.4.0"))

    def test_rollback_exit_4_says_switched_not_reverted(self):
        code, out, err = self.call(INSTALL.rollback, runner=ConfigureRunner(release="nothing"))
        self.assertEqual(code, 4)
        self.assertIn("switched to 0.3.9 but it is not loaded in every project or its guard check failed (exit 4); not reverted", err)
        self.assertNotIn("rollback: failed", err)
        self.assertEqual(self.links(), ("0.3.9", "0.4.0"))

    def test_rollback_cli_accepts_deploy_options(self):
        parsed = INSTALL.parser().parse_args(["--prefix", str(self.prefix), "rollback", "--dry-run", "--restart", "--wait", "30",
                                              "--project", self.project])
        self.assertEqual((parsed.command, parsed.dry_run, parsed.restart, parsed.wait, parsed.project),
                         ("rollback", True, True, 30.0, [self.project]))


PINNED = {pin: relative for paths in INSTALL.GUARD_PIN_PATHS.values() for pin, relative in paths.items()}


def write_guard_files(release: Path, **contents):
    """Every pinned file, same content in every release unless overridden by pin name."""
    for pin, relative in PINNED.items():
        path = release / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(contents.get(pin, "// %s\n" % pin))


def pins_of(release: Path):
    guard, anthropic = ({pin: hashlib.sha256((release / relative).read_bytes()).hexdigest() for pin, relative in paths.items()}
                        for paths in INSTALL.GUARD_PIN_PATHS.values())
    return {"guard_file_hashes": guard, "provider_guard_file_hashes": {"anthropic": anthropic}}


class GuardPinTests(unittest.TestCase):
    """Dec 22 H1-H3: a release with changed guard files must not go live with the old pins in the bridge."""
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.prefix = self.root / "harness"
        self.old, self.new = (self.prefix / "releases" / name for name in ("0.3.9", "0.4.0"))
        write_guard_files(self.old)
        write_guard_files(self.new, implementation="// changed\n")
        os.symlink(self.old, self.prefix / "current")
        self.config = self.root / "state/config"
        self.config.mkdir(parents=True)
        self.project = str(self.root / "proj")
        os.mkdir(self.project)
        self.bridge = self.root / "workrelay-bridge.json"
        self.write_bridge(pins_of(self.old))
        floor = mock.patch.object(INSTALL, "ANCESTOR_FLOOR", self.root)
        floor.start()
        self.addCleanup(floor.stop)

    def write_bridge(self, pins):
        self.bridge.write_text(json.dumps({"guard_entry": "old", "other": 1, **pins}))
        os.chmod(self.bridge, 0o600)

    def pins(self):
        data = json.loads(self.bridge.read_text())
        return {key: data[key] for key in ("guard_file_hashes", "provider_guard_file_hashes") if key in data}

    def call(self, function=INSTALL.deploy, runner=None, **kw):
        out, err, clock = io.StringIO(), io.StringIO(), FakeClock()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = function(self.prefix, args(**{"project": [self.project], **kw}), probe=lambda: {"busy": 0},
                            runner=runner or FakeRunner(), sleep=clock.sleep, clock=clock)
        return code, out.getvalue(), err.getvalue()

    def current(self):
        return Path(os.readlink(self.prefix / "current")).name

    def test_pin_table_names_workrelays_eight_files(self):
        self.assertEqual(INSTALL.GUARD_PIN_PATHS, {
            ("guard_file_hashes",): {
                "entry": "plugins/v2/subscription-guard/index.mjs", "implementation": "plugins/v2/subscription-guard.mjs",
                "financial": "config/guard-validation.mjs"},
            ("provider_guard_file_hashes", "anthropic"): {
                "subscription": "plugins/v2/anthropic-subscription.mjs",
                "financial_policy": "plugins/v2/anthropic-financial-policy.mjs", "quota_cache": "plugins/v2/quota-cache.mjs",
                "paths": "plugins/v2/paths.mjs", "auth_entry": "plugins/v2/claude-auth/index.mjs"}})
        for relative in PINNED.values():
            if "claude-auth" not in relative:  # vendored when a release is staged
                self.assertTrue((ROOT / relative).is_file(), relative)

    def test_mismatch_is_refused_naming_only_the_changed_pin_and_changes_nothing(self):
        before = self.bridge.read_text()
        for dry_run in (True, False):
            with self.subTest(dry_run=dry_run):
                runner = FakeRunner()
                code, out, err = self.call(runner=runner, dry_run=dry_run)
                self.assertEqual(code, 7)
                self.assertIn("guard_file_hashes.implementation: pinned", err)
                self.assertNotIn("guard_file_hashes.entry", err)
                self.assertNotIn("anthropic", err)
                self.assertIn("--repin-guard", err)
                self.assertEqual((self.bridge.read_text(), self.current(), runner.calls), (before, "0.3.9", []))
                self.assertFalse((self.root / "backups").exists())

    def test_anthropic_pin_mismatch_is_refused(self):
        write_guard_files(self.new, quota_cache="// changed\n")
        code, out, err = self.call()
        self.assertEqual(code, 7)
        self.assertIn("provider_guard_file_hashes.anthropic.quota_cache", err)

    def test_matching_pins_deploy_without_the_flag(self):
        write_guard_files(self.new)
        code, out, err = self.call()
        self.assertEqual(code, 0, err)
        self.assertNotIn("guard pins", out)

    def test_repin_dry_run_reports_and_changes_nothing(self):
        before = self.bridge.read_text()
        code, out, err = self.call(dry_run=True, repin_guard=True)
        self.assertEqual(code, 0, err)
        self.assertIn("guard_file_hashes.implementation: pinned", out)
        self.assertIn("re-pin the guard file hashes", out)
        self.assertEqual(self.bridge.read_text(), before)

    def test_repin_writes_pins_and_guard_entry_in_one_fsynced_replace(self):
        real, bridge_writes, synced = INSTALL.atomic_write_bytes, [], []

        def recording(target, data, mode=0o600):
            if target == self.bridge:
                bridge_writes.append(json.loads(data))
                with mock.patch.object(INSTALL.os, "fsync", side_effect=synced.append):
                    return real(target, data, mode)
            return real(target, data, mode)
        with mock.patch.object(INSTALL, "atomic_write_bytes", side_effect=recording):
            code, out, err = self.call(repin_guard=True)
        self.assertEqual(code, 0, err)
        # Two fsyncs: the temp file before the replace, its directory after it.
        self.assertEqual((len(bridge_writes), len(synced)), (1, 2))
        data = json.loads(self.bridge.read_text())
        self.assertEqual(data, {"guard_entry": str(self.new / INSTALL.GUARD_ENTRY_PATH), "other": 1, **pins_of(self.new)})
        self.assertEqual(self.bridge.stat().st_mode & 0o777, 0o600)

    def test_bridge_replace_fsyncs_the_parent_directory_afterwards(self):
        seen, real = [], INSTALL.fsync_directory

        def recording(directory):
            seen.append((directory, json.loads(self.bridge.read_text())["guard_entry"]))
            return real(directory)
        with mock.patch.object(INSTALL, "fsync_directory", side_effect=recording):
            INSTALL.write_bridge_guard_entry(self.bridge, self.new)
        self.assertEqual(seen, [(self.bridge.parent, str(self.new / INSTALL.GUARD_ENTRY_PATH))])

    def test_directory_fsync_reaches_the_directory_and_tolerates_unsupported_filesystems(self):
        synced, real = [], os.fsync

        def recording(fd):
            synced.append(os.fstat(fd).st_ino)
            return real(fd)
        with mock.patch.object(INSTALL.os, "fsync", side_effect=recording):
            INSTALL.fsync_directory(self.root)
        self.assertEqual(synced, [self.root.stat().st_ino])
        with mock.patch.object(INSTALL.os, "fsync", side_effect=OSError(22, "Invalid argument")):
            INSTALL.fsync_directory(self.root)
        INSTALL.fsync_directory(self.root / "missing")
        # A directory that cannot be opened does not undo or fail the write.
        target, real_open = self.root / "file", os.open

        def no_directories(path, flags, *rest):
            if Path(path) == self.root:
                raise PermissionError(13, "Permission denied")
            return real_open(path, flags, *rest)
        with mock.patch.object(INSTALL.os, "open", side_effect=no_directories):
            INSTALL.atomic_write_bytes(target, b"new")
        self.assertEqual(target.read_bytes(), b"new")

    def test_only_present_pin_sets_are_checked_and_repinned(self):
        self.write_bridge({})
        self.assertEqual(self.call()[0], 0)
        self.assertEqual(self.pins(), {})
        self.write_bridge({"guard_file_hashes": pins_of(self.old)["guard_file_hashes"], "provider_guard_file_hashes": {"openai": {}}})
        expected = {"guard_file_hashes": pins_of(self.new)["guard_file_hashes"], "provider_guard_file_hashes": {"openai": {}}}
        (self.new / PINNED["auth_entry"]).unlink()  # not pinned here, so not needed
        self.assertEqual(self.call()[0], 7)
        self.assertEqual(self.call(repin_guard=True)[0], 0)
        self.assertEqual(self.pins(), expected)

    def test_malformed_pin_sets_are_refused_and_repin_writes_the_exact_set(self):
        good = pins_of(self.new)["guard_file_hashes"]
        cases = {"missing pin": {k: v for k, v in good.items() if k != "entry"}, "extra pin": {**good, "extra": "0" * 64},
                 "not a hash": {**good, "financial": 5}, "not an object": None}
        for name, value in cases.items():
            with self.subTest(name):
                self.write_bridge({"guard_file_hashes": value})
                code, out, err = self.call()
                self.assertEqual(code, 7)
                self.assertIn("guard_file_hashes", err)
                code, out, err = self.call(repin_guard=True)
                self.assertEqual(code, 0, err)
                self.assertEqual(self.pins(), {"guard_file_hashes": good})

    def test_repin_cannot_accept_a_missing_file_or_a_broken_container(self):
        (self.new / PINNED["auth_entry"]).unlink()
        code, out, err = self.call(repin_guard=True)
        self.assertEqual(code, 7)
        self.assertIn("anthropic.auth_entry", err)
        self.assertIn("cannot fix", err)
        self.write_bridge({"provider_guard_file_hashes": []})
        self.assertEqual(self.call(repin_guard=True)[0], 7)

    def test_failed_deploy_restores_the_original_pins(self):
        before = self.bridge.read_text()
        seen = []
        runner = StateRunner(self.prefix, self.config, configure_code=3, on_configure=lambda: seen.append(self.pins()))
        code, out, err = self.call(runner=runner, repin_guard=True)
        self.assertEqual(code, INSTALL.DEPLOY_FAILED_EXIT)
        self.assertEqual(seen, [pins_of(self.new)], "the new pins were live when configure ran")
        self.assertEqual((self.bridge.read_text(), self.current()), (before, "0.3.9"))
        code, out, err = self.call(runner=StateRunner(self.prefix, self.config, start_fails=1), repin_guard=True, restart=True)
        self.assertEqual(code, INSTALL.DEPLOY_FAILED_EXIT)
        self.assertEqual((self.bridge.read_text(), self.current()), (before, "0.3.9"))

    def test_rollback_across_a_changed_pinned_file_needs_repin(self):
        self.assertEqual(self.call(repin_guard=True)[0], 0)
        code, out, err = self.call(INSTALL.rollback, runner=FakeRunner(release="0.3.9"))
        self.assertEqual(code, 7)
        self.assertIn("guard_file_hashes.implementation", err)
        self.assertEqual((self.current(), self.pins()), ("0.4.0", pins_of(self.new)))
        code, out, err = self.call(INSTALL.rollback, runner=FakeRunner(release="0.3.9"), repin_guard=True)
        self.assertEqual(code, 0, err)
        self.assertEqual((self.current(), self.pins()), ("0.3.9", pins_of(self.old)))

    # --- H3: warm check ------------------------------------------------------------------------------
    def test_warm_check_requires_exactly_one_active_guard(self):
        write_guard_files(self.new)
        other = {"id": "other", "source": {"path": "/p/releases/0.4.0/plugins/v2/x"}, "state": {"status": "active"}}
        no_state = {k: v for k, v in guard_plugin("0.4.0").items() if k != "state"}
        cases = {"not loaded": [other], "not active (status failed)": [other, guard_plugin("0.4.0", "failed")],
                 "not active (status unknown)": [no_state], "loaded 2 times": [guard_plugin("0.4.0"), guard_plugin("0.4.0")]}
        for message, plugins in cases.items():
            with self.subTest(message):
                code, out, err = self.call(runner=FakeRunner(plugin_body=plugin_list(*plugins)))
                self.assertEqual(code, 4)
                self.assertIn("guard check failed", err)
                self.assertIn("%s: subscription.guard is %s" % (self.project, message), err)
                self.assertNotIn("release not loaded", err)
                self.assertNotIn("deployed 0.4.0\n", out)

    def test_warm_check_waits_for_a_guard_that_is_still_starting(self):
        write_guard_files(self.new)
        runner = FakeRunner(plugin_down=[(0, plugin_list(guard_plugin("0.4.0", "loading")))] * 3)
        code, out, err = self.call(runner=runner)
        self.assertEqual(code, 0, err)
        self.assertEqual(runner.plugin_calls, 4)

    def test_warm_check_checks_the_guard_in_every_project(self):
        write_guard_files(self.new)
        second = str(self.root / "proj2")

        class OneBad(FakeRunner):
            def __call__(self, argv, cwd=None, timeout=60):
                if "/api/plugin" in argv and "x-opencode-directory:%s" % second in argv:
                    return 0, plugin_list(guard_plugin("0.4.0", "failed"))
                return super().__call__(argv, cwd=cwd, timeout=timeout)
        code, out, err = self.call(runner=OneBad(), project=[self.project, second])
        self.assertEqual(code, 4)
        self.assertIn("%s: subscription.guard" % second, err)
        self.assertNotIn("%s: subscription.guard" % self.project, err)

    def test_warm_check_rehashes_the_bridge_on_disk(self):
        write_guard_files(self.new)
        test = self

        class Tamper(FakeRunner):
            def __call__(self, argv, cwd=None, timeout=60):
                if "/api/plugin" in argv:  # after the preflight and the switch
                    (test.new / PINNED["financial"]).write_text("// tampered\n")
                return super().__call__(argv, cwd=cwd, timeout=timeout)
        for repin in (False, True):
            with self.subTest(repin=repin):
                write_guard_files(self.new)
                code, out, err = self.call(runner=Tamper(), repin_guard=repin)
                self.assertEqual(code, 4)
                self.assertIn("guard check failed", err)
                self.assertIn("guard pin guard_file_hashes.financial: pinned", err)
                self.assertEqual(self.pins(), pins_of_before(self.new, "financial"))

    def test_file_changed_after_the_preflight_is_not_repinned(self):
        original = pins_of(self.new)
        runner = StateRunner(self.prefix, self.config)
        real = INSTALL.backup_config

        def tampering(*a, **kw):
            (self.new / PINNED["entry"]).write_text("// tampered\n")
            return real(*a, **kw)
        with mock.patch.object(INSTALL, "backup_config", side_effect=tampering):
            code, out, err = self.call(runner=runner, repin_guard=True)
        self.assertEqual(code, 4)
        self.assertIn("guard_file_hashes.entry", err)
        self.assertEqual(self.pins(), original)


def pins_of_before(release, pin):
    """The pins from before `pin`'s file was tampered with (write_guard_files' default content)."""
    pins = pins_of(release)
    pins["guard_file_hashes"][pin] = hashlib.sha256(("// %s\n" % pin).encode()).hexdigest()
    return pins


class RepairPermissionsTests(unittest.TestCase):
    """Dec 22 M3: opt-in repair of the modes a box restore resets, and the exit 9 message."""
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "box"
        self.prefix = self.root / "harness"
        for name in ("0.3.9", "0.4.0"):
            (self.prefix / "releases" / name / "plugins/v2").mkdir(parents=True)
        os.symlink(self.prefix / "releases/0.3.9", self.prefix / "current")
        self.config = self.root / "state/config"
        self.config.mkdir(parents=True)
        self.project = str(self.root / "proj")
        os.mkdir(self.project)
        self.gateway = self.root / "gateway"
        self.dirs = [self.root, self.gateway, *(self.gateway / n for n in ("issuer", "secrets", "managed")), self.root / "workrelay-state"]
        for path in self.dirs[1:]:
            path.mkdir()
        self.capability = self.gateway / "managed/capability.json"
        self.files = [self.gateway / "mcp.json", self.capability]
        self.bystander = self.gateway / "issuer/key"
        for path in (*self.files, self.bystander):
            path.write_text("do-not-print")
        self.bridge = self.root / "workrelay-bridge.json"
        self.bridge.write_text(json.dumps({"guard_entry": "old", "managed_supervisor_file": str(self.capability)}))
        for path in self.dirs:
            os.chmod(path, 0o755)
        for path in (*self.files, self.bystander):
            os.chmod(path, 0o644)
        floor = mock.patch.object(INSTALL, "ANCESTOR_FLOOR", self.root)
        floor.start()
        self.addCleanup(floor.stop)

    def mode(self, path):
        return path.stat().st_mode & 0o7777

    def main(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = INSTALL.main(["--prefix", str(self.prefix), "repair-permissions", *argv])
        return code, out.getvalue(), err.getvalue()

    def deploy(self, runner=None, **kw):
        out, err, clock = io.StringIO(), io.StringIO(), FakeClock()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = INSTALL.deploy(self.prefix, args(project=[self.project], **kw), probe=lambda: {"busy": 0},
                                  runner=runner or FakeRunner(), sleep=clock.sleep, clock=clock)
        return code, out.getvalue(), err.getvalue()

    def test_repairs_exactly_the_private_paths_and_prints_each_change(self):
        code, out, err = self.main()
        self.assertEqual(code, 0, err)
        self.assertEqual([self.mode(p) for p in self.dirs], [0o700] * len(self.dirs))
        self.assertEqual([self.mode(p) for p in self.files], [0o600] * len(self.files))
        for path in self.dirs:
            self.assertIn("chmod %s: 0755 -> 0700" % path, out)
        for path in self.files:
            self.assertIn("chmod %s: 0644 -> 0600" % path, out)
        self.assertEqual(self.mode(self.bystander), 0o644, "only the listed paths change")
        self.assertNotIn("do-not-print", out + err)
        code, out, err = self.main()
        self.assertEqual((code, out), (0, "gateway permissions ok (0 change(s))\n"))

    def test_dry_run_changes_nothing(self):
        code, out, err = self.main("--dry-run")
        self.assertEqual(code, 0, err)
        self.assertIn("would chmod %s: 0755 -> 0700" % self.gateway, out)
        self.assertEqual([self.mode(p) for p in self.dirs], [0o755] * len(self.dirs))

    def test_never_loosens(self):
        os.chmod(self.gateway / "issuer", 0o550)
        os.chmod(self.gateway / "secrets", 0o500)
        os.chmod(self.files[0], 0o444)
        self.assertEqual(self.main()[0], 0)
        self.assertEqual([self.mode(p) for p in (self.gateway / "issuer", self.gateway / "secrets", self.files[0])],
                         [0o500, 0o500, 0o400])

    def test_symlinks_are_refused_and_their_targets_untouched(self):
        outside = self.root.parent / "outside"
        (outside / "secrets").mkdir(parents=True)
        (outside / "mcp.json").write_text("{}")
        for path, mode in ((outside, 0o755), (outside / "secrets", 0o755), (outside / "mcp.json", 0o644)):
            os.chmod(path, mode)
        (self.gateway / "secrets").rmdir()
        os.symlink(outside / "secrets", self.gateway / "secrets")
        self.files[0].unlink()
        os.symlink(outside / "mcp.json", self.files[0])
        code, out, err = self.main()
        self.assertEqual(code, 7)
        self.assertIn("%s is a symlink; not changed" % (self.gateway / "secrets"), err)
        self.assertIn("%s is a symlink; not changed" % self.files[0], err)
        self.assertEqual((self.mode(outside / "secrets"), self.mode(outside / "mcp.json")), (0o755, 0o644))
        # A symlinked gateway directory: nothing below it is changed either.
        shutil.rmtree(self.gateway)
        os.symlink(outside, self.gateway)
        code, out, err = self.main()
        self.assertEqual(code, 7)
        self.assertIn("%s is below the symlink %s; not changed" % (self.gateway / "secrets", self.gateway), err)
        self.assertEqual((self.mode(outside), self.mode(outside / "secrets")), (0o755, 0o755))

    def test_paths_without_owner_read_are_tightened_and_still_reported(self):
        secrets, config = self.gateway / "secrets", self.files[0]
        # Before the TemporaryDirectory cleanup of setUp (cleanups run last in, first out).
        self.addCleanup(os.chmod, config, 0o600)
        self.addCleanup(os.chmod, secrets, 0o700)
        os.chmod(secrets, 0o070)
        os.chmod(config, 0o040)
        code, out, err = self.main("--dry-run")
        self.assertEqual((code, self.mode(secrets), self.mode(config)), (7, 0o070, 0o040))
        code, out, err = self.main()
        self.assertNotIn("not changed", err)
        self.assertIn("chmod %s: 0070 -> 0000" % secrets, out)
        self.assertIn("chmod %s: 0040 -> 0000" % config, out)
        self.assertEqual((self.mode(secrets), self.mode(config)), (0, 0), "bits are only removed")
        # The owner still has no access: that needs a bit added, so it is left to the operator.
        self.assertEqual(code, 7)
        self.assertIn("%s: mode 0000 gives you (the owner) no access, must be 0700 (fix: chmod 700" % secrets, err)
        self.assertIn("%s: mode 0000 is not readable by you (the owner), must be 0600 (fix: chmod 600" % config, err)

    def test_path_without_owner_read_swapped_for_a_symlink_or_other_file_is_not_changed(self):
        target = self.root / "victim"
        target.write_text("x")
        os.chmod(target, 0o644)
        config = self.files[0]
        info = os.lstat(config)
        config.unlink()
        os.symlink(target, config)
        denied = PermissionError(13, "Permission denied")
        real_open = os.open

        def no_read(path, flags, *rest):  # as for a 0040 file, whatever the test's uid
            if not flags & os.O_PATH:
                raise denied
            return real_open(path, flags, *rest)
        with mock.patch.object(INSTALL.os, "open", side_effect=no_read):
            with self.assertRaises(OSError):
                INSTALL.chmod_verified(config, info, 0)
            config.unlink()
            config.write_text("another file")
            os.chmod(config, 0o644)
            other = mock.Mock(wraps=info, st_dev=info.st_dev, st_ino=info.st_ino + 1, st_uid=info.st_uid, st_mode=info.st_mode)
            with self.assertRaisesRegex(OSError, "changed while being checked"):
                INSTALL.chmod_verified(config, other, 0)
            self.assertEqual(self.mode(config), 0o644)
            INSTALL.chmod_verified(config, os.lstat(config), 0o600)
        self.assertEqual((self.mode(config), self.mode(target)), (0o600, 0o644))

    def test_paths_of_another_owner_are_not_changed(self):
        with mock.patch.object(INSTALL.os, "getuid", return_value=os.getuid() + 1), \
                mock.patch.object(INSTALL.os, "fchmod", side_effect=AssertionError("changed a mode")):
            code, out, err = self.main()
        self.assertEqual(code, 7)
        self.assertIn("not by you; not changed", err)
        self.assertEqual(self.mode(self.gateway), 0o755)

    def test_no_gateway_means_nothing_to_repair(self):
        shutil.rmtree(self.gateway)
        code, out, err = self.main()
        self.assertEqual(code, 0)
        self.assertIn("no gateway configured", out)
        self.assertEqual(self.mode(self.root), 0o755)

    def test_deploy_fix_permissions_is_opt_in(self):
        code, out, err = self.deploy()
        self.assertEqual(code, 7)
        self.assertIn("--fix-permissions", err)
        self.assertEqual(self.mode(self.gateway), 0o755)
        code, out, err = self.deploy(fix_permissions=True, dry_run=True)
        self.assertEqual(code, 0, err)
        self.assertIn("would chmod %s" % self.gateway, out)
        self.assertEqual(self.mode(self.gateway), 0o755)
        code, out, err = self.deploy(fix_permissions=True)
        self.assertEqual(code, 0, err)
        self.assertEqual([self.mode(p) for p in self.dirs], [0o700] * len(self.dirs))

    def test_deploy_fix_permissions_still_refuses_what_it_cannot_fix(self):
        target = self.root / "real-secrets"
        (self.gateway / "secrets").rename(target)
        os.symlink(target, self.gateway / "secrets")
        code, out, err = self.deploy(fix_permissions=True)
        self.assertEqual(code, 7)
        self.assertIn("Only the permission changes listed above were made", err)
        self.assertEqual(self.mode(target), 0o755)
        self.assertEqual(Path(os.readlink(self.prefix / "current")).name, "0.3.9")

    def test_other_preflight_refusals_come_before_the_permission_changes(self):
        self.bridge.write_text("{broken")
        code, out, err = self.deploy(fix_permissions=True)
        self.assertEqual(code, 7)
        self.assertIn("nothing was changed", err)
        self.assertEqual(self.mode(self.gateway), 0o755)

    def test_failed_restore_says_services_may_be_down_only_once_restarting(self):
        self.assertEqual(self.main()[0], 0)
        broken = mock.patch.object(INSTALL, "restore_switch", side_effect=OSError(28, "No space left on device"))
        note = "the service or gateway may be stopped, run `harness-manage deploy 0.3.9 --restart`"
        with broken:
            code, out, err = self.deploy(runner=StateRunner(self.prefix, self.config, start_fails=1), restart=True)
        self.assertEqual(code, 9)
        self.assertIn("restore FAILED", err)
        self.assertIn(note, err)
        os.unlink(self.prefix / "current")
        os.symlink(self.prefix / "releases/0.3.9", self.prefix / "current")
        with broken:
            code, out, err = self.deploy(runner=StateRunner(self.prefix, self.config, configure_code=3), restart=True)
        self.assertEqual(code, 9)
        self.assertNotIn("may be stopped", err)


@unittest.skipUnless(shutil.which("git"), "git required")
class CommitHookTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.repo = Path(self.temp.name) / "repo"
        self.repo.mkdir()
        self.git("init", "-q")
        self.git("config", "user.name", "Owner")
        self.git("config", "user.email", "owner@example.invalid")

    def tearDown(self):
        self.temp.cleanup()

    def git(self, *a, env=None):
        full = {k: v for k, v in os.environ.items() if k not in {"HARNESS_AGENT", "HARNESS_ROLE", "WORKRELAY_SESSION_ID"} and not k.startswith("GIT_")}
        full.update(env or {})
        return subprocess.run(["git", "-C", str(self.repo), *a], capture_output=True, text=True, check=True, env=full).stdout

    def commit(self, message, env=None):
        (self.repo / "f").write_text(message)
        self.git("add", "f")
        self.git("commit", "-q", "-m", message, env=env)
        return self.git("log", "-1", "--format=%B%n--%an <%ae>|%cn <%ce>")

    def test_script_matches_installer_payload(self):
        self.assertEqual((ROOT / "scripts/git-hooks/prepare-commit-msg").read_text(), INSTALL.PREPARE_COMMIT_MSG)

    def test_trailers_added_and_identity_kept(self):
        INSTALL.install_commit_hook(self.repo)
        log = self.commit("work", {"HARNESS_AGENT": "builder-1", "HARNESS_ROLE": "builder", "WORKRELAY_SESSION_ID": "ses_123"})
        self.assertIn("Agent: builder-1\nHarness-Role: builder\nWorkrelay-Session: ses_123", log)
        self.assertIn("--Owner <owner@example.invalid>|Owner <owner@example.invalid>", log)

    def test_unset_skipped_and_no_duplicates(self):
        INSTALL.install_commit_hook(self.repo)
        log = self.commit("plain")
        self.assertNotIn("Agent:", log)
        log = self.commit("x\n\nAgent: manual", {"HARNESS_AGENT": "builder-1", "HARNESS_ROLE": "reviewer"})
        self.assertEqual(log.count("Agent:"), 1)
        self.assertIn("Agent: manual", log)
        self.assertIn("Harness-Role: reviewer", log)
        self.assertNotIn("Workrelay-Session", log)

    def test_existing_hook_is_chained(self):
        hooks = self.repo / ".git/hooks"
        hooks.mkdir(exist_ok=True)
        old = hooks / "prepare-commit-msg"
        old.write_text('#!/bin/sh\necho "Chained-By: old" >> "$1"\n')
        os.chmod(old, 0o755)
        self.assertIn("chained", INSTALL.install_commit_hook(self.repo))
        self.assertIn("already installed", INSTALL.install_commit_hook(self.repo))
        log = self.commit("c", {"HARNESS_AGENT": "a1"})
        self.assertIn("Chained-By: old", log)
        self.assertIn("Agent: a1", log)


if __name__ == "__main__":
    unittest.main()
