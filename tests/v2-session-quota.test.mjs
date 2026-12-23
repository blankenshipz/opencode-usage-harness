// dec10 item 6 (b1 M5, a3 M4): quota used% per session burst; variant and lineage on ledger rows.
import './setup-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionQuotaRecorder, quotaGauge, resetSessionQuota, sessionLineage } from '../plugins/v2/session-quota.mjs';
import { noteSession } from '../plugins/v2/deny-records.mjs';
import { createV2Guard } from '../plugins/v2/subscription-guard.mjs';

const pool = used => ({ checked_at: '2026-12-10T10:00:00.000Z', windows: [
  { scope: 'account', kind: 'session', duration_minutes: 300, used_percent: 12 },
  { scope: 'account', kind: 'weekly_all', duration_minutes: 10080, used_percent: used, resets_at: '2026-12-14T21:00:00.000Z' }] });
const step = (sessionID, extra = {}) => ({ type: 'session.step.started', data: { sessionID, assistantMessageID: 'm', agent: 'builder', model: { providerID: 'anthropic', id: 'claude-x', variant: 'high' }, ...extra } });

test('dec10 #6: gauge picks the weekly and 5-hour account windows', () => {
  assert.deepEqual(quotaGauge(pool(40)), { weeklyUsed: 40, weeklyResetsAt: '2026-12-14T21:00:00.000Z', sessionUsed: 12, quotaCheckedAt: '2026-12-10T10:00:00.000Z' });
  assert.equal(quotaGauge(null).weeklyUsed, null);
});

test('dec10 #6: one start and one idle row per burst, shared across recorder instances, with lineage', async () => {
  resetSessionQuota();
  let used = 40, t = 1000;
  const rows = [];
  const make = () => createSessionQuotaRecorder({ append: r => rows.push(r), readQuota: async () => pool(used), now: () => t });
  const a = make(), b = make();
  noteSession({ id: 'dq_root', parentID: null }); a.observe({ type: 'session.created', data: { info: { id: 'dq_child', parentID: 'dq_root' } } });
  for (const r of [a, b]) await r.observe(step('dq_child'));
  for (const r of [a, b]) await r.observe(step('dq_child'));
  used = 43; t = 61_000;
  for (const r of [a, b]) await r.observe({ type: 'session.idle', data: { sessionID: 'dq_child' } });
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(r => [r.phase, r.weeklyUsed, r.parentID, r.rootID, r.agent, r.provider]),
    [['start', 40, 'dq_root', 'dq_root', 'builder', 'anthropic'], ['idle', 43, 'dq_root', 'dq_root', 'builder', 'anthropic']]);
  assert.equal(rows[1].burstMs, 60_000);
  // Idle without a burst writes nothing; the next step opens a new burst.
  await a.observe({ type: 'session.idle', data: { sessionID: 'dq_child' } });
  await a.observe(step('dq_child'));
  assert.equal(rows.length, 3); assert.equal(rows[2].phase, 'start');
  assert.deepEqual(sessionLineage('dq_root'), { parentID: null, rootID: 'dq_root' });
  resetSessionQuota();
});

test('dec10 #6: completion ledger rows carry variant, parent_id and root_id', async () => {
  resetSessionQuota();
  const writes = [];
  const events = [step('dq_led'), { type: 'session.step.ended', data: { sessionID: 'dq_led', assistantMessageID: 'm', tokens: { input: 1 } }, created: 5 }];
  const plugin = createV2Guard({ append: (name, value) => writes.push({ name, value }), recordCompletion: async value => writes.push({ name: 'completions', value }),
    lineage: id => id === 'dq_led' ? { parentID: 'dq_p', rootID: 'dq_r' } : { parentID: null, rootID: null },
    sessionQuota: { observe: () => {} } });
  const ctx = { location: { directory: '/tmp' }, provider: { transform: async () => {} }, tool: { transform: async () => {} }, session: { hook: async () => {} },
    event: { subscribe: () => ({ async *[Symbol.asyncIterator]() { for (const e of events) yield e; await new Promise(() => {}); } }) } };
  const stop = await plugin.setup(ctx);
  for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
  const row = writes.find(w => w.name === 'completions').value;
  assert.equal(row.variant, 'high'); assert.equal(row.parent_id, 'dq_p'); assert.equal(row.root_id, 'dq_r');
  stop();
});
