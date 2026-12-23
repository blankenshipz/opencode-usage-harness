import tests  # noqa: F401  isolation guard: fresh temp HARNESS_STATE_DIR, refuses a live one
import contextlib
import json
import os
import re
import shutil
import signal
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from src.compression_metrics import MAX_RECORDS, STRATEGIES, compression_metrics

ROOT = Path(__file__).resolve().parents[1]

class CompressionMetricsTest(unittest.TestCase):
    def test_metadata_only_scoped_and_corruption_tolerant(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            for name, session, created in [('1' * 64, 's', 50), ('2' * 64, 'else', 50), ('3' * 64, 's', 1)]:
                folder=root/name; folder.mkdir()
                (folder/'metadata.json').write_text(json.dumps({'session_id':session,'created_ms':created,'strategy':'json-table','original_chars':9000,'projected_chars':2000}))
                (folder/'original.txt').write_bytes(b'not read\xff')
            bad=root/('b' * 64);bad.mkdir();(bad/'metadata.json').write_text('bad')
            result=compression_metrics(root,session_ids={'s'},cutoff_ms=10,now_ms=100)
            self.assertEqual(result['prepared_results'],1)
            self.assertEqual(result['reduced_chars'],7000)
            self.assertEqual(result['invalid_records'],1)
            self.assertEqual(result['native_original_retrievals'], 0)
            self.assertEqual(result['diagnostics_status'], 'unavailable')
            self.assertEqual(result['token_estimate']['status'], 'unavailable')

    def test_every_emitted_strategy_is_counted(self):
        strategies = ['json-whitespace', 'json-table', 'status-json', 'exact-repeat-lines', 'search-preview',
                      'path-prefix', 'grep-lines', 'grep-groups', 'git-summary', 'diff-context-preview']
        with tempfile.TemporaryDirectory() as d:
            root = Path(d) / 'store'
            for i, name in enumerate(strategies):
                folder = root / f'{i:064x}'
                folder.mkdir(parents=True)
                (folder/'metadata.json').write_text(json.dumps({'session_id': 's', 'created_ms': 50, 'strategy': name,
                                                                 'original_chars': 9000, 'projected_chars': 2000}))
            result = compression_metrics(root, session_ids={'s'}, cutoff_ms=10, now_ms=100)
        self.assertEqual(result['prepared_results'], 10)
        self.assertEqual(result['invalid_records'], 0)
        self.assertEqual(result['reduced_chars'], 70000)

    def test_strategy_set_matches_the_compactor_source(self):
        emitted = {}
        for name in ('result-compactor.mjs', 'diff-preview.mjs'):
            emitted[name] = set(re.findall(r"\bstrategy:\s*'([^']+)'", (ROOT / 'plugins/v2' / name).read_text()))
        self.assertGreaterEqual(len(emitted['result-compactor.mjs']), 9)
        self.assertEqual(set().union(*emitted.values()), STRATEGIES)

    def test_aggregates_bounded_metadata_only_diagnostics(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d) / 'tool-output-store'; root.mkdir()
            telemetry = root.parent / 'telemetry'; telemetry.mkdir()
            records = [
                {'version': 1, 'type': 'candidate', 'session_id': 's', 'created_ms': 50,
                 'reason': 'protected_tool', 'processing_ms': 4, 'original_chars': 7000,
                 'token_estimate': {'status': 'unavailable', 'reason': 'no-model-specific-tokenizer'}},
                {'version': 1, 'type': 'candidate', 'session_id': 's', 'created_ms': 60,
                 'reason': 'prepared', 'processing_ms': 6,
                 'token_estimate': {'status': 'unavailable', 'reason': 'no-model-specific-tokenizer'}},
                {'version': 1, 'type': 'native_original_retrieval', 'session_id': 's', 'created_ms': 70,
                 'token_estimate': {'status': 'unavailable', 'reason': 'no-model-specific-tokenizer'}},
                {'version': 1, 'type': 'candidate', 'session_id': 'other', 'created_ms': 50,
                 'reason': 'unsupported_tool', 'processing_ms': 9},
                'not-json',
            ]
            (telemetry / 'compression-diagnostics.jsonl').write_text('\n'.join(
                item if isinstance(item, str) else json.dumps(item) for item in records))
            result = compression_metrics(root, session_ids={'s'}, cutoff_ms=10, now_ms=100)
            self.assertEqual(result['skipped_reasons'], {'protected_tool': 1})
            self.assertEqual(result['skipped_observed_chars'], {'protected_tool': 7000})
            self.assertEqual(result['savings_status'], 'no_observed_savings')
            self.assertEqual(result['processing_overhead_ms'], {'total': 10, 'events': 2, 'average': 5})
            self.assertEqual(result['native_original_retrievals'], 1)
            self.assertEqual(result['diagnostics_status'], 'observed')
            self.assertEqual(result['invalid_diagnostic_records'], 1)

    def test_record_limit_matches_the_store_source(self):
        source = (ROOT / 'plugins/v2/context-compression.mjs').read_text()
        self.assertEqual([int(x) for x in re.findall(r'\bMAX_RECORDS = (\d+)', source)], [MAX_RECORDS])

    def test_evictions_failed_and_masked_reads_and_observed_prepared(self):
        def event(kind, **fields):
            return {'version': 1, 'type': kind, 'session_id': 's', 'created_ms': 50, **fields}
        records = [
            event('store_eviction', reason='capacity', count=3),
            event('store_eviction', reason='capacity', count=2),
            event('store_eviction', reason='unverifiable', count=4096),
            event('original_read_failed'),
            event('native_original_retrieval'),
            event('native_original_retrieval', reason='masked'),
            event('native_original_retrieval', reason='masked'),
            event('candidate', reason='prepared', original_chars=9000, projected_chars=2000),
            event('candidate', reason='prepared', original_chars=5000, projected_chars=1000),
            event('candidate', reason='prepared'),
            event('candidate', reason='no_net_saving', original_chars=7000),
        ]
        invalid = [event('store_eviction', reason='capacity', count=x) for x in (0, 4097, True, '1', None)]
        invalid += [event('store_eviction', reason='other', count=1), event('store_eviction', reason=['capacity'], count=1)]
        with tempfile.TemporaryDirectory() as d:
            root = Path(d) / 'tool-output-store'
            telemetry = Path(d) / 'telemetry'; telemetry.mkdir()
            (telemetry / 'compression-diagnostics.jsonl').write_text('\n'.join(json.dumps(x) for x in records + invalid))
            result = compression_metrics(root, session_ids={'s'}, cutoff_ms=10, now_ms=100)
        self.assertEqual(result['store_evictions'], {'capacity': 5, 'unverifiable': 4096})
        self.assertEqual(result['original_read_failures'], 1)
        self.assertEqual(result['native_original_retrievals'], 1)
        self.assertEqual(result['masked_original_retrievals'], 2)
        self.assertEqual(result['observed_prepared'], {'count': 2, 'original_chars': 14000, 'projected_chars': 3000})
        self.assertEqual(result['invalid_diagnostic_records'], len(invalid))

    @staticmethod
    def metadata(size=None):
        text = json.dumps({'session_id': 's', 'created_ms': 50, 'strategy': 'json-table', 'original_chars': 9000, 'projected_chars': 2000})
        return text if size is None else text.ljust(size)

    def measure(self, root):
        # A read that blocks on a FIFO fails the test instead of hanging the run.
        def expired(*_):
            raise AssertionError('compression_metrics blocked')
        previous = signal.signal(signal.SIGALRM, expired)
        signal.alarm(10)
        try:
            return compression_metrics(root, session_ids={'s'}, cutoff_ms=10, now_ms=100)
        finally:
            signal.alarm(0)
            signal.signal(signal.SIGALRM, previous)

    def test_metadata_reads_are_bounded_and_refuse_links_and_fifos(self):
        def fifo(file):
            os.mkfifo(file)

        def link(file):
            target = file.with_name('target.json')
            target.write_text(self.metadata())
            file.symlink_to(target)

        cases = {'fifo': (fifo, 0), 'symlink': (link, 0),
                 'too large': (lambda file: file.write_text(self.metadata(4097)), 0),
                 'invalid utf-8': (lambda file: file.write_bytes(b'"\xff"'), 0),
                 'largest': (lambda file: file.write_text(self.metadata(4096)), 1)}
        for name, (create, valid) in cases.items():
            with self.subTest(name), tempfile.TemporaryDirectory() as d:
                folder = Path(d) / 'store' / ('a' * 64)
                folder.mkdir(parents=True)
                create(folder / 'metadata.json')
                result = self.measure(folder.parent)
                self.assertEqual((result['prepared_results'], result['invalid_records']), (valid, 1 - valid))

    def test_symlinked_record_directory_is_invalid(self):
        with tempfile.TemporaryDirectory() as d:
            root, outside = Path(d) / 'store', Path(d) / 'outside'
            root.mkdir(); outside.mkdir()
            (outside / 'metadata.json').write_text(self.metadata())
            (root / ('a' * 64)).symlink_to(outside)
            result = self.measure(root)
        self.assertEqual((result['prepared_results'], result['invalid_records']), (0, 1))

    def test_pending_directories_are_ignored_and_use_no_record_slots(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d) / 'store'
            for name in [f'.pending-{i}' for i in range(MAX_RECORDS + 1)] + ['a' * 64]:
                (root / name).mkdir(parents=True)
                (root / name / 'metadata.json').write_text(self.metadata())
            result = self.measure(root)
        self.assertEqual((result['prepared_results'], result['invalid_records']), (1, 0))

    def test_directories_without_a_record_name_are_ignored(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d) / 'store'
            for name in ('bad', 'a' * 63, 'a' * 65, 'A' * 64):
                (root / name).mkdir(parents=True)
                (root / name / 'metadata.json').write_text(self.metadata())
            result = self.measure(root)
        self.assertEqual((result['prepared_results'], result['invalid_records']), (0, 0))

    def test_stray_directories_use_no_record_slots(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d) / 'store'
            for name in [f'stray-{i}' for i in range(MAX_RECORDS + 1)] + ['a' * 64]:
                (root / name).mkdir(parents=True)
                (root / name / 'metadata.json').write_text(self.metadata())
            # Fixed order: every stray comes before the record.
            entries = sorted(os.scandir(root), key=lambda entry: entry.name == 'a' * 64)
            with patch('os.scandir', return_value=contextlib.nullcontext(iter(entries))):
                result = self.measure(root)
        self.assertEqual((result['prepared_results'], result['invalid_records']), (1, 0))

    def measure_with_swap(self, swap_before):
        """Replaces the record with a link to an outside one just before the first matching os.open."""
        with tempfile.TemporaryDirectory() as d:
            record, outside = Path(d) / 'store' / ('a' * 64), Path(d) / 'outside'
            record.mkdir(parents=True); outside.mkdir()
            (record / 'metadata.json').write_text(self.metadata())
            (outside / 'metadata.json').write_text(self.metadata().replace('2000', '1000'))
            real_open, swapped = os.open, []

            def swapping_open(path, *args, **kwargs):
                if not swapped and swap_before(Path(path)):
                    swapped.append(path)
                    record.rename(Path(d) / 'moved')
                    record.symlink_to(outside)
                return real_open(path, *args, **kwargs)

            with patch('os.open', swapping_open):
                result = self.measure(record.parent)
            self.assertEqual(len(swapped), 1)
        return result

    def test_record_swapped_for_a_link_before_it_is_opened_is_invalid(self):
        result = self.measure_with_swap(lambda path: True)
        self.assertEqual((result['prepared_results'], result['invalid_records']), (0, 1))

    def test_record_swapped_after_its_directory_is_opened_reads_the_real_one(self):
        result = self.measure_with_swap(lambda path: path.name == 'metadata.json')
        self.assertEqual((result['prepared_results'], result['invalid_records']), (1, 0))
        self.assertEqual(result['projected_chars'], 2000)

    def test_diagnostics_reads_refuse_fifos_links_and_large_files(self):
        event = json.dumps({'version': 1, 'type': 'original_read_failed', 'session_id': 's', 'created_ms': 50})

        def link(file):
            target = file.with_name('target.jsonl')
            target.write_text(event)
            file.symlink_to(target)

        cases = {'fifo': os.mkfifo, 'symlink': link,
                 'too large': lambda file: file.write_text(event.ljust(2 * 1024 * 1024 + 65537))}
        for name, create in cases.items():
            with self.subTest(name), tempfile.TemporaryDirectory() as d:
                telemetry = Path(d) / 'telemetry'
                telemetry.mkdir()
                create(telemetry / 'compression-diagnostics.jsonl')
                result = self.measure(Path(d) / 'store')
                self.assertEqual(result['invalid_diagnostic_records'], 1)
                self.assertEqual(result['original_read_failures'], 0)
                self.assertEqual(result['diagnostics_status'], 'unavailable')

    def test_diagnostics_split_on_newlines_only(self):
        event = {'version': 1, 'type': 'original_read_failed', 'session_id': 's\u2028\x85', 'created_ms': 50}
        with tempfile.TemporaryDirectory() as d:
            telemetry = Path(d) / 'telemetry'
            telemetry.mkdir()
            line = json.dumps(event, ensure_ascii=False) + '\n'
            (telemetry / 'compression-diagnostics.jsonl').write_text(line * 2, encoding='utf-8')
            result = compression_metrics(Path(d) / 'store', session_ids={event['session_id']}, cutoff_ms=10, now_ms=100)
        self.assertEqual((result['original_read_failures'], result['invalid_diagnostic_records']), (2, 0))

    def diagnostics(self, *lines):
        """Metrics for a diagnostics file with these lines; text or bytes are written as they are."""
        def encode(line):
            return line if isinstance(line, bytes) else (line if isinstance(line, str) else json.dumps(line)).encode()
        with tempfile.TemporaryDirectory() as d:
            telemetry = Path(d) / 'telemetry'
            telemetry.mkdir()
            (telemetry / 'compression-diagnostics.jsonl').write_bytes(b'\n'.join(encode(line) for line in lines))
            return self.measure(Path(d) / 'store')

    FAILED_READ = {'version': 1, 'type': 'original_read_failed', 'session_id': 's', 'created_ms': 50}

    def test_deeply_nested_diagnostics_line_is_invalid(self):
        result = self.diagnostics('[' * 200_000, self.FAILED_READ)
        self.assertEqual((result['invalid_diagnostic_records'], result['original_read_failures']), (1, 1))

    def test_invalid_byte_loses_only_its_own_diagnostics_line(self):
        result = self.diagnostics(self.FAILED_READ, b'{"version": 1, \xff', self.FAILED_READ)
        self.assertEqual((result['invalid_diagnostic_records'], result['original_read_failures']), (1, 2))

    def test_candidate_with_an_invalid_processing_time_counts_only_as_invalid(self):
        candidate = {'version': 1, 'type': 'candidate', 'session_id': 's', 'created_ms': 50, 'original_chars': 7000}
        invalid = [{**candidate, 'reason': reason, 'projected_chars': 2000, 'processing_ms': value}
                   for reason in ('no_net_saving', 'prepared') for value in (-1, 600001, True, 1.5, '3')]
        result = self.diagnostics(*invalid, {**candidate, 'reason': 'no_net_saving', 'processing_ms': 0})
        self.assertEqual(result['invalid_diagnostic_records'], len(invalid))
        self.assertEqual(result['skipped_reasons'], {'no_net_saving': 1})
        self.assertEqual(result['skipped_observed_chars'], {'no_net_saving': 7000})
        self.assertEqual(result['processing_overhead_ms'], {'total': 0, 'events': 1, 'average': 0})
        self.assertEqual(result['observed_prepared']['count'], 0)

    @unittest.skipIf(os.geteuid() == 0, 'root can read everything')
    def test_unreadable_record_or_store_is_invalid(self):
        for name in ('record', 'store'):
            with self.subTest(name), tempfile.TemporaryDirectory() as d:
                root = Path(d) / 'store'
                for record in ('a' * 64, 'b' * 64):
                    (root / record).mkdir(parents=True)
                    (root / record / 'metadata.json').write_text(self.metadata())
                target = root if name == 'store' else root / ('a' * 64)
                target.chmod(0)
                try:
                    result = self.measure(root)
                finally:
                    target.chmod(0o700)
                self.assertEqual((result['prepared_results'], result['invalid_records']), (int(name == 'record'), 1))

    def test_record_that_vanishes_after_the_listing_is_not_counted_and_uses_no_slot(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d) / 'store'
            for name in ('a' * 64, 'b' * 64, 'c' * 64):
                (root / name).mkdir(parents=True)
                (root / name / 'metadata.json').write_text(self.metadata())
            (root / ('b' * 64) / 'metadata.json').unlink()  # Never had readable metadata.
            entries = sorted(os.scandir(root), key=lambda entry: entry.name)
            shutil.rmtree(root / ('a' * 64))
            with patch('os.scandir', return_value=contextlib.nullcontext(iter(entries))), \
                    patch('src.compression_metrics.MAX_RECORDS', 1):
                result = self.measure(root)
        self.assertEqual((result['prepared_results'], result['invalid_records']), (1, 0))
