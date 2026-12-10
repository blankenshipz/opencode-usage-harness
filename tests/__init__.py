"""Test isolation for the Python suite (Fable dec8 a5 H1).

Importing this package (every ``tests/test_*.py`` does ``import tests`` first, and
``python -m unittest tests.test_x`` imports it implicitly) gives the process a fresh
HARNESS_STATE_DIR under the OS temp dir, so no test can write into a live install. An
inherited HARNESS_STATE_DIR or HARNESS_OPENCODE_DB outside the temp dir aborts the run.
"""

from __future__ import annotations

import atexit
import os
import shutil
import sys
import tempfile
from pathlib import Path

GUARDED = ("HARNESS_STATE_DIR", "HARNESS_OPENCODE_DB")


def under_temp(value: str | os.PathLike | None, temp_root: str | None = None) -> bool:
    if not value:
        return False
    root = Path(temp_root or tempfile.gettempdir()).resolve()
    target = Path(value).expanduser().resolve()
    return target != root and root in target.parents


def check_inherited(environ=os.environ) -> list[str]:
    return [name for name in GUARDED if environ.get(name) and not under_temp(environ[name])]


def _setup() -> str:
    bad = check_inherited()
    if bad:
        sys.stderr.write(
            f"refusing to run tests: inherited {', '.join(bad)} is not under the OS temp dir "
            f"({tempfile.gettempdir()}); unset it or point it at a mktemp dir\n")
        raise SystemExit(2)
    state = tempfile.mkdtemp(prefix="harness-test-state-")
    os.environ["HARNESS_STATE_DIR"] = state
    os.environ["HARNESS_TEST_ISOLATED"] = "1"
    owner = os.getpid()
    # Forked children (multiprocessing) inherit the handler; only the creating process removes it.
    atexit.register(lambda: os.getpid() == owner and shutil.rmtree(state, ignore_errors=True))
    return state


ISOLATED_STATE_DIR = _setup()
