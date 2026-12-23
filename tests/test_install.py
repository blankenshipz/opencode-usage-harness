import tests  # noqa: F401  isolation guard: fresh temp HARNESS_STATE_DIR, refuses a live one
import contextlib
import fcntl
import importlib.util
import io
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
INSTALLER = ROOT / "install.py"
SPEC = importlib.util.spec_from_file_location("harness_installer", INSTALLER)
assert SPEC is not None and SPEC.loader is not None
INSTALL = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(INSTALL)


class InstallerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.prefix = self.root / "prefix"
        self.state = self.root / "state"
        self.state.mkdir()
        (self.state / "keep").write_text("unchanged")

    def tearDown(self):
        self.temp.cleanup()

    def source(self, version="1.0.0"):
        source = self.root / ("source-" + version)
        source.mkdir()
        (source / "VERSION").write_text(version + "\n")
        (source / "LICENSE").write_text("license\n")
        (source / "NOTICE").write_text("notice\n")
        (source / "README.md").write_text("readme\n")
        shutil.copy2(INSTALLER, source / "install.py")
        (source / "configure.py").write_text("print('configure')\n")
        for dirname in ("bin", "src", "plugins", "config", "compat", "docs"):
            (source / dirname).mkdir()
        (source / "compat" / "patch.mjs").write_text("export {};\n")
        (source / "docs" / "usage.md").write_text("usage\n")
        (source / "bin" / "harness-check").write_text("#!/bin/sh\necho receipt\n")
        os.chmod(source / "bin" / "harness-check", 0o755)
        (source / "bin" / "codex-quota").write_text("#!/bin/sh\necho quota\n")
        (source / "bin" / "harness-metrics").write_text("#!/bin/sh\necho metrics\n")
        os.chmod(source / "bin" / "codex-quota", 0o755)
        os.chmod(source / "bin" / "harness-metrics", 0o755)
        (source / "src" / "tool.py").write_text("x = 1\n")
        return source

    def invoke(self, *args):
        return subprocess.run([sys.executable, str(INSTALLER), "--prefix", str(self.prefix), *args], text=True, capture_output=True)

    def test_install_status_and_wrappers_preserve_state(self):
        source = self.source()
        result = self.invoke("install", "--source", str(source))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.prefix / "current").is_symlink())
        self.assertEqual((self.prefix / "current").resolve().name, "1.0.0")
        self.assertTrue((self.prefix / "current" / "configure.py").is_file())
        self.assertTrue((self.prefix / "current" / "compat").is_dir())
        self.assertTrue((self.prefix / "current" / "docs").is_dir())
        self.assertEqual((self.state / "keep").read_text(), "unchanged")
        status = self.invoke("--state-dir", str(self.state), "status")
        self.assertEqual(status.returncode, 0, status.stderr)
        self.assertEqual(json.loads(status.stdout)["current"], "1.0.0")
        quota = subprocess.run([str(self.prefix / "bin" / "codex-quota")], text=True, capture_output=True)
        self.assertEqual(quota.returncode, 0, quota.stderr)
        self.assertEqual(quota.stdout.strip(), "quota")
        checked = subprocess.run([str(self.prefix / "bin" / "harness-check")], text=True, capture_output=True)
        self.assertEqual(checked.returncode, 0, checked.stderr)
        self.assertEqual(checked.stdout.strip(), "receipt")
        managed = subprocess.run([str(self.prefix / "bin" / "harness-manage"), "status"], text=True, capture_output=True)
        self.assertEqual(managed.returncode, 0, managed.stderr)
        self.assertEqual(json.loads(managed.stdout)["current"], "1.0.0")

    def test_same_version_tampering_is_rejected(self):
        source = self.source()
        self.assertEqual(self.invoke("install", "--source", str(source)).returncode, 0)
        (source / "src" / "tool.py").write_text("x = 2\n")
        result = self.invoke("update", "--source", str(source))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("differs", result.stderr)

    def test_private_payload_in_config_is_rejected(self):
        source = self.source()
        (source / "config" / "auth.json").write_text('{"token": "secret"}\n')
        result = self.invoke("install", "--source", str(source))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("secret, generated, or binary", result.stderr)

    def test_update_then_rollback(self):
        first = self.source("1.0.0")
        second = self.source("1.1.0")
        (second / "src" / "tool.py").write_text("x = 11\n")
        self.assertEqual(self.invoke("install", "--source", str(first)).returncode, 0)
        self.assertEqual(self.invoke("update", "--source", str(second)).returncode, 0)
        self.assertEqual((self.prefix / "current").resolve().name, "1.1.0")
        rollback = self.invoke("rollback")
        self.assertEqual(rollback.returncode, 0, rollback.stderr)
        self.assertEqual((self.prefix / "current").resolve().name, "1.0.0")
        self.assertEqual((self.prefix / "previous").resolve().name, "1.1.0")

    def test_interrupted_pointer_swap_keeps_the_original_pair(self):
        for version in ("1.0.0", "1.1.0"):
            self.assertEqual(self.invoke("install", "--source", str(self.source(version))).returncode, 0)
        real_link = INSTALL.atomic_link

        def names():
            return tuple((self.prefix / name).resolve().name for name in ("current", "previous"))

        def ctrl_c():
            raise KeyboardInterrupt

        def unhandled(signum, _frame):
            raise AssertionError("signal %d was not converted by swap_pointers" % signum)
        # Without the conversion a real SIGTERM would end the test run; fail this test instead.
        self.addCleanup(signal.signal, signal.SIGTERM, signal.signal(signal.SIGTERM, unhandled))
        for interrupt, expected in ((ctrl_c, KeyboardInterrupt),
                                    (lambda: os.kill(os.getpid(), signal.SIGTERM), INSTALL.DeploySignal)):
            for after_link in (False, True):  # before and just after the second link is replaced
                with self.subTest(expected=expected.__name__, after_link=after_link):
                    calls = []

                    def link(path, target):
                        calls.append(path.name)
                        if len(calls) != 2:
                            return real_link(path, target)
                        if after_link:
                            real_link(path, target)
                        interrupt()
                    with mock.patch.object(INSTALL, "atomic_link", side_effect=link), self.assertRaises(expected):
                        INSTALL.swap_pointers(self.prefix)
                    self.assertEqual(calls[:2], ["current", "previous"])
                    self.assertEqual(names(), ("1.1.0", "1.0.0"))
                    self.assertIs(signal.getsignal(signal.SIGTERM), unhandled, "handlers are put back")
                    INSTALL.unlock_prefix(INSTALL.lock_prefix(self.prefix, wait=0))
        self.assertEqual(INSTALL.swap_pointers(self.prefix), "1.0.0")
        self.assertEqual(names(), ("1.0.0", "1.1.0"))

    def test_pointer_swap_honours_an_ignored_sighup(self):
        for version in ("1.0.0", "1.1.0"):
            self.assertEqual(self.invoke("install", "--source", str(self.source(version))).returncode, 0)
        self.addCleanup(signal.signal, signal.SIGHUP, signal.signal(signal.SIGHUP, signal.SIG_IGN))  # as under nohup
        real_link, calls = INSTALL.atomic_link, []

        def link(path, target):
            calls.append(path.name)
            if len(calls) == 2:
                os.kill(os.getpid(), signal.SIGHUP)
            return real_link(path, target)
        with mock.patch.object(INSTALL, "atomic_link", side_effect=link):
            self.assertEqual(INSTALL.swap_pointers(self.prefix), "1.0.0")
        self.assertEqual(calls, ["current", "previous"])
        self.assertEqual(tuple((self.prefix / name).resolve().name for name in ("current", "previous")), ("1.0.0", "1.1.0"))
        self.assertIs(signal.getsignal(signal.SIGHUP), signal.SIG_IGN)

    def test_failed_link_replace_leaves_no_temporary_link(self):
        self.prefix.mkdir()
        INSTALL.atomic_link(self.prefix / "current", self.root / "old")
        with mock.patch.object(INSTALL.os, "replace", side_effect=OSError("disk")), self.assertRaisesRegex(OSError, "disk"):
            INSTALL.atomic_link(self.prefix / "current", self.root / "new")
        self.assertEqual([p.name for p in self.prefix.iterdir()], ["current"])
        self.assertEqual(os.readlink(self.prefix / "current"), str(self.root / "old"))

    def test_corrupt_manifest_and_unknown_source_are_rejected(self):
        source = self.source()
        self.assertEqual(self.invoke("install", "--source", str(source)).returncode, 0)
        (self.prefix / "current" / "manifest.json").resolve().write_text("not json")
        self.assertNotEqual(self.invoke("status").returncode, 0)
        other = self.source("2.0.0")
        (other / "secret.txt").write_text("no")
        result = self.invoke("update", "--source", str(other))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("unknown source", result.stderr)

    def test_partial_copy_failure_keeps_current_release(self):
        first = self.source("1.0.0")
        self.assertEqual(self.invoke("install", "--source", str(first)).returncode, 0)
        bad = self.source("1.1.0")
        real_copy = shutil.copy2
        calls = 0

        def fail_during_copy(*args, **kwargs):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise OSError("simulated interrupted copy")
            return real_copy(*args, **kwargs)

        with mock.patch.object(INSTALL.shutil, "copy2", side_effect=fail_during_copy):
            with self.assertRaises(OSError):
                INSTALL.install(self.prefix, bad)
        self.assertEqual((self.prefix / "current").resolve().name, "1.0.0")

    def test_wrapper_failure_keeps_current_release(self):
        first = self.source("1.0.0")
        second = self.source("1.1.0")
        self.assertEqual(self.invoke("install", "--source", str(first)).returncode, 0)
        with mock.patch.object(INSTALL, "wrappers", side_effect=OSError("simulated wrapper failure")):
            with self.assertRaises(OSError):
                INSTALL.install(self.prefix, second)
        self.assertEqual((self.prefix / "current").resolve().name, "1.0.0")

    @contextlib.contextmanager
    def held_lock(self, line):
        self.prefix.mkdir(exist_ok=True)
        with (self.prefix / ".install.lock").open("w") as holder:
            holder.write(line)
            holder.flush()
            fcntl.flock(holder, fcntl.LOCK_EX)
            yield

    def blocked_lock(self, **kw):
        """(message, stderr, sleeps) of a lock_prefix call that must give up, on a fake clock."""
        now, err = [0.0], io.StringIO()
        sleeps = []

        def sleep(seconds):
            sleeps.append(seconds)
            now[0] += seconds
        with contextlib.redirect_stderr(err), self.assertRaises(INSTALL.InstallError) as caught:
            INSTALL.lock_prefix(self.prefix, sleep=sleep, clock=lambda: now[0], **kw)
        return str(caught.exception), err.getvalue(), sleeps

    def test_contended_lock_names_the_holder_and_gives_up(self):
        line = "%d deploy 1.2.3\n" % os.getpid()
        with self.held_lock(line):
            message, err, sleeps = self.blocked_lock(wait=0.2)
            self.assertIn("pid %d: deploy 1.2.3" % os.getpid(), message)
            self.assertIn("still held after 0.2s", message)
            self.assertEqual(err.count("waiting for another harness-manage operation (pid %d: deploy 1.2.3)" % os.getpid()), 1)
            self.assertAlmostEqual(sum(sleeps), 0.2)
            message, err, sleeps = self.blocked_lock(wait=0)
            self.assertEqual((err, sleeps), ("", []), "0 fails at once")
            # The command line: exit 1, one message, nothing installed.
            source = self.source()
            with mock.patch.dict(os.environ, HARNESS_INSTALL_LOCK_WAIT="0"):
                result = self.invoke("install", "--source", str(source))
            self.assertEqual(result.returncode, 1)
            self.assertIn("changed no release, link or config", result.stderr)
            self.assertEqual([p.name for p in self.prefix.iterdir()], [".install.lock"])
            self.assertEqual((self.prefix / ".install.lock").read_text(), line, "a waiter never writes the file")

    def test_lock_records_its_holder_and_can_be_taken_again(self):
        for command in ("deploy 1.2.3", "stage"):  # the second, shorter line replaces the first
            with mock.patch.object(INSTALL, "lock_command", command), contextlib.redirect_stderr(io.StringIO()) as err:
                INSTALL.lock_prefix(self.prefix, wait=0).close()
            self.assertEqual((self.prefix / ".install.lock").read_text(), "%d %s\n" % (os.getpid(), command))
            self.assertEqual(err.getvalue(), "")
        self.assertEqual(self.invoke("install", "--source", str(self.source())).returncode, 0)
        self.assertEqual((self.prefix / ".install.lock").read_text(), "", "cleared on release")

    def test_unlock_clears_the_holder_line_and_releases(self):
        lock = INSTALL.lock_prefix(self.prefix, wait=0)
        self.assertNotEqual((self.prefix / ".install.lock").read_text(), "")
        INSTALL.unlock_prefix(lock)
        self.assertTrue(lock.closed)
        self.assertEqual((self.prefix / ".install.lock").read_text(), "")
        INSTALL.unlock_prefix(lock)  # already closed: a no-op, which cannot mask an exception either
        with self.assertRaises(KeyError):
            try:
                raise KeyError("original")
            finally:
                INSTALL.unlock_prefix(lock)
        INSTALL.unlock_prefix(INSTALL.lock_prefix(self.prefix, wait=0))
        lock = INSTALL.lock_prefix(self.prefix, wait=0)
        with mock.patch.object(INSTALL.os, "ftruncate", side_effect=OSError("disk")):
            INSTALL.unlock_prefix(lock)  # the line stays, the lock does not
        INSTALL.unlock_prefix(INSTALL.lock_prefix(self.prefix, wait=0))
        lock = INSTALL.lock_prefix(self.prefix, wait=0)
        with mock.patch.object(INSTALL.fcntl, "flock", side_effect=ValueError("bug")):
            with self.assertRaisesRegex(ValueError, "bug"):  # only OSError is ignored
                INSTALL.unlock_prefix(lock)
        self.assertTrue(lock.closed)
        INSTALL.unlock_prefix(INSTALL.lock_prefix(self.prefix, wait=0))

    def test_lock_held_by_a_second_process_is_named_and_taken_when_it_exits(self):
        self.prefix.mkdir()
        child = subprocess.Popen([sys.executable, "-c", """if True:
            import fcntl, os, sys
            handle = open(sys.argv[1], "a+")
            fcntl.flock(handle, fcntl.LOCK_EX)
            handle.write("%d deploy 9.9.9\\n" % os.getpid())
            handle.flush()
            print("ready", flush=True)
            sys.stdin.read()
            """, str(self.prefix / ".install.lock")], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        sleeps = []

        def release_child(seconds):
            sleeps.append(seconds)
            child.stdin.close()
            child.wait(timeout=60)
        try:
            self.assertEqual(child.stdout.readline(), "ready\n")
            with contextlib.redirect_stderr(io.StringIO()) as err:
                lock = INSTALL.lock_prefix(self.prefix, wait=30, sleep=release_child)
            self.assertEqual((self.prefix / ".install.lock").read_text(), "%d install.py\n" % os.getpid())
            INSTALL.unlock_prefix(lock)
        finally:
            child.kill()
            child.wait()
            child.stdin.close()
            child.stdout.close()
        self.assertEqual(len(sleeps), 1)
        self.assertIn("(pid %d: deploy 9.9.9)" % child.pid, err.getvalue())

    def test_lock_released_while_waiting_is_taken(self):
        self.prefix.mkdir()
        with (self.prefix / ".install.lock").open("w") as holder, contextlib.redirect_stderr(io.StringIO()) as err:
            fcntl.flock(holder, fcntl.LOCK_EX)
            sleeps = []

            def sleep(seconds):
                sleeps.append(seconds)
                fcntl.flock(holder, fcntl.LOCK_UN)
            INSTALL.lock_prefix(self.prefix, wait=10, sleep=sleep, clock=lambda: 0.0).close()
        self.assertEqual(sleeps, [0.5])
        self.assertIn("up to 10s", err.getvalue())

    def test_unusable_holder_line_and_wait_setting(self):
        dead = subprocess.Popen([sys.executable, "-c", ""])
        dead.wait()
        for line in ("", "garbage \x1b[31m\n", "0 deploy\n", "-1 deploy\n", "9" * 30 + " deploy\n", "\u00e9", "%d deploy\n" % dead.pid):
            with self.subTest(line=line), self.held_lock(line):
                message, err, _ = self.blocked_lock(wait=1)
                self.assertIn("(pid unknown)", message)
                self.assertIn("(pid unknown)", err)
        for value, seconds in (("abc", 300), ("-5", 300), ("nan", 300), ("inf", 300), ("", 300), ("7", 7)):
            with self.subTest(value=value), self.held_lock(""), mock.patch.dict(os.environ, HARNESS_INSTALL_LOCK_WAIT=value):
                message, err, sleeps = self.blocked_lock()
                self.assertAlmostEqual(sum(sleeps), seconds)
                self.assertIn("up to %ds" % seconds, err)

    def test_prefix_symlink_is_rejected(self):
        target = self.root / "target"
        target.mkdir()
        self.prefix.symlink_to(target, target_is_directory=True)
        result = self.invoke("install", "--source", str(self.source()))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("symlink", result.stderr)

    def test_fresh_checkout_metadata_and_bytecode_are_excluded(self):
        source = self.source()
        for dirname in ("tests", "scripts", ".github", ".git"):
            (source / dirname).mkdir()
            (source / dirname / "checkout-only.txt").write_text("not installed\n")
        (source / ".gitignore").write_text("__pycache__/\n")
        for name in ("SECURITY.md", "CHANGELOG.md", "CONTRIBUTING.md"):
            (source / name).write_text("documentation\n")
        cache = source / "src" / "__pycache__"
        cache.mkdir()
        (cache / "tool.cpython-311.pyc").write_bytes(b"generated")
        (source / "src" / "stray.pyc").write_bytes(b"generated")
        result = self.invoke("install", "--source", str(source))
        self.assertEqual(result.returncode, 0, result.stderr)
        current = (self.prefix / "current").resolve()
        self.assertTrue((current / "SECURITY.md").is_file())
        self.assertFalse((current / "tests").exists())
        self.assertFalse((current / "scripts").exists())
        self.assertFalse((current / ".github").exists())
        self.assertFalse((current / "src" / "__pycache__").exists())
        self.assertFalse((current / "src" / "stray.pyc").exists())
        (source / "auth.json").write_text("secret")
        rejected = self.invoke("update", "--source", str(source))
        self.assertNotEqual(rejected.returncode, 0)
        self.assertIn("unknown source", rejected.stderr)


if __name__ == "__main__":
    unittest.main()
