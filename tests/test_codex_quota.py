import tests  # noqa: F401  isolation guard: fresh temp HARNESS_STATE_DIR, refuses a live one
import sys
import json
import multiprocessing
import time
import fcntl
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parents[1] / "src"))
from codex_quota import normalize, sanitize, admission_denied, _rpc


# Generous on purpose: these only bound a hang. No case waits for one of them to expire.
RPC_TIMEOUT = 30
WORKER_TIMEOUT = 60
HANG_TIMEOUT = 120


class _SignallingFcntl:
    """fcntl for a worker: releases `entered` at its first LOCK_EX attempt, i.e. after read_quota took its
    `started` stamp and missed the cache."""
    def __init__(self, entered):
        self._entered, self._signalled = entered, False

    def __getattr__(self, name):
        return getattr(fcntl, name)

    def flock(self, handle, operation):
        if operation & fcntl.LOCK_EX and not self._signalled:
            self._signalled = True
            self._entered.release()
        return fcntl.flock(handle, operation)


def _quota_worker(cache_path, command, refresh, result_queue, entered):
    import codex_quota as quota
    quota.fcntl = _SignallingFcntl(entered)
    try:
        result, cached = quota.read_quota(command, refresh=refresh, cache_path=Path(cache_path), timeout=WORKER_TIMEOUT)
        result_queue.put(("ok", cached, result["pressure_percent"]))
    except Exception as exc:
        result_queue.put(("error", type(exc).__name__, str(exc)))


def _fake_rpc_command(counter_path, gate=None, fail=False):
    # With `gate`, the stub replies only once that file exists.
    # The stub reads stdin to EOF after replying (M1, Fable dec8 a5): exiting right after the
    # replies raced the client's "initialized" write into a closed pipe (BrokenPipeError).
    script = (
        "import pathlib, sys, time\n"
        "p = pathlib.Path(sys.argv[1]); p.open('a').write('call\\n')\n"
        "gate, end = sys.argv[2], time.monotonic() + float(sys.argv[4])\n"
        "while gate and not pathlib.Path(gate).exists():\n"
        "    if time.monotonic() > end: sys.exit(8)\n"
        "    time.sleep(0.01)\n"
        "sys.stdin.readline()\n"
        "if sys.argv[3] == 'fail': sys.exit(7)\n"
        "print('{\"id\":1,\"result\":{}}\\n{\"id\":2,\"result\":{\"rateLimits\":{\"limitId\":\"codex\",\"primary\":{\"usedPercent\":25,\"windowDurationMins\":10080,\"resetsAt\":4102444800}}}}', flush=True)\n"
        "sys.stdin.read()\n"
    )
    return [sys.executable, "-c", script, str(counter_path), str(gate or ""), "fail" if fail else "ok", str(HANG_TIMEOUT)]


def _run_workers(cache_path, command, refresh, gate, count=4):
    """Run overlapping readers: `gate` opens only once every worker is past its first cache check."""
    ctx = multiprocessing.get_context("spawn")
    queue, entered = ctx.Queue(), ctx.Semaphore(0)
    workers = [ctx.Process(target=_quota_worker, args=(str(cache_path), command, refresh, queue, entered)) for _ in range(count)]
    try:
        for worker in workers:
            worker.start()
        for _ in workers:
            assert entered.acquire(timeout=HANG_TIMEOUT), "a worker never reached the lock"
        gate.touch()
        results = [queue.get(timeout=HANG_TIMEOUT) for _ in workers]
        for worker in workers:
            worker.join(timeout=HANG_TIMEOUT)
            assert worker.exitcode == 0
        return results
    finally:
        for worker in workers:
            if worker.is_alive():
                worker.kill()


def _temp_path_test(function):
    def wrapper():
        with tempfile.TemporaryDirectory() as directory:
            return function(Path(directory))
    wrapper.__name__ = function.__name__
    return wrapper


def test_normalizes_windows_and_clamps_pressure():
    data = normalize({"rateLimits": {"limitId": "default",
        "primary": {"windowDurationMins": 60, "usedPercent": 120, "resetsAt": 2000},
        "secondary": {"windowDurationMins": 10080, "remainingPercent": 25, "resetsAt": 2000}}}, now=1000)
    assert data["buckets"][0]["windows"][0]["used_percent"] == 100
    assert data["buckets"][0]["windows"][0]["kind"] == "short"
    assert data["buckets"][0]["windows"][1]["kind"] == "weekly"
    assert data["pressure_percent"] == 100


def test_missing_window_and_stale_reset_are_unknown():
    data = normalize({"rateLimits": {"limitId": "x",
        "primary": {"windowDurationMins": 5, "usedPercent": 90, "resetsAt": 999},
        "secondary": {"windowDurationMins": 5}}}, now=1000)
    assert data["buckets"][0]["windows"][0]["reset"] == "unknown"
    assert data["buckets"][0]["windows"][0]["used_percent"] == 90
    assert data["buckets"][0]["windows"][1]["reset"] == "unknown"


def test_target_pace_formula():
    # 53% used and 63% of a 100-minute window elapsed => -10 pace delta.
    data = normalize({"rateLimits": {"primary": {"windowDurationMins": 100, "usedPercent": 53, "resetsAt": 12220}}}, now=10000)
    window = data["buckets"][0]["windows"][0]
    assert round(window["elapsed_fraction"], 2) == 0.63
    assert round(window["target_used_percent"]) == 63
    assert round(window["pace_delta"]) == -10


def test_credits_preserved_and_identity_removed():
    raw = {"credits": {"balance": 2, "rateLimitResetCredits": 1}, "account": {"email": "x"}, "token": "secret"}
    data = normalize(raw)
    assert data["credit_risk"] == "positive"
    assert "account" not in data["raw"]
    assert "token" not in data["raw"]
    assert data["raw"]["credits"]["rateLimitResetCredits"] == 1


def test_empty_response_is_graceful():
    assert normalize({})["buckets"] == []


def test_official_nested_credits_and_spend_stop():
    snapshot = {'limitId':'codex', 'credits': {'balance':'0', 'hasCredits':False, 'unlimited':False},
                'primary': {'usedPercent':63, 'windowDurationMins':100, 'resetsAt':12820},
                'secondary':None, 'spendControlReached':False}
    data = normalize({'rateLimits':snapshot, 'rateLimitsByLimitId':{'codex':snapshot}}, now=10000)
    assert data['credit_risk'] == 'none'
    assert round(data['buckets'][0]['windows'][0]['pace_delta']) == 10
    assert not admission_denied(data)
    snapshot['spendControlReached'] = True
    assert admission_denied(normalize({'rateLimits':snapshot}, now=10000))
    snapshot['spendControlReached'] = False
    snapshot['credits']['balance'] = '1'
    assert admission_denied(normalize({'rateLimits':snapshot}, now=10000))


def test_no_windows_unknown_numbers_and_earned_resets():
    raw = {'rateLimits': {'credits':{'hasCredits':False,'balance':'0'}, 'primary':None},
           'rateLimitResetCredits': {'availableCount':3}}
    assert admission_denied(normalize(raw))
    raw['rateLimits']['primary'] = {'usedPercent':float('nan'),'windowDurationMins':300,'resetsAt':20000}
    data = normalize(raw, now=10000)
    assert data['credit_risk'] == 'none'  # Earned reset credits aren't purchased credits.
    assert admission_denied(data)


def test_secondary_credit_and_null_bucket_fail_closed():
    snapshot = {'credits': {'balance':'0','hasCredits':False},
                'primary':{'usedPercent':1,'windowDurationMins':300,'resetsAt':20000}}
    raw = {'rateLimits':snapshot, 'rateLimitsByLimitId':{'codex':snapshot, 'secondary':None}}
    assert admission_denied(normalize(raw, now=10000))
    raw['rateLimitsByLimitId']['secondary'] = {**snapshot, 'credits':{'available':1}}
    assert admission_denied(normalize(raw, now=10000))
    raw['rateLimitsByLimitId']['secondary']['credits'] = {'remaining':1}
    assert admission_denied(normalize(raw, now=10000))


def test_rpc_partial_line_times_out_and_batches_do_not_stall():
    start = time.monotonic()
    try:
        _rpc([sys.executable, '-c', 'import sys,time;sys.stdout.write("{");sys.stdout.flush();time.sleep(120)'], timeout=.15)
        assert False, 'Expected timeout'
    except TimeoutError:
        assert time.monotonic() - start < 60  # the client did not wait for the child
    stub = 'import sys;sys.stdin.readline();print(\'{"id":1,"result":{}}\\n{"id":2,"result":{"rateLimits":null}}\',flush=True);sys.stdin.read()'
    assert _rpc([sys.executable, '-c', stub], timeout=RPC_TIMEOUT) == {'rateLimits':None}


def test_rpc_failure_classification_is_secret_safe():
    import codex_quota as quota
    cases = [
        ('import sys;sys.stdin.readline()', 'unexpected_eof'),
        ('import sys;sys.stdin.readline();print(\'{"id":1,"error":{"message":"private-sentinel"}}\',flush=True);sys.stdin.read()', 'initialization_failed'),
        ('import sys;sys.stdin.readline();print(\'{"id":1,"result":{}}\\n{"id":2,"error":{"message":"private-sentinel"}}\',flush=True);sys.stdin.read()', 'quota_rpc_failed'),
        ('import sys;sys.stdin.readline();print(\'{"id":1,"result":{}}\\n{"id":2,"result":null}\',flush=True);sys.stdin.read()', 'invalid_response'),
    ]
    for stub, reason in cases:
        try:
            _rpc([sys.executable, '-c', stub], timeout=RPC_TIMEOUT)
            assert False, 'Expected failure'
        except quota.QuotaRPCError as exc:
            assert quota.failure_reason(exc) == reason
            assert 'private-sentinel' not in str(exc)


def test_rpc_write_to_a_closed_pipe_is_unexpected_eof():
    # app-server closes stdin, replies to initialize and lingers with stdout open: the client's next
    # write always hits EPIPE, and it cannot see EOF instead. That must be the closed-set QuotaRPCError, not a raw BrokenPipeError.
    import codex_quota as quota
    stub = ('import os,sys,time;sys.stdin.readline();os.close(0);'
            'print(\'{"id":1,"result":{}}\',flush=True);time.sleep(120)')
    try:
        _rpc([sys.executable, '-c', stub], timeout=RPC_TIMEOUT)
        assert False, 'Expected failure'
    except quota.QuotaRPCError as exc:
        assert quota.failure_reason(exc) == 'unexpected_eof'


def test_cli_unavailable_stays_closed_and_redacts_errors():
    import contextlib
    import io
    from unittest.mock import patch
    import codex_quota as quota
    for exc, reason in [(TimeoutError('private-sentinel'), 'timeout'),
                        (FileNotFoundError('private-sentinel'), 'executable_missing'),
                        (PermissionError('private-sentinel'), 'permission_denied'),
                        (RuntimeError('private-sentinel'), 'unknown_failure')]:
        for args in [['--check'], ['--json']]:
            out, err = io.StringIO(), io.StringIO()
            with patch.object(quota, 'read_quota', side_effect=exc) as read, contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                assert quota.main(args) == 2
                assert read.call_count == 1
            assert err.getvalue() == f'quota unavailable: {reason}\n'
            assert 'private-sentinel' not in out.getvalue() + err.getvalue()


@_temp_path_test
def test_concurrent_cold_reads_singleflight(tmp_path):
    counter = tmp_path / "calls"
    gate = tmp_path / "gate"
    results = _run_workers(tmp_path / "cache.json", _fake_rpc_command(counter, gate), refresh=False, gate=gate)
    assert all(result[0] == "ok" for result in results)
    assert sum(result[1] is False for result in results) == 1
    assert len(counter.read_text().splitlines()) == 1


class _FakeTime:
    """`time` for codex_quota: the monotonic clock advances only when the code sleeps."""
    def __init__(self):
        self.now = 0.0

    def monotonic(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds

    time = staticmethod(time.time)


@_temp_path_test
def test_lock_timeout_is_bounded(tmp_path):
    from unittest.mock import patch
    import codex_quota as quota
    cache, counter, clock = tmp_path / "cache.json", tmp_path / "calls", _FakeTime()
    with cache.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            with patch.object(quota, "time", clock):
                quota.read_quota(_fake_rpc_command(counter), cache_path=cache, timeout=0.2)
            assert False, "Expected lock timeout"
        except TimeoutError:
            assert 0 < clock.now <= 0.25, clock.now
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)
    assert not counter.exists(), "no RPC without the lock"


@_temp_path_test
def test_stale_cache_and_rpc_failure_never_admits_stale(tmp_path):
    import codex_quota as quota
    cache = tmp_path / "cache.json"
    stale = {"timestamp": time.time() - quota.CACHE_SECONDS - 1, "data": {"raw": {"rateLimits": {}}, "checked_at": "stale"}}
    cache.write_text(json.dumps(stale))
    try:
        quota.read_quota(_fake_rpc_command(tmp_path / "calls", fail=True), cache_path=cache, timeout=RPC_TIMEOUT)
        assert False, "Expected RPC failure"
    except quota.QuotaRPCError as exc:
        assert quota.failure_reason(exc) == "unexpected_eof"
    assert json.loads(cache.read_text())["data"]["checked_at"] == "stale"


@_temp_path_test
def test_forced_refresh_coalesces_overlapping_reads(tmp_path):
    counter = tmp_path / "calls"
    cache = tmp_path / "cache.json"
    cache.write_text(json.dumps({"timestamp": time.time(), "data": {"raw": {"rateLimits": {}}, "checked_at": "old"}}))
    gate = tmp_path / "gate"
    command = _fake_rpc_command(counter, gate)
    results = _run_workers(cache, command, refresh=True, gate=gate)
    assert all(result[0] == "ok" for result in results)
    assert sum(result[1] is False for result in results) == 1
    assert len(counter.read_text().splitlines()) == 1


@_temp_path_test
def test_forced_refresh_after_a_finished_one_reads_again(tmp_path):
    # A refresh accepts only a cache written after it started, so a later one is not coalesced.
    counter, cache, gate = tmp_path / "calls", tmp_path / "cache.json", tmp_path / "gate"
    command = _fake_rpc_command(counter, gate)
    for calls in (1, 2):
        assert _run_workers(cache, command, refresh=True, gate=gate, count=1) == [("ok", False, 25)]
        assert len(counter.read_text().splitlines()) == calls


@_temp_path_test
def test_lock_released_after_rpc_failure(tmp_path):
    import codex_quota as quota
    counter = tmp_path / "calls"
    cache = tmp_path / "cache.json"
    try:
        quota.read_quota(_fake_rpc_command(counter, fail=True), cache_path=cache, timeout=RPC_TIMEOUT)
        assert False, "Expected RPC failure"
    except quota.QuotaRPCError as exc:
        assert quota.failure_reason(exc) == "unexpected_eof"
    result, cached = quota.read_quota(_fake_rpc_command(counter), cache_path=cache, timeout=RPC_TIMEOUT)
    assert result["pressure_percent"] == 25
    assert cached is False
    assert len(counter.read_text().splitlines()) == 2


def load_tests(loader, tests, pattern):
    """Expose the function-style cases to standard unittest discovery."""
    return unittest.TestSuite(
        unittest.FunctionTestCase(fn)
        for name, fn in globals().items()
        if name.startswith('test_') and callable(fn)
    )


if __name__ == '__main__':
    import unittest
    suite = unittest.TestSuite(unittest.FunctionTestCase(fn) for name,fn in list(globals().items())
                               if name.startswith('test_') and callable(fn))
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    sys.exit(not result.wasSuccessful())
