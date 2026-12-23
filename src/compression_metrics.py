"""Metadata-only accounting for prepared local tool-output projections."""
import io
import json
import os
import re
import stat
from collections import Counter
from pathlib import Path


# Every strategy the projection code can emit (result-compactor.mjs, diff-preview.mjs).
STRATEGIES = frozenset({
    'json-whitespace', 'json-table', 'status-json', 'exact-repeat-lines', 'search-preview',
    'path-prefix', 'grep-lines', 'grep-groups', 'git-summary', 'diff-context-preview',
})

# The store's record limit (MAX_RECORDS in context-compression.mjs).
MAX_RECORDS = 1024
# The store names each record directory after a SHA-256 digest.
RECORD_NAME = re.compile(r'[a-f0-9]{64}')
EVICTION_REASONS = frozenset({'unverifiable', 'expired', 'capacity'})
MAX_EVICTION_COUNT = 4096
MAX_METADATA_BYTES = 4096
# The writer rotates at 2 MiB; allow for one more record.
MAX_DIAGNOSTICS_BYTES = 2 * 1024 * 1024 + 65536


def _read_small(path, max_bytes, dir_fd=None, errors='strict'):
    """UTF-8 text of a regular file of at most max_bytes; never follows a link or blocks on a FIFO."""
    flags = os.O_RDONLY
    for name in ('O_NOFOLLOW', 'O_NONBLOCK', 'O_CLOEXEC'):
        flags |= getattr(os, name, 0)
    fd = os.open(path, flags, dir_fd=dir_fd)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > max_bytes:
            raise ValueError('not a small regular file')
        data = bytearray()
        while len(data) <= max_bytes:
            chunk = os.read(fd, max_bytes + 1 - len(data))
            if not chunk:
                return data.decode('utf-8', errors)
            data += chunk
        raise ValueError('file grew while it was read')
    finally:
        os.close(fd)


def _read_metadata(file):
    """Text of a record's metadata.json, read through a handle on the record directory.

    The directory is never a followed link, and swapping it after it is opened has no effect.
    A symlinked directory raises an OSError (ENOTDIR or ELOOP, depending on the platform).
    """
    fd = os.open(file.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        return _read_small(file.name, MAX_METADATA_BYTES, dir_fd=fd)
    finally:
        os.close(fd)


def _record_directories(directory):
    """Paths in the store with a record name, except regular files. Raises OSError if it cannot be listed."""
    # Other directories, such as `masked` and the unpublished `.pending-*`, are not records.
    with os.scandir(directory) as entries:
        return [Path(entry.path) for entry in entries
                if RECORD_NAME.fullmatch(entry.name) and not entry.is_file(follow_symlinks=False)]


def compression_metrics(directory, *, session_ids, cutoff_ms, now_ms):
    count = before = after = invalid = 0
    strategies = Counter()
    skipped = Counter()
    skipped_chars = Counter()
    overhead_ms = overhead_events = retrievals = invalid_diagnostics = 0
    masked_retrievals = failed_reads = 0
    evictions = Counter()
    observed = Counter(count=0, original_chars=0, projected_chars=0)
    diagnostic_files = diagnostic_events = 0
    # Never open original.txt or chunks.jsonl. No provider-dollar estimates.
    try:
        records = _record_directories(directory)
    except FileNotFoundError:
        records = []
    except OSError:
        records = []
        invalid += 1
    slots = MAX_RECORDS
    for record in records:
        if not slots:
            break
        try:
            text = _read_metadata(record / 'metadata.json')
        except FileNotFoundError:
            continue  # Evicted since the listing, or without metadata: not a record.
        except (OSError, ValueError):
            slots -= 1
            invalid += 1
            continue
        slots -= 1
        try:
            data = json.loads(text)
            if not isinstance(data, dict):
                raise ValueError('invalid metadata object')
            if data.get('session_id') not in session_ids:
                continue
            if not cutoff_ms <= data['created_ms'] <= now_ms:
                continue
            a, b = data['original_chars'], data['projected_chars']
            if not isinstance(a, int) or not isinstance(b, int) or not 0 < b < a <= 1024 * 1024:
                raise ValueError('invalid character counts')
            if data['strategy'] not in STRATEGIES:
                raise ValueError('invalid strategy')
            count += 1; before += a; after += b; strategies[data['strategy']] += 1
        except (ValueError, KeyError, TypeError, AttributeError, RecursionError):
            invalid += 1
    # Diagnostics are a separate best-effort stream. They never contain tool
    # content, prompts, paths, or provider/model routing data. Prepared-result
    # counts above remain metadata-store truth, which excludes evicted records;
    # this stream adds skip/eviction/retrieval coverage, local processing
    # overhead and the prepared results observed before any eviction.
    telemetry = Path(directory).parent / 'telemetry' / 'compression-diagnostics.jsonl'
    # Keep one rotated predecessor so routine traffic does not permanently
    # suppress diagnostics after a file fills. Older events are intentionally
    # outside the bounded retention window.
    for diagnostic_file in (telemetry.with_name(telemetry.name + '.1'), telemetry):
        try:
            # StringIO splits on newlines only; str.splitlines() would also split inside JSON strings.
            # An invalid byte is replaced, so it cannot discard the rest of the file.
            with io.StringIO(_read_small(diagnostic_file, MAX_DIAGNOSTICS_BYTES, errors='replace')) as lines:
                diagnostic_files += 1
                for line in lines:
                    try:
                        data = json.loads(line)
                        if not isinstance(data, dict) or data.get('version') != 1:
                            raise ValueError('invalid diagnostics record')
                        if data.get('session_id') not in session_ids:
                            continue
                        created = data.get('created_ms')
                        if not isinstance(created, int) or not cutoff_ms <= created <= now_ms:
                            continue
                        event_type = data.get('type')
                        if event_type == 'native_original_retrieval':
                            if data.get('reason') == 'masked':
                                masked_retrievals += 1
                            else:
                                retrievals += 1
                        elif event_type == 'original_read_failed':
                            failed_reads += 1
                        elif event_type == 'store_eviction':
                            reason, evicted = data.get('reason'), data.get('count')
                            if reason not in EVICTION_REASONS:
                                raise ValueError('invalid eviction reason')
                            if type(evicted) is not int or not 1 <= evicted <= MAX_EVICTION_COUNT:
                                raise ValueError('invalid eviction count')
                            evictions[reason] += evicted
                        elif event_type == 'candidate':
                            reason = data.get('reason')
                            if not isinstance(reason, str) or len(reason) > 80:
                                raise ValueError('invalid diagnostics reason')
                            # Checked before any counter changes, so an invalid record counts only as invalid.
                            processing = data.get('processing_ms')
                            if processing is not None and (type(processing) is not int or not 0 <= processing <= 600000):
                                raise ValueError('invalid processing time')
                            if reason != 'prepared':
                                skipped[reason] += 1
                                observed_chars = data.get('original_chars')
                                if type(observed_chars) is int and 0 <= observed_chars <= 1024 * 1024:
                                    skipped_chars[reason] += observed_chars
                            if processing is not None:
                                overhead_ms += processing
                                overhead_events += 1
                            if reason == 'prepared':
                                a, b = data.get('original_chars'), data.get('projected_chars')
                                # A record without usable character counts is not a measurement.
                                if type(a) is int and type(b) is int and 0 < b < a <= 1024 * 1024:
                                    observed.update(count=1, original_chars=a, projected_chars=b)
                        else:
                            raise ValueError('invalid diagnostics event')
                        diagnostic_events += 1
                    except (ValueError, TypeError, KeyError, RecursionError):
                        invalid_diagnostics += 1
        except FileNotFoundError:
            pass
        except (OSError, ValueError):
            invalid_diagnostics += 1
    return {'prepared_results': count, 'original_chars': before, 'projected_chars': after,
            'reduced_chars': before - after, 'strategies': dict(strategies), 'invalid_records': invalid,
            'diagnostics_status': 'observed' if diagnostic_events else 'no_observations' if diagnostic_files else 'unavailable',
            'skipped_reasons': dict(skipped),
            'skipped_observed_chars': dict(skipped_chars),
            'savings_status': 'observed_prepared_projections' if count else 'no_observed_savings',
            'processing_overhead_ms': {'total': overhead_ms, 'events': overhead_events,
                                       'average': overhead_ms / overhead_events if overhead_events else None},
            'native_original_retrievals': retrievals,
            'masked_original_retrievals': masked_retrievals,
            'original_read_failures': failed_reads,
            'store_evictions': dict(evictions),
            'observed_prepared': dict(observed),
            'token_estimate': {'status': 'unavailable', 'reason': 'no-model-specific-tokenizer'},
            'invalid_diagnostic_records': invalid_diagnostics,
            'diagnostics_retention': 'current-and-one-rotated-file',
            'scope': 'prepared projections before native truncation; diagnostics are local overhead and native retrieval observations only; token, credit, and dollar savings unavailable'}
