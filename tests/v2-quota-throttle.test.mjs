import './setup-isolation.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { budgetBrake, weeklyProjection, dispatchThrottle, installQuotaSampler, sampleQuota, QUOTA_SAMPLE_MS } from '../plugins/v2/quota-throttle.mjs';

const records = [{ rootID: 'root', childID: 'a' }, { rootID: 'root', childID: 'b' }, { rootID: 'other', childID: 'c' }];
const sessions = [{ id: 'a', active: true }, { id: 'b', active: true }, { id: 'c', active: true }];
test('throttle only new children while pace is ahead and the active cap is reached', () => {
  const base = { pace: 'ahead', newChild: true, rootID: 'root', records, sessions };
  const hit = dispatchThrottle(base); assert.equal(hit.reason, 'quota_pace_ahead'); assert.match(hit.message, /QUOTA_PACE_THROTTLED/); assert.match(hit.message, /not a permission denial/);
  assert.equal(dispatchThrottle({ ...base, pace: 'normal' }), undefined);
  assert.equal(dispatchThrottle({ ...base, newChild: false }), undefined);
  assert.equal(dispatchThrottle({ ...base, compact: true }), undefined);
  assert.equal(dispatchThrottle({ ...base, review: true }), undefined);
  assert.equal(dispatchThrottle({ ...base, sessions: [{ id: 'a', active: true }, { id: 'b', active: false }] }), undefined);
});
test('sampler reads on a timer, feeds pace, and swallows failures', async () => {
  let fn, ms, n = 0; const seen = [];
  const s = installQuotaSampler({}, { log: () => {}, read: async () => { n++; if (n === 2) throw new Error('x'); return { pools: { openai: { checked_at: new Date().toISOString(), windows: [] } } }; },
    setTimer: (f, m) => (fn = f, ms = m, { unref() {} }), clearTimer: () => {}, onSample: p => seen.push(p) });
  assert.equal(ms, QUOTA_SAMPLE_MS);
  assert.deepEqual(await s.sample(), { openai: 'unknown' }); assert.equal(await s.sample(), undefined);
  fn(); await new Promise(r => setImmediate(r)); assert.equal(n, 3); assert.equal(seen.length, 2); s.stop();
  assert.deepEqual(sampleQuota({}), { openai: 'unknown' });
});

test('throttle counts in-flight admissions, excludes the caller chain and parked children', () => {
  const sessions = [{ id: 'a', active: true }, { id: 'b', active: true, parentID: 'a' }];
  const base = { pace: 'ahead', newChild: true, rootID: 'root', sessions };
  assert.ok(dispatchThrottle({ ...base, records: [{ rootID: 'root', childID: 'a' }, { rootID: 'root', key: 'k2', inFlight: 't', state: 'starting' }] }));
  assert.equal(dispatchThrottle({ ...base, callerID: 'b', records: [{ rootID: 'root', childID: 'a' }, { rootID: 'root', childID: 'b' }] }), undefined);
  assert.equal(dispatchThrottle({ ...base, records: [{ rootID: 'root', childID: 'a' }, { rootID: 'root', childID: 'b', admissionGeneration: 2, parked: { generation: 2 } }] }), undefined);
});

const NOW = Date.parse('2026-11-20T00:00:00Z');
const q = (used, rate, hours = 24) => ({ pools: { openai: { windows: [{ scope: 'account', duration_minutes: 10080, used_percent: used, resets_at: new Date(NOW + hours * 3600_000).toISOString(), burn_rate_per_hour: rate }] } } });
const env = {};
test('weekly projection and fail-open on missing data', () => {
  assert.equal(Math.round(weeklyProjection(q(50, 2), 'openai', NOW).projected), 98);
  assert.equal(weeklyProjection({}, 'openai', NOW), undefined);
  const nob = { pools: { openai: { windows: [{ scope: 'account', duration_minutes: 10080, used_percent: 99, resets_at: NOW + 3600_000 }] } } };
  const noReset = { pools: { openai: { windows: [{ scope: 'account', duration_minutes: 10080, used_percent: 99 }] } } };
  assert.equal(budgetBrake({ quota: noReset, now: NOW, newChild: true, env, agent: 'builder', burn: () => ({ ratePerHour: 5 }) }), undefined);
  // dec10 (a3 M3): used >= 90% brakes at level 2 even when the week average keeps the projection under 100%.
  assert.equal(budgetBrake({ quota: nob, now: NOW, newChild: true, env, agent: 'builder', burn: () => undefined }).level, 2);
  assert.equal(budgetBrake({ quota: undefined, now: NOW, newChild: true, env }), undefined);
  const hot = { pools: { openai: { windows: [{ scope: 'account', duration_minutes: 10080, used_percent: 30, resets_at: NOW + 24 * 3600_000 }] } } };
  assert.equal(budgetBrake({ quota: { pools: { openai: { windows: [{ ...hot.pools.openai.windows[0], used_percent: 99.8 }] } } }, now: NOW, newChild: true, env, agent: 'builder' }).level, 2);
});
test('level 1 caps builders to one active child per root; verified user requests allowed', () => {
  const base = { quota: q(60, 2), now: NOW, newChild: true, rootID: 'root', records, sessions, env, agent: 'builder' }; // 108%
  const hit = budgetBrake(base);
  assert.equal(hit.level, 1); assert.match(hit.message, /pacing for weekly quota/); assert.match(hit.message, /108%/);
  assert.match(hit.message, /2026-11-21T00:00:00.000Z/); assert.match(hit.message, /not a permission denial/);
  assert.equal(budgetBrake({ ...base, records: [] }), undefined);
  assert.equal(budgetBrake({ ...base, userRequested: true }), undefined);
  assert.equal(dispatchThrottle({ ...base, pace: 'normal', userRequested: true }), undefined);
  // 0.4.19: a bare claim is not enough.
  assert.equal(dispatchThrottle({ ...base, pace: 'normal', priority: 'user' })?.reason, 'weekly_budget_brake');
  assert.equal(dispatchThrottle({ ...base, pace: 'normal' }).reason, 'weekly_budget_brake');
});
test('level 2 refuses builders unless user-requested; exemptions and env override', () => {
  const base = { quota: q(60, 3), now: NOW, newChild: true, rootID: 'root', records: [], sessions, env, agent: 'builder' }; // 132%
  assert.equal(budgetBrake(base).level, 2);
  assert.equal(budgetBrake({ ...base, quota: q(91, 0.5) }).level, 2);
  assert.equal(budgetBrake({ ...base, userRequested: true }), undefined);
  for (const agent of ['verifier', 'code-reviewer']) assert.equal(budgetBrake({ ...base, agent }), undefined);
  for (const k of ['review', 'compact']) assert.equal(budgetBrake({ ...base, [k]: true }), undefined);
  assert.equal(budgetBrake({ ...base, newChild: false }), undefined);
  assert.equal(budgetBrake({ ...base, env: { HARNESS_BUDGET_BRAKE: 'off' } }), undefined);
  assert.equal(budgetBrake({ ...base, quota: q(50, 1) }), undefined); // 74%
});

test('r26 fable: a short burst is not extrapolated over the week; non-builders are never braked', () => {
  // 30% used after 48 h (avg 0.625/h, 120 h left -> 105%); trailing burst 3/h would project 390%.
  const quota = { pools: { openai: { windows: [{ scope: 'account', duration_minutes: 10080, used_percent: 30, resets_at: new Date(NOW + 120 * 3600_000).toISOString() }] } } };
  const p = weeklyProjection(quota, 'openai', NOW, () => ({ ratePerHour: 3 }));
  assert.equal(Math.round(p.projected), 105);
  for (const agent of ['router', 'explorer', undefined]) assert.equal(budgetBrake({ quota: q(60, 3), now: NOW, newChild: true, rootID: 'root', records: [], sessions, env, agent }), undefined);
});

test('parity 4.11: gate level, sample telemetry, and --gate fails open without a snapshot', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path'), cp = await import('node:child_process');
  const { gateLevel, logQuotaSample } = await import('../plugins/v2/quota-throttle.mjs');
  const now = Date.now(), q = used => ({ pools: { anthropic: { windows: [{ scope: 'account', used_percent: used, duration_minutes: 10080, burn_rate_per_hour: 1, resets_at: new Date(now + 24 * 3600_000).toISOString() }] } } });
  assert.equal(gateLevel(q(10), 'anthropic', now), 'ok');
  assert.equal(gateLevel(q(85), 'anthropic', now), 'slow');
  assert.equal(gateLevel(q(95), 'anthropic', now), 'hold');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qt-'));
  const file = path.join(dir, 'telemetry', 'quota-throttle.jsonl');
  logQuotaSample({ anthropic: 'ahead' }, q(85), { now, file });
  const row = JSON.parse(fs.readFileSync(file, 'utf8').trim());
  assert.equal(row.level, 1); assert.equal(row.decision, 'cap_one_builder'); assert.ok(row.projected > 100);
  const r = cp.spawnSync(process.execPath, [new URL('../bin/subscription-quota.mjs', import.meta.url).pathname, '--gate'], { env: { ...process.env, HARNESS_STATE_DIR: dir }, encoding: 'utf8' });
  assert.equal(r.status, 0); assert.equal(r.stdout, 'ok\n'); assert.match(r.stderr, /failing open/);
  fs.rmSync(dir, { recursive: true });
});

// 0.4.7 (M6): after a weekly reset the gauge logged used: null for about 12 hours and the brake was open,
// because no rate existed (no provider rate, < 12 h elapsed, no in-memory burn samples).
test('M6: around a weekly reset the gauge reports real values and the brake stays effective (fake clock)', async t => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const { brakeLevel, weeklyStatus, logQuotaSample } = await import('../plugins/v2/quota-throttle.mjs');
  const RESET = Date.parse('2026-11-24T21:00:00Z'), H = 3600_000, WEEK = 10080;
  const snap = (used, resetsAt) => ({ pools: { anthropic: { windows: [{ scope: 'account', duration_minutes: WEEK, used_percent: used, resets_at: new Date(resetsAt).toISOString() }] } } });
  const noBurn = () => undefined;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qt-reset-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'quota-throttle.jsonl');
  const rows = [];
  const sample = (quota, now) => { logQuotaSample({ anthropic: 'ahead' }, quota, { now, file, burn: noBurn }); };

  // One hour before the reset: last week's window, 99.7% used -> level 2.
  let now = RESET - H;
  assert.equal(brakeLevel(snap(99.7, RESET), 'anthropic', now, noBurn).level, 2);
  sample(snap(99.7, RESET), now);

  // Five minutes after the reset, the cached snapshot still names the old window: rolled forward.
  now = RESET + 5 * 60_000;
  const expired = brakeLevel(snap(96, RESET), 'anthropic', now, noBurn);
  assert.equal(expired.used, 0); assert.equal(expired.level, 0); assert.equal(expired.stale, true); assert.equal(expired.reason, 'window_expired');
  assert.equal(expired.resetsAt, new Date(RESET + WEEK * 60_000).toISOString());
  sample(snap(96, RESET), now);

  // Ten minutes in, fresh snapshot of the new window: real used and projected, no burn samples needed.
  const NEXT = RESET + WEEK * 60_000;
  now = RESET + 10 * 60_000;
  const fresh = brakeLevel(snap(0.4, NEXT), 'anthropic', now, noBurn);
  assert.equal(fresh.used, 0.4); assert.ok(Number.isFinite(fresh.projected)); assert.equal(fresh.level, 0); assert.equal(fresh.rateSource, 'fresh_window_floor');
  sample(snap(0.4, NEXT), now);

  // Three hours in, 15% already used: heavy start, the brake engages (was: level 0, used null).
  // dec10 (a3 M2): below 35% used a projection alone is level 1 (cap + demotion), not a hold.
  now = RESET + 3 * H;
  const hot = brakeLevel(snap(15, NEXT), 'anthropic', now, noBurn);
  assert.equal(hot.level, 1); assert.ok(hot.projected > 115);
  const brake = budgetBrake({ quota: snap(15, NEXT), provider: 'anthropic', now, newChild: true, env: {}, agent: 'builder', burn: noBurn,
    rootID: 'r', callerID: 'p', sessions: [{ id: 'c1', active: true }], records: [{ rootID: 'r', childID: 'c1' }] });
  assert.equal(brake?.level, 1);
  sample(snap(15, NEXT), now);

  // Six hours in, 5%: a lower-bound projection under 100%, no brake.
  now = RESET + 6 * H;
  assert.equal(brakeLevel(snap(5, NEXT), 'anthropic', now, noBurn).level, 0);
  // Continuous at 12 h: the floor equals the week-to-date average.
  now = RESET + 12 * H;
  const a = weeklyStatus(snap(12, NEXT), 'anthropic', now - 1, noBurn), b = weeklyStatus(snap(12, NEXT), 'anthropic', now, noBurn);
  assert.equal(a.rateSource, 'fresh_window_floor'); assert.equal(b.rateSource, 'week_average'); assert.ok(Math.abs(a.projected - b.projected) < 0.01);

  for (const line of fs.readFileSync(file, 'utf8').trim().split('\n')) rows.push(JSON.parse(line));
  assert.equal(rows.length, 4);
  for (const row of rows) { assert.notEqual(row.used, null, 'used is never null while the window is known'); assert.notEqual(row.resetsAt, null); }
  assert.equal(rows[1].reason, 'window_expired'); assert.equal(rows[1].stale, true);
  assert.equal(rows[3].decision, 'cap_one_builder'); // dec10 (a3 M2): 15% used is not a hold
});

test('M6: a non-numeric provider rate falls back to the average; no window logs reason no_window; one row per provider minute', async t => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const { brakeLevel, logQuotaSample } = await import('../plugins/v2/quota-throttle.mjs');
  const other = await import('../plugins/v2/quota-throttle.mjs?second-plugin-instance');
  const now = Date.parse('2026-11-25T00:00:00Z');
  const odd = { pools: { anthropic: { windows: [{ scope: 'account', duration_minutes: 10080, used_percent: 93, resets_at: new Date(now + 24 * 3600_000).toISOString(), burn_rate_per_hour: Number.NaN }] } } };
  // A provider rate that is not a number falls through to the week-to-date average: never a null row.
  const status = brakeLevel(odd, 'anthropic', now, () => undefined);
  assert.equal(status.level, 2); assert.equal(status.rateSource, 'week_average'); assert.equal(status.used, 93);
  assert.deepEqual(brakeLevel({}, 'anthropic', now), { level: 0, reason: 'no_window' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qt-dedupe-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'q.jsonl');
  logQuotaSample({ anthropic: 'normal', openai: 'unknown' }, odd, { now, file });
  other.logQuotaSample({ anthropic: 'normal', openai: 'unknown' }, odd, { now: now + 20_000, file });
  logQuotaSample({ anthropic: 'normal' }, odd, { now: now + 60_000, file });
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(rows.map(r => `${r.provider}@${r.at.slice(11, 16)}`), ['anthropic@00:00', 'openai@00:00', 'anthropic@00:01']);
  assert.equal(rows[1].used, null); assert.equal(rows[1].reason, 'no_window');
  // A failed read logs one row per last-known provider with reason read_failed.
  const logged = [];
  const s = installQuotaSampler({}, { read: async () => { if (logged.length) throw new Error('x'); return odd; }, setTimer: () => ({ unref() {} }), clearTimer: () => {}, now: () => now,
    log: (paces, quota, opts) => logged.push({ paces, quota, ...opts }) });
  await s.sample(); await s.sample(); s.stop();
  assert.deepEqual(logged[1].paces, { anthropic: 'unknown' }); assert.equal(logged[1].reason, 'read_failed');
  logQuotaSample(logged[1].paces, undefined, { now: now + 120_000, file, reason: 'read_failed' });
  const last = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').at(-1));
  assert.equal(last.reason, 'read_failed'); assert.equal(last.used, null); assert.equal(last.decision, 'admit');
});

test('dec10 (a3 M2/M3): no hold from projection alone below 35% used; used >= 90 always holds', async () => {
  const { levelOf, brakeLevel: level } = await import('../plugins/v2/quota-throttle.mjs');
  const H = 3600_000, now = Date.parse('2026-12-10T12:00:00Z');
  const at = (used, hoursIn) => ({ pools: { anthropic: { windows: [{ scope: 'account', duration_minutes: 10080, used_percent: used, resets_at: new Date(now + (168 - hoursIn) * H).toISOString() }] } } });
  const none = () => undefined;
  // Review simulation: 9% at 12.1 h projected ~125% (was a hold), 95% at hour 160 projected ~99.8% (was admit).
  const early = level(at(9, 12.1), 'anthropic', now, none);
  assert.ok(early.projected > 115); assert.equal(early.level, 1);
  const late = level(at(95, 160), 'anthropic', now, none);
  assert.ok(late.projected < 100); assert.equal(late.level, 2);
  assert.equal(levelOf({ used: 40, projected: 120 }), 2);
  assert.equal(levelOf({ used: 34, projected: 300 }), 1);
  assert.equal(levelOf({ used: 50, projected: 99 }), 0);
  assert.equal(levelOf({ used: 90 }), 2);
  assert.equal(levelOf({ used: 89 }), 0);
});

// 0.4.13 (Fable 0.4.12 M3): the demotion target passes the availability checks selectDispatchModel applies.
test('0.4.13 M3: throttle demotion is skipped when the lower tier is not usable', async () => {
  const { throttleDemotion } = await import('../plugins/v2/quota-throttle.mjs');
  const now = Date.now(), H = 3600_000;
  const agents = [{ id: 'builder', model: 'anthropic/fixture-sonnet#medium' }, { id: 'senior-builder', model: 'anthropic/fixture-opus#high' }];
  const catalog = [{ providerID: 'anthropic', id: 'fixture-opus' }, { providerID: 'anthropic', id: 'fixture-sonnet' }];
  const account = { scope: 'account', used_percent: 20, duration_minutes: 10080, burn_rate_per_hour: 2, resets_at: new Date(now + 48 * H).toISOString() };
  const scoped = (model, used) => ({ scope: 'model', kind: 'weekly_scoped', model, used_percent: used, duration_minutes: 10080, resets_at: new Date(now + 48 * H).toISOString() });
  const policy = { version: 1, enabled: true, reservePercent: 2, roles: {} };
  const quota = windows => ({ routingPolicy: policy, catalog, pools: { anthropic: { checked_at: new Date(now).toISOString(), windows: [account, ...windows] } } });
  const input = { agent: 'senior-builder', routing: { complexity: 'standard', risk: 'normal' } };
  const routing = { selected: 'anthropic/fixture-opus#high' };
  const call = (q, extra = {}) => throttleDemotion({ input: { ...input, ...extra }, routing: { ...routing }, agents, quota: q, now, env: {} });
  // Usable lower tier: demoted (level 1 from projection 116%).
  assert.equal(call(quota([scoped('fixture-sonnet', 50)]))?.to, 'anthropic/fixture-sonnet#medium');
  // Lower tier's scoped pool exhausted, locked or ambiguous: no demotion, the configured tier stays.
  assert.equal(call(quota([scoped('fixture-sonnet', 99)])), undefined);
  assert.equal(call(quota([{ ...scoped('fixture-sonnet', 10), locked_reason: 'limit' }])), undefined);
  assert.equal(call(quota([scoped('unknown-model', 10)])), undefined, 'ambiguous scope label');
  // Exhausted scope of an unrelated model does not block the demotion.
  assert.equal(call(quota([scoped('fixture-opus', 99)]))?.to, 'anthropic/fixture-sonnet#medium');
  // Strict task fit: the lower tier must be a supported preferred candidate.
  const strictPolicy = { ...policy, roles: { 'senior-builder': [{ ref: 'anthropic/fixture-opus#high', profile: 'x', taskFit: { implementation: { band: 'preferred', evidence_status: 'supported', evidence_ref: 'fixture' } } }] } };
  const strictQuota = { ...quota([]), routingPolicy: strictPolicy };
  const { routeUnavailableReason } = await import('../plugins/v2/dispatch-routing.mjs');
  const strictInput = { ...input, operation: 'implement', routing: { complexity: 'complex', risk: 'normal', taskType: 'implementation' } };
  assert.equal(routeUnavailableReason('anthropic/fixture-sonnet#medium', { input: strictInput, quota: strictQuota }), 'task_fit_strict');
  assert.equal(routeUnavailableReason('anthropic/fixture-opus#high', { input: strictInput, quota: strictQuota }), undefined);
  assert.equal(throttleDemotion({ input: strictInput, routing: { ...routing }, agents, quota: strictQuota, now, env: {} }), undefined);
  assert.equal(routeUnavailableReason('anthropic/fixture-sonnet#medium', { input, quota: quota([scoped('fixture-sonnet', 99)]) }), 'scoped_quota_unavailable');
  assert.equal(routeUnavailableReason('anthropic/fixture-sonnet#medium', { input, quota: quota([]) }), undefined);
});

test('throttle demotion checks the lower tier scoped quota without routing policy v1', async () => {
  const { throttleDemotion } = await import('../plugins/v2/quota-throttle.mjs');
  const { routeUnavailableReason } = await import('../plugins/v2/dispatch-routing.mjs');
  const now = Date.now(), resets_at = new Date(now + 48 * 3600_000).toISOString();
  const agents = [{ id: 'builder', model: 'anthropic/fixture-sonnet#medium' }, { id: 'senior-builder', model: 'anthropic/fixture-opus#high' }];
  const catalog = [{ providerID: 'anthropic', id: 'fixture-opus' }, { providerID: 'anthropic', id: 'fixture-sonnet' }];
  const quota = (used, routingPolicy) => ({ routingPolicy, catalog, pools: { anthropic: { checked_at: new Date(now).toISOString(), windows: [
    { scope: 'account', used_percent: 20, duration_minutes: 10080, burn_rate_per_hour: 2, resets_at },
    { scope: 'model', kind: 'weekly_scoped', model: 'fixture-sonnet', used_percent: used, duration_minutes: 10080, resets_at }] } } });
  for (const policy of [undefined, { version: 1, enabled: false, roles: {} }])
    for (const routing of [undefined, { complexity: 'standard', risk: 'normal' }]) {
      const input = { agent: 'senior-builder', ...(routing ? { routing } : {}) };
      const call = used => throttleDemotion({ input, routing: { selected: 'anthropic/fixture-opus#high' }, agents, quota: quota(used, policy), now, env: {} });
      assert.equal(call(100), undefined, 'exhausted lower tier: not demoted');
      assert.equal(call(98), undefined, 'default reserve 2');
      assert.equal(call(97)?.to, 'anthropic/fixture-sonnet#medium');
      // Without the flag the check still follows policy v1, as selectDispatchModel does.
      assert.equal(routeUnavailableReason('anthropic/fixture-sonnet#medium', { input, quota: quota(100, policy) }), undefined);
    }
});
