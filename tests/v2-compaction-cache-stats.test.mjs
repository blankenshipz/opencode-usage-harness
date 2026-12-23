// dec10 item 7 (b1 H3): compaction cache statistics.
import './setup-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCompactionCacheStats, stepCacheStats, installCompactionCacheStats } from '../plugins/v2/compaction-cache-stats.mjs';

test('dec10 #7: step stats split input, cache read/write and hit rate', () => {
  assert.deepEqual(stepCacheStats({ input: 10, output: 5, cache: { read: 30, write: 60 } }), { input: 10, cacheRead: 30, cacheWrite: 60, output: 5, hitRate: 0.3 });
  assert.equal(stepCacheStats({}).hitRate, null);
});

test('dec10 #7: a compaction logs the request and the next two steps of that session only', () => {
  const rows = []; let t = 1000;
  const s = createCompactionCacheStats({ log: r => rows.push(r), now: () => t });
  s.observe({ type: 'session.step.ended', data: { sessionID: 'a', assistantMessageID: 'm0', tokens: { input: 1 } } }); // before: ignored
  s.compaction({ sessionID: 'a', agent: 'builder', system: [{ type: 'text', text: 'x'.repeat(400) }], messages: [{ role: 'user', content: 'y'.repeat(400) }] });
  t = 4000;
  s.observe({ type: 'session.step.started', data: { sessionID: 'a', assistantMessageID: 'm1', agent: 'compaction' } });
  s.observe({ type: 'session.step.ended', data: { sessionID: 'b', assistantMessageID: 'x', tokens: { input: 9 } } }); // other session
  s.observe({ type: 'session.step.ended', data: { sessionID: 'a', assistantMessageID: 'm1', tokens: { input: 5, output: 900, cache: { read: 1000, write: 75000 } } } });
  s.observe({ type: 'session.step.ended', data: { sessionID: 'a', assistantMessageID: 'm2', tokens: { input: 3, cache: { read: 5000, write: 35000 } } } });
  s.observe({ type: 'session.step.ended', data: { sessionID: 'a', assistantMessageID: 'm3', tokens: { input: 3 } } }); // third: ignored
  assert.deepEqual(rows.map(r => [r.phase, r.sequence ?? null]), [['request', null], ['step', 1], ['step', 2]]);
  assert.equal(rows[0].estimatedTokens, 200); assert.equal(rows[0].messages, 1);
  assert.equal(rows[1].agent, 'compaction'); assert.equal(rows[1].cacheWrite, 75000); assert.equal(rows[1].msSinceCompaction, 3000);
  assert.equal(rows[2].agent, null); assert.equal(rows[2].hitRate, 0.125);
  assert.doesNotMatch(JSON.stringify(rows), /xxxx|yyyy/, 'no content in telemetry');
});

test('dec10 #7: install is a no-op without the hook API', async () => {
  const stop = await installCompactionCacheStats({});
  stop();
});
