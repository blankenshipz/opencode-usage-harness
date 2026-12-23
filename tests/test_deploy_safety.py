import tests  # noqa: F401  isolation guard: fresh temp HARNESS_STATE_DIR, refuses a live one
"""Fable dec8 a2 H1/H2/M1/M2/L1/L2/L4 and a5 M2: deploy partial failures restore the exact pre-deploy state."""
import contextlib
import errno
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

from tests.test_deploy import INSTALL, MODELS, FakeClock, GitFixture, StateRunner, args, git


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

    # --- configure.py --check before the switch -----------------------------------------------------------
    def supports_check(self, *releases):
        for name in releases:
            (self.prefix / "releases" / name / "configure.py").write_text("p.add_argument('--check')\n")

    def test_failed_configure_check_is_refused_and_nothing_changes(self):
        self.supports_check("0.4.0", "0.3.8")
        bridge = self.bridge.read_bytes()
        reply = (2, "usage: configure.py\nconfigure.py: error: bad tier; nothing was changed\n\n")
        for function, kw in ((None, {}), (None, {"dry_run": True}), (INSTALL.rollback, {}), (INSTALL.rollback, {"dry_run": True})):
            with self.subTest(function=function, **kw):
                runner = self.runner(check_reply=reply)
                # A dry run checks a verified release only; these fixtures have no manifest.
                with mock.patch.object(INSTALL, "validate_release") as validate:
                    code, out, err = self.deploy(runner, function, restart=True, skip_validate=not kw, **kw)
                target = "0.3.8" if function else "0.4.0"
                if kw:  # the current/previous pointers are verified too, with legacy_vendor_ok=True
                    self.assertEqual(validate.mock_calls.count(mock.call(self.prefix / "releases" / target)), 1)
                else:
                    validate.assert_not_called()
                self.assertEqual(code, INSTALL.DEPLOY_PREFLIGHT_EXIT)
                self.assertIn("deploy refused: configure.py would fail (exit 2): configure.py: error: bad tier. "
                              "Nothing was changed.", err)
                self.assert_pre_deploy_state()
                self.assertEqual(self.bridge.read_bytes(), bridge)
                self.assertFalse((self.root / "backups").exists())
                [check] = [call for call in runner.calls if "configure.py" in " ".join(call)]
                self.assertEqual(check[-2:], ["--replace", "--check"])
                self.assertIn(str(self.prefix / "releases" / target / "configure.py"), check)

    def test_configure_check_refuses_before_fix_permissions_changes_a_mode(self):
        self.supports_check("0.4.0")
        os.chmod(self.gateway / "mcp.json", 0o644)
        code, out, err = self.deploy(self.runner(check_reply=(124, "")), fix_permissions=True)
        self.assertEqual(code, INSTALL.DEPLOY_PREFLIGHT_EXIT)
        self.assertIn("(exit 124): no output. Nothing was changed.", err)
        self.assertEqual((self.gateway / "mcp.json").stat().st_mode & 0o777, 0o644)

    def test_passing_configure_check_deploys(self):
        self.supports_check("0.4.0")
        runner = self.runner()
        code, out, err = self.deploy(runner)
        self.assertEqual(code, 0, err)
        self.assertIn("preflight: configuration checked", out)
        self.assertEqual([call[-1] for call in runner.calls if "configure.py" in " ".join(call)], ["--check", "--replace"])
        self.assertEqual((self.prefix / ".install.lock").read_text(), "", "the holder line is cleared on release")

    def test_release_without_configure_check_is_skipped_with_a_note(self):
        (self.prefix / "releases/0.4.0/configure.py").write_text("# older release: check-receipts, no such option\n")
        runner = self.runner(check_reply=(2, "unrecognized arguments"))
        code, out, err = self.deploy(runner)
        self.assertEqual(code, 0, err)
        self.assertIn("configuration not checked: configure.py of 0.4.0 has no --check", out)
        self.assertEqual(self.links(), ("0.4.0", "0.3.9"))

    def test_skip_configure_check_deploys_and_rolls_back_without_the_check(self):
        self.supports_check("0.4.0", "0.3.8")
        for function, target in ((INSTALL.rollback, "0.3.8"), (None, "0.4.0")):
            with self.subTest(target=target):
                runner = self.runner(check_reply=(2, "bad tier"))
                code, out, err = self.deploy(runner, function, skip_configure_check=True)
                self.assertEqual(code, 0, err)
                self.assertIn("preflight: configuration not checked (--skip-configure-check)", out)
                self.assertEqual([call[-1] for call in runner.calls if "configure.py" in " ".join(call)], ["--replace"])
                self.assertEqual(self.links()[0], target)

    def test_skip_configure_check_failure_after_the_switch_is_restored(self):
        self.supports_check("0.4.0")
        code, out, err = self.deploy(self.runner(configure_code=2), skip_configure_check=True)
        self.assertEqual(code, 5, err)
        self.assert_pre_deploy_state()

    def test_skip_configure_check_is_an_option_of_deploy_and_rollback(self):
        for command in (["deploy", "0.4.0"], ["rollback"]):
            with self.subTest(command=command):
                self.assertFalse(INSTALL.parser().parse_args(command).skip_configure_check)
                self.assertTrue(INSTALL.parser().parse_args([*command, "--skip-configure-check"]).skip_configure_check)

    def test_dry_run_with_skip_validate_does_not_run_the_release(self):
        self.supports_check("0.4.0", "0.3.8")
        for function in (None, INSTALL.rollback):
            with self.subTest(function=function):
                runner = self.runner(check_reply=(2, "bad tier"))
                code, out, err = self.deploy(runner, function, dry_run=True, skip_validate=True)
                self.assertEqual(code, 0, err)
                self.assertIn("0. preflight: configuration not checked: --dry-run with --skip-validate does not run an "
                              "unverified release's configure.py; the real deploy will check it", out)
                self.assertFalse([call for call in runner.calls if "configure.py" in " ".join(call)])
                self.assert_pre_deploy_state()

    def test_dry_run_whose_verification_fails_does_not_run_the_release(self):
        self.supports_check("0.4.0", "0.3.8")

        def verify(release, legacy_vendor_ok=False):
            if not legacy_vendor_ok:  # rollback's own pointer checks pass, so the target's verification is reached
                raise INSTALL.InstallError("manifest mismatch")
        for function in (None, INSTALL.rollback):
            with self.subTest(function=function):
                runner = self.runner()
                with mock.patch.object(INSTALL, "validate_release", side_effect=verify) as validate:
                    with self.assertRaisesRegex(INSTALL.InstallError, "manifest mismatch"):
                        self.deploy(runner, function, dry_run=True, skip_validate=False)
                self.assertEqual(validate.mock_calls[-1], mock.call(self.prefix / "releases" / ("0.3.8" if function else "0.4.0")))
                self.assertFalse([call for call in runner.calls if "configure.py" in " ".join(call)])
                self.assert_pre_deploy_state()

    def test_configure_check_is_found_with_double_quotes(self):
        (self.prefix / "releases/0.4.0/configure.py").write_text('p.add_argument("--check")\n')
        code, out, err = self.deploy(self.runner(check_reply=(2, "bad tier")))
        self.assertEqual(code, INSTALL.DEPLOY_PREFLIGHT_EXIT)
        self.assertIn("(exit 2): bad tier.", err)

    def test_configure_check_reason_has_no_control_characters(self):
        self.supports_check("0.4.0")
        for reply in ("\x1b[31mbad\x07 models\r\n", "first\nbad\tmodels\n\x1b[0m\n\x07\n"):
            with self.subTest(reply=reply):
                code, out, err = self.deploy(self.runner(check_reply=(2, reply)))
                self.assertEqual(code, INSTALL.DEPLOY_PREFLIGHT_EXIT)
                self.assertIn("deploy refused: configure.py would fail (exit 2): bad models. Nothing was changed.\n", err)
                self.assertTrue(err.replace("\n", "").isprintable(), repr(err))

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

    def test_deploy_honours_an_ignored_sighup(self):
        self.addCleanup(signal.signal, signal.SIGHUP, signal.signal(signal.SIGHUP, signal.SIG_IGN))  # as under nohup
        sent = []

        def hang_up():
            sent.append(signal.SIGHUP)
            os.kill(os.getpid(), signal.SIGHUP)
        code, out, err = self.deploy(self.runner(on_configure=hang_up))
        self.assertEqual(code, 0, err)
        self.assertEqual(sent, [signal.SIGHUP])
        self.assertEqual(self.links(), ("0.4.0", "0.3.9"))
        self.assertIs(signal.getsignal(signal.SIGHUP), signal.SIG_IGN)

    # --- restore error handling (0.4.13, Fable 0.4.12 Low) ------------------------------------------------
    def test_restore_oserror_reports_restore_failed_with_exit_9_and_is_not_retried(self):
        calls = []

        def failing(*a, **kw):
            calls.append(a)
            raise OSError(28, "No space left on device")
        with mock.patch.object(INSTALL, "restore_switch", side_effect=failing):
            code, out, err = self.deploy(self.runner(configure_code=3))
        self.assertEqual(code, INSTALL.DEPLOY_RESTORE_FAILED_EXIT)
        self.assertIn("deploy failed and the restore FAILED (OSError: [Errno 28] No space left on device)", err)
        self.assertIn("exit %d" % INSTALL.DEPLOY_RESTORE_FAILED_EXIT, err)
        self.assertNotIn("rolled back to", err, "no success message after a failed restore")
        self.assertEqual(len(calls), 1, "a failed restore is not retried")

    def test_restore_oserror_after_an_exception_reports_restore_failed_not_a_traceback(self):
        real = INSTALL.atomic_link

        def failing_link(link, target):
            if link.name == "current" and Path(target).name == "0.4.0":
                raise OSError(5, "I/O error")
            return real(link, target)
        with mock.patch.object(INSTALL, "atomic_link", side_effect=failing_link), \
                mock.patch.object(INSTALL, "restore_switch", side_effect=OSError(28, "No space left on device")):
            code, out, err = self.deploy(self.runner())
        self.assertEqual(code, INSTALL.DEPLOY_RESTORE_FAILED_EXIT)
        self.assertIn("deploy interrupted (OSError) and the restore FAILED", err)
        self.assertNotIn("switch and config restored", err)

    def test_restore_failure_after_a_signal_keeps_the_signal_exit(self):
        runner = self.runner(on_configure=lambda: os.kill(os.getpid(), signal.SIGTERM))
        with mock.patch.object(INSTALL, "restore_switch", side_effect=OSError(28, "No space left on device")):
            with self.assertRaises(INSTALL.DeploySignal):
                self.deploy(runner)
        self.assertIn("deploy interrupted (DeploySignal) and the restore FAILED", self.err.getvalue())

    def test_second_sigterm_during_restore_is_ignored_and_the_restore_completes(self):
        before = signal.getsignal(signal.SIGTERM)
        real = INSTALL.restore_switch
        seen = []

        def interrupted(*a, **kw):
            seen.append(signal.getsignal(signal.SIGTERM))
            os.kill(os.getpid(), signal.SIGTERM)  # a second SIGTERM arrives mid-restore
            return real(*a, **kw)
        runner = self.runner(on_configure=lambda: os.kill(os.getpid(), signal.SIGTERM))
        with mock.patch.object(INSTALL, "restore_switch", side_effect=interrupted):
            with self.assertRaises(INSTALL.DeploySignal):
                self.deploy(runner)
        self.assertEqual(seen, [signal.SIG_IGN])
        self.assert_pre_deploy_state()
        self.assertIn("switch and config restored to 0.3.9", self.err.getvalue())
        self.assertIs(signal.getsignal(signal.SIGTERM), before, "handlers are put back")
        # On the configure-failure path too: the restore completes and the deploy reports exit 5.
        with mock.patch.object(INSTALL, "restore_switch", side_effect=interrupted):
            code, out, err = self.deploy(self.runner(configure_code=3))
        self.assertEqual(code, INSTALL.DEPLOY_FAILED_EXIT, err)
        self.assert_pre_deploy_state()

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

    def test_rollback_without_workrelay_dir_warns_that_workrelay_was_not_rolled_back(self):
        # 0.4.13 (Fable 0.4.12 Low).
        code, out, err = self.deploy(self.runner())
        self.assertEqual(code, 0, err)
        code, out, err = self.deploy(self.runner(), function=INSTALL.rollback)
        self.assertEqual(code, 0, err)
        self.assertEqual(self.links(), ("0.3.9", "0.4.0"))
        self.assertIn("rollback: warning: no --workrelay-dir, so workrelay was not rolled back", err)
        repo = GitFixture(self.root)
        code, out, err = self.deploy(self.runner(), function=INSTALL.rollback, workrelay_dir=str(repo.work), workrelay_ref=repo.v1)
        self.assertNotIn("workrelay was not rolled back", err)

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

    def test_backup_that_cannot_be_pruned_is_reported_and_does_not_stop_the_deploy(self):
        stamps = iter("20261210-0000%02d" % i for i in range(4))
        real_rmtree = INSTALL.shutil.rmtree

        def rmtree(path, *rest, **kw):
            if Path(path).name == "deploy-20261210-000001":
                raise PermissionError(13, "Permission denied")
            return real_rmtree(path, *rest, **kw)
        with mock.patch.object(INSTALL.time, "strftime", side_effect=lambda fmt: next(stamps)):
            for release in ("0.4.0", "0.3.9", "0.4.0"):
                self.assertEqual(self.deploy(self.runner(), release=release, keep_backups=0)[0], 0)
            with mock.patch.object(INSTALL.shutil, "rmtree", side_effect=rmtree):
                code, out, err = self.deploy(self.runner(), release="0.3.9", keep_backups=1)
        self.assertEqual(code, 0, err)
        self.assertEqual(self.links(), ("0.3.9", "0.4.0"))
        self.assertIn("deploy: could not prune old backup deploy-20261210-000001: [Errno 13] Permission denied", err)
        # Pruning goes newest first, so 000000 comes after the failure.
        self.assertEqual([p.name for p in self.backups()], ["deploy-20261210-000001", "deploy-20261210-000003"])
        self.assertIn("pruned old deploy backup deploy-20261210-000000", out)
        self.assertNotIn("pruned old deploy backup deploy-20261210-000001", out)

    def test_backup_marker_is_deleted_last(self):
        self.assertEqual(self.deploy(self.runner(), release="0.4.0")[0], 0)
        [old] = self.backups()
        (old / "subdir").mkdir()
        (old / "subdir/file").write_text("x")
        outside = self.root / "outside"
        outside.mkdir()
        (outside / "keep").write_text("kept")
        (old / "link").symlink_to(outside, target_is_directory=True)
        real_rmtree, left = INSTALL.shutil.rmtree, []

        def rmtree(path, *rest, **kw):
            if Path(path) == old:
                left.append(sorted(p.name for p in old.iterdir()))
            return real_rmtree(path, *rest, **kw)
        with mock.patch.object(INSTALL.shutil, "rmtree", side_effect=rmtree):
            code, out, err = self.deploy(self.runner(), release="0.3.9", keep_backups=1)
        self.assertEqual(code, 0, err)
        self.assertEqual(left, [[INSTALL.BACKUP_MARKER]])
        self.assertFalse(old.exists())
        self.assertEqual((outside / "keep").read_text(), "kept", "a symlink is removed, not followed")

    @unittest.skipIf(os.geteuid() == 0, "root ignores file modes")
    def test_partly_deleted_backup_is_reported_again(self):
        self.assertEqual(self.deploy(self.runner(), release="0.4.0")[0], 0)
        [old] = self.backups()
        locked = old / "locked"
        locked.mkdir()
        (locked / "file").write_text("x")
        os.chmod(locked, 0o500)
        self.addCleanup(lambda: locked.exists() and os.chmod(locked, 0o700))
        for release in ("0.3.9", "0.4.0"):
            with self.subTest(release=release):
                code, out, err = self.deploy(self.runner(), release=release, keep_backups=1)
                self.assertEqual(code, 0, err)
                self.assertIn("deploy: could not prune old backup %s: [Errno 13]" % old.name, err)
                self.assertTrue((old / INSTALL.BACKUP_MARKER).is_file())

    @contextlib.contextmanager
    def unreadable(self, path):
        """`path` at mode 0, as a backup left by another user looks; readable again afterwards for the cleanup."""
        mode = path.stat().st_mode & 0o777
        os.chmod(path, 0)
        try:
            yield
        finally:
            os.chmod(path, mode)

    @unittest.skipIf(os.geteuid() == 0, "root ignores file modes")
    def test_unreadable_backup_is_reported_and_does_not_stop_the_deploy(self):
        self.assertEqual(self.deploy(self.runner(), release="0.4.0")[0], 0)
        [old] = self.backups()
        links = [("0.3.9", "0.4.0"), ("0.4.0", "0.3.9")]
        # keep_backups=20: nothing is due for pruning, and the check alone used to abort the deploy.
        for path, keep in ((old, 20), (old, 1), (old / INSTALL.BACKUP_MARKER, 20)):
            with self.subTest(path=path.name, keep=keep), self.unreadable(path):
                code, out, err = self.deploy(self.runner(), release=links[0][0], keep_backups=keep)
                self.assertEqual(code, 0, err)
                self.assertEqual(self.links(), links[0])
                self.assertIn("deploy: could not check old backup %s for pruning: [Errno 13]" % old.name, err)
                self.assertNotIn("pruned old deploy backup %s\n" % old.name, out)
            self.assertTrue(old.is_dir())
            links.reverse()

    @unittest.skipIf(os.geteuid() == 0, "root ignores file modes")
    def test_unlistable_backups_directory_does_not_stop_the_deploy(self):
        self.assertEqual(self.deploy(self.runner(), release="0.4.0")[0], 0)
        backups = self.root / "backups"
        os.chmod(backups, 0o300)  # a new backup can be made, the old ones cannot be listed
        try:
            code, out, err = self.deploy(self.runner(), release="0.3.9")
        finally:
            os.chmod(backups, 0o700)
        self.assertEqual(code, 0, err)
        self.assertEqual(self.links(), ("0.3.9", "0.4.0"))
        self.assertIn("deploy: could not check old backup backups for pruning: [Errno 13]", err)

    @unittest.skipIf(os.geteuid() == 0, "root ignores file modes")
    def test_rollback_does_not_use_a_recorded_head_that_an_unreadable_backup_may_supersede(self):
        repo = GitFixture(self.root)
        self.assertEqual(self.deploy(self.runner(), workrelay_dir=str(repo.work), workrelay_ref="origin/main")[0], 0)
        [match] = self.backups()
        other = self.root / "backups/deploy-other-user"
        other.mkdir()
        created = json.loads((match / INSTALL.BACKUP_MARKER).read_text())["created_ns"]
        hour = 3600 * 10**9
        os.utime(other, ns=(created + hour, created + hour))
        with self.unreadable(other):
            code, out, err = self.deploy(self.runner(), function=INSTALL.rollback, workrelay_dir=str(repo.work))
            self.assertEqual(code, INSTALL.DEPLOY_PREFLIGHT_EXIT)
            self.assertIn("could not be read: deploy-other-user ([Errno 13]", err)
            self.assertIn("pass --workrelay-ref", err)
            self.assertEqual((self.links(), repo.head()), (("0.4.0", "0.3.9"), repo.v2))
            # One older than the match cannot supersede it.
            os.utime(other, ns=(created - hour, created - hour))
            code, out, err = self.deploy(self.runner(), function=INSTALL.rollback, workrelay_dir=str(repo.work))
        self.assertEqual(code, 0, err)
        self.assertEqual((self.links(), repo.head()), (("0.3.9", "0.4.0"), repo.v1))

    def test_rollback_refuses_on_a_tied_or_unknown_backup_age(self):
        repo = GitFixture(self.root)
        self.assertEqual(self.deploy(self.runner(), workrelay_dir=str(repo.work), workrelay_ref="origin/main")[0], 0)
        [match] = self.backups()
        marker = json.loads((match / INSTALL.BACKUP_MARKER).read_text())
        # A whole second, so that the filesystem's timestamp granularity cannot break the tie.
        created = marker["created_ns"] = marker["created_ns"] // 10**9 * 10**9
        (match / INSTALL.BACKUP_MARKER).write_text(json.dumps(marker))
        other = self.root / "backups/deploy-other-user"
        other.mkdir()
        real_lstat = INSTALL.Path.lstat
        denied, broken = PermissionError(errno.EACCES, "Permission denied"), OSError(errno.EIO, "Input/output error")
        for name, mtime, failures in (
                ("tie", created, {other / INSTALL.BACKUP_MARKER: denied}),
                ("unknown age", created - 3600 * 10**9, {other: broken, other / INSTALL.BACKUP_MARKER: broken})):
            def lstat(path):
                if path in failures:
                    raise failures[path]
                return real_lstat(path)
            os.utime(other, ns=(mtime, mtime))
            with self.subTest(name), mock.patch.object(INSTALL.Path, "lstat", autospec=True, side_effect=lstat):
                code, out, err = self.deploy(self.runner(), function=INSTALL.rollback, workrelay_dir=str(repo.work))
                self.assertEqual(code, INSTALL.DEPLOY_PREFLIGHT_EXIT)
                self.assertIn("could not be read: deploy-other-user (", err)
                self.assertIn("pass --workrelay-ref", err)
                self.assertEqual((self.links(), repo.head()), (("0.4.0", "0.3.9"), repo.v2))

    def test_same_second_backups_do_not_share_a_directory(self):
        with mock.patch.object(INSTALL.time, "strftime", return_value="20261210-000000"):
            for release in ("0.4.0", "0.3.9"):
                self.assertEqual(self.deploy(self.runner(), release=release)[0], 0)
        self.assertEqual([p.name for p in self.backups()], ["deploy-20261210-000000", "deploy-20261210-000000-2"])

    # --- gateway pid identity (a2 L2) -----------------------------------------------------------------
    def ready_child(self, *argv, setup="pass"):
        """A child whose interpreter is running: exec is over, so /proc/<pid>/cmdline is its own.
        `setup` is a statement it runs before it reports ready."""
        child = subprocess.Popen([sys.executable, "-c", setup + "; import sys, time; sys.stdout.write('ready\\n'); "
                                  "sys.stdout.flush(); time.sleep(60)", *argv], stdout=subprocess.PIPE)

        def stop():
            if child.poll() is None:
                child.kill()
            child.wait()
            child.stdout.close()
        self.addCleanup(stop)
        self.assertEqual(child.stdout.readline(), b"ready\n")
        return child

    @unittest.skipUnless(Path("/proc/self/cmdline").exists(), "needs /proc")
    def test_gateway_pid_is_signalled_only_when_it_is_the_gateway(self):
        other = self.ready_child()
        gateway = self.ready_child(str(self.gateway / "mcp.mjs"))
        self.assertTrue(INSTALL.is_gateway_process(gateway.pid, self.gateway))
        self.assertFalse(INSTALL.is_gateway_process(other.pid, self.gateway))
        context = INSTALL.DeployContext(self.prefix, args(project=[self.project]))
        (self.gateway / "gateway.pid").write_text("%d\n" % other.pid)
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            INSTALL.restart_services(context, self.runner(), sleep=lambda s: None)
        self.assertIsNone(other.poll(), "a stale pid naming another process is not killed")
        self.assertIn("not a running gateway", err.getvalue())
        (self.gateway / "gateway.pid").write_text("%d\n" % gateway.pid)
        err = io.StringIO()
        with contextlib.redirect_stderr(err):  # the first sleep waits for the exit, however slow the machine is
            INSTALL.restart_services(context, self.runner(), sleep=lambda s: gateway.wait(timeout=10))
        self.assertNotIn("still running", err.getvalue())
        self.assertEqual(gateway.wait(timeout=10), -signal.SIGTERM)
        self.assertFalse(INSTALL.is_gateway_process(other.pid, self.gateway))
        self.assertFalse(INSTALL.is_gateway_process(1, self.gateway, cmdline=lambda pid: None))

    @unittest.skipUnless(Path("/proc/self/cmdline").exists(), "needs /proc")
    def test_gateway_that_ignores_sigterm_is_reported(self):
        gateway = self.ready_child(str(self.gateway / "mcp.mjs"),
                                   setup="import signal; signal.signal(signal.SIGTERM, signal.SIG_IGN)")
        context = INSTALL.DeployContext(self.prefix, args(project=[self.project]))
        (self.gateway / "gateway.pid").write_text("%d\n" % gateway.pid)
        runner, sleeps = self.runner(), []
        with contextlib.redirect_stderr(io.StringIO()) as err:
            INSTALL.restart_services(context, runner, sleep=sleeps.append)
        self.assertIn("deploy: gateway pid %d is still running 10 s after SIGTERM" % gateway.pid, err.getvalue())
        self.assertEqual(sum(sleeps[:20]), 10)
        self.assertIsNone(gateway.poll(), "only a warning: it is not killed")
        self.assertEqual((runner.starts, runner.gateway_starts), (["0.3.9"], ["0.3.9"]))

    def test_gateway_that_cannot_be_signalled_is_reported(self):
        context = INSTALL.DeployContext(self.prefix, args(project=[self.project]))
        pid_file = self.gateway / "gateway.pid"
        pid_file.write_text("4242\n")
        runner = self.runner()
        with mock.patch.object(INSTALL.os, "kill", side_effect=PermissionError(errno.EPERM, "Operation not permitted")) as kill, \
                contextlib.redirect_stderr(io.StringIO()) as err:
            INSTALL.restart_services(context, runner, sleep=lambda s: None,
                                     cmdline=lambda pid: ["node", str(self.gateway / "mcp.mjs")])
        kill.assert_called_once_with(4242, signal.SIGTERM)
        self.assertIn("deploy: could not stop the gateway named in %s: [Errno 1] Operation not permitted" % pid_file, err.getvalue())
        self.assertEqual((runner.starts, runner.gateway_starts), (["0.3.9"], ["0.3.9"]))


class SourceCommitTests(unittest.TestCase):
    """Fable dec8 a2 L5: release manifests record the commit they were staged from."""
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        from tests.test_release_preflight import allowlisted_source
        self.source = allowlisted_source(self.root / "source")
        (self.source / "VERSION").write_text("9.9.9-test\n")

    def tearDown(self):
        self.temp.cleanup()

    def stage(self, prefix, *extra):
        return subprocess.run([sys.executable, str(self.source / "install.py"), "--prefix", str(self.root / prefix), "stage",
                               "--source", str(self.source), *extra], capture_output=True, text=True, timeout=120)

    def manifest(self, prefix):
        return json.loads((self.root / prefix / "releases/9.9.9-test/manifest.json").read_text())

    def verify(self, prefix):
        return subprocess.run([sys.executable, str(self.source / "install.py"), "--prefix", str(self.root / prefix), "verify",
                               "9.9.9-test"], capture_output=True, text=True, timeout=120)

    def test_archive_tree_records_null_and_explicit_commit_is_kept(self):
        run = self.stage("a")
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertIsNone(self.manifest("a")["source_commit"])
        self.assertIn("source_commit unrecorded", self.verify("a").stdout)
        sha = "ab" * 20
        run = self.stage("b", "--source-commit", sha)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(self.manifest("b")["source_commit"], sha)
        verified = self.verify("b")
        self.assertEqual(verified.returncode, 0, verified.stderr)
        self.assertIn(sha, verified.stdout)
        self.assertNotEqual(self.stage("c", "--source-commit", "HEAD").returncode, 0)

    def test_git_checkout_records_its_own_head_only(self):
        git("init", "-q", "-b", "main", str(self.source))
        (self.source / ".gitignore").write_text("__pycache__/\n")
        git("add", "-A", cwd=self.source)
        git("commit", "-qm", "release", cwd=self.source)
        run = self.stage("a")
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(self.manifest("a")["source_commit"], git("rev-parse", "HEAD", cwd=self.source))
        # A directory inside a repository is not that repository's commit.
        self.assertIsNone(INSTALL.source_commit_of(self.source / "docs"))
        (self.source / "docs" / ".git").write_text("gitdir: /nonexistent\n")
        self.assertIsNone(INSTALL.source_commit_of(self.source / "docs"))

class LiveScriptTests(unittest.TestCase):
    """scripts/deploy-live.sh and scripts/rollback-live.sh (Fable dec8 a2 M3, L6): dry runs, installer choice, clean env."""
    SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        from tests.test_release_preflight import allowlisted_source
        self.prefix = self.root / "harness"
        source = allowlisted_source(self.root / "source")
        for version in ("9.9.8-a", "9.9.9-b"):
            (source / "VERSION").write_text(version + "\n")
            run = subprocess.run([sys.executable, str(source / "install.py"), "--prefix", str(self.prefix), "install",
                                  "--source", str(source)], capture_output=True, text=True, timeout=120)
            self.assertEqual(run.returncode, 0, run.stderr)
        (self.root / "models.json").write_text(json.dumps(MODELS))  # the installed configure.py --check reads it
        self.project = str(self.root / "proj")
        os.mkdir(self.project)

    def tearDown(self):
        self.temp.cleanup()

    def script(self, name, *argv, env=None, cwd=None):
        return subprocess.run(["bash", str(self.SCRIPTS / name), *argv], capture_output=True, text=True, timeout=120, cwd=cwd,
                              env={**os.environ, "LEAKED_SECRET_SENTINEL": "x", **(env or {})})

    def links(self):
        return tuple(Path(os.readlink(self.prefix / n)).name for n in ("current", "previous"))

    def test_deploy_live_dry_run_verifies_and_prints_the_plan_only(self):
        run = self.script("deploy-live.sh", "--dry-run", "--prefix", str(self.prefix), "9.9.8-a", self.project)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertIn("releases/9.9.8-a/install.py --prefix %s deploy 9.9.8-a --restart --dry-run --resume-command ''" % self.prefix, run.stdout)
        self.assertIn("--project %s" % self.project, run.stdout)
        self.assertIn("verified 9.9.8-a", run.stdout)
        self.assertIn("resume hook: (disabled)", run.stdout)
        self.assertIn("0. preflight: configuration checked (configure.py --check of 9.9.8-a)", run.stdout)
        self.assertFalse((self.root / "state").exists(), "the check writes nothing")
        self.assertEqual(self.links(), ("9.9.9-b", "9.9.8-a"))
        self.assertFalse((self.root / "backups").exists())
        self.assertEqual(self.script("deploy-live.sh", "--prefix", str(self.prefix), "9.9.8-a").returncode, 2, "projects required")
        self.assertEqual(self.script("deploy-live.sh", "--prefix", str(self.prefix), "9.9.8-a", "rel/proj").returncode, 2)

    def test_deploy_live_relative_prefix_ignores_cdpath(self):
        decoy = self.root / "decoy"
        (decoy / self.prefix.name).mkdir(parents=True)
        run = self.script("deploy-live.sh", "--dry-run", "--prefix", self.prefix.name, "9.9.8-a", self.project,
                          env={"CDPATH": str(decoy)}, cwd=self.root)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertIn("releases/9.9.8-a/install.py --prefix %s deploy 9.9.8-a" % self.prefix, run.stdout)
        self.assertNotIn(str(decoy), run.stdout)

    def stage(self, version):
        from tests.test_release_preflight import allowlisted_source
        source = allowlisted_source(self.root / ("source-" + version))
        (source / "VERSION").write_text(version + "\n")
        run = subprocess.run([sys.executable, str(source / "install.py"), "--prefix", str(self.prefix), "stage",
                              "--source", str(source)], capture_output=True, text=True, timeout=120)
        self.assertEqual(run.returncode, 0, run.stderr)

    def test_rollback_live_prefers_the_current_installer_over_a_newer_staged_release(self):
        # 0.4.13 (Fable 0.4.12 M2): a staged-but-undeployed newer release never drives the rollback.
        self.stage("9.9.99-new")
        broken = self.prefix / "releases/9.9.999-old"
        broken.mkdir()
        (broken / "install.py").write_text("import sys\nsys.exit(2)\n")
        run = self.script("rollback-live.sh", "--dry-run", "--prefix", str(self.prefix), self.project)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertIn("rollback-live: installer %s/releases/9.9.9-b/install.py (current release 9.9.9-b)" % self.prefix, run.stdout)
        self.assertNotIn("9.9.99-new/install.py", run.stdout)
        self.assertNotIn("skipping", run.stderr)
        self.assertIn("rollback --restart --dry-run --resume-command ''", run.stdout)
        self.assertIn("would swap current/previous only", run.stdout)
        self.assertEqual(self.links(), ("9.9.9-b", "9.9.8-a"))

    def test_rollback_live_falls_back_to_newest_verified_only_when_current_lacks_verify(self):
        # current's installer predates `verify`: fall back, skipping releases without verify or failing it.
        (self.prefix / "releases/9.9.9-b/install.py").write_text("import sys\nsys.exit(0)\n")
        broken = self.prefix / "releases/9.9.99-old"
        broken.mkdir()
        (broken / "install.py").write_text("import sys\nsys.exit(2)\n")
        run = self.script("rollback-live.sh", "--dry-run", "--prefix", str(self.prefix), self.project)
        self.assertIn("current release 9.9.9-b has no verify command; falling back", run.stderr)
        self.assertIn("skipping 9.9.99-old", run.stderr)
        self.assertIn("skipping 9.9.9-b", run.stderr)
        self.assertIn("rollback-live: installer %s/releases/9.9.8-a/install.py (newest verified release 9.9.8-a; "
                      "current release 9.9.9-b has no verify command)" % self.prefix, run.stdout)

    def test_rollback_live_refuses_a_current_installer_that_fails_its_verify(self):
        target = next(p for p in sorted((self.prefix / "releases/9.9.9-b/plugins/v2").glob("*.mjs")) if p.is_file())
        target.write_text(target.read_text() + "\n// tampered\n")
        self.stage("9.9.99-new")
        run = self.script("rollback-live.sh", "--dry-run", "--prefix", str(self.prefix), self.project)
        self.assertEqual(run.returncode, 2, run.stdout)
        self.assertIn("current release 9.9.9-b fails its own verify", run.stderr)
        self.assertNotIn("installer %s/releases/9.9.99-new" % self.prefix, run.stdout)
        self.assertNotIn("rollback --restart", run.stdout)
        # --installer still overrides, and says so.
        run = self.script("rollback-live.sh", "--dry-run", "--installer", str(self.prefix / "releases/9.9.8-a/install.py"),
                          "--prefix", str(self.prefix), self.project)
        self.assertIn("(given with --installer)", run.stdout)

    def test_rollback_live_warns_when_workrelay_is_not_rolled_back(self):
        run = self.script("rollback-live.sh", "--dry-run", "--prefix", str(self.prefix), self.project)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertIn("warning: no --workrelay-dir, so workrelay is not rolled back", run.stderr)
        run = self.script("rollback-live.sh", "--dry-run", "--prefix", str(self.prefix), "--workrelay-dir", str(self.root / "wr"),
                          self.project)
        self.assertNotIn("workrelay is not rolled back", run.stderr)

    def gateway(self):
        for path in (self.root / "gateway", self.root / "gateway/issuer", self.root / "gateway/secrets"):
            path.mkdir()
            os.chmod(path, 0o755)
        (self.root / "gateway/mcp.json").write_text("{}")
        os.chmod(self.root / "gateway/mcp.json", 0o644)

    def test_guard_and_permission_flags_reach_the_installer(self):
        flags = ("--repin-guard", "--fix-permissions")
        for name, tail in (("deploy-live.sh", ("9.9.8-a", self.project)), ("rollback-live.sh", (self.project,))):
            run = self.script(name, "--dry-run", *flags, "--prefix", str(self.prefix), *tail)
            self.assertEqual(run.returncode, 0, run.stderr)
            self.assertIn("--dry-run --repin-guard --fix-permissions --resume-command ''", run.stdout)
            run = self.script(name, "--dry-run", "--prefix", str(self.prefix), *tail)
            self.assertNotIn("--repin-guard", run.stdout)

    def test_recover_live_dry_run_plans_repair_and_same_release_restart(self):
        self.gateway()
        run = self.script("recover-live.sh", "--dry-run", "--prefix", str(self.prefix), self.project)
        self.assertIn("releases/9.9.9-b/install.py --prefix %s repair-permissions --dry-run" % self.prefix, run.stdout)
        self.assertIn("would chmod %s: 0755 -> 0700" % (self.root / "gateway"), run.stdout)
        self.assertEqual((self.root / "gateway").stat().st_mode & 0o777, 0o755)
        # /tmp itself is a group-writable ancestor the gateway refuses, so the repair cannot succeed here and the
        # script stops before the deploy step.
        self.assertEqual(run.returncode, 7, run.stderr)
        self.assertNotIn(" deploy 9.9.9-b", run.stdout)

    def test_recover_live_runs_verify_repair_then_deploy_of_current(self):
        dump = self.root / "steps.py"
        dump.write_text("# add_parser(\"repair-permissions\"\nimport json, os, sys\n"
                        "print('STEP=' + json.dumps(sys.argv[3:]))\nassert 'LEAKED_SECRET_SENTINEL' not in os.environ\n"
                        "sys.exit(7 if 'repair-permissions' in sys.argv and os.path.exists(%r) else 0)\n" % str(self.root / "fail"))
        base = ("recover-live.sh", "--installer", str(dump), "--prefix", str(self.prefix))

        def steps(run):
            return [json.loads(line[5:]) for line in run.stdout.splitlines() if line.startswith("STEP=")]
        run = self.script(*base, "--wait", "5", "--force", self.project)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(steps(run), [["verify", "9.9.9-b"], ["repair-permissions"], [
            "deploy", "9.9.9-b", "--restart", "--wait", "5", "--force", "--resume-command", "", "--project", self.project]])
        run = self.script(*base, "--dry-run", self.project)
        self.assertEqual(steps(run)[1:], [["repair-permissions", "--dry-run"], [
            "deploy", "9.9.9-b", "--restart", "--dry-run", "--fix-permissions", "--resume-command", "", "--project", self.project]])
        # This installer has no --allow-missing-models (0.4.14 and older): it is not passed, and the way out is named.
        self.assertIn("has no --allow-missing-models", run.stderr)
        self.assertIn("opencode service stop", run.stderr)
        plain = dump.read_text()
        dump.write_text('# add_argument("--allow-missing-models"\n' + plain)
        run = self.script(*base, self.project)
        self.assertEqual(steps(run)[2], ["deploy", "9.9.9-b", "--restart", "--allow-missing-models", "--resume-command", "",
                                         "--project", self.project])
        self.assertNotIn("has no --allow-missing-models", run.stderr)
        (self.root / "fail").touch()
        run = self.script(*base, self.project)
        self.assertEqual((run.returncode, len(steps(run))), (7, 2), "a failed repair stops before the restart")
        self.assertEqual(self.script("recover-live.sh", "--prefix", str(self.prefix)).returncode, 2, "projects required")

    def test_scripts_run_the_installer_in_a_clean_environment(self):
        dump = self.root / "env-dump.py"
        dump.write_text("import json, os, sys\nprint('ENV=' + json.dumps(sorted(os.environ)))\nprint('ARGV=' + json.dumps(sys.argv[1:]))\n")
        run = self.script("rollback-live.sh", "--installer", str(dump), "--prefix", str(self.prefix), self.project,
                          env={"HARNESS_STATE_DIR": "/tmp/should-not-leak"})
        self.assertEqual(run.returncode, 0, run.stderr)
        keys = json.loads(next(l for l in run.stdout.splitlines() if l.startswith("ENV="))[4:])
        self.assertTrue(set(keys) <= {"HOME", "USER", "LOGNAME", "LANG", "PATH", "PYTHONDONTWRITEBYTECODE", "PWD", "SHLVL", "_", "LC_CTYPE"}, keys)
        argv = json.loads(next(l for l in run.stdout.splitlines() if l.startswith("ARGV="))[5:])
        self.assertEqual(argv, ["--prefix", str(self.prefix), "rollback", "--restart", "--resume-command", "", "--project", self.project])


if __name__ == "__main__":
    unittest.main()
