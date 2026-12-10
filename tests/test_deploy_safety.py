import tests  # noqa: F401  isolation guard: fresh temp HARNESS_STATE_DIR, refuses a live one
"""Fable dec8 a2 H1/H2/M1/M2/L1/L2/L4 and a5 M2: deploy partial failures restore the exact pre-deploy state."""
import contextlib
import io
import json
import os
import signal
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from tests.test_deploy import INSTALL, FakeClock, GitFixture, StateRunner, args, git


@unittest.skipUnless(subprocess.run(["git", "--version"], capture_output=True).returncode == 0, "git required")
class DeploySafetyTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.prefix = self.root / "harness"
        for name in ("0.3.8", "0.3.9", "0.4.0"):
            (self.prefix / "releases" / name / "plugins/v2").mkdir(parents=True)
        os.symlink(self.prefix / "releases/0.3.9", self.prefix / "current")
        os.symlink(self.prefix / "releases/0.3.8", self.prefix / "previous")
        self.config = self.root / "state/config"
        self.config.mkdir(parents=True)
        (self.config / "opencode.json").write_text('{"generated":"old"}')
        os.chmod(self.config / "opencode.json", 0o640)
        (self.config / "routing-policy.json").write_text('{"policy":"old"}')
        self.bridge = self.root / "workrelay-bridge.json"
        self.bridge.write_text(json.dumps({"guard_entry": "old"}))
        os.chmod(self.bridge, 0o600)
        self.gateway = self.root / "gateway"
        for part in ("", "issuer", "secrets"):
            (self.gateway / part).mkdir(mode=0o700, exist_ok=True)
            os.chmod(self.gateway / part, 0o700)
        (self.gateway / "mcp.json").write_text("{}")
        os.chmod(self.gateway / "mcp.json", 0o600)
        (self.gateway / "start-gateway.sh").write_text("#!/bin/sh\n")
        os.chmod(self.root, 0o700)
        self.project = str(self.root / "proj")
        os.mkdir(self.project)
        floor = mock.patch.object(INSTALL, "ANCESTOR_FLOOR", self.root)  # /tmp itself is 1777
        floor.start()
        self.addCleanup(floor.stop)

    def tearDown(self):
        self.temp.cleanup()

    def runner(self, **kw):
        return StateRunner(self.prefix, self.config, **kw)

    def deploy(self, runner, function=None, **kw):
        # The fake warm check reports the release being switched to (rollback: the previous one).
        runner.release = kw.get("release") or (self.links()[1] if function is INSTALL.rollback else "0.4.0")
        out, err = io.StringIO(), io.StringIO()
        clock = FakeClock()
        self.out, self.err = out, err
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = (function or INSTALL.deploy)(self.prefix, args(**{"project": [self.project], **kw}), probe=lambda: {"busy": 0},
                                                runner=runner, sleep=clock.sleep, clock=clock)
        return code, out.getvalue(), err.getvalue()

    def links(self):
        return tuple(Path(os.readlink(self.prefix / n)).name if (self.prefix / n).is_symlink() else None for n in ("current", "previous"))

    def backups(self):
        return sorted((self.root / "backups").iterdir())

    def assert_pre_deploy_state(self):
        self.assertEqual(self.links(), ("0.3.9", "0.3.8"))
        self.assertEqual(json.loads(self.bridge.read_text())["guard_entry"], "old")
        self.assertEqual((self.config / "opencode.json").read_text(), '{"generated":"old"}')
        self.assertEqual(oct((self.config / "opencode.json").stat().st_mode & 0o777), oct(0o640), "mode restored")
        self.assertEqual((self.config / "routing-policy.json").read_text(), '{"policy":"old"}')

    # --- the five partial-failure paths (a5 M2) ---------------------------------------------------------
    def test_corrupt_bridge_is_refused_in_preflight_and_nothing_changes(self):
        self.bridge.write_text("{not json")
        runner = self.runner()
        code, out, err = self.deploy(runner, restart=True)
        self.assertEqual(code, INSTALL.DEPLOY_PREFLIGHT_EXIT)
        self.assertIn("not readable JSON", err)
        self.assertEqual(self.links(), ("0.3.9", "0.3.8"))
        self.assertFalse((self.root / "backups").exists())
        self.assertEqual(runner.calls, [])
        code, out, err = self.deploy(self.runner(), dry_run=True)
        self.assertEqual(code, INSTALL.DEPLOY_PREFLIGHT_EXIT)

    def test_failed_second_pointer_switch_keeps_previous(self):
        real = INSTALL.atomic_link

        def failing(link, target):
            if link.name == "current" and Path(target).name == "0.4.0":
                raise OSError(28, "No space left on device")
            return real(link, target)
        with mock.patch.object(INSTALL, "atomic_link", side_effect=failing):
            with self.assertRaises(OSError):
                self.deploy(self.runner())
        self.assert_pre_deploy_state()
        self.assertIn("switch and config restored to 0.3.9", self.err.getvalue())

    def test_keyboard_interrupt_during_service_start_restores_everything(self):
        def interrupt():
            raise KeyboardInterrupt
        runner = self.runner(on_start=interrupt)
        with self.assertRaises(KeyboardInterrupt):
            self.deploy(runner, restart=True)
        self.assert_pre_deploy_state()
        self.assertEqual(runner.starts, ["0.4.0"])
        self.assertIn("the restart had begun", self.err.getvalue())

    def test_configure_failure_after_writing_restores_routing_policy_too(self):
        code, out, err = self.deploy(self.runner(configure_code=3))
        self.assertEqual(code, INSTALL.DEPLOY_FAILED_EXIT)
        self.assert_pre_deploy_state()

    def test_configure_failure_removes_a_routing_policy_it_created(self):
        (self.config / "routing-policy.json").unlink()
        code, out, err = self.deploy(self.runner(configure_code=3))
        self.assertEqual(code, INSTALL.DEPLOY_FAILED_EXIT)
        self.assertFalse((self.config / "routing-policy.json").exists())
        self.assertEqual((self.config / "opencode.json").read_text(), '{"generated":"old"}')

    def test_gateway_start_failure_restarts_service_and_gateway_on_restored_release(self):
        runner = self.runner(gateway_fails=1)
        code, out, err = self.deploy(runner, restart=True)
        self.assertEqual(code, INSTALL.DEPLOY_FAILED_EXIT, err)
        self.assert_pre_deploy_state()
        self.assertEqual(runner.starts, ["0.4.0", "0.3.9"])
        self.assertEqual(runner.gateway_starts, ["0.4.0", "0.3.9"])
        self.assertIn("restored 0.3.9 and restarted", err)

    def test_service_start_failure_restarts_old_release_and_reports_down_if_it_stays_down(self):
        runner = self.runner(start_fails=1)
        code, out, err = self.deploy(runner, restart=True)
        self.assertEqual(code, INSTALL.DEPLOY_FAILED_EXIT, err)
        self.assertEqual(runner.starts, ["0.4.0", "0.3.9"])
        self.assertEqual(runner.gateway_starts, ["0.3.9"])
        self.assert_pre_deploy_state()
        runner = self.runner(start_fails=2)
        code, out, err = self.deploy(runner, restart=True)
        self.assertEqual(code, INSTALL.DEPLOY_DOWN_EXIT)
        self.assertIn("it is DOWN", err)
        self.assert_pre_deploy_state()

    def test_sigterm_during_configure_restores_and_main_exits_128_plus_signal(self):
        before = signal.getsignal(signal.SIGTERM)
        runner = self.runner(on_configure=lambda: os.kill(os.getpid(), signal.SIGTERM))
        with self.assertRaises(INSTALL.DeploySignal) as caught:
            self.deploy(runner)
        self.assertEqual(caught.exception.signum, signal.SIGTERM)
        self.assert_pre_deploy_state()
        self.assertIs(signal.getsignal(signal.SIGTERM), before, "handlers are put back")
        with mock.patch.object(INSTALL, "deploy", side_effect=INSTALL.DeploySignal(signal.SIGHUP)), \
                contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(INSTALL.main(["--prefix", str(self.prefix), "deploy", "0.4.0"]), 128 + signal.SIGHUP)

    # --- workrelay HEAD record / verify / restore (a2 H2, M2) ------------------------------------------
    def test_backup_records_workrelay_head_and_is_private(self):
        repo = GitFixture(self.root)
        code, out, err = self.deploy(self.runner(), workrelay_dir=str(repo.work), workrelay_ref="origin/main")
        self.assertEqual(code, 0, err)
        [backup] = self.backups()
        self.assertEqual((backup / "workrelay-head.txt").read_text().strip(), repo.v1)
        marker = json.loads((backup / INSTALL.BACKUP_MARKER).read_text())
        self.assertEqual((marker["from"], marker["to"], marker["workrelay_head"]), ("0.3.9", "0.4.0", repo.v1))
        self.assertEqual(oct(backup.stat().st_mode & 0o777), oct(0o700))
        self.assertEqual(oct((self.root / "backups").stat().st_mode & 0o777), oct(0o700))
        for item in backup.iterdir():
            self.assertEqual(oct(item.stat().st_mode & 0o777), oct(0o600), item.name)
        self.assertEqual(repo.head(), repo.v2)

    def test_merge_that_does_not_reach_the_ref_fails_before_restart(self):
        # A "downgrade" merge --ff-only prints "Already up to date" and exits 0 without moving HEAD.
        repo = GitFixture(self.root)
        git("reset", "-q", "--hard", repo.v2, cwd=repo.work)
        runner = self.runner()
        code, out, err = self.deploy(runner, workrelay_dir=str(repo.work), workrelay_ref=repo.v1, restart=True)
        self.assertEqual(code, INSTALL.DEPLOY_FAILED_EXIT)
        self.assertIn("HEAD is %s after the merge, expected %s" % (repo.v2, repo.v1), err)
        self.assertEqual(runner.starts, [])
        self.assert_pre_deploy_state()

    def test_restart_failure_after_workrelay_update_restores_workrelay_head(self):
        repo = GitFixture(self.root)
        runner = self.runner(gateway_fails=1)
        code, out, err = self.deploy(runner, workrelay_dir=str(repo.work), workrelay_ref="origin/main", restart=True)
        self.assertEqual(code, INSTALL.DEPLOY_FAILED_EXIT, err)
        self.assertEqual(repo.head(), repo.v1)
        self.assertIn("workrelay restored to %s" % repo.v1, err)
        self.assert_pre_deploy_state()

    def test_unreadable_workrelay_checkout_is_refused_before_anything_changes(self):
        (self.root / "not-git").mkdir()
        code, out, err = self.deploy(self.runner(), workrelay_dir=str(self.root / "not-git"), workrelay_ref="origin/main")
        self.assertEqual(code, INSTALL.DEPLOY_PREFLIGHT_EXIT)
        self.assertFalse((self.root / "backups").exists())

    def test_rollback_restores_the_exact_recorded_pre_deploy_pair(self):
        repo = GitFixture(self.root)
        code, out, err = self.deploy(self.runner(), workrelay_dir=str(repo.work), workrelay_ref="origin/main")
        self.assertEqual(code, 0, err)
        self.assertEqual((self.links(), repo.head()), (("0.4.0", "0.3.9"), repo.v2))
        runner = self.runner()
        code, out, err = self.deploy(runner, function=INSTALL.rollback, workrelay_dir=str(repo.work))
        self.assertEqual(code, 0, err)
        self.assertEqual(self.links(), ("0.3.9", "0.4.0"))
        self.assertEqual(repo.head(), repo.v1)
        self.assertIn(["checkout", "--detach", repo.v1], [c[3:] for c in runner.calls if c[:1] == ["git"]])
        self.assertIn("recorded in deploy-", out)

    def test_rollback_without_a_recorded_head_is_refused_unless_a_ref_is_given(self):
        repo = GitFixture(self.root)
        code, out, err = self.deploy(self.runner())  # no --workrelay-dir and no <root>/workrelay: no head recorded
        self.assertEqual(code, 0, err)
        code, out, err = self.deploy(self.runner(), function=INSTALL.rollback, workrelay_dir=str(repo.work))
        self.assertEqual(code, INSTALL.DEPLOY_PREFLIGHT_EXIT)
        self.assertIn("pass --workrelay-ref", err)
        self.assertEqual(self.links(), ("0.4.0", "0.3.9"))
        git("reset", "-q", "--hard", repo.v2, cwd=repo.work)
        code, out, err = self.deploy(self.runner(), function=INSTALL.rollback, workrelay_dir=str(repo.work), workrelay_ref=repo.v1)
        self.assertEqual(code, 0, err)
        self.assertEqual((self.links(), repo.head()), (("0.3.9", "0.4.0"), repo.v1))

    # --- retention (a2 M4/L3/L4) ----------------------------------------------------------------------
    def test_keep_backups_prunes_only_marked_backups(self):
        backups = self.root / "backups"
        backups.mkdir(mode=0o755)
        os.chmod(backups, 0o755)
        for name in ("deploy-20261101-000000", "deploy-r35-1856", "manual"):
            (backups / name).mkdir()
            (backups / name / "opencode.json").write_text("{}")
        stamps = iter("20261210-0000%02d" % i for i in range(10))
        with mock.patch.object(INSTALL.time, "strftime", side_effect=lambda fmt: next(stamps)):
            for i in range(4):
                code, out, err = self.deploy(self.runner(), release="0.4.0" if i % 2 == 0 else "0.3.9", keep_backups=2)
                self.assertEqual(code, 0, err)
            names = sorted(p.name for p in backups.iterdir())
            self.assertEqual(names, ["deploy-20261101-000000", "deploy-20261210-000002", "deploy-20261210-000003",
                                     "deploy-r35-1856", "manual"])
            self.assertEqual(oct(backups.stat().st_mode & 0o777), oct(0o755), "an existing backups dir is not re-moded")
            code, out, err = self.deploy(self.runner(), release="0.4.0", keep_backups=0)
            self.assertEqual(code, 0, err)
        self.assertEqual(len([p for p in backups.iterdir() if (p / INSTALL.BACKUP_MARKER).exists()]), 3)

    def test_same_second_backups_do_not_share_a_directory(self):
        with mock.patch.object(INSTALL.time, "strftime", return_value="20261210-000000"):
            for release in ("0.4.0", "0.3.9"):
                self.assertEqual(self.deploy(self.runner(), release=release)[0], 0)
        self.assertEqual([p.name for p in self.backups()], ["deploy-20261210-000000", "deploy-20261210-000000-2"])

    # --- gateway pid identity (a2 L2) -----------------------------------------------------------------
    @unittest.skipUnless(Path("/proc/self/cmdline").exists(), "needs /proc")
    def test_gateway_pid_is_signalled_only_when_it_is_the_gateway(self):
        other = subprocess.Popen(["sleep", "30"])
        gateway = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)", str(self.gateway / "mcp.mjs")])
        self.addCleanup(lambda: [p.kill() for p in (other, gateway) if p.poll() is None])
        context = INSTALL.DeployContext(self.prefix, args(project=[self.project]))
        (self.gateway / "gateway.pid").write_text("%d\n" % other.pid)
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            INSTALL.restart_services(context, self.runner(), sleep=lambda s: None)
        self.assertIsNone(other.poll(), "a stale pid naming another process is not killed")
        self.assertIn("not a running gateway", err.getvalue())
        (self.gateway / "gateway.pid").write_text("%d\n" % gateway.pid)
        INSTALL.restart_services(context, self.runner(), sleep=lambda s: None)
        self.assertEqual(gateway.wait(timeout=10), -signal.SIGTERM)
        self.assertFalse(INSTALL.is_gateway_process(other.pid, self.gateway))
        self.assertFalse(INSTALL.is_gateway_process(1, self.gateway, cmdline=lambda pid: None))


if __name__ == "__main__":
    unittest.main()
