#!/usr/bin/env python3
"""Offline installer for the OpenCode subscription harness.

This program deliberately installs only a reviewed local source tree.  It never
downloads code or modifies a user's OpenCode, OpenChamber, or authentication
configuration.
"""
from __future__ import annotations

import argparse
import contextlib
import fcntl
import hashlib
import importlib.util
import json
import math
import os
import platform
import pwd
import re
import shutil
import shlex
import signal
import stat
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path, PurePosixPath
from typing import NamedTuple


PROGRAM = "opencode-usage-harness"
DEFAULT_PREFIX = Path.home() / ".local" / "share" / PROGRAM
DEFAULT_STATE = Path.home() / ".local" / "state" / PROGRAM
# This is intentionally a release payload allowlist.  The documentation files
# are carried with a release; known checkout-only paths are ignored below.
ROOT_FILES = {
    "VERSION", "LICENSE", "NOTICE", "README.md", "SECURITY.md",
    "CHANGELOG.md", "CONTRIBUTING.md", "pyproject.toml", "package.json",
    "install.py", "configure.py",
}
ROOT_DIRS = {"plugins", "src", "bin", "config", "compat", "docs", "integrations"}
IGNORED_ROOT_FILES = {".gitignore", ".gitattributes"}
IGNORED_ROOT_DIRS = {".git", ".github", "tests", "scripts"}
DENIED_PATH_PARTS = {"state", "private", "secrets", "credentials"}
DENIED_FILE_NAMES = {
    ".env", "auth.json", "financial-verification.json", "credential.json",
    "credentials.json", "secret.json", "secrets.json", "token.json",
    "tokens.json", "state.json",
}
DENIED_SUFFIXES = (
    ".bak", ".bin", ".db", ".dll", ".dylib", ".exe", ".key", ".lock",
    ".log", ".p12", ".pem", ".pfx", ".pyc", ".pyo", ".so", ".sqlite",
    ".sqlite3", ".swp", ".tmp",
)
VERSION_RE = re.compile(r"^[0-9A-Za-z][0-9A-Za-z._+-]*$")
# Built third-party trees that may be carried inside a release.  They are not
# source payload (npm's node_modules has relative symlinks such as .bin/*), so
# the manifest records each as one tree digest under "vendored" instead of per
# file.  Symlinks must be relative and stay inside the vendored tree.
VENDOR_PATHS = {"plugins/v2/claude-auth"}


class InstallError(RuntimeError):
    pass


def fail(message: str) -> None:
    raise InstallError(message)


def checked_prefix(value: str | Path) -> Path:
    raw = Path(value).expanduser()
    if not raw.is_absolute():
        fail("--prefix must be an absolute path")
    if ".." in raw.parts:
        fail("--prefix must not contain path traversal")
    if raw.exists() or raw.is_symlink():
        if raw.is_symlink() or not raw.is_dir():
            fail("install prefix must be a real directory, not a symlink or file")
    return raw


def checked_state(value: str | None) -> Path:
    state = Path(value).expanduser() if value else Path(os.environ.get("HARNESS_STATE_DIR", DEFAULT_STATE)).expanduser()
    # State is intentionally only reported.  The installer never creates or edits it.
    return state


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def safe_relative(name: str) -> PurePosixPath:
    path = PurePosixPath(name)
    if not name or path.is_absolute() or ".." in path.parts or "." in path.parts:
        fail("unsafe manifest path: %r" % name)
    return path


def scan_source(source: Path) -> tuple[str, list[dict[str, object]]]:
    """Return an allowlisted file inventory from a source-only checkout."""
    if source.is_symlink() or not source.is_dir():
        fail("source must be a real directory")
    version_file = source / "VERSION"
    if version_file.is_symlink() or not version_file.is_file():
        fail("source is missing a regular VERSION file")
    version = version_file.read_text(encoding="utf-8").strip()
    if not VERSION_RE.fullmatch(version):
        fail("VERSION is invalid")

    inventory: list[dict[str, object]] = []
    for entry in sorted(source.iterdir(), key=lambda item: item.name):
        # Known checkout-only paths are not release payload.  This permits a
        # fresh tagged checkout while keeping the actual payload fail-closed.
        if entry.name in IGNORED_ROOT_DIRS and entry.is_dir() and not entry.is_symlink():
            continue
        if entry.name in IGNORED_ROOT_FILES and entry.is_file() and not entry.is_symlink():
            continue
        if entry.name == "__pycache__" and entry.is_dir() and not entry.is_symlink():
            continue
        if entry.name.endswith(".pyc") and entry.is_file() and not entry.is_symlink():
            continue
        if entry.name.startswith(".") or entry.name == "__pycache__":
            fail("unknown source entry: %s" % entry.name)
        if entry.is_symlink():
            fail("source symlinks are not allowed: %s" % entry.name)
        if entry.is_file():
            if entry.name not in ROOT_FILES:
                fail("unknown source file: %s" % entry.name)
            inventory.append(file_record(source, entry))
        elif entry.is_dir():
            if entry.name not in ROOT_DIRS:
                fail("unknown source directory: %s" % entry.name)
            for nested in sorted(entry.rglob("*"), key=lambda item: item.as_posix()):
                relative = nested.relative_to(source)
                # Generated Python bytecode is never packaged.  A symlink with
                # such a name is still rejected below before this exception.
                if nested.is_symlink():
                    fail("source symlinks are not allowed: %s" % relative)
                if "__pycache__" in relative.parts or nested.name.endswith(".pyc"):
                    continue
                if nested.is_dir():
                    continue
                if not nested.is_file():
                    fail("source contains a non-regular file: %s" % relative)
                reject_private_payload(relative)
                inventory.append(file_record(source, nested))
        else:
            fail("source contains a non-regular entry: %s" % entry.name)
    if not (source / "install.py").is_file():
        fail("source is missing install.py")
    return version, inventory


def file_record(root: Path, path: Path) -> dict[str, object]:
    relative = path.relative_to(root).as_posix()
    return {"path": relative, "sha256": sha256(path), "mode": stat.S_IMODE(path.stat().st_mode)}


def reject_private_payload(relative: Path) -> None:
    """Refuse known state, credential, generated, and binary payload files."""
    lowered_parts = [part.lower() for part in relative.parts]
    name = lowered_parts[-1]
    if any(part in DENIED_PATH_PARTS for part in lowered_parts[:-1]):
        fail("private or state payload is not allowed: %s" % relative)
    if name in DENIED_FILE_NAMES or name.startswith(".env.") or name.endswith(DENIED_SUFFIXES):
        fail("secret, generated, or binary payload is not allowed: %s" % relative)


def read_manifest(release: Path) -> list[dict[str, object]]:
    manifest_path = release / "manifest.json"
    if manifest_path.is_symlink() or not manifest_path.is_file():
        fail("release has no regular manifest.json")
    try:
        parsed = json.loads(manifest_path.read_text(encoding="utf-8"))
        files = parsed["files"]
    except (OSError, ValueError, KeyError, TypeError) as error:
        fail("release manifest is corrupt: %s" % error)
    if not isinstance(files, list) or not files:
        fail("release manifest has no files")
    return files


def vendored_tree_digest(root: Path) -> tuple[str, int]:
    """Digest of a vendored tree: every dir, file (sha256 + mode) and symlink.

    Symlinks are never followed; each must be relative and point inside root
    (checked lexically; every link in the tree is confined, so chains are too).
    """
    if root.is_symlink() or not root.is_dir():
        fail("vendored tree is not a real directory: %s" % root)
    digest = hashlib.sha256()
    count = 0
    base = os.path.realpath(root)
    for directory, dirnames, filenames in os.walk(root, followlinks=False):
        dirnames.sort()
        names = sorted(dirnames + filenames)
        for name in names:
            path = Path(directory) / name
            rel = path.relative_to(root).as_posix()
            if path.is_symlink():
                target = os.readlink(path)
                resolved = os.path.normpath(os.path.join(base, os.path.dirname(rel), target))
                if os.path.isabs(target) or (resolved != base and not resolved.startswith(base + os.sep)):
                    fail("vendored symlink escapes its tree: %s" % rel)
                record = "L\0%s\0%s" % (rel, target)
            elif path.is_dir():
                record = "D\0%s" % rel
            elif path.is_file():
                record = "F\0%s\0%s\0%o" % (rel, sha256(path), stat.S_IMODE(path.stat().st_mode))
            else:
                fail("vendored tree contains a non-regular entry: %s" % rel)
            digest.update(record.encode("utf-8", "surrogateescape") + b"\n")
            count += 1
        # os.walk lists symlinked directories in dirnames but never descends into them.
    return digest.hexdigest(), count


def read_vendored(release: Path) -> list[dict[str, object]]:
    try:
        vendored = json.loads((release / "manifest.json").read_text(encoding="utf-8")).get("vendored", [])
    except (OSError, ValueError, AttributeError) as error:
        fail("release manifest is corrupt: %s" % error)
    if not isinstance(vendored, list):
        fail("release manifest vendored list is invalid")
    seen: set[str] = set()
    for record in vendored:
        if (not isinstance(record, dict) or set(record) != {"path", "tree_sha256", "entries"} or
                record["path"] not in VENDOR_PATHS or record["path"] in seen or
                not isinstance(record["tree_sha256"], str) or not re.fullmatch(r"[0-9a-f]{64}", record["tree_sha256"]) or
                not isinstance(record["entries"], int)):
            fail("release manifest has an invalid vendored record")
        seen.add(str(record["path"]))
    return vendored


def validate_release(release: Path, legacy_vendor_ok: bool = False) -> list[dict[str, object]]:
    """Verify a release against its manifest, including vendored trees.

    legacy_vendor_ok is only for releases already installed before 0.4.1 (the
    outgoing current/previous pointers): a hand-vendored adapter at a
    VENDOR_PATHS location that the manifest does not record is accepted when
    its symlinks are confined to it.  Releases being staged or deployed are
    always checked strictly.
    """
    if release.is_symlink() or not release.is_dir():
        fail("release is not a real directory")
    files = read_manifest(release)
    vendored = {str(record["path"]): record for record in read_vendored(release)}
    if legacy_vendor_ok:
        for name in VENDOR_PATHS - set(vendored):
            if (release / name).is_dir() and not (release / name).is_symlink():
                vendored_tree_digest(release / name)
                vendored[name] = {"path": name, "legacy": True}
    expected: set[str] = set()
    for record in files:
        if not isinstance(record, dict) or set(record) != {"path", "sha256", "mode"}:
            fail("release manifest has an invalid record")
        name, digest, mode = record["path"], record["sha256"], record["mode"]
        if not isinstance(name, str) or not isinstance(digest, str) or not isinstance(mode, int):
            fail("release manifest has invalid values")
        safe_relative(name)
        if name in expected or not re.fullmatch(r"[0-9a-f]{64}", digest):
            fail("release manifest is invalid")
        expected.add(name)
        if any(name == root or name.startswith(root + "/") for root in vendored):
            fail("release manifest lists a file inside a vendored tree: %s" % name)
        file_path = release / name
        if (file_path.is_symlink() or not file_path.is_file() or
                sha256(file_path) != digest or stat.S_IMODE(file_path.stat().st_mode) != mode):
            fail("release file does not match manifest: %s" % name)
    for name, record in vendored.items():
        if record.get("legacy"):
            continue
        digest, count = vendored_tree_digest(release / name)
        if digest != record["tree_sha256"] or count != record["entries"]:
            fail("vendored tree does not match manifest: %s" % name)
    actual: set[str] = set()
    for directory, dirnames, filenames in os.walk(release, followlinks=False):
        for name in sorted(dirnames + filenames):
            item = Path(directory) / name
            rel = item.relative_to(release).as_posix()
            if rel in vendored:
                continue
            # Bytecode Python writes next to a release's own modules at runtime;
            # never packaged (scan_source skips it), so ignored here too.
            if (not item.is_symlink() and ((name == "__pycache__" and item.is_dir()) or
                                           (item.is_file() and name.endswith(".pyc") and Path(directory).name == "__pycache__"))):
                continue
            if item.is_symlink() or (not item.is_dir() and not item.is_file()):
                fail("release contains unsupported entry: %s%s" % (rel, vendor_hint(rel)))
            if item.is_file():
                actual.add(rel)
        dirnames[:] = [d for d in dirnames if (Path(directory) / d).relative_to(release).as_posix() not in vendored]
    if actual != expected | {"manifest.json"}:
        unknown = sorted(actual - expected - {"manifest.json"})[:3]
        fail("release inventory contains unknown or missing files%s" % (": %s%s" % (", ".join(unknown), vendor_hint(unknown[0])) if unknown else ""))
    return files


def vendor_hint(rel: str) -> str:
    for root in VENDOR_PATHS:
        if rel == root or rel.startswith(root + "/"):
            return " (an adapter copied in after staging is not in the manifest; stage with --vendor-claude-auth DIR)"
    return ""


def atomic_link(link: Path, target: Path) -> None:
    temporary = link.with_name(".%s.%s" % (link.name, uuid.uuid4().hex))
    try:
        os.symlink(str(target), temporary)
        os.replace(temporary, link)
    except BaseException:
        with contextlib.suppress(OSError):  # already gone when the replace itself succeeded
            temporary.unlink()
        raise


def link_target(prefix: Path, name: str, required: bool = False, validate: bool = True) -> Path | None:
    link = prefix / name
    if not link.exists() and not link.is_symlink():
        if required:
            fail("no %s release is available" % name)
        return None
    if not link.is_symlink():
        fail("%s must be a symlink" % link)
    try:
        target = link.resolve(strict=True)
    except OSError as error:
        fail("%s is broken: %s" % (name, error))
    releases_path = prefix / "releases"
    if releases_path.is_symlink():
        fail("releases must be a real directory")
    releases = releases_path.resolve(strict=False)
    try:
        target.relative_to(releases)
    except ValueError:
        fail("%s does not point inside releases" % name)
    if validate:
        validate_release(target, legacy_vendor_ok=True)
    return target


DEFAULT_LOCK_WAIT = 300.0
LOCK_HOLDER_RE = re.compile(r"([1-9][0-9]{0,8})(?: ([ -~]{1,200}))?\n?")
lock_command = "install.py"  # "<subcommand> [<release>]", set by main(); never other arguments


def lock_wait_seconds() -> float:
    """HARNESS_INSTALL_LOCK_WAIT in seconds (0 fails at once); negative, non-finite or unparsable: the default."""
    try:
        value = float(os.environ.get("HARNESS_INSTALL_LOCK_WAIT", ""))
    except ValueError:
        return DEFAULT_LOCK_WAIT
    return value if math.isfinite(value) and value >= 0 else DEFAULT_LOCK_WAIT


def lock_holder(descriptor: int) -> str:
    """The holder line, for messages only.  A dead PID is a line left by an earlier holder: the current one
    is an older installer, which writes none, or has not written it yet."""
    try:
        match = LOCK_HOLDER_RE.fullmatch(os.pread(descriptor, 256, 0).decode("ascii"))
        if match:
            with contextlib.suppress(PermissionError):  # alive, another user's
                os.kill(int(match[1]), 0)
            return "pid %s: %s" % (match[1], match[2] or "command unknown")
    except (OSError, ValueError):
        pass
    return "pid unknown"


def lock_prefix(prefix: Path, wait: float | None = None, sleep=time.sleep, clock=time.monotonic):
    """Take the prefix lock, waiting at most `wait` seconds (default HARNESS_INSTALL_LOCK_WAIT, else 300).  The
    kernel lock alone decides; the holder line in the file is diagnostic."""
    prefix.mkdir(parents=True, exist_ok=True)
    if prefix.is_symlink():
        fail("install prefix must not be a symlink")
    lock_path = prefix / ".install.lock"
    if lock_path.is_symlink():
        fail("installer lock must not be a symlink")
    wait = lock_wait_seconds() if wait is None else wait
    handle = lock_path.open("a+")
    descriptor = handle.fileno()
    try:
        deadline = None
        while True:
            try:
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                now = clock()
                if deadline is None:
                    deadline = now + wait
                    if wait > 0:
                        print("waiting for another harness-manage operation (%s) holding %s, up to %gs"
                              % (lock_holder(descriptor), lock_path, wait), file=sys.stderr, flush=True)
                if now >= deadline:
                    # Every caller locks before its first write to releases, links or config; deploy
                    # --fix-permissions may already have tightened modes, and it printed those.
                    fail("%s is held by another harness-manage operation (%s), still held after %gs; this command "
                         "changed no release, link or config" % (lock_path, lock_holder(descriptor), wait))
                sleep(min(0.5, deadline - now))
        with contextlib.suppress(OSError):
            os.ftruncate(descriptor, 0)
            os.write(descriptor, ("%d %s\n" % (os.getpid(), lock_command)).encode("ascii", "replace"))
    except BaseException:
        handle.close()
        raise
    return handle


def unlock_prefix(handle) -> None:
    """Release the prefix lock.  The holder line is cleared while the lock is still held, so it can never erase
    the next holder's; only a crash leaves one behind.  Closing releases the lock whatever failed before.
    A handle that is already closed is a no-op."""
    if handle.closed:
        return
    with contextlib.suppress(OSError), handle:
        with contextlib.suppress(OSError):
            os.ftruncate(handle.fileno(), 0)
        fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


def wrappers(prefix: Path, directory: str = "bin") -> None:
    bin_dir = prefix / directory
    if bin_dir.exists() and (bin_dir.is_symlink() or not bin_dir.is_dir()):
        fail("prefix bin must be a real directory")
    bin_dir.mkdir(exist_ok=True)
    mapping = {
        "codex-quota": 'exec "$base/current/bin/codex-quota" "$@"',
        "harness-check": 'exec "$base/current/bin/harness-check" "$@"',
        "harness-metrics": 'exec "$base/current/bin/harness-metrics" "$@"',
        "harness-session-link": 'exec "$base/current/bin/harness-session-link" "$@"',
        # Python is used explicitly so a source checkout need not mark install.py
        # executable; this still executes the installed current/install.py.
        "harness-manage": 'exec python3 "$base/current/install.py" --prefix "$base" "$@"',
    }
    for name, invocation in mapping.items():
        destination = bin_dir / name
        if destination.is_symlink() or (destination.exists() and not destination.is_file()):
            fail("refusing to replace unsafe wrapper: %s" % destination)
        content = "#!/bin/sh\nset -eu\nexport PYTHONDONTWRITEBYTECODE=1\nbase=$(CDPATH= cd -- \"$(dirname -- \"$0\")/..\" && pwd)\n%s\n" % invocation
        temp = destination.with_name(".%s.%s" % (name, uuid.uuid4().hex))
        temp.write_text(content, encoding="utf-8")
        os.chmod(temp, 0o755)
        os.replace(temp, destination)


SOURCE_COMMIT_RE = re.compile(r"^[0-9a-f]{40}([0-9a-f]{24})?$")


def source_commit_of(source: Path, explicit: str | None = None) -> str | None:
    """The git commit a release is staged from (Fable dec8 a2 L5): --source-commit, else the HEAD of
    `source` when `source` is itself the top of a git checkout (never a parent repository's HEAD).
    A `git archive` tree has no commit unless one is passed explicitly."""
    if explicit:
        if not SOURCE_COMMIT_RE.fullmatch(explicit):
            fail("--source-commit must be a full lowercase hex commit id")
        return explicit
    if not (source / ".git").exists():
        return None
    try:
        top = subprocess.run(["git", "-C", str(source), "rev-parse", "--show-toplevel"], capture_output=True, text=True, timeout=30)
        head = subprocess.run(["git", "-C", str(source), "rev-parse", "HEAD"], capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.TimeoutExpired):
        return None
    if top.returncode or head.returncode or Path(top.stdout.strip()).resolve() != source.resolve():
        return None
    commit = head.stdout.strip()
    return commit if SOURCE_COMMIT_RE.fullmatch(commit) else None


def install(prefix: Path, source: Path, stage_only: bool = False, vendor: dict[str, Path] | None = None,
            source_commit: str | None = None) -> str:
    if platform.system() not in {"Darwin", "Linux"}:
        fail("this installer supports macOS and Linux only")
    version, inventory = scan_source(source)
    commit = source_commit_of(source, source_commit)
    vendor = dict(vendor or {})
    vendored: list[dict[str, object]] = []
    for name, tree in sorted(vendor.items()):
        if name not in VENDOR_PATHS:
            fail("not a vendorable path: %s" % name)
        if any(str(record["path"]).startswith(name + "/") or record["path"] == name for record in inventory):
            fail("source already contains %s; refusing to vendor over it" % name)
        digest, count = vendored_tree_digest(tree)
        vendored.append({"path": name, "tree_sha256": digest, "entries": count})
    lock = lock_prefix(prefix)
    try:
        releases = prefix / "releases"
        if releases.exists() and (releases.is_symlink() or not releases.is_dir()):
            fail("releases must be a real directory")
        releases.mkdir(exist_ok=True)
        destination = releases / version
        if destination.exists() or destination.is_symlink():
            installed = validate_release(destination)
            if installed != inventory or read_vendored(destination) != vendored:
                fail("source differs from the installed release with the same VERSION")
        else:
            temporary = releases / (".%s.%s" % (version, uuid.uuid4().hex))
            temporary.mkdir()
            try:
                for record in inventory:
                    relative = Path(str(record["path"]))
                    target = temporary / relative
                    target.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(source / relative, target)
                for record in vendored:
                    target = temporary / str(record["path"])
                    target.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copytree(vendor[str(record["path"])], target, symlinks=True)
                manifest = {"version": version, "files": inventory, "source_commit": commit}
                if vendored:
                    manifest["vendored"] = vendored
                (temporary / "manifest.json").write_text(json.dumps(manifest, sort_keys=True, indent=2) + "\n", encoding="utf-8")
                # Re-verifies the copied vendored trees against the digests taken from the originals.
                validate_release(temporary)
                os.replace(temporary, destination)
            except Exception:
                # A failed staging directory is harmless and retained for diagnosis.
                raise
        if stage_only:
            wrappers(prefix, "staged-bin")
            return version
        old_current = link_target(prefix, "current")
        # Validate an existing rollback pointer before replacing anything.  This
        # also refuses a regular file at a path the installer owns.
        link_target(prefix, "previous")
        # Wrapper setup is part of activation. Do it before changing current so
        # a filesystem or permission failure keeps the working release active.
        wrappers(prefix)
        if old_current is not None and old_current != destination:
            atomic_link(prefix / "previous", old_current)
        atomic_link(prefix / "current", destination)
        return version
    finally:
        unlock_prefix(lock)


def activate(prefix: Path, version: str, provenance: Path) -> str:
    """Activate a staged toolkit only after its explicit offline preflight."""
    if not VERSION_RE.fullmatch(version):
        fail("invalid release version")
    lock = lock_prefix(prefix)
    try:
        if (prefix / "releases").is_symlink():
            fail("releases must be a real directory")
        release = prefix / "releases" / version
        validate_release(release)
        receipt = json.loads(provenance.read_text())
        if receipt.get("plugin_root") != str(release.absolute() / "plugins"):
            fail("provenance is for a different staged release")
        # Loading the already hash-validated staged verifier must not generate
        # bytecode in an immutable release.
        before = sys.dont_write_bytecode
        sys.dont_write_bytecode = True
        try:
            spec = importlib.util.spec_from_file_location("staged_preflight", release / "src/release_preflight.py")
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            module.verify(receipt)
        finally:
            sys.dont_write_bytecode = before
        expected = {r["path"] for r in receipt["files"]}
        staged_launchers = sorted((prefix / "staged-bin").iterdir())
        if not staged_launchers or any(str(p.absolute()) not in expected for p in staged_launchers):
            fail("provenance must include every generated staged launcher")
        old = link_target(prefix, "current")
        link_target(prefix, "previous")
        # Regeneration is deterministic; verify the generated bytes still match
        # the staged launchers before changing the release pointer.
        wrappers(prefix)
        for candidate in staged_launchers:
            if (prefix / "bin" / candidate.name).read_bytes() != candidate.read_bytes():
                fail("generated launcher differs from staged launcher")
        if old and old != release:
            atomic_link(prefix / "previous", old)
        atomic_link(prefix / "current", release)
        return version
    except (OSError, ValueError, KeyError, TypeError, RuntimeError) as error:
        fail("staged activation rejected: " + str(error))
    finally:
        unlock_prefix(lock)


def status(prefix: Path, state: Path) -> dict[str, object]:
    current = link_target(prefix, "current")
    previous = link_target(prefix, "previous")
    return {"prefix": str(prefix), "state_dir": str(state), "current": current.name if current else None, "previous": previous.name if previous else None}


def swap_pointers(prefix: Path, validate: bool = True) -> str:
    """Swap the current and previous symlinks only (no config, guard entry or restart).

    Any failure, Ctrl-C, SIGTERM or SIGHUP during the swap puts the original pair back before it propagates."""
    lock = lock_prefix(prefix)
    try:
        current = link_target(prefix, "current", required=True, validate=validate)
        previous = link_target(prefix, "previous", required=True, validate=validate)
        assert current is not None and previous is not None
        # Both targets are validated before either pointer changes.
        with signals_raise():
            try:
                atomic_link(prefix / "current", previous)
                atomic_link(prefix / "previous", current)
            except BaseException:
                with signals_ignored():
                    atomic_link(prefix / "current", current)
                    # An interruption can also arrive just after the second link was replaced.
                    if (prefix / "previous").resolve() != previous:
                        atomic_link(prefix / "previous", previous)
                raise
        return previous.name
    finally:
        unlock_prefix(lock)


# --- restart-safe deploy (parity 4.13) --------------------------------------
# `harness-manage deploy <release>` replaces the hand-run r7-restart/r37 deploy
# scripts.  Every external effect goes through a runner so tests can inject it;
# command output is never echoed because env.sh-sourced commands may see secrets.
DEPLOY_BUSY_EXIT = 3
DEFAULT_RESUME_COMMAND = "python3 -m workrelay.cli --config <bridge> resume-interrupted --owner <owner> --restart-id <id> --all-interrupted"
DEPLOY_FAILED_EXIT = 5
DEPLOY_PREFLIGHT_EXIT = 7
DEPLOY_RESUME_FAILED_EXIT = 6  # 0.4.7: deployed and loaded, but the post-restart resume hook failed
# Fable dec8 a2 H1: the restart failed, the previous release was restored, and restarting it also failed:
# the OpenCode service and/or the gateway are DOWN and need a manual restart.
DEPLOY_DOWN_EXIT = 8
# 0.4.13 (Fable 0.4.12 Low): restoring the pre-deploy switch, config or workrelay HEAD itself failed (an OSError,
# say); the backup directory holds the previous config and harness-current.txt the previous release.
DEPLOY_RESTORE_FAILED_EXIT = 9
BACKUP_MARKER = ".harness-deploy-backup"  # only backups carrying this marker are ever pruned
DEFAULT_KEEP_BACKUPS = 20
GIT_SHA_RE = re.compile(r"^[0-9a-f]{40}([0-9a-f]{24})?$")
# workrelay 0.6.0 `resume-interrupted` exit codes (3 wins over 4, 4 over 5 when rows disagree).
RESUME_EXIT_MEANINGS = {
    2: "error before any root ran",
    3: "scope denied (SCOPE_DENIED: the guarded transport refused the resume scope)",
    4: "service unavailable (SERVICE_UNAVAILABLE: the OpenCode service did not answer)",
    5: "partial: some roots were not resumed",
    124: "timed out or could not be started",
}
RESUME_OK_STATUSES = {"resumed", "already_sent", "no_interrupted_children", "not_owned"}
# Mirrors workrelay's attestor (src/workrelay/attestor.py: verify_guard_pins and ANTHROPIC_PIN_PATHS).  It refuses
# every managed session unless each pin set in workrelay-bridge.json names exactly these files with their SHA-256.
# {pin set (key path in the bridge config): {pin name: path inside the release}}
GUARD_ENTRY_PATH = "plugins/v2/subscription-guard/index.mjs"
GUARD_PIN_PATHS: dict[tuple[str, ...], dict[str, str]] = {
    ("guard_file_hashes",): {
        "entry": GUARD_ENTRY_PATH,
        "implementation": "plugins/v2/subscription-guard.mjs",
        "financial": "config/guard-validation.mjs",
    },
    ("provider_guard_file_hashes", "anthropic"): {
        "subscription": "plugins/v2/anthropic-subscription.mjs",
        "financial_policy": "plugins/v2/anthropic-financial-policy.mjs",
        "quota_cache": "plugins/v2/quota-cache.mjs",
        "paths": "plugins/v2/paths.mjs",
        "auth_entry": "plugins/v2/claude-auth/index.mjs",
    },
}
GUARD_PLUGIN_ID = "subscription.guard"
COMMIT_HOOK_MARKER = "# harness: prepare-commit-msg attribution"


class DeployContext:
    def __init__(self, prefix: Path, args) -> None:
        self.prefix = prefix
        self.root = Path(args.root).expanduser() if args.root else prefix.parent
        self.env_file = Path(args.env_file).expanduser() if args.env_file else self.root / "env.sh"
        self.bridge = Path(args.bridge).expanduser() if args.bridge else self.root / "workrelay-bridge.json"
        self.gateway = Path(args.gateway_dir).expanduser() if args.gateway_dir else self.root / "gateway"
        self.gateway_explicit = bool(args.gateway_dir)
        self.db = Path(args.opencode_db).expanduser() if args.opencode_db else self.root / "xdg/data/opencode/opencode.db"
        env_projects = [p for p in os.environ.get("HARNESS_DEPLOY_PROJECTS", "").split(":") if p]
        self.models = Path(getattr(args, "models", None) or prefix.parent / "models.json").expanduser()
        self.state_dir = Path(getattr(args, "deploy_state_dir", None) or prefix.parent / "state").expanduser()
        self.projects = [str(Path(p).expanduser()) for p in (args.project or env_projects)] or self.configured_projects()
        wr = getattr(args, "workrelay_dir", None)
        self.workrelay_dir = Path(wr).expanduser() if wr else None
        self.workrelay_ref = getattr(args, "workrelay_ref", None)
        self.resume_owner = getattr(args, "resume_owner", None)
        self.backups = Path(args.backup_dir).expanduser() if args.backup_dir else self.root / "backups"
        # Everything deploy (configure.py) may rewrite; restored on any failure.  routing-policy.json:
        # configure.py rewrites or deletes it (Fable dec8 a5 M2).
        config = self.state_dir / "config"
        self.config_files = [config / "opencode.json", config / "configure-choices.json", config / "routing-policy.json",
                             self.bridge, self.gateway / "mcp.json"]
        self.workrelay_checkout = bool(getattr(args, "workrelay_checkout", False))  # rollback: exact HEAD, not a merge
        keep = getattr(args, "keep_backups", None)
        self.keep_backups = DEFAULT_KEEP_BACKUPS if keep is None else int(keep)
        self.bridge_state = self.bridge_state_dir()
        self.managed_capability = self.managed_capability_file()
        resume = args.resume_command if args.resume_command is not None else os.environ.get("HARNESS_DEPLOY_RESUME_COMMAND")
        self.resume_default = resume is None
        self.resume_command = shlex.split(resume) if resume else []

    def bridge_state_dir(self) -> Path:
        """The bridge's state_dir (workrelay-bridge.json), else <root>/workrelay-state.

        Read here, once, so the permission preflight itself only calls lstat()."""
        try:
            value = json.loads(self.bridge.read_text(encoding="utf-8")).get("state_dir")
        except (OSError, ValueError, AttributeError):
            value = None
        if isinstance(value, str) and value:
            path = Path(value).expanduser()
            if path.is_absolute():  # Fable L4: workrelay resolves a relative state_dir against its cwd, so
                return path         # it is ambiguous; only absolute values are used.
        return self.root / "workrelay-state"

    def managed_capability_file(self) -> Path | None:
        """managed_supervisor_file from the bridge config (absolute paths only, as workrelay requires)."""
        try:
            value = json.loads(self.bridge.read_text(encoding="utf-8")).get("managed_supervisor_file")
        except (OSError, ValueError, AttributeError):
            return None
        return Path(value) if isinstance(value, str) and value.startswith("/") else None

    def configured_projects(self) -> list[str]:
        """full_auto_projects from the persisted configure choices (state/config)."""
        try:
            data = json.loads((self.state_dir / "config/configure-choices.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return []
        entries = data.get("full_auto_projects") if isinstance(data, dict) else None
        found = []
        for entry in entries if isinstance(entries, list) else []:
            directory = entry.get("directory") if isinstance(entry, dict) else entry
            if isinstance(directory, str) and directory.startswith("/"):
                found.append(directory)
        return found

    def default_resume(self, restart_id: str) -> list[str]:
        """workrelay's real resume-interrupted, roots found by workrelay itself (--all-interrupted)."""
        owner = self.resume_owner
        if not owner:
            try:
                owner = json.loads(self.bridge.read_text(encoding="utf-8")).get("authorized_owner")
            except (OSError, ValueError, AttributeError):
                owner = None
        if not isinstance(owner, str) or not owner:
            return []
        base = ["python3", "-m", "workrelay.cli", "--config", str(self.bridge), "resume-interrupted"]
        workrelay = self.workrelay_dir or self.root / "workrelay"
        if (workrelay / "src/workrelay").is_dir():
            base = ["env", "PYTHONPATH=%s" % (workrelay / "src"), *base]
        return [*base, "--owner", owner, "--restart-id", restart_id, "--all-interrupted"]

    def wrapped(self, argv: list[str]) -> list[str]:
        """Run argv with env.sh sourced (when present), output kept private."""
        if self.env_file.is_file():
            return ["bash", "-c", 'set -a; . "$1" >/dev/null 2>&1; set +a; shift; exec "$@"', "harness-deploy", str(self.env_file), *argv]
        return list(argv)

    def clean_wrapped(self, argv: list[str]) -> list[str]:
        """Run argv from an empty environment: CLEAN_ENV_KEYS plus whatever env.sh exports.

        0.4.5: `opencode service start` (and anything that may start the service, such as
        `opencode api`) must not inherit the caller's environment: an auto-started service with a
        polluted environment and cwd made headerless native requests time out.  Callers run this
        with cwd=<root>; the bash wrapper also cds there so the started process does too.  --norc: a
        non-interactive bash whose stdin is a socket otherwise sources ~/.bashrc (remote-shell rule)."""
        script = 'cd "$1" || exit 125; if [ -f "$2" ]; then set -a; . "$2" >/dev/null 2>&1; set +a; fi; shift 2; exec "$@"'
        return [ENV_BIN, "-i", *("%s=%s" % item for item in clean_base_env().items()),
                BASH_BIN, "--noprofile", "--norc", "-c", script, "harness-deploy", str(self.root), str(self.env_file), *argv]


CLEAN_ENV_KEYS = ("HOME", "USER", "LOGNAME", "LANG", "TERM", "PATH")
ENV_BIN = shutil.which("env") or "/usr/bin/env"
BASH_BIN = shutil.which("bash") or "/bin/bash"


def clean_base_env() -> dict[str, str]:
    """The only caller-derived variables a (re)started service gets, before env.sh."""
    try:
        account = pwd.getpwuid(os.getuid())
        home, user = account.pw_dir, account.pw_name
    except KeyError:
        home, user = os.environ.get("HOME", "/"), os.environ.get("USER", "")
    path = [str(Path(home) / ".local/bin"), "/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"]
    opencode = shutil.which("opencode")
    if opencode:  # the caller found opencode; keep only its directory, not the caller's whole PATH
        path.insert(0, str(Path(opencode).parent))
    return {"HOME": home, "USER": user, "LOGNAME": user, "LANG": os.environ.get("LANG") or "C.UTF-8",
            "TERM": os.environ.get("TERM") or "dumb", "PATH": ":".join(dict.fromkeys(path))}


def default_runner(argv: list[str], cwd: str | None = None, timeout: float = 60) -> tuple[int, str]:
    try:
        done = subprocess.run(argv, cwd=cwd, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=timeout)
        return done.returncode, done.stdout
    except (OSError, subprocess.TimeoutExpired):
        return 124, ""


def count_busy_sessions(db: Path, window_hours: float = 6) -> int:
    """Sessions updated in the window that are not idle since their last update (r7-busy.py)."""
    import sqlite3
    if not db.is_file():
        raise InstallError("opencode database not found: %s" % db)
    connection = sqlite3.connect("file:%s?mode=ro" % db, uri=True)
    try:
        now = time.time() * 1000
        row = connection.execute(
            "select count(*) from session_v2 where time_archived is null and (time_idle is null or time_idle < time_updated) and time_updated > ?",
            (now - window_hours * 3600 * 1000,)).fetchone()
        return int(row[0])
    finally:
        connection.close()


def count_pending(out: str) -> int:
    """Parse the /api/permission/request JSON (a list, or an object with data/items)."""
    try:
        data = json.loads(out or "[]")
    except ValueError:
        raise InstallError("could not parse pending asks response") from None
    if isinstance(data, dict):
        data = data.get("data", data.get("items", data.get("requests", [])))
    if not isinstance(data, list):
        raise InstallError("unexpected pending asks response")
    return sum(1 for item in data if isinstance(item, dict) and str(item.get("id", "")).startswith("per_"))


def service_status(context: DeployContext, runner=default_runner) -> str:
    """"running" or "stopped" from `opencode service status`, which never starts the service (0.4.5).

    0.4.7 (Fable M1): three states.  Exit 0 with exactly "stopped" is stopped; exit 0 with a URL is
    running; anything else (exit 127 off PATH, 124 timeout, 125 cd failed, other output) raises, so an
    unreadable status never counts as idle.  The output is never printed."""
    code, out = runner(context.clean_wrapped(["opencode", "service", "status"]), cwd=str(context.root), timeout=30)
    text = (out or "").strip()
    if code == 0 and text.lower() == "stopped":
        return "stopped"
    if code == 0 and re.match(r"https?://", text):
        return "running"
    raise InstallError("could not determine opencode service status (`opencode service status` exit %d%s)"
                       % (code, ", unrecognized output" if code == 0 else ""))


def service_running(context: DeployContext, runner=default_runner) -> bool:
    return service_status(context, runner) == "running"


def default_probe(context: DeployContext, runner=default_runner) -> dict[str, object]:
    """Pending permission asks per project (r7-pending.sh) plus busy sessions.

    0.4.5: `opencode api` auto-starts a stopped service (with this process's environment), so the
    service status is checked first; a service that is not running has no pending asks and the
    API is not called."""
    pending: dict[str, int] = {}
    if not service_running(context, runner):
        return {"pending": {}, "busy": count_busy_sessions(context.db), "service": "not running"}
    for project in context.projects:
        code, out = runner(context.clean_wrapped(["opencode", "api", "GET", "/api/permission/request", "-H", "x-opencode-directory:%s" % project]), cwd=str(context.root), timeout=10)
        if code != 0:
            raise InstallError("could not query pending asks for %s" % project)
        pending[project] = count_pending(out)
    return {"pending": pending, "busy": count_busy_sessions(context.db)}


def busy_reasons(probe: dict[str, object]) -> list[str]:
    reasons = []
    if probe.get("unknown"):
        reasons.append("idle state unknown, refusing to switch or restart (fix it, or --force): %s" % probe["unknown"])
    for project, count in sorted(dict(probe.get("pending") or {}).items()):
        if count:
            reasons.append("%d pending permission ask(s) in %s" % (count, project))
    busy = int(probe.get("busy") or 0)
    if busy:
        reasons.append("%d busy session(s)" % busy)
    return reasons


def wait_until_idle(probe_fn, wait: float, interval: float = 15, sleep=time.sleep, clock=time.monotonic) -> list[str]:
    deadline = clock() + max(0.0, wait)
    while True:
        reasons = busy_reasons(probe_fn())
        if not reasons or clock() >= deadline:
            return reasons
        print("deploy: waiting, busy: %s" % "; ".join(reasons), flush=True)
        sleep(min(interval, max(0.1, deadline - clock())))


class PinMismatch(NamedTuple):
    name: str         # dotted pin name, e.g. guard_file_hashes.implementation
    detail: str
    repairable: bool  # --repin-guard can fix it (the release file is usable and the pin set can be rewritten)


def guard_pin_mismatches(bridge: dict, release: Path) -> tuple[list[PinMismatch], dict[tuple[str, ...], dict[str, str]]]:
    """(mismatches, {pin set: hashes of the release's files}) for the pin sets present in the bridge config.

    Follows workrelay's rules: a set must name exactly the expected files, and each file must be a regular
    file owned by the caller with the pinned SHA-256.  A set the bridge does not have is neither checked nor
    reported in the hashes, so --repin-guard never adds one."""
    mismatches: list[PinMismatch] = []
    hashes: dict[tuple[str, ...], dict[str, str]] = {}
    for keys, paths in GUARD_PIN_PATHS.items():
        label, parent = ".".join(keys), bridge
        for depth, key in enumerate(keys[:-1], 1):
            if key not in parent:
                parent = {}
                break
            parent = parent[key]
            if not isinstance(parent, dict):
                mismatches.append(PinMismatch(".".join(keys[:depth]), "not a JSON object; fix it by hand", False))
                parent = {}
                break
        if keys[-1] not in parent:
            continue
        pins = parent[keys[-1]]
        if not isinstance(pins, dict):
            mismatches.append(PinMismatch(label, "not a JSON object", True))
            pins = None
        else:
            for name in sorted(set(pins) - set(paths)):
                mismatches.append(PinMismatch("%s.%s" % (label, name), "unknown pin; workrelay refuses it", True))
        hashes[keys] = {}
        for name, relative in paths.items():
            path, pin = release / relative, "%s.%s" % (label, name)
            try:
                if not path.is_file():
                    mismatches.append(PinMismatch(pin, "%s is missing or not a file" % path, False))
                    continue
                if path.stat().st_uid != os.getuid():
                    mismatches.append(PinMismatch(pin, "%s is not owned by you" % path, False))
                    continue
                actual = sha256(path)
            except OSError as error:
                mismatches.append(PinMismatch(pin, "%s is unreadable (%s)" % (path, error.strerror or error), False))
                continue
            hashes[keys][name] = actual
            if pins is None:
                continue
            pinned = pins.get(name)
            if pinned != actual:
                known = isinstance(pinned, str) and re.fullmatch(r"[0-9a-f]{64}", pinned)
                mismatches.append(PinMismatch(pin, "pinned %s, %s is %s" % (
                    pinned[:12] if known else "nothing" if name not in pins else "an invalid value", relative, actual[:12]), True))
    return mismatches, hashes


def write_bridge_guard_entry(bridge: Path, release: Path, pins: dict[tuple[str, ...], dict[str, str]] | None = None) -> None:
    """Point guard_entry at `release` and, with `pins` (--repin-guard), replace those pin sets, in one atomic write."""
    data = json.loads(bridge.read_text(encoding="utf-8"))
    data["guard_entry"] = str(release / GUARD_ENTRY_PATH)
    for keys, hashes in (pins or {}).items():
        parent = data
        for key in keys[:-1]:
            parent = parent[key]
        parent[keys[-1]] = dict(hashes)
    atomic_write_bytes(bridge, json.dumps(data, indent=2).encode("utf-8"), stat.S_IMODE(bridge.stat().st_mode))


def atomic_write_bytes(target: Path, data: bytes, mode: int = 0o600) -> None:
    """Write via a same-directory temp file and os.replace (Fable dec8 a2 L1): a crash or ENOSPC
    leaves either the old or the new file, never a torn one."""
    temporary = target.with_name(".%s.%s" % (target.name, uuid.uuid4().hex))
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temporary, mode)
        os.replace(temporary, target)
    except BaseException:
        temporary.unlink(missing_ok=True)
        raise
    fsync_directory(target.parent)


def fsync_directory(directory: Path) -> None:
    """Make a rename in `directory` durable.  Best effort: the new file is already in place, and some platforms
    and filesystems cannot open or fsync a directory, so an OSError here must not fail the deploy."""
    try:
        fd = os.open(directory, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


def workrelay_checkout_dir(context: DeployContext) -> Path | None:
    """The workrelay checkout whose HEAD each backup records: --workrelay-dir, else <root>/workrelay."""
    if context.workrelay_dir:
        return context.workrelay_dir
    default = context.root / "workrelay"
    return default if (default / ".git").exists() else None


def git_rev(runner, directory: Path, rev: str = "HEAD") -> str | None:
    code, out = runner(["git", "-C", str(directory), "rev-parse", "--verify", "--quiet", "%s^{commit}" % rev],
                       cwd=str(directory), timeout=30)
    value = (out or "").strip()
    return value if code == 0 and GIT_SHA_RE.fullmatch(value) else None


def backup_config(context: DeployContext, current: Path | None, previous: Path | None, stamp: str,
                  release: str = "", workrelay_head: str | None = None) -> Path:
    """A new private backup (0700 dir, 0600 files) of every file deploy may rewrite.

    config-files.json records which files existed (and their modes) so a restore also removes a file
    the failed deploy created.  workrelay-head.txt records the workrelay HEAD before the deploy
    (Fable dec8 a2 H2).  The marker, written last, makes the backup this tool's, eligible for retention."""
    if not context.backups.exists():
        context.backups.mkdir(parents=True, mode=0o700)
    destination = context.backups / ("deploy-%s" % stamp)
    suffix = 1
    while True:
        try:
            destination.mkdir(mode=0o700)
            break
        except FileExistsError:
            suffix += 1
            destination = context.backups / ("deploy-%s-%d" % (stamp, suffix))
    os.chmod(destination, 0o700)
    files = []
    for source in context.config_files:
        record = {"name": source.name, "path": str(source), "present": source.is_file()}
        if record["present"]:
            record["mode"] = stat.S_IMODE(source.stat().st_mode)
            atomic_write_bytes(destination / source.name, source.read_bytes(), 0o600)
        files.append(record)
    atomic_write_bytes(destination / "config-files.json", (json.dumps(files, indent=2) + "\n").encode())
    atomic_write_bytes(destination / "harness-current.txt", ((current.name if current else "") + "\n").encode())
    atomic_write_bytes(destination / "harness-previous.txt", ((previous.name if previous else "") + "\n").encode())
    checkout = workrelay_checkout_dir(context)
    atomic_write_bytes(destination / "workrelay-head.txt", ((workrelay_head or "") + "\n").encode())
    marker = {"tool": "harness-manage deploy", "created_ns": time.time_ns(), "from": current.name if current else None,
              "to": release or None, "workrelay_dir": str(checkout) if checkout else None, "workrelay_head": workrelay_head}
    atomic_write_bytes(destination / BACKUP_MARKER, (json.dumps(marker, sort_keys=True) + "\n").encode())
    return destination


def read_backup_marker(directory: Path) -> dict | None:
    """The marker of a backup this tool made; None when there is no valid one.  Raises OSError when that cannot
    be told (e.g. another user's 0700 backup).  Uses lstat: whether Path.is_*() raises depends on the Python version."""
    marker = directory / BACKUP_MARKER
    try:
        if not stat.S_ISDIR(directory.lstat().st_mode) or not stat.S_ISREG(marker.lstat().st_mode):
            return None
        data = json.loads(marker.read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError):
        return None
    return data if isinstance(data, dict) and isinstance(data.get("created_ns"), int) else None


def marked_backups(context: DeployContext) -> tuple[list[tuple[dict, Path]], list[tuple[Path, OSError]]]:
    """Backups this tool created (marker present and valid), newest first, and the ones that could not be checked.
    Unmarked ones are in neither list.  Never raises OSError: an unreadable backup must not stop a deploy."""
    found, unreadable = [], []
    try:
        if not context.backups.is_dir() or context.backups.is_symlink():
            return [], []
        entries = sorted(context.backups.iterdir())
    except OSError as error:
        return [], [(context.backups, error)]
    for entry in entries:
        if entry.name.startswith("deploy-"):
            try:
                marker = read_backup_marker(entry)
            except OSError as error:
                unreadable.append((entry, error))
                continue
            if marker is not None:
                found.append((marker, entry))
    return sorted(found, key=lambda item: item[0]["created_ns"], reverse=True), unreadable


def remove_backup(directory: Path) -> None:
    """Delete a marked backup, its marker last: a failure part-way leaves it marked, so the next deploy tries again."""
    with os.scandir(directory) as entries:
        others = [entry for entry in entries if entry.name != BACKUP_MARKER]
    for entry in others:
        if entry.is_dir(follow_symlinks=False):
            shutil.rmtree(entry.path)
        else:
            os.unlink(entry.path)
    shutil.rmtree(directory)


def prune_backups(context: DeployContext, keep: int, protect: Path) -> list[Path]:
    """Keep the newest `keep` marked backups; never touch unmarked (older, hand-made) ones.  keep <= 0: keep all.
    One that cannot be read or deleted is reported and skipped: housekeeping never stops a deploy."""
    if keep <= 0:
        return []
    removed = []
    marked, unreadable = marked_backups(context)
    for directory, error in unreadable:
        print("deploy: could not check old backup %s for pruning: %s" % (directory.name, error), file=sys.stderr)
    for _, directory in marked[keep:]:
        if directory == protect or directory.parent != context.backups:
            continue
        try:
            remove_backup(directory)
        except OSError as error:
            print("deploy: could not prune old backup %s: %s" % (directory.name, error), file=sys.stderr)
            continue
        removed.append(directory)
    return removed


def restore_config_files(backup: Path, config_files: list[Path]) -> None:
    """Put each backed-up file back atomically with its recorded mode; remove one the deploy created."""
    try:
        records = {r["path"]: r for r in json.loads((backup / "config-files.json").read_text(encoding="utf-8"))}
    except (OSError, ValueError, TypeError, KeyError):
        records = {}
    for target in config_files:
        record = records.get(str(target))
        saved = backup / target.name
        if saved.is_file() and (record is None or record.get("present")):
            mode = record.get("mode", 0o600) if record else stat.S_IMODE(saved.stat().st_mode)
            atomic_write_bytes(target, saved.read_bytes(), int(mode))
        elif record is not None and not record.get("present") and target.is_file() and not target.is_symlink():
            target.unlink()


class DeploySignal(BaseException):
    """SIGTERM/SIGHUP during the switch-to-restart window (Fable dec8 a2 M1): unwinds like KeyboardInterrupt
    so the switch is restored before the process exits."""
    def __init__(self, signum: int) -> None:
        super().__init__("signal %d" % signum)
        self.signum = signum


@contextlib.contextmanager
def signals_raise():
    """SIGTERM and SIGHUP raise DeploySignal.  One that is already ignored (SIGHUP under nohup) stays ignored."""
    if threading.current_thread() is not threading.main_thread():
        yield
        return

    def handler(signum, _frame):
        raise DeploySignal(signum)
    saved = {}
    for signum in (signal.SIGTERM, signal.SIGHUP):
        if signal.getsignal(signum) is signal.SIG_IGN:
            continue
        saved[signum] = signal.signal(signum, handler)
    try:
        yield
    finally:
        for signum, previous in saved.items():
            signal.signal(signum, previous)


class RestoreFailed(Exception):
    """The pre-deploy restore raised (0.4.13); carries the original failure."""
    def __init__(self, failure: BaseException) -> None:
        super().__init__("%s: %s" % (type(failure).__name__, failure))
        self.failure = failure


@contextlib.contextmanager
def signals_ignored():
    """0.4.13 (Fable 0.4.12 Low): a second SIGTERM/SIGHUP/Ctrl-C while the restore runs is ignored, so the
    restore is never left half done.  The restore is a handful of atomic renames and one git checkout."""
    if threading.current_thread() is not threading.main_thread():
        yield
        return
    saved = {}
    for signum in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        saved[signum] = signal.signal(signum, signal.SIG_IGN)
    try:
        yield
    finally:
        for signum, previous in saved.items():
            signal.signal(signum, previous)


def deploy_plan(context: DeployContext, release: str, args) -> list[str]:
    plan = [
        "check idle: no pending asks in %d project(s) and no busy sessions%s" % (len(context.projects), " (wait up to %ss)" % args.wait if args.wait else ""),
        "back up config files and the workrelay HEAD to %s/deploy-<stamp> (0700; keep the newest %s marked backups)"
        % (context.backups, context.keep_backups if context.keep_backups > 0 else "all"),
        "switch current -> releases/%s, previous -> old current" % release,
        "update guard_entry%s in %s" % (" and re-pin the guard file hashes" if getattr(args, "repin_guard", False) else "", context.bridge),
    ]
    if args.restart:
        plan += ["stop gateway (%s/gateway.pid, only if its command line is the gateway)" % context.gateway,
                 "opencode service stop; opencode service start", "start gateway (%s/start-gateway.sh)" % context.gateway,
                 "on a restart failure: restore the switch, restart service and gateway on the restored release "
                 "(exit %d; exit %d if still down)" % (DEPLOY_FAILED_EXIT, DEPLOY_DOWN_EXIT)]
    plan.append("warm plugins and verify releases/%s is loaded in: %s" % (release, ", ".join(context.projects) or "(no projects)"))
    plan.insert(4, "regenerate native config: releases/%s/configure.py --models %s --state-dir %s --replace" % (release, context.models, context.state_dir))
    if context.workrelay_dir and context.workrelay_ref:
        step = ("checkout --detach %s (exact recorded HEAD)" if context.workrelay_checkout else "merge --ff-only %s") % context.workrelay_ref
        plan.insert(5, "git -C %s fetch origin; %s; verify HEAD; a failure restores the switch and exits %d before any restart"
                    % (context.workrelay_dir, step, DEPLOY_FAILED_EXIT))
    resume = context.default_resume("<restart-id>") if context.resume_default else context.resume_command
    if not args.restart:
        plan.append("resume hook: skipped (runs only after --restart)")
    else:
        plan.append("resume hook: %s (a failure exits %d)" % (" ".join(resume) if resume else "(disabled)", DEPLOY_RESUME_FAILED_EXIT))
    return plan


def read_cmdline(pid: int) -> list[str] | None:
    try:
        raw = Path("/proc/%d/cmdline" % pid).read_bytes()
    except OSError:
        return None
    return [part.decode("utf-8", "replace") for part in raw.split(b"\0") if part]


def is_gateway_process(pid: int, gateway: Path, cmdline=read_cmdline) -> bool:
    """Fable dec8 a2 L2: gateway.pid may be stale (restore, reboot) and name another process.  Only a
    process whose command line runs the gateway (an mcp.mjs argument, or a path inside the gateway dir)
    is signalled.  Without /proc (macOS) nothing can be verified, so nothing is killed."""
    argv = cmdline(pid)
    if not argv:
        return False
    inside = str(gateway.resolve()) + os.sep
    return any(Path(arg).name == "mcp.mjs" or arg.startswith(inside) or arg.startswith(str(gateway) + os.sep) for arg in argv[1:])


def restart_services(context: DeployContext, runner, sleep=time.sleep, cmdline=read_cmdline) -> None:
    pid_file = context.gateway / "gateway.pid"
    if pid_file.is_file():
        try:
            pid = int(pid_file.read_text().strip())
            if pid <= 1 or not is_gateway_process(pid, context.gateway, cmdline):
                print("deploy: %s names pid %d, which is not a running gateway (command line check); not signalled"
                      % (pid_file, pid), file=sys.stderr)
                raise ValueError("not the gateway")
            os.kill(pid, 15)
            for _ in range(20):
                try:
                    os.kill(pid, 0)
                except OSError:
                    break
                sleep(0.5)
            else:
                # A zombie still answers kill(pid, 0), but its command line is empty.
                if is_gateway_process(pid, context.gateway, cmdline):
                    print("deploy: gateway pid %d is still running 10 s after SIGTERM; the new gateway may not start "
                          "or may not be the one answering" % pid, file=sys.stderr)
        except PermissionError as error:
            print("deploy: could not stop the gateway named in %s: %s" % (pid_file, error), file=sys.stderr)
        except (ValueError, OSError):
            pass
    # 0.4.5: clean environment, cwd <root> (clean_wrapped), never the caller's environment.
    for step in (["opencode", "service", "stop"], ["opencode", "service", "start"]):
        code, _ = runner(context.clean_wrapped(step), cwd=str(context.root), timeout=120)
        if code != 0:
            raise InstallError("%s failed (exit %d)" % (" ".join(step), code))
        sleep(2 if step[-1] == "stop" else 10)
    start = context.gateway / "start-gateway.sh"
    if start.is_file():
        code, _ = runner(context.clean_wrapped([BASH_BIN, str(start)]), cwd=str(context.root), timeout=120)
        if code != 0:
            raise InstallError("gateway start failed (exit %d)" % code)


# 0.4.3: after a restart the service needs a few seconds before /api/plugin answers (the 0.4.1
# deploy exited 4 because both calls ran before it was up).  Poll each project until /api/plugin
# returns parseable JSON, then call it again so the response reports the loaded plugins; keep
# polling until the release path shows up.  The 60 s budget for "service not up yet" is shared by all
# projects; once a project's /api/plugin has answered, that project also gets at least
# WARM_REPORT_SECONDS to report the release, so a service that comes up late in the shared window
# does not leave later projects with only two calls (false exit 4).
WARM_WAIT_SECONDS = 60.0
WARM_POLL_SECONDS = 2.0
WARM_REPORT_SECONDS = 10.0


def plugin_response_ok(code: int, out: str) -> bool:
    if code != 0 or not (out or "").strip():
        return False
    try:
        json.loads(out)
    except ValueError:
        return False
    return True


RELEASE_PLUGIN_RE = re.compile(r"releases/([^/\s\"']+)/plugins\b")


def release_plugin_counts(out: str) -> dict[str, int]:
    """Plugin path strings per harness release name in a parsed /api/plugin response (0.4.5, Fable M4).

    Exact release names (not substrings), so releases/0.4.1 never matches a loaded 0.4.10."""
    counts: dict[str, int] = {}
    pending = [json.loads(out)]
    while pending:
        value = pending.pop()
        if isinstance(value, dict):
            pending.extend(value.values())
        elif isinstance(value, list):
            pending.extend(value)
        elif isinstance(value, str):
            for match in RELEASE_PLUGIN_RE.finditer(value):
                counts[match.group(1)] = counts.get(match.group(1), 0) + 1
    return counts


def loaded_count(code: int, out: str, release: str) -> tuple[int, list[str]]:
    """(plugins from `release`, other releases also loaded).  A mixed load counts as not loaded."""
    if not plugin_response_ok(code, out):
        return 0, []
    counts = release_plugin_counts(out)
    others = sorted(name for name in counts if name != release)
    return (0 if others else counts.get(release, 0)), others


def guard_plugin_problem(out: str) -> str | None:
    """Why workrelay would not accept the guard in this /api/plugin response: it needs exactly one plugin
    `subscription.guard` whose state.status is "active" (attestor.verify, GUARD_PLUGIN_STATE)."""
    try:
        data = json.loads(out)
    except ValueError:
        return "/api/plugin did not return JSON"
    plugins = data.get("data") if isinstance(data, dict) else None
    if not isinstance(plugins, list):
        return "/api/plugin has no plugin list"
    guards = [p for p in plugins if isinstance(p, dict) and p.get("id") == GUARD_PLUGIN_ID]
    if len(guards) != 1:
        return "%s is %s" % (GUARD_PLUGIN_ID, "not loaded" if not guards else "loaded %d times" % len(guards))
    state = guards[0].get("state")
    status = state.get("status") if isinstance(state, dict) else None
    if status != "active":
        shown = status if isinstance(status, str) and re.fullmatch(r"[A-Za-z_-]{1,40}", status) else "unknown"
        return "%s is not active (status %s)" % (GUARD_PLUGIN_ID, shown)
    return None


def bridge_pin_problems(context: DeployContext, release: Path) -> list[str]:
    """Guard pin mismatches of the bridge config as it is on disk now; [] without a bridge config."""
    if not context.bridge.exists() and not context.bridge.is_symlink():
        return []
    try:
        data = json.loads(context.bridge.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        return ["%s is not readable JSON (%s)" % (context.bridge, type(error).__name__)]
    if not isinstance(data, dict):
        return ["%s is not a JSON object" % context.bridge]
    return ["%s: %s" % (m.name, m.detail) for m in guard_pin_mismatches(data, release)[0]]


def warm_and_verify(context: DeployContext, release: Path, runner, sleep=time.sleep, clock=time.monotonic,
                    wait: float = WARM_WAIT_SECONDS, interval: float = WARM_POLL_SECONDS,
                    report_wait: float = WARM_REPORT_SECONDS, check_status: bool = False) -> tuple[dict[str, int], list[str]]:
    """({project: plugins loaded from `release`}, guard problems).

    A project can load the release and still have every managed session refused, so this also checks what
    workrelay attests: the guard pins in the bridge on disk, and an active subscription.guard per project."""
    loaded = warm_projects(context, release, runner, sleep, clock, wait, interval, report_wait, check_status)
    guards = ["%s: %s" % (project, problem) for project, (count, problem) in loaded.items() if count and problem]
    pins = ["guard pin %s" % problem for problem in bridge_pin_problems(context, release)]
    return {project: count for project, (count, _) in loaded.items()}, guards + pins


def warm_projects(context: DeployContext, release: Path, runner, sleep, clock, wait: float, interval: float,
                  report_wait: float, check_status: bool) -> dict[str, tuple[int, str | None]]:
    """{project: (plugins loaded from `release`, guard plugin problem)}."""
    loaded: dict[str, tuple[int, str | None]] = {}
    try:
        stopped = check_status and bool(context.projects) and not service_running(context, runner)
    except InstallError as error:
        print("deploy: %s; warm check not run (it could start the service)." % error, file=sys.stderr)
        return {project: (0, None) for project in context.projects}
    if stopped:
        # 0.4.5: without --restart deploy did not start the service, and `opencode api` would
        # auto-start it with this process's environment.  Report instead of starting it.
        print("deploy: opencode service is not running; warm check not run (it would start the service). "
              "Start it with `harness-manage deploy %s --restart`." % release.name, file=sys.stderr)
        return {project: (0, None) for project in context.projects}
    deadline = clock() + max(0.0, wait)

    def pause(until: float) -> bool:
        if clock() >= until:
            return False
        sleep(min(interval, max(0.1, until - clock())))
        return True

    for project in context.projects:
        def call() -> tuple[int, str]:
            return runner(context.clean_wrapped(["opencode", "api", "GET", "/api/plugin", "-H", "x-opencode-directory:%s" % project]), cwd=str(context.root), timeout=30)
        loaded[project] = (0, None)
        waited = False
        while not plugin_response_ok(*call()):  # the service is not up yet
            if not waited:
                remaining = deadline - clock()
                if remaining > 0:
                    print("deploy: waiting up to %ds for /api/plugin in %s" % (max(1, round(remaining)), project), flush=True)
                else:
                    print("deploy: /api/plugin not answering in %s; no wait budget left" % project, flush=True)
                waited = True
            if not pause(deadline):
                break
        else:
            # The service answered for this project: its report gets the rest of the shared budget,
            # and never less than report_wait.
            report_deadline = max(deadline, clock() + max(0.0, report_wait))
            while True:  # the first good call loads plugins, the next one reports them
                code, out = call()
                count, others = loaded_count(code, out, release.name)
                problem = guard_plugin_problem(out) if count else None  # the guard may still be starting: poll it too
                loaded[project] = (count, problem)
                if (count and not problem) or not pause(report_deadline):
                    break
            if others:
                print("deploy: %s also loads plugins from release(s) %s (mixed load)" % (project, ", ".join(others)), file=sys.stderr)
    return loaded


def resume_status_counts(out: str) -> str:
    """"2 resumed, 1 send_failed" from resume-interrupted's JSON rows (statuses only, never session IDs)."""
    try:
        rows = json.loads(out or "")
    except ValueError:
        return ""
    if not isinstance(rows, list):
        return ""
    counts: dict[str, int] = {}
    for row in rows:
        status = row.get("status") if isinstance(row, dict) else None
        status = status if isinstance(status, str) and re.fullmatch(r"[a-z_]{1,40}", status) else "unknown"
        counts[status] = counts.get(status, 0) + 1
    return ", ".join("%d %s" % (n, name) for name, n in sorted(counts.items())) or "no roots"


def run_resume_hook(context: DeployContext, runner, restart_id: str, restarted: bool = True) -> tuple[str, bool]:
    """(message, failed).  0.4.7 (Fable dec6 M1): runs only after --restart, and a failure is reported
    with the exit meaning instead of being swallowed, so deploy can exit DEPLOY_RESUME_FAILED_EXIT."""
    command = context.default_resume(restart_id) if context.resume_default else context.resume_command
    if not command:
        return ("resume hook disabled" if not context.resume_default else "resume hook skipped: no workrelay owner (set --resume-owner)"), False
    if not restarted:
        return "resume hook skipped: nothing was restarted (no --restart)", False
    help_argv = command[:command.index("--owner")] + ["--help"] if context.resume_default else [*command, "--help"]
    code, _ = runner(context.wrapped(help_argv), cwd=str(context.root), timeout=30)
    if code != 0:
        return ("resume hook unavailable (`--help` exit %d): interrupted children were not resumed; re-run by hand: %s"
                % (code, " ".join(shlex.quote(part) for part in command))), True
    code, out = runner(context.wrapped(command), cwd=str(context.root), timeout=120)
    counts = resume_status_counts(out)
    detail = " (%s)" % counts if counts else ""
    if code == 0:
        return "resume hook exit 0%s" % detail, False
    meaning = RESUME_EXIT_MEANINGS.get(code, "unexpected exit")
    return ("resume hook failed: exit %d = %s%s; interrupted children may not be resumed. Re-run with the same "
            "restart id (idempotent): %s" % (code, meaning, detail, " ".join(shlex.quote(part) for part in command))), True


def run_configure(context: DeployContext, release: Path, runner) -> int:
    code, _ = runner(context.wrapped(["python3", str(release / "configure.py"), "--models", str(context.models),
                                      "--state-dir", str(context.state_dir), "--replace"]), cwd=str(context.root), timeout=180)
    return code


def printable_line(line: str) -> str:
    """One line of a child's output without colour sequences or control characters, whitespace collapsed."""
    line = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", line)
    return " ".join("".join(ch if ch.isprintable() else " " for ch in line).split())


def configure_preflight(context: DeployContext, release: Path, runner, skip: bool = False,
                        execute: bool = True) -> tuple[bool, str]:
    """(ok, message).  Runs the target release's `configure.py --check`, which validates models, routing policy,
    persisted choices and the Claude auth plugin and writes nothing, so a configuration that run_configure would
    reject is found before the switch.  A release whose configure.py has no --check is not checked, nor is any
    with `skip` (--skip-configure-check).  `execute=False` never runs the release's code."""
    if skip:
        return True, "configuration not checked (--skip-configure-check)"
    script = release / "configure.py"
    try:
        supported = re.search(r"""['"]--check['"]""", script.read_text(encoding="utf-8")) is not None
    except (OSError, ValueError):
        supported = False  # run_configure reports it
    if not supported:
        return True, "configuration not checked: configure.py of %s has no --check" % release.name
    if not execute:
        return True, ("configuration not checked: --dry-run with --skip-validate does not run an unverified release's "
                      "configure.py; the real deploy will check it")
    # default_runner returns stdout only and argparse reports on stderr.  -B: no bytecode in a release.
    code, out = runner(context.wrapped(["sh", "-c", 'exec "$@" 2>&1', "configure-check", "python3", "-B", str(script),
                                        "--models", str(context.models), "--state-dir", str(context.state_dir),
                                        "--replace", "--check"]), cwd=str(context.root), timeout=180)
    if code == 0:
        return True, "configuration checked (configure.py --check of %s)" % release.name
    lines = [line for line in map(printable_line, out.splitlines()) if line]
    reason = lines[-1][:1000].removesuffix("; nothing was changed").rstrip(".") if lines else "no output"
    return False, "deploy refused: configure.py would fail (exit %d): %s. Nothing was changed." % (code, reason)


def update_workrelay(context: DeployContext, runner) -> tuple[str, bool]:
    """(message, ok).  deploy: git fetch + merge --ff-only <ref>; rollback (workrelay_checkout): git fetch +
    checkout --detach <sha>, the exact recorded pre-deploy HEAD.  Never stashes, resets or discards local
    changes.  Afterwards HEAD must equal the ref (Fable dec8 a2 H2: a downgrade `merge --ff-only` prints
    "Already up to date" and exits 0 without moving HEAD)."""
    if not context.workrelay_dir or not context.workrelay_ref:
        return "workrelay update not requested", True
    directory = str(context.workrelay_dir)
    code, _ = runner(["git", "-C", directory, "fetch", "origin"], cwd=directory, timeout=120)
    if code != 0 and not context.workrelay_checkout:
        return "workrelay update aborted: git fetch failed (exit %d); checkout unchanged" % code, False
    want = git_rev(runner, context.workrelay_dir, context.workrelay_ref)
    if not want:
        return "workrelay update aborted: %s does not name a commit in %s; checkout unchanged" % (context.workrelay_ref, directory), False
    if context.workrelay_checkout:
        code, _ = runner(["git", "-C", directory, "checkout", "--detach", want], cwd=directory, timeout=120)
        if code != 0:
            return ("workrelay restore aborted: checkout --detach %s failed (exit %d): uncommitted changes conflict; "
                    "nothing was discarded or stashed, resolve by hand" % (want, code)), False
    else:
        code, _ = runner(["git", "-C", directory, "merge", "--ff-only", context.workrelay_ref], cwd=directory, timeout=120)
        if code != 0:
            return ("workrelay update aborted: merge --ff-only %s failed (exit %d): not a fast-forward or uncommitted "
                    "changes conflict; nothing was discarded or stashed, resolve by hand" % (context.workrelay_ref, code)), False
    head = git_rev(runner, context.workrelay_dir)
    if head != want:
        return ("workrelay update failed: HEAD is %s after the %s, expected %s (%s)"
                % (head or "unknown", "checkout" if context.workrelay_checkout else "merge", want, context.workrelay_ref)), False
    return ("workrelay checked out at %s (%s)" % (want, context.workrelay_ref) if context.workrelay_checkout
            else "workrelay fast-forwarded to %s (%s)" % (context.workrelay_ref, want)), True


def restore_workrelay(context: DeployContext, runner, head: str | None) -> str | None:
    """Put the --workrelay-dir checkout back at the recorded pre-deploy HEAD if this deploy moved it."""
    if not context.workrelay_dir or not context.workrelay_ref or not head:
        return None
    if git_rev(runner, context.workrelay_dir) == head:
        return None
    directory = str(context.workrelay_dir)
    code, _ = runner(["git", "-C", directory, "checkout", "--detach", head], cwd=directory, timeout=120)
    if code != 0 or git_rev(runner, context.workrelay_dir) != head:
        return "workrelay NOT restored: checkout --detach %s failed (exit %d); restore it by hand" % (head, code)
    return "workrelay restored to %s (detached)" % head


def restore_switch(context: DeployContext, prefix: Path, backup: Path, current: Path | None, previous: Path | None) -> None:
    """Put current/previous and the backed-up config files back.

    Order (Fable dec8 a2 L1): current first, so an interruption between the two links leaves current on
    the pre-deploy release (deploy switches previous first for the same reason)."""
    if current:
        atomic_link(prefix / "current", current)
    elif (prefix / "current").is_symlink():  # first deploy: there was no current
        (prefix / "current").unlink()
    if previous:
        atomic_link(prefix / "previous", previous)
    elif current and (prefix / "previous").is_symlink():
        (prefix / "previous").unlink()
    restore_config_files(backup, context.config_files)


# 0.4.4: the workrelay gateway refuses to start ("private MCP configuration unavailable") unless its
# private directories have no group/other permission bits.  A box restore reset them to 0755 and the
# gateway stayed down for days.  0.4.5 (Fable M1/M2, Dec 2 restore): the preflight mirrors the gateway's
# own private-file check (workrelay mcp.mjs readPrivateIssuerFile) and the local start script:
#   - <root>, the gateway's parent, gateway, gateway/issuer, gateway/secrets: 0700, owned by you, not
#     symlinks (issuer/secrets must exist);
#   - gateway/managed (managed-control capability) and the bridge state_dir (<root>/workrelay-state or
#     state_dir in workrelay-bridge.json): the same, when they exist; otherwise "Managed control
#     unavailable or denied";
#   - gateway/mcp.json: a regular file owned by you, no group/other bits (0600);
#   - every ancestor of those (lexical and resolved): no group/other write, owned by you or root
#     (a symlink ancestor must be root-owned).
# Nothing is checked when no gateway is configured.  The check only calls
# lstat()/stat(): it never changes a mode and never opens a file.  Changing modes is opt-in: `repair-permissions`
# or `deploy --fix-permissions` (repair_permissions below).
ANCESTOR_FLOOR: Path | None = None  # tests: stop the ancestor walk below this directory


def gateway_private_dirs(context: DeployContext) -> list[tuple[Path, bool]]:
    """(directory, required) pairs the gateway needs private (0700)."""
    dirs: list[tuple[Path, bool]] = []
    for path, required in ((context.root, True), (context.gateway.parent, True), (context.gateway, True),
                           (context.gateway / "issuer", True), (context.gateway / "secrets", True),
                           (context.gateway / "managed", False), (context.bridge_state, False)):
        if path not in [d for d, _ in dirs]:
            dirs.append((path, required))
    return dirs


def gateway_configured(context: DeployContext) -> bool:
    return context.gateway_explicit or os.path.lexists(context.gateway)


def ancestor_problems(paths: list[Path], skip: set[Path]) -> list[str]:
    """Group/other-writable or foreign-owned ancestors (lexical and resolved chains), like mcp.mjs."""
    uid, seen, problems = os.getuid(), set(), []
    chains = []
    for path in paths:
        for start in (path, Path(os.path.realpath(path))):
            chains.append([start, *start.parents])
    for chain in chains:
        for ancestor in chain:
            if ANCESTOR_FLOOR is not None and ANCESTOR_FLOOR not in (ancestor, *ancestor.parents):
                break
            if ancestor in seen or ancestor in skip:
                seen.add(ancestor)
                continue
            seen.add(ancestor)
            try:
                info = os.lstat(ancestor)
            except OSError:
                continue  # a missing private directory is reported on its own
            if stat.S_ISLNK(info.st_mode):
                if info.st_uid != 0:
                    problems.append("%s: ancestor is a symlink not owned by root; the gateway refuses it" % ancestor)
            elif info.st_uid not in (0, uid):
                problems.append("%s: ancestor owned by uid %d (must be you or root)" % (ancestor, info.st_uid))
            elif stat.S_IMODE(info.st_mode) & 0o022:
                problems.append("%s: ancestor mode %04o is group/other-writable (fix: chmod go-w %s)"
                                % (ancestor, stat.S_IMODE(info.st_mode), shlex.quote(str(ancestor))))
    return problems


def gateway_permission_problems(context: DeployContext, assume_repaired: frozenset[Path] = frozenset()) -> list[str]:
    """One line per path the gateway would refuse; [] when everything is private or no gateway is configured.
    `assume_repaired` (dry runs): paths --fix-permissions would tighten; their modes are not reported.

    Configured means the gateway directory exists (or is a symlink) or --gateway-dir was given."""
    if not gateway_configured(context):
        return []  # Fable M2: no gateway, nothing to protect (and <root> may be a shared ~/.local/share)
    uid, problems, present = os.getuid(), [], []
    for path, required in gateway_private_dirs(context):
        quoted = shlex.quote(str(path))
        follow = path in (context.root, context.gateway.parent)  # the start script stats these through links
        try:
            info = os.stat(path) if follow else os.lstat(path)
        except FileNotFoundError:
            if required:
                problems.append("%s: missing; the gateway needs it as a private directory (fix: mkdir -m 700 %s)" % (path, quoted))
            continue
        except OSError as error:
            problems.append("%s: cannot stat (%s)" % (path, error.strerror or error))
            continue
        if stat.S_ISLNK(info.st_mode):
            problems.append("%s: is a symlink; the gateway requires a real private directory" % path)
            continue
        if not stat.S_ISDIR(info.st_mode):
            problems.append("%s: not a directory" % path)
            continue
        present.append(path)
        if info.st_uid != uid:
            problems.append("%s: owned by uid %d, must be owned by you (uid %d)" % (path, info.st_uid, uid))
        mode = stat.S_IMODE(info.st_mode)
        if mode & 0o077 and path not in assume_repaired:
            problems.append("%s: mode %04o has group/other bits, must be 0700 (fix: chmod 700 %s)" % (path, mode, quoted))
        if not mode & 0o100:  # the repair never adds a bit, so 0070 becomes 0000, not 0700
            problems.append("%s: mode %04o gives you (the owner) no access, must be 0700 (fix: chmod 700 %s)" % (path, mode, quoted))
    config = context.gateway / "mcp.json"
    try:
        info = os.lstat(config)
    except FileNotFoundError:
        problems.append("%s: missing; the gateway reads its private MCP config there" % config)
    except OSError as error:
        problems.append("%s: cannot stat (%s)" % (config, error.strerror or error))
    else:
        mode = stat.S_IMODE(info.st_mode)
        if not stat.S_ISREG(info.st_mode):
            problems.append("%s: not a regular file (symlinks are refused)" % config)
        elif info.st_uid != uid:
            problems.append("%s: owned by uid %d, must be owned by you (uid %d)" % (config, info.st_uid, uid))
        elif mode & 0o077 and config not in assume_repaired:
            problems.append("%s: mode %04o has group/other bits, must be 0600 (fix: chmod 600 %s)" % (config, mode, shlex.quote(str(config))))
        if stat.S_ISREG(info.st_mode) and info.st_uid == uid and not mode & 0o400:
            problems.append("%s: mode %04o is not readable by you (the owner), must be 0600 (fix: chmod 600 %s)" % (config, mode, shlex.quote(str(config))))
    capability = context.managed_capability
    if capability is not None:
        try:
            info = os.lstat(capability)
        except FileNotFoundError:
            info = None  # optional: the gateway reports managed control unavailable on its own
        except OSError as error:
            info = None
            problems.append("%s: cannot stat (%s)" % (capability, error.strerror or error))
        if info is not None:  # Fable L3: mcp.mjs requires the capability file to be 0600
            mode = stat.S_IMODE(info.st_mode)
            if not stat.S_ISREG(info.st_mode):
                problems.append("%s: managed capability is not a regular file (symlinks are refused)" % capability)
            elif info.st_uid != uid:
                problems.append("%s: owned by uid %d, must be owned by you (uid %d)" % (capability, info.st_uid, uid))
            elif mode & 0o077 and capability not in assume_repaired:
                problems.append("%s: mode %04o has group/other bits, must be 0600 (fix: chmod 600 %s)" % (capability, mode, shlex.quote(str(capability))))
            if stat.S_ISREG(info.st_mode) and info.st_uid == uid and not mode & 0o400:
                problems.append("%s: mode %04o is not readable by you (the owner), must be 0600 (fix: chmod 600 %s)" % (capability, mode, shlex.quote(str(capability))))
    # Fable L2: <root> and the gateway's parent are stat()ed through links above, so the ancestor walk
    # lstat()s them too (a user-owned symlinked <root> is refused, as mcp.mjs does).
    problems += ancestor_problems(present, (set(present) - {context.root, context.gateway.parent}) | assume_repaired)
    return problems


def bridge_preflight(context: DeployContext) -> bool:
    """Fable dec8 a2 M1: a corrupt bridge config used to raise after the switch; refuse before it."""
    if not context.bridge.exists() and not context.bridge.is_symlink():
        return True
    try:
        data = json.loads(context.bridge.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        print("deploy refused: %s is not readable JSON (%s); nothing was changed" % (context.bridge, type(error).__name__), file=sys.stderr)
        return False
    if not isinstance(data, dict):
        print("deploy refused: %s is not a JSON object; nothing was changed" % context.bridge, file=sys.stderr)
        return False
    return True


def guard_pin_preflight(context: DeployContext, release: Path, repin: bool) -> tuple[bool, dict[tuple[str, ...], dict[str, str]] | None]:
    """(ok, pins to write).  A mismatch means workrelay refuses every managed session after the switch.

    The pins detect tampering, so they change only on request (--repin-guard).  The hashes are taken here, right
    after the release was verified, so a file changed later is not re-pinned (the warm check reports it).
    Runs after bridge_preflight, so the bridge is a readable JSON object or absent."""
    if not context.bridge.is_file():
        return True, None
    mismatches, hashes = guard_pin_mismatches(json.loads(context.bridge.read_text(encoding="utf-8")), release)
    if not mismatches:
        return True, None
    blocked = [m for m in mismatches if not m.repairable]
    if repin and not blocked:
        print("guard pins to update from %s (--repin-guard):" % release.name)
        for mismatch in mismatches:
            print("  %s: %s" % (mismatch.name, mismatch.detail))
        return True, hashes
    print("deploy refused: guard pins in %s do not match release %s; workrelay would refuse every managed session. "
          "Nothing was changed:" % (context.bridge, release.name), file=sys.stderr)
    for mismatch in blocked if repin else mismatches:
        print("  %s: %s" % (mismatch.name, mismatch.detail), file=sys.stderr)
    print("--repin-guard cannot fix these; fix them by hand." if blocked else
          "If the change is expected (reviewed release), run again with --repin-guard.", file=sys.stderr)
    return False, None


def symlink_reason(path: Path) -> str | None:
    """Why `path` must not be chmodded (it, or an ancestor not owned by root, is a symlink), else None."""
    for part in (path, *path.parents):
        try:
            info = os.lstat(part)
        except OSError:
            continue
        if stat.S_ISLNK(info.st_mode) and (part == path or info.st_uid != 0):
            return "is a symlink" if part == path else "is below the symlink %s" % part
    return None


def chmod_verified(path: Path, info: os.stat_result, mode: int) -> None:
    """chmod `path` only if it is still the file or directory `info` (an lstat) describes.  Never follows a symlink.

    The mode is changed through a descriptor whose device, inode, owner and type were compared with `info`, so
    a path swapped since the lstat is never changed.  Raises OSError when it is not changed."""
    def check(found: os.stat_result) -> None:
        if ((found.st_dev, found.st_ino, found.st_uid, stat.S_IFMT(found.st_mode))
                != (info.st_dev, info.st_ino, info.st_uid, stat.S_IFMT(info.st_mode))):
            raise OSError("it changed while being checked")

    kind = os.O_NOFOLLOW | (os.O_DIRECTORY if stat.S_ISDIR(info.st_mode) else 0)
    by_proc = False
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | kind)
    except PermissionError:
        # No owner-read bit (0040, 0070).  O_PATH needs no permission on the object itself; fchmod() rejects such
        # a descriptor, but its /proc link leads to exactly the inode that was checked.
        if hasattr(os, "O_PATH"):
            fd, by_proc = os.open(path, os.O_PATH | kind), True
        elif os.chmod in os.supports_follow_symlinks:
            check(os.lstat(path))
            os.chmod(path, mode, follow_symlinks=False)
            return
        else:
            raise
    try:
        check(os.fstat(fd))
        if by_proc:
            os.chmod("/proc/self/fd/%d" % fd, mode)
        else:
            os.fchmod(fd, mode)
    finally:
        os.close(fd)


def repair_permissions(context: DeployContext, dry_run: bool = False) -> frozenset[Path]:
    """Remove group/other bits (0700 directories, 0600 files) from the gateway's private paths: gateway_private_dirs,
    gateway/mcp.json and the managed capability file.  Only paths owned by the caller, never through a symlink;
    never adds a bit, never chowns, never touches an ancestor.  Prints each change; returns the changed paths
    (dry run: the paths it would change)."""
    changed: set[Path] = set()
    if not gateway_configured(context):
        return frozenset()  # <root> may be a shared directory such as ~/.local/share
    targets = [(path, True) for path, _ in gateway_private_dirs(context)] + [(context.gateway / "mcp.json", False)]
    if context.managed_capability is not None:
        targets.append((context.managed_capability, False))
    for path, directory in targets:
        try:
            info = os.lstat(path)
        except OSError:
            continue  # missing or unreachable: the permission check reports it
        reason = symlink_reason(path)
        if reason is None and not (stat.S_ISDIR if directory else stat.S_ISREG)(info.st_mode):
            reason = "is not a %s" % ("directory" if directory else "regular file")
        if reason is None and info.st_uid != os.getuid():
            reason = "is owned by uid %d, not by you" % info.st_uid
        if reason is not None:
            print("permissions: %s %s; not changed" % (path, reason), file=sys.stderr)
            continue
        old = stat.S_IMODE(info.st_mode)
        if not old & 0o077:
            continue
        new = old & (0o700 if directory else 0o600)
        if not dry_run:
            try:
                chmod_verified(path, info, new)
            except OSError as error:
                print("permissions: %s: not changed (%s)" % (path, error.strerror or error), file=sys.stderr)
                continue
        changed.add(path)
        print("permissions: %s %s: %04o -> %04o" % ("would chmod" if dry_run else "chmod", path, old, new))
    return frozenset(changed)


def repair_permissions_command(prefix: Path, args) -> int:
    """`repair-permissions`: exit 0 when nothing the gateway would refuse remains, else exit 7 and list it."""
    context = DeployContext(prefix, args)
    if not gateway_configured(context):
        print("no gateway configured under %s; nothing to repair" % context.root)
        return 0
    changed = repair_permissions(context, args.dry_run)
    problems = gateway_permission_problems(context, assume_repaired=changed if args.dry_run else frozenset())
    if problems:
        print("repair-permissions: these remain; fix them by hand:", file=sys.stderr)
        for line in problems:
            print("  %s" % line, file=sys.stderr)
        return DEPLOY_PREFLIGHT_EXIT
    print("gateway permissions %s (%d change(s))" % ("would be ok" if args.dry_run and changed else "ok", len(changed)))
    return 0


def gateway_preflight(context: DeployContext, fix: bool = False, dry_run: bool = False) -> bool:
    changed = repair_permissions(context, dry_run) if fix else frozenset()
    problems = gateway_permission_problems(context, assume_repaired=changed if dry_run else frozenset())
    if problems:
        print("deploy refused: the workrelay gateway would not start (\"private MCP configuration unavailable\") "
              "or managed control would be denied. Private directories must be 0700 and mcp.json 0600, owned by "
              "you; ancestors must not be group/other-writable. %s:" % (
                  "Only the permission changes listed above were made; fix the rest by hand" if changed and not dry_run
                  else "Nothing was changed; fix them by hand" + ("" if fix else " or use --fix-permissions")), file=sys.stderr)
        for line in problems:
            print("  %s" % line, file=sys.stderr)
        return False
    return True


def model_preflight(context: DeployContext, runner, sleep=time.sleep, warn_only: bool = False) -> bool:
    """Configured tiers exist in the running service's /api/model (src/model_validation.py).  `warn_only`: a
    missing tier is reported but does not refuse (rollback and --allow-missing-models)."""
    before = sys.dont_write_bytecode
    sys.dont_write_bytecode = True  # never write bytecode into a release
    try:
        spec = importlib.util.spec_from_file_location("harness_model_validation", Path(__file__).resolve().parent / "src/model_validation.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    finally:
        sys.dont_write_bytecode = before
    return module.preflight(context, runner, service_running, sleep=sleep, warn_only=warn_only)


def deploy(prefix: Path, args, probe=None, runner=default_runner, sleep=time.sleep, clock=time.monotonic) -> int:
    if not VERSION_RE.fullmatch(args.release):
        fail("invalid release name")
    context = DeployContext(prefix, args)
    release = prefix / "releases" / args.release
    if not release.is_dir() or release.is_symlink():
        fail("no staged release %s" % args.release)
    # The dry run runs the same preflight as a real deploy (projects, release
    # verification, current/previous pointers), so a plan that passes here does
    # not fail verification later.  Only the idle probe and the switch are skipped.
    if not context.projects and not args.force:
        print("deploy refused: no projects (--project, HARNESS_DEPLOY_PROJECTS or full_auto_projects in %s); "
              "pending asks cannot be checked, use --force to override" % context.state_dir, file=sys.stderr)
        return DEPLOY_BUSY_EXIT
    if not args.skip_validate:
        validate_release(release)
        link_target(prefix, "current")
        link_target(prefix, "previous")
    if not bridge_preflight(context):
        return DEPLOY_PREFLIGHT_EXIT
    pins_ok, new_pins = guard_pin_preflight(context, release, bool(getattr(args, "repin_guard", False)))
    if not pins_ok:
        return DEPLOY_PREFLIGHT_EXIT
    if context.workrelay_dir and context.workrelay_ref and not git_rev(runner, context.workrelay_dir):
        print("deploy refused: %s is not a git checkout with a readable HEAD; its HEAD could not be recorded for a "
              "restore. Nothing was changed." % context.workrelay_dir, file=sys.stderr)
        return DEPLOY_PREFLIGHT_EXIT
    if not model_preflight(context, runner, sleep=sleep, warn_only=bool(getattr(args, "allow_missing_models", False))):
        return DEPLOY_PREFLIGHT_EXIT
    # A real --skip-validate deploy runs this configure.py after the switch anyway; a dry run must not.
    configure_ok, configure_message = configure_preflight(
        context, release, runner, skip=bool(getattr(args, "skip_configure_check", False)),
        execute=not (args.dry_run and args.skip_validate))
    if not configure_ok:
        print(configure_message, file=sys.stderr)
        return DEPLOY_PREFLIGHT_EXIT
    # Last, because --fix-permissions changes modes: every refusal above can still say nothing was changed.
    if not gateway_preflight(context, fix=bool(getattr(args, "fix_permissions", False)), dry_run=bool(args.dry_run)):
        return DEPLOY_PREFLIGHT_EXIT
    if args.dry_run:
        print("0. preflight: %s" % ("release, current and previous verified against their manifests" if not args.skip_validate else "release verification skipped (--skip-validate)"))
        print("0. preflight: %s" % configure_message)
        if gateway_configured(context):
            print("0. preflight: gateway directories private (0700): %s" % ", ".join(str(p) for p, _ in gateway_private_dirs(context) if p.exists()))
        else:
            print("0. preflight: no gateway configured; gateway permissions not checked")
        for number, step in enumerate(deploy_plan(context, args.release, args), 1):
            print("%d. %s" % (number, step))
        return 0
    print("preflight: %s" % configure_message)
    raw_probe = probe or (lambda: default_probe(context, runner))

    def probe_fn() -> dict[str, object]:
        # 0.4.7 (Fable M1): a probe that cannot tell (status, pending asks or session DB unreadable)
        # fails closed: it counts as busy, so deploy refuses (exit 3) unless --force.
        # 0.4.8 (Fable 0.4.7 M6): a session-DB error (sqlite3.Error: locked, corrupt, schema change) or
        # an OS error reading it is unknown too, never a traceback mid-deploy.
        import sqlite3
        try:
            return raw_probe()
        except InstallError as error:
            return {"unknown": str(error)}
        except (sqlite3.Error, OSError) as error:
            return {"unknown": "could not read the opencode session database (%s: %s)" % (type(error).__name__, error)}

    def still_idle(stage: str) -> bool:
        reasons = busy_reasons(probe_fn())
        if reasons and not args.force:
            print("deploy refused %s, busy: %s" % (stage, "; ".join(reasons)), file=sys.stderr)
            return False
        return True

    reasons = wait_until_idle(probe_fn, float(args.wait or 0), sleep=sleep, clock=clock)
    if reasons and not args.force:
        print("deploy refused, busy: %s" % "; ".join(reasons), file=sys.stderr)
        return DEPLOY_BUSY_EXIT
    stamp = time.strftime("%Y%m%d-%H%M%S")
    restart_id = re.sub(r"[^A-Za-z0-9._:-]", "-", "deploy-%s-%s" % (stamp, args.release))[:80]
    lock = lock_prefix(prefix)
    try:
        if not still_idle("before switch"):
            return DEPLOY_BUSY_EXIT
        current = link_target(prefix, "current") if not args.skip_validate else ((prefix / "current").resolve() if (prefix / "current").is_symlink() else None)
        previous = (prefix / "previous").resolve() if (prefix / "previous").is_symlink() else None
        checkout = workrelay_checkout_dir(context)
        workrelay_head = git_rev(runner, checkout) if checkout else None
        backup = backup_config(context, current, previous, stamp, release.name, workrelay_head)
        print("backup %s%s" % (backup, " (workrelay HEAD %s)" % workrelay_head if workrelay_head else ""))
        for pruned in prune_backups(context, context.keep_backups, backup):
            print("pruned old deploy backup %s" % pruned.name)
        restored = False
        restore_failure = None
        old_name = current.name if current else "none"

        def restore() -> None:
            # 0.4.13: `restored` is set only once the restore succeeded; a failed restore is not retried
            # (RestoreFailed carries it to the handler below) and signals are ignored while it runs.
            nonlocal restored, restore_failure
            if restored:
                return
            if restore_failure is not None:
                raise RestoreFailed(restore_failure)
            try:
                with signals_ignored():
                    restore_switch(context, prefix, backup, current, previous)
                    message = restore_workrelay(context, runner, workrelay_head)
            except Exception as failure:
                restore_failure = failure
                raise RestoreFailed(failure) from failure
            restored = True
            if message:
                print("deploy: %s" % message, file=sys.stderr)

        restarting = False

        def restart_note() -> str:
            return ("; the restart had begun: the service or gateway may be stopped, run `harness-manage deploy %s --restart`"
                    % old_name if restarting else "")

        def restore_failed_message(cause: str, failure: RestoreFailed) -> str:
            return ("deploy: %s and the restore FAILED (%s); backup %s holds the previous config, harness-current.txt "
                    "the previous release (exit %d)%s" % (cause, failure, backup, DEPLOY_RESTORE_FAILED_EXIT,
                                                          restart_note() + " after putting them back" if restarting else ""))

        # Fable dec8 a2 M1: from the first pointer change until the restart is done, any exception or
        # SIGTERM/SIGHUP (DeploySignal) restores the switch and config before it propagates.
        with signals_raise():
            try:
                # previous first: an interruption between the links leaves current on the old release.
                if current and current != release.resolve():
                    atomic_link(prefix / "previous", current)
                atomic_link(prefix / "current", release.absolute())
                print("current -> %s (previous %s)" % (release.name, old_name))
                if context.bridge.is_file():
                    write_bridge_guard_entry(context.bridge, release.absolute(), new_pins)
                    print("guard_entry updated%s" % ("; guard pins updated" if new_pins else ""))
                code = run_configure(context, release, runner)
                if code != 0:
                    restore()
                    print("deploy failed: configure.py exit %d; rolled back to %s" % (code, old_name), file=sys.stderr)
                    return DEPLOY_FAILED_EXIT
                print("native permission config regenerated")
                if args.restart and not still_idle("before restart"):
                    restore()
                    print("switch reverted to %s; nothing restarted" % old_name, file=sys.stderr)
                    return DEPLOY_BUSY_EXIT
                message, workrelay_ok = update_workrelay(context, runner)
                print(message, file=sys.stdout if workrelay_ok else sys.stderr)
                if not workrelay_ok:
                    # Fable dec8 a2 M2: a requested workrelay update that failed is a failed deploy, before any restart.
                    restore()
                    print("deploy failed: workrelay update; switch reverted to %s; nothing restarted" % old_name, file=sys.stderr)
                    return DEPLOY_FAILED_EXIT
                if args.restart:
                    restarting = True
                    try:
                        restart_services(context, runner, sleep=sleep)
                    except InstallError as error:
                        restore()
                        print("deploy failed: restart: %s; rolled current back to %s; restarting it" % (error, old_name), file=sys.stderr)
                        # Fable dec8 a2 H1: the gateway was stopped and the service may be down; bring both back
                        # up on the restored release instead of leaving them down.
                        try:
                            restart_services(context, runner, sleep=sleep)
                        except InstallError as again:
                            print("deploy: restored %s but it is DOWN: %s. Restart by hand: harness-manage deploy %s --restart "
                                  "(exit %d)" % (old_name, again, old_name, DEPLOY_DOWN_EXIT), file=sys.stderr)
                            return DEPLOY_DOWN_EXIT
                        print("deploy: restored %s and restarted the opencode service and gateway on it (exit %d)"
                              % (old_name, DEPLOY_FAILED_EXIT), file=sys.stderr)
                        return DEPLOY_FAILED_EXIT
                    print("restarted opencode service and gateway")
            except RestoreFailed as failure:
                # A restore called on a failure path (configure, idle check, workrelay, restart) raised.
                print(restore_failed_message("deploy failed", failure), file=sys.stderr)
                return DEPLOY_RESTORE_FAILED_EXIT
            except BaseException as error:
                if not restored:
                    try:
                        restore()
                        print("deploy interrupted (%s); switch and config restored to %s%s" % (
                            type(error).__name__, old_name, restart_note()), file=sys.stderr)
                    except RestoreFailed as failure:
                        print(restore_failed_message("deploy interrupted (%s)" % type(error).__name__, failure), file=sys.stderr)
                        if isinstance(error, Exception):
                            return DEPLOY_RESTORE_FAILED_EXIT
                        # A signal or Ctrl-C keeps its own exit (128+signal, 130).
                raise
    finally:
        unlock_prefix(lock)
    loaded, guard_problems = warm_and_verify(context, release, runner, sleep=sleep, clock=clock, check_status=not args.restart)
    if not context.projects:
        print("deploy: warm check skipped: no projects (--force); plugin loading was not verified", file=sys.stderr)
    missing = [p for p, n in loaded.items() if n == 0]
    for project, count in sorted(loaded.items()):
        print("%s: %d plugin(s) from %s" % (project, count, release.name))
    resume_message, resume_failed = run_resume_hook(context, runner, restart_id, restarted=bool(args.restart))
    print("deploy: %s" % resume_message if resume_failed else resume_message, file=sys.stderr if resume_failed else sys.stdout)
    if missing:
        print("deploy: release not loaded in: %s" % ", ".join(missing), file=sys.stderr)
    if guard_problems:
        print("deploy: guard check failed for %s; workrelay will refuse managed sessions (exit 4, not rolled back):" % release.name, file=sys.stderr)
        for problem in guard_problems:
            print("  %s" % problem, file=sys.stderr)
    if missing or guard_problems:
        return 4
    if resume_failed:
        print("deployed %s, but the resume hook failed (exit %d)" % (release.name, DEPLOY_RESUME_FAILED_EXIT), file=sys.stderr)
        return DEPLOY_RESUME_FAILED_EXIT
    print("deployed %s" % release.name)
    return 0


def deployment_present(context: DeployContext) -> bool:
    """Something besides the symlinks names a release: a bridge config, generated native config or gateway."""
    return (context.bridge.is_file() or (context.state_dir / "config/opencode.json").is_file()
            or any(path.is_file() for path in context.config_files) or context.gateway_explicit or context.gateway.is_dir())


def recorded_workrelay_head(context: DeployContext, current: str, previous: str) -> tuple[str | None, str]:
    """The workrelay HEAD from before `current` was deployed over `previous`: the newest marked backup whose
    marker says from=previous, to=current, for the same workrelay checkout.  Without one: None and the reason.
    A backup that cannot be read and may be newer than the match is a reason too: the match could be stale."""
    def maybe_newer(directory: Path, created_ns: int) -> bool:
        try:
            return directory.lstat().st_mtime_ns >= created_ns  # the marker is written last, so mtime is its age
        except OSError:
            return True

    wanted = str(context.workrelay_dir)
    marked, unreadable = marked_backups(context)
    for marker, directory in marked:
        head = marker.get("workrelay_head")
        if (marker.get("from") == previous and marker.get("to") == current and marker.get("workrelay_dir") == wanted
                and isinstance(head, str) and GIT_SHA_RE.fullmatch(head)):
            unreadable = [item for item in unreadable if maybe_newer(item[0], marker["created_ns"])]
            if not unreadable:
                return head, "recorded in %s" % directory.name
            break
    if unreadable:
        return None, "the workrelay HEAD from before %s replaced %s is uncertain, because these could not be read: %s" % (
            current, previous, "; ".join("%s (%s)" % (directory.name, error) for directory, error in unreadable))
    return None, "no deploy backup records the workrelay HEAD from before %s replaced %s (backups made by this tool carry %s)" % (
        current, previous, BACKUP_MARKER)


def rollback(prefix: Path, args, probe=None, runner=default_runner, sleep=time.sleep, clock=time.monotonic) -> int:
    """Switch the live release back to `previous` (Fable H3).

    The service loads plugins and the bridge guard by resolved release path, so swapping the
    symlinks alone does not change what runs.  When a deployment is present this runs exactly
    `deploy <previous>` with the same options (idle check, backup, current/previous swap, guard
    entry, configure.py from the previous release, optional --restart, warm check).  A bare
    install with no generated config, bridge or gateway only has the pointers to swap."""
    validate = not getattr(args, "skip_validate", False)
    current = link_target(prefix, "current", required=True, validate=validate)
    previous = link_target(prefix, "previous", required=True, validate=validate)
    assert current is not None and previous is not None
    if current == previous:
        fail("current and previous are the same release (%s); nothing to roll back to" % current.name)
    context = DeployContext(prefix, args)
    print("rollback: %s -> %s (previous becomes %s)" % (current.name, previous.name, current.name))
    if not deployment_present(context):
        if args.dry_run:
            print("rollback: no bridge, generated config or gateway under %s; would swap current/previous only" % context.root)
            return 0
        swap_pointers(prefix, validate=validate)
        print("rolled back to %s (pointers only: no bridge, generated config or gateway under %s)" % (previous.name, context.root))
        return 0
    # The running release may be the broken one, so its model catalog cannot veto the way back.
    overrides = {"release": previous.name, "allow_missing_models": True}
    if context.workrelay_dir:
        # Fable dec8 a2 H2: restore the exact pre-deploy pair.  The workrelay HEAD recorded when `current` was
        # deployed over `previous` (or an explicit --workrelay-ref) is checked out detached; `merge --ff-only`
        # cannot go back.  Only the checkout named by --workrelay-dir is touched.
        target = getattr(args, "workrelay_ref", None)
        source = "--workrelay-ref"
        if not target:
            target, source = recorded_workrelay_head(context, current.name, previous.name)
        if not target:
            print("rollback refused: %s; pass --workrelay-ref <sha>, or omit --workrelay-dir to leave workrelay as is. "
                  "Nothing was changed." % source, file=sys.stderr)
            return DEPLOY_PREFLIGHT_EXIT
        print("rollback: workrelay %s will be checked out at %s (%s)" % (context.workrelay_dir, target, source))
        overrides.update(workrelay_ref=target, workrelay_checkout=True)
    else:
        # 0.4.13 (Fable 0.4.12 Low): the harness goes back but workrelay stays where it is; say so.
        print("rollback: warning: no --workrelay-dir, so workrelay was not rolled back (it stays on its current commit); "
              "pass --workrelay-dir DIR to restore the pre-deploy workrelay HEAD too", file=sys.stderr)
    command = "harness-manage deploy %s%s" % (previous.name, " --restart" if args.restart else "")
    print("rollback: running the same steps as `%s`%s" % (command, " (dry run)" if args.dry_run else ""))
    deploy_args = argparse.Namespace(**{**vars(args), **overrides})
    code = deploy(prefix, deploy_args, probe=probe, runner=runner, sleep=sleep, clock=clock)
    if code != 0 or args.dry_run:
        if code == 4:  # Fable L1: the switch happened; only the warm check failed
            print("rollback: switched to %s but it is not loaded in every project or its guard check failed (exit 4); not reverted. "
                  "Restart with `harness-manage deploy %s --restart` while idle." % (previous.name, previous.name), file=sys.stderr)
        elif code == DEPLOY_RESUME_FAILED_EXIT:
            print("rollback: switched to %s and restarted, but the resume hook failed (exit %d); see above"
                  % (previous.name, code), file=sys.stderr)
        elif code != 0:
            print("rollback: failed (exit %d); see the deploy message above" % code, file=sys.stderr)
        return code
    print("rolled back to %s" % previous.name)
    if not args.restart:
        print("rollback: services were not restarted. The OpenCode service loads %s plugins (warm check), but the "
              "workrelay bridge and gateway pick up guard_entry only on restart. Restart with "
              "`harness-manage deploy %s --restart` while idle." % (previous.name, previous.name))
    return 0


# --- commit attribution hook (parity 4.12) ----------------------------------
PREPARE_COMMIT_MSG = r"""#!/bin/sh
# harness: prepare-commit-msg attribution
# Appends Agent:, Harness-Role: and Workrelay-Session: trailers from
# HARNESS_AGENT, HARNESS_ROLE and WORKRELAY_SESSION_ID.  Unset variables are
# skipped, existing trailers are never duplicated, and author/committer are
# never touched.  A previous hook is chained as prepare-commit-msg.harness-chained.
set -eu
msg="$1"
chained="$(dirname "$0")/prepare-commit-msg.harness-chained"
if [ -x "$chained" ]; then "$chained" "$@"; fi
case "${2:-}" in merge|squash) exit 0 ;; esac
add() {
  [ -n "$2" ] || return 0
  value=$(printf '%s' "$2" | tr -d '\r\n')
  if git interpret-trailers --parse "$msg" | grep -qi "^$1: "; then return 0; fi
  git interpret-trailers --in-place --if-exists addIfDifferent --trailer "$1: $value" "$msg"
}
add Agent "${HARNESS_AGENT:-}"
add Harness-Role "${HARNESS_ROLE:-}"
add Workrelay-Session "${WORKRELAY_SESSION_ID:-}"
"""


def install_commit_hook(repo: Path) -> str:
    """Install the attribution hook; an existing different hook is chained, never clobbered."""
    try:
        hooks = subprocess.run(["git", "-C", str(repo), "rev-parse", "--git-path", "hooks"], capture_output=True, text=True, check=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        fail("%s is not a git repository" % repo)
    hooks_dir = Path(hooks) if os.path.isabs(hooks) else repo / hooks
    hooks_dir.mkdir(parents=True, exist_ok=True)
    destination = hooks_dir / "prepare-commit-msg"
    chained = hooks_dir / "prepare-commit-msg.harness-chained"
    if destination.is_symlink():
        fail("refusing to replace symlinked hook %s" % destination)
    if destination.exists():
        existing = destination.read_text(encoding="utf-8", errors="replace")
        if existing == PREPARE_COMMIT_MSG:
            return "already installed at %s" % destination
        if COMMIT_HOOK_MARKER not in existing:
            if chained.exists() or chained.is_symlink():
                fail("refusing to overwrite existing chained hook %s" % chained)
            os.replace(destination, chained)
    temporary = hooks_dir / (".prepare-commit-msg.%s" % uuid.uuid4().hex)
    temporary.write_text(PREPARE_COMMIT_MSG, encoding="utf-8")
    os.chmod(temporary, 0o755)
    os.replace(temporary, destination)
    return "installed %s%s" % (destination, " (chained previous hook)" if chained.exists() else "")


def parser() -> argparse.ArgumentParser:
    result = argparse.ArgumentParser(description="Install a reviewed local harness release")
    result.add_argument("--prefix", default=str(DEFAULT_PREFIX))
    result.add_argument("--state-dir", default=None, help="reported only; state is never changed")
    sub = result.add_subparsers(dest="command", required=True)
    for name in ("install", "update", "stage"):
        command = sub.add_parser(name)
        command.add_argument("--source", required=True, help="reviewed local source checkout")
        command.add_argument("--source-commit", metavar="SHA",
                             help="git commit the source tree was exported from (recorded in the manifest; default: HEAD when --source is a git checkout)")
        command.add_argument("--vendor-claude-auth", type=Path, metavar="DIR",
                             help="built opencode-claude-auth tree to carry as plugins/v2/claude-auth (recorded in the manifest as a tree digest)")
    command = sub.add_parser("activate")
    command.add_argument("--version", required=True)
    command.add_argument("--provenance", type=Path, required=True)
    sub.add_parser("status")
    command = sub.add_parser("verify", help="validate a staged release against its manifest (exit 0 when it matches)")
    command.add_argument("release", help="release name under <prefix>/releases")
    rollback_command = sub.add_parser("rollback", help="deploy the previous release (same steps and options as deploy)")
    command = sub.add_parser("deploy", help="restart-safe switch to a staged release")
    command.add_argument("release", help="staged release name under <prefix>/releases")
    add_deploy_options(command)
    add_deploy_options(rollback_command)
    command = sub.add_parser("repair-permissions", help="remove group/other permission bits from the gateway's private "
                             "directories, mcp.json and the capability file (only yours, never through symlinks)")
    command.add_argument("--dry-run", action="store_true", help="print the changes only")
    add_location_options(command)
    command.set_defaults(env_file=None, opencode_db=None, backup_dir=None, project=None, resume_command="")
    command = sub.add_parser("install-commit-hook", help="install the prepare-commit-msg attribution hook into a repo")
    command.add_argument("repo", type=Path)
    return result


def add_location_options(command: argparse.ArgumentParser) -> None:
    command.add_argument("--root", help="deployment root (default: parent of --prefix)")
    command.add_argument("--bridge", help="workrelay-bridge.json (default <root>/workrelay-bridge.json)")
    command.add_argument("--gateway-dir", help="gateway directory (default <root>/gateway)")


def add_deploy_options(command: argparse.ArgumentParser) -> None:
    add_location_options(command)
    command.add_argument("--repin-guard", action="store_true",
                         help="update the guard file hashes in the bridge config to this release's files (default: refuse "
                              "with exit %d when they differ)" % DEPLOY_PREFLIGHT_EXIT)
    command.add_argument("--fix-permissions", action="store_true",
                         help="run repair-permissions before the gateway permission check")
    command.add_argument("--allow-missing-models", action="store_true",
                         help="only warn when the running service's /api/model lacks a tier of models.json (deploy default: "
                              "refuse with exit %d; rollback always only warns)" % DEPLOY_PREFLIGHT_EXIT)
    command.add_argument("--skip-configure-check", action="store_true",
                         help="do not run the target release's configure.py --check before the switch; a configuration it "
                              "rejects then fails after the switch, which is restored (exit 5)")
    command.add_argument("--wait", type=float, default=0, metavar="SECONDS", help="poll until idle for up to SECONDS")
    command.add_argument("--restart", action="store_true", help="stop gateway, restart opencode service, start gateway")
    command.add_argument("--dry-run", action="store_true", help="print the plan only")
    command.add_argument("--force", action="store_true", help="deploy even when busy")
    command.add_argument("--project", action="append", help="project directory to check/warm (repeatable; default $HARNESS_DEPLOY_PROJECTS)")
    command.add_argument("--env-file", help="env file sourced for opencode commands (default <root>/env.sh)")
    command.add_argument("--opencode-db", help="opencode.db for busy sessions (default <root>/xdg/data/opencode/opencode.db)")
    command.add_argument("--backup-dir", help="backup directory (default <root>/backups)")
    command.add_argument("--resume-command", default=None, help="resume-after-restart command; empty string disables (default $HARNESS_DEPLOY_RESUME_COMMAND or %s)" % DEFAULT_RESUME_COMMAND)
    command.add_argument("--models", help="models.json for configure.py (default <prefix>/../models.json)")
    command.add_argument("--state-dir", dest="deploy_state_dir", help="state dir for configure.py (default <prefix>/../state)")
    command.add_argument("--workrelay-dir", help="live workrelay git checkout to fast-forward (with --workrelay-ref)")
    command.add_argument("--workrelay-ref", help="deploy: ref to merge --ff-only after git fetch origin, e.g. origin/main (HEAD "
                         "must equal it afterwards); rollback: commit to check out detached (default: the HEAD recorded "
                         "in the backup of the deploy being rolled back)")
    command.add_argument("--resume-owner", help="workrelay owner for resume-interrupted (default authorized_owner in the bridge config)")
    command.add_argument("--skip-validate", action="store_true", help="skip manifest validation of the release")
    command.add_argument("--keep-backups", type=int, default=DEFAULT_KEEP_BACKUPS, metavar="N",
                         help="keep the newest N deploy backups made by this tool (marker %s); older unmarked backups are "
                              "never pruned; 0 keeps all (default %d)" % (BACKUP_MARKER, DEFAULT_KEEP_BACKUPS))


def main(argv: list[str] | None = None) -> int:
    global lock_command
    try:
        args = parser().parse_args(argv)
        release = getattr(args, "release", None) or getattr(args, "version", None)
        lock_command = " ".join([args.command, *([release] if release and VERSION_RE.fullmatch(release) else [])])
        prefix = checked_prefix(args.prefix)
        state = checked_state(args.state_dir)
        if args.command in {"install", "update", "stage"}:
            vendor = {"plugins/v2/claude-auth": args.vendor_claude_auth.expanduser()} if args.vendor_claude_auth else None
            version = install(prefix, Path(args.source).expanduser(), stage_only=args.command == "stage", vendor=vendor,
                              source_commit=args.source_commit)
            print(("staged %s" if args.command == "stage" else "installed %s") % version)
        elif args.command == "activate":
            print("activated %s" % activate(prefix, args.version, args.provenance))
        elif args.command == "verify":
            if not VERSION_RE.fullmatch(args.release):
                fail("invalid release name")
            release = prefix / "releases" / args.release
            if release.is_symlink() or not release.is_dir():
                fail("no staged release %s" % args.release)
            validate_release(release)
            commit = json.loads((release / "manifest.json").read_text(encoding="utf-8")).get("source_commit")
            print("verified %s (source_commit %s)" % (args.release, commit or "unrecorded"))
        elif args.command == "status":
            print(json.dumps(status(prefix, state), sort_keys=True))
        elif args.command == "deploy":
            return deploy(prefix, args)
        elif args.command == "repair-permissions":
            return repair_permissions_command(prefix, args)
        elif args.command == "install-commit-hook":
            print(install_commit_hook(args.repo.expanduser()))
        elif args.command == "rollback":
            return rollback(prefix, args)
        return 0
    except InstallError as error:
        print("error: %s" % error, file=sys.stderr)
        return 1
    except DeploySignal as error:
        print("error: interrupted by signal %d" % error.signum, file=sys.stderr)
        return 128 + error.signum
    except KeyboardInterrupt:
        print("error: interrupted", file=sys.stderr)
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
