import './setup-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { windowBurn, windowKey, burnAhead, resetBurnSamples } from '../plugins/v2/burn-pacing.mjs';
import { quotaPace } from '../plugins/v2/dispatch-routing.mjs';

const H = 3600_000, t0 = Date.parse('2026-11-20T09:00:00Z'), resets = new Date(t0 + 99 * H).toISOString();
const weekly = used => ({ scope: 'account', used_percent: used, duration_minutes: 10080, resets_at: resets, pace_delta: 0 });

test('trailing weekly burn above the sustainable rate reports ahead; below it does not', () => {
  const store = new Map();
  assert.equal(windowBurn('anthropic', weekly(40), t0, store), undefined, 'one sample is not a rate');
  assert.equal(windowBurn('anthropic', weekly(40.2), t0 + 10 * 60_000, store), undefined, 'span under 30 min');
  const fast = windowBurn('anthropic', weekly(42), t0 + H, store); // 2 pts/h vs 58/98 ≈ 0.59
  assert.ok(fast.ahead && fast.ratePerHour > 1.9 && fast.sustainablePerHour < 0.6);
  const slow = new Map();
  windowBurn('anthropic', weekly(40), t0, slow);
  assert.equal(windowBurn('anthropic', weekly(40.4), t0 + H, slow).ahead, false);
  // Short windows are ignored (they have their own pacing).
  assert.equal(windowBurn('anthropic', { ...weekly(40), duration_minutes: 300 }, t0, new Map()), undefined);
  assert.equal(burnAhead('anthropic', [weekly(40)], t0, new Map()), false);
});

test('quotaPace folds the burn guard into the existing ahead pace', () => {
  resetBurnSamples();
  const quota = at => ({ pools: { anthropic: { checked_at: new Date(at).toISOString(), windows: [weekly(40 + 2 * (at - t0) / H)] } } });
  assert.equal(quotaPace(quota(t0), t0, 'anthropic'), 'normal');
  assert.equal(quotaPace(quota(t0 + H), t0 + H, 'anthropic'), 'ahead');
  resetBurnSamples();
});

test('dec10 #2: a jittered resets_at keeps one sample list; a reset moved > 1 h starts a new one', () => {
  const store = new Map();
  const jitter = [475, -362, 924, 12, -801, 300, -50, 640];
  let last;
  for (let i = 0; i < jitter.length; i++) {
    const at = t0 + i * 10 * 60_000;
    const w = { ...weekly(40 + i * 0.5), resets_at: new Date(Date.parse(resets) + jitter[i]).toISOString() };
    last = windowBurn('anthropic', w, at, store);
    if (i < 3) assert.equal(last, undefined, `sample ${i}: span under 30 min`);
  }
  assert.equal(store.size, 1, 'one key for the window despite jitter');
  assert.ok(last && Math.abs(last.ratePerHour - 3) < 0.01, `rate ${last?.ratePerHour}`);
  assert.ok(last.ahead);
  // The reset moves by a week: the old samples are dropped.
  const moved = { ...weekly(1), resets_at: new Date(Date.parse(resets) + 7 * 24 * H).toISOString() };
  assert.equal(windowBurn('anthropic', moved, t0 + 2 * H, store), undefined);
  assert.equal(store.size, 1);
  assert.equal([...store.values()][0].list.length, 1);
  // A reset moved by under an hour is still the same window.
  const near = { ...weekly(1.5), resets_at: new Date(Date.parse(moved.resets_at) + 40 * 60_000).toISOString() };
  windowBurn('anthropic', near, t0 + 2.5 * H, store);
  assert.equal([...store.values()][0].list.length, 2);
});

test('0.4.13 M1: two weekly windows with the same provider, scope and duration keep separate samples', () => {
  const store = new Map();
  // Two Codex-style buckets and an Anthropic-style second account weekly limit: same scope and duration.
  const a = used => ({ ...weekly(used), kind: 'weekly', bucket: 'codex', name: 'secondary' });
  const b = used => ({ ...weekly(used), kind: 'weekly', bucket: 'codex_other', name: 'secondary', resets_at: new Date(Date.parse(resets) + 30 * H).toISOString() });
  let ra, rb;
  for (let i = 0; i <= 6; i++) {
    const at = t0 + i * 10 * 60_000;
    ra = windowBurn('openai', a(40 + i * 0.5), at, store); // 3 pts/h
    rb = windowBurn('openai', b(10 + i * 0.05), at, store); // 0.3 pts/h
  }
  assert.equal(store.size, 2, 'one key per window');
  assert.ok(ra && Math.abs(ra.ratePerHour - 3) < 0.01 && ra.ahead, `window a rate ${ra?.ratePerHour}`);
  assert.ok(rb && Math.abs(rb.ratePerHour - 0.3) < 0.01 && !rb.ahead, `window b rate ${rb?.ratePerHour}`);
  // burnAhead over both windows sees the fast one.
  const store2 = new Map();
  for (let i = 0; i <= 6; i++) burnAhead('openai', [a(40 + i * 0.5), b(10 + i * 0.05)], t0 + i * 10 * 60_000, store2);
  assert.equal(burnAhead('openai', [a(43.5), b(10.35)], t0 + 70 * 60_000, store2), true);
  // Anthropic: kind distinguishes two account-scope weekly windows without names.
  const store3 = new Map();
  const all = used => ({ ...weekly(used), kind: 'weekly_all' }), other = used => ({ ...weekly(used), kind: 'weekly_other', resets_at: new Date(Date.parse(resets) + 30 * H).toISOString() });
  let rall;
  for (let i = 0; i <= 6; i++) { rall = windowBurn('anthropic', all(40 + i * 0.5), t0 + i * 10 * 60_000, store3); windowBurn('anthropic', other(5), t0 + i * 10 * 60_000, store3); }
  assert.equal(store3.size, 2);
  assert.ok(rall?.ahead);
});

test('0.4.13 M1: normalized Codex windows carry bucket and window names', async () => {
  const { normalizeCodexQuota } = await import('../plugins/v2/provider-quota.mjs');
  const now = t0;
  const pool = normalizeCodexQuota({ checked_at: new Date(now).toISOString(), buckets: [
    { name: 'codex', windows: [{ name: 'secondary', kind: 'weekly', duration_minutes: 10080, used_percent: 40, resets_at: new Date(now + 50 * H).toISOString() }] },
    { name: 'codex_other', windows: [{ name: 'secondary', kind: 'weekly', duration_minutes: 10080, used_percent: 10, resets_at: new Date(now + 80 * H).toISOString() }] }] }, { now });
  assert.deepEqual(pool.windows.map(w => [w.bucket, w.name]), [['codex', 'secondary'], ['codex_other', 'secondary']]);
});

test('two Anthropic account weekly windows of the same kind produce independent burn rates', async () => {
  const { normalizeClaudeQuota } = await import('../plugins/v2/provider-quota.mjs');
  const store = new Map();
  let windows, rates;
  for (let i = 0; i <= 6; i++) {
    const at = t0 + i * 10 * 60_000;
    windows = normalizeClaudeQuota({ checked_at: new Date(at).toISOString(), extra_usage: { is_enabled: false },
      seven_day: { utilization: 40 + i * 0.5, resets_at: resets },
      limits: [{ kind: 'session', percent: 1, resets_at: new Date(t0 + 4 * H).toISOString() },
        { kind: 'weekly_all', percent: 10 + i * 0.05, resets_at: new Date(Date.parse(resets) + 30 * H).toISOString() }] }, { now: at })
      .windows.filter(w => w.duration_minutes === 10080);
    rates = windows.map(w => windowBurn('anthropic', w, at, store));
  }
  assert.deepEqual(windows.map(w => [w.kind, w.scope, w.source]), [['weekly_all', 'account', 'weekly_all'], ['weekly_all', 'account', 'weekly_all']]);
  assert.equal(store.size, 2);
  assert.ok(Math.abs(rates[0]?.ratePerHour - 3) < 0.01 && rates[0].ahead, `seven_day rate ${rates[0]?.ratePerHour}`);
  assert.ok(Math.abs(rates[1]?.ratePerHour - 0.3) < 0.01 && !rates[1].ahead, `limit rate ${rates[1]?.ratePerHour}`);
});

const at = hours => new Date(Date.parse(resets) + hours * H).toISOString();
async function weeklyWindows(now, seven_day, limits) {
  const { normalizeClaudeQuota } = await import('../plugins/v2/provider-quota.mjs');
  return normalizeClaudeQuota({ checked_at: new Date(now).toISOString(), extra_usage: { is_enabled: false }, seven_day, limits }, { now })
    .windows.filter(w => w.duration_minutes === 10080);
}

test('0.4.15 L4: window keys do not depend on the order of limits', async () => {
  const limits = [{ kind: 'session', percent: 1, resets_at: new Date(t0 + 4 * H).toISOString() },
    { kind: 'weekly_all', percent: 10, resets_at: at(0) },
    { kind: 'weekly_scoped', scope: { model: { id: 'claude-opus-5-6', display_name: 'Opus' } }, percent: 20, resets_at: at(0) },
    { kind: 'weekly_scoped', scope: { model: { id: 'claude-sonnet-5-6', display_name: 'Sonnet' } }, percent: 30, resets_at: at(0) }];
  const keys = async list => Object.fromEntries((await weeklyWindows(t0, undefined, list)).map(w => [w.used_percent, windowKey('anthropic', w)]));
  const base = await keys(limits);
  assert.equal(new Set(Object.values(base)).size, 3, 'one key per limit');
  assert.deepEqual(await keys([...limits].reverse()), base);
  assert.deepEqual(await keys(limits.slice(1)), base, 'an entry removed in front');
  // The same account limit reported by seven_day instead of limits.
  const [viaSevenDay] = await weeklyWindows(t0, { utilization: 10, resets_at: at(0) }, []);
  assert.equal(windowKey('anthropic', viaSevenDay), base[10]);
});

test('0.4.15 L4: reordered limits and a toggling seven_day neither reset nor mix burn samples', async () => {
  // Two account limits with equal labels: `fast` burns 3 pts/h, `slow` 0.3 pts/h. With separate resets, then with one reset.
  for (const offset of [30, 0]) {
    const store = new Map();
    const rates = {};
    for (let i = 0; i <= 6; i++) {
      const now = t0 + i * 10 * 60_000;
      const fast = { kind: 'weekly_all', percent: 40 + i * 0.5, resets_at: at(0) }, slow = { kind: 'weekly_all', percent: 10 + i * 0.05, resets_at: at(offset + 0.0001) };
      const asSevenDay = i % 3 === 0;
      const limits = asSevenDay ? [slow] : i % 2 ? [fast, slow] : [slow, fast];
      for (const w of await weeklyWindows(now, asSevenDay ? { utilization: fast.percent, resets_at: fast.resets_at } : undefined, limits))
        rates[w.used_percent > 30 ? 'fast' : 'slow'] = windowBurn('anthropic', w, now, store);
    }
    assert.equal(store.size, 2, `offset ${offset}`);
    assert.deepEqual([...store.values()].map(e => e.list.length), [7, 7]);
    assert.ok(Math.abs(rates.fast.ratePerHour - 3) < 0.01 && rates.fast.ahead);
    assert.ok(Math.abs(rates.slow.ratePerHour - 0.3) < 0.01 && !rates.slow.ahead);
  }
});

const MIN = 60_000;
test('dense sampling keeps the full trail: 541 calls at 20 s still report ahead', () => {
  const store = new Map();
  let now, burn;
  for (let i = 0; i <= 540; i++) {
    now = t0 + i * 20_000;
    burn = windowBurn('anthropic', weekly(40 + 5 * (now - t0) / H), now, store);
    if (now - t0 < 30 * MIN) assert.equal(burn, undefined, `call ${i}: span under 30 min`);
    else assert.ok(burn?.ahead && Math.abs(burn.ratePerHour - 5) < 0.01, `call ${i}: rate ${burn?.ratePerHour}`);
  }
  assert.equal(store.size, 1);
  const { list } = [...store.values()][0];
  assert.ok(list.length <= 96, `${list.length} samples`);
  assert.ok(now - list[0].at >= 2.5 * H, `span ${(now - list[0].at) / H} h`);
});

test('a burst of 70 calls in 23 minutes does not blind a healthy sample list', () => {
  const store = new Map();
  const call = now => windowBurn('anthropic', weekly(40 + 5 * (now - t0) / H), now, store);
  for (let i = 0; i <= 6; i++) call(t0 + i * 10 * MIN);
  for (let i = 1; i <= 70; i++) assert.equal(call(t0 + H + i * 23 * MIN / 70)?.ahead, true, `burst call ${i}`);
});

test('L-a: entries orphaned by a rolling reset expire with the trail', () => {
  const store = new Map();
  for (let i = 0; i < 200; i++) {
    const now = t0 + i * 90 * MIN;
    windowBurn('anthropic', { ...weekly(40), resets_at: new Date(now + 99 * H).toISOString() }, now, store);
    assert.ok(store.size <= 3, `poll ${i}: ${store.size} entries`);
  }
});

test('L-a: a clock that goes backwards does not expire an entry', () => {
  const store = new Map();
  windowBurn('anthropic', weekly(40), t0 + 10 * H, store);
  windowBurn('anthropic', weekly(40), t0, store);
  assert.equal(store.size, 1);
  assert.deepEqual([...store.values()][0].list, [{ at: t0, used: 40 }], 'its samples restart on the new clock');
});

test('a clock step back restarts the samples instead of inflating the rate', () => {
  const store = new Map();
  for (let i = 0; i <= 6; i++) windowBurn('anthropic', weekly(20 + i / 12), t0 + i * 10 * MIN, store); // 0.5 pts/h
  // 29 minutes back: 0.5 points over the apparent 31 minutes would read as 0.97 pts/h, above the sustainable 0.8.
  assert.equal(windowBurn('anthropic', weekly(20.5), t0 + 31 * MIN, store), undefined);
  const burn = windowBurn('anthropic', weekly(20.75), t0 + 61 * MIN, store);
  assert.ok(burn && Math.abs(burn.ratePerHour - 0.5) < 0.01 && !burn.ahead, `rate ${burn?.ratePerHour}`);
});

test('a clock step back of 5 s keeps the samples; a longer one restarts them', () => {
  for (const [back, first] of [[5000, t0], [5001, t0 + 40 * MIN - 5001]]) {
    const store = new Map();
    windowBurn('anthropic', weekly(40), t0, store);
    windowBurn('anthropic', weekly(40.2), t0 + 40 * MIN, store);
    const burn = windowBurn('anthropic', weekly(40.2), t0 + 40 * MIN - back, store);
    assert.equal(burn !== undefined, back === 5000, `${back} ms`);
    assert.equal([...store.values()][0].list[0].at, first, `${back} ms`);
  }
});

test('L-a: a full store evicts expired entries first, else the least recently sampled one', () => {
  const named = i => ({ ...weekly(40), name: `w${i}` });
  const fill = () => {
    const store = new Map();
    for (let i = 0; i < 64; i++) windowBurn('openai', named(i), t0 + i * MIN, store);
    windowBurn('openai', named(0), t0 + 64 * MIN, store); // the first inserted is now the most recently sampled
    assert.equal(store.size, 64);
    return store;
  };
  const has = (store, i) => [...store.values()].some(entry => entry.key === windowKey('openai', named(i)));
  const store = fill();
  windowBurn('openai', named(64), t0 + 65 * MIN, store);
  assert.equal(store.size, 64);
  assert.deepEqual([0, 1, 2, 63, 64].map(i => has(store, i)), [true, false, true, true, true]);
  // 3 h after w10: w1..w9 have expired and go together; nothing live is evicted.
  const later = fill();
  windowBurn('openai', named(64), t0 + 10 * MIN + 3 * H, later);
  assert.equal(later.size, 56);
  assert.deepEqual([0, 9, 10, 64].map(i => has(later, i)), [true, false, true, true]);
});

test('L-b: equal-label windows under one point apart in one poll keep separate entries', () => {
  const store = new Map();
  windowBurn('anthropic', weekly(40.0), t0, store);
  windowBurn('anthropic', weekly(40.5), t0, store);
  assert.deepEqual([...store.values()].map(entry => entry.list), [[{ at: t0, used: 40 }], [{ at: t0, used: 40.5 }]]);
  // The same window read twice at the same `now` is one entry with one sample.
  const same = new Map();
  windowBurn('anthropic', weekly(40.0), t0, same);
  windowBurn('anthropic', weekly(40.0), t0, same);
  assert.deepEqual([...same.values()].map(entry => entry.list), [[{ at: t0, used: 40 }]]);
});
