import tests  # noqa: F401  isolation guard: fresh temp HARNESS_STATE_DIR, refuses a live one
import json
import re
import tempfile
import unittest
from pathlib import Path
from src.compression_metrics import MAX_RECORDS, STRATEGIES, compression_metrics

ROOT = Path(__file__).resolve().parents[1]

class CompressionMetricsTest(unittest.TestCase):
    def test_metadata_only_scoped_and_corruption_tolerant(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            for name, session, created in [('one', 's', 50), ('other', 'else', 50), ('old', 's', 1)]:
                folder=root/name; folder.mkdir()
                (folder/'metadata.json').write_text(json.dumps({'session_id':session,'created_ms':created,'strategy':'json-table','original_chars':9000,'projected_chars':2000}))
                (folder/'original.txt').write_bytes(b'not read\xff')
            bad=root/'bad';bad.mkdir();(bad/'metadata.json').write_text('bad')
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
            for name in strategies:
                (root/name).mkdir(parents=True)
                (root/name/'metadata.json').write_text(json.dumps({'session_id': 's', 'created_ms': 50, 'strategy': name,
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
