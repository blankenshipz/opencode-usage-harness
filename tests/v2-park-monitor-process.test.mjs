// 0.4.7 (M2): one park monitor per process across plugin instances and release reloads.
import './setup-isolation.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createParkMonitor, installParkYield, pendingAsksWriter, parkMonitor, PARK_MONITOR_KEY, ASK_TIMEOUT_MS } from '../plugins/v2/park-yield.mjs';

const settle = async (n = 4) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };
function timers() {
  const live = new Map(); let next = 0;
  return { live, setTimer: (fn, ms) => { const h = { id: ++next, fn, ms, unref() {} }; live.set(h.id, h); return h; }, clearTimer: h => { live.delete(h?.id); } };
}
function project(dir, { listed = () => [], replies = [], fail = false } = {}) {
  return { replies, ctx: { location: { directory: dir }, event: { subscribe: async function* () {} },
    permission: { reply: async r => { if (fail) throw new Error('not found'); replies.push({ ...r, by: dir }); }, list: async () => listed() } } };
}

test('M2: the process monitor is shared by module instances and survives a reload (globalThis registry)', async () => {
  const second = await import('../plugins/v2/park-yield.mjs?second-plugin-instance');
  const reload = await import('../plugins/v2/park-yield.mjs?release-reload');
  assert.notEqual(second.createParkMonitor, createParkMonitor, 'separate module instances');
  assert.equal(second.parkMonitor, parkMonitor); assert.equal(reload.parkMonitor, parkMonitor);
  assert.equal(globalThis[PARK_MONITOR_KEY], parkMonitor);
  assert.equal(PARK_MONITOR_KEY.description, 'opencode-usage-harness.park-monitor.v2');
});

test('M2: two instances plus a reload share one timer, one reject per ask, from the owning directory only', async () => {
  let at = 0; const t = timers();
  const sessions = { sa: '/p/a', sb: '/p/b/sub' };
  const logs = [];
  const m = createParkMonitor({ now: () => at, askTimeout: ASK_TIMEOUT_MS, log: r => logs.push(r), sessionDirectory: async sid => sessions[sid] });
  // The asks stay listed by their projects (a list that never returns them would prune them).
  const open = id => ![...a.replies, ...b.replies, ...b2.replies].some(r => r.requestID === id);
  const listA = () => open('per_a') ? [{ id: 'per_a', sessionID: 'sa', action: 'bash' }] : [], listB = () => open('per_b') ? [{ id: 'per_b', sessionID: 'sb', action: 'bash' }] : [];
  const a = project('/p/a', { listed: listA }), b = project('/p/b', { listed: listB }), b2 = project('/p/b', { listed: listB });
  const opts = { monitor: m, setTimer: t.setTimer, clearTimer: t.clearTimer };
  const ha = installParkYield(a.ctx, opts), hb = installParkYield(b.ctx, opts);
  await settle();
  assert.equal(t.live.size, 1, 'one timer for the process');
  // Every instance sees every event: the ask for project b arrives through both subscriptions.
  m.asked({ id: 'per_b', sessionID: 'sb', action: 'bash', since: 0 }); m.asked({ id: 'per_b', sessionID: 'sb', action: 'bash', since: 0 });
  m.asked({ id: 'per_a', sessionID: 'sa', action: 'bash', since: 0 });
  // Release reload: a new instance of project b attaches; the old one stops.
  const hb2 = installParkYield(b2.ctx, opts); hb.stop(); await settle();
  at = ASK_TIMEOUT_MS;
  await Promise.all([m.tick(), m.tick(), m.sweep()]);
  assert.deepEqual(a.replies.map(r => r.requestID), ['per_a']);
  assert.deepEqual(b.replies, [], 'the stopped instance never answers');
  assert.deepEqual(b2.replies.map(r => `${r.requestID}:${r.decision}`), ['per_b:reject'], 'owning project (by session directory) rejects once');
  assert.equal(logs.filter(l => l.event === 'ask_timeout_denied').length, 2);
  assert.equal(logs.filter(l => l.event === 'ask_timeout_reply_failed').length, 0);
  // Timer handover: the owner (a) stops, b2 takes over; the last stop clears it.
  ha.stop(); assert.equal(t.live.size, 1); assert.equal(m.timerOwner(), '/p/b');
  hb2.stop(); assert.equal(t.live.size, 0); assert.equal(m.timerOwner(), undefined);
});

test('M2: an ask whose permission.replied was missed is dropped once the list stops returning it; no unbounded retries', async () => {
  let at = 0; const t = timers();
  let listed = [{ id: 'per_m', sessionID: 's', action: 'bash', time: { created: 1 } }];
  const fail = project('/p/x', { listed: () => listed, fail: true });
  const published = [];
  const m = createParkMonitor({ now: () => at, askTimeout: 1000, publish: a => published.push(a) });
  const h = installParkYield(fail.ctx, { monitor: m, setTimer: t.setTimer, clearTimer: t.clearTimer });
  await settle();
  assert.deepEqual(m.pending().map(x => x.requestID), ['per_m']);
  listed = []; // answered elsewhere; the replied event never arrived
  await m.sweep(); assert.equal(m.pending().length, 1, 'one miss is tolerated');
  await m.sweep(); assert.equal(m.pending().length, 0, 'dropped after two consecutive misses');
  assert.deepEqual(published.at(-1), []);
  // A failing list never prunes.
  listed = [{ id: 'per_n', sessionID: 's', action: 'bash', time: { created: 1 } }]; await m.sweep();
  const broken = { ...fail.ctx, permission: { ...fail.ctx.permission, list: async () => { throw new Error('down'); } } };
  const h2 = installParkYield(broken, { monitor: m, setTimer: t.setTimer, clearTimer: t.clearTimer });
  listed = []; await m.sweep(); await m.sweep();
  assert.deepEqual(m.pending().map(x => x.requestID), ['per_n']);
  h.stop(); h2.stop();
});

test('M2/0.4.8 M5: a reject that keeps failing: 3 attempts per round, a 15 min cool-down, at most 4 rounds, one log line', async () => {
  let at = 0, calls = 0; const logs = [], published = [];
  const m = createParkMonitor({ now: () => at, askTimeout: 1000, log: r => logs.push(r), publish: a => published.push(a), reject: async () => { calls++; throw new Error('x'); } });
  m.asked({ id: 'per_r', sessionID: 's', since: 0 });
  for (let i = 0; i < 20; i++) { at += 10_000; await m.tick(); }
  assert.equal(calls, 3, 'first round');
  const failed = logs.filter(l => l.event === 'ask_timeout_reply_failed');
  assert.equal(failed.length, 1); assert.equal(failed[0].gaveUp, true); assert.equal(failed[0].retry, true); assert.equal(failed[0].retryAfterMs, 15 * 60_000);
  // Not dropped: still tracked, flagged in pending.json, retried after the cool-down.
  assert.deepEqual(m.pending().map(x => [x.requestID, x.gaveUp]), [['per_r', true]]);
  assert.equal(published.at(-1)[0].gaveUp, true);
  for (let i = 0; i < 2000; i++) { at += 10_000; await m.tick(); } // about 5.5 h
  assert.equal(calls, 12, 'capped at 4 rounds of 3');
  assert.equal(logs.filter(l => l.event === 'ask_timeout_reply_failed').length, 1, 'logged once');
  assert.equal(m.pending().length, 1, 'still tracked until answered or no longer listed');
});

test('0.4.8 M5: a later round succeeds after the cool-down; the deny is logged', async () => {
  let at = 0, fail = true; const logs = [], replies = [];
  const m = createParkMonitor({ now: () => at, askTimeout: 1000, log: r => logs.push(r), reject: async r => { if (fail) throw new Error('x'); replies.push(r); } });
  m.asked({ id: 'per_s', sessionID: 's', since: 0 });
  for (let i = 0; i < 20; i++) { at += 10_000; await m.tick(); }
  fail = false;
  for (let i = 0; i < 100; i++) { at += 10_000; await m.tick(); }
  assert.deepEqual(replies.map(r => r.requestID), ['per_s']);
  const denied = logs.filter(l => l.event === 'ask_timeout_denied');
  assert.equal(denied.length, 1); assert.equal(denied[0].attempt, 4);
  assert.equal(m.pending().length, 0);
});

test('0.4.8 M5: with no session directory, a failed reply through the last project is retried through the other projects', async () => {
  let at = 0; const logs = []; const t = timers();
  const right = project('/p/right'), wrong = project('/p/wrong', { fail: true });
  const m = createParkMonitor({ now: () => at, askTimeout: 1000, log: r => logs.push(r) });
  const opts = { monitor: m, setTimer: t.setTimer, clearTimer: t.clearTimer };
  const h1 = installParkYield(right.ctx, opts), h2 = installParkYield(wrong.ctx, opts); await settle();
  m.asked({ id: 'per_e', sessionID: 's_unknown', since: 0 }); // from an event: no listing directory
  at = 1000; await m.tick();
  assert.deepEqual(right.replies.map(r => `${r.requestID}:${r.decision}`), ['per_e:reject']);
  const denied = logs.find(l => l.event === 'ask_timeout_denied');
  assert.equal(denied.replyDirectoryVia, 'other_project'); assert.equal(denied.attempt, undefined, 'counted as one attempt');
  h1.stop(); h2.stop();
});

test('0.4.8 M5: a known owning project is never bypassed for another project', async () => {
  let at = 0; const t = timers();
  const owner = project('/p/own', { fail: true }), other = project('/p/other');
  const m = createParkMonitor({ now: () => at, askTimeout: 1000, sessionDirectory: async () => '/p/own' });
  const opts = { monitor: m, setTimer: t.setTimer, clearTimer: t.clearTimer };
  const h1 = installParkYield(owner.ctx, opts), h2 = installParkYield(other.ctx, opts); await settle();
  m.asked({ id: 'per_o', sessionID: 's', since: 0 });
  at = 1000; await m.tick();
  assert.deepEqual(other.replies, []);
  h1.stop(); h2.stop();
});

test('0.4.8 M4: one project whose list never resolves does not stop the monitor for the others', async () => {
  let at = 0; const logs = [], t = timers();
  const good = project('/p/good', { listed: () => good.replies.length ? [] : [{ id: 'per_h', sessionID: 'sh', action: 'bash' }] });
  const hung = { replies: [], ctx: { location: { directory: '/p/hung' }, event: { subscribe: async function* () {} },
    permission: { reply: () => new Promise(() => {}), list: () => new Promise(() => {}) } } };
  const m = createParkMonitor({ now: () => at, notifyAfter: 0, parkAfter: 500, askTimeout: 1000, callTimeoutMs: 20, log: r => logs.push(r),
    sessionDirectory: () => new Promise(() => {}) });
  const opts = { monitor: m, setTimer: t.setTimer, clearTimer: t.clearTimer };
  const h1 = installParkYield(good.ctx, opts), h2 = installParkYield(hung.ctx, opts);
  const waiterHung = m.whenParked(() => new Promise(() => {}));
  const waiterOk = m.whenParked(sid => sid === 'sh');
  await m.sweep();
  assert.deepEqual(m.pending().map(x => x.requestID), ['per_h'], 'listed by the good project although the other one hangs');
  at = 600; await m.sweep();
  const released = await Promise.race([waiterOk.promise, new Promise(r => setTimeout(() => r('timeout'), 500))]);
  assert.equal(released.requestID, 'per_h', 'a hung waiter.match does not block the release of another parent');
  at = 1000; await m.sweep();
  assert.deepEqual(good.replies.map(r => r.requestID), ['per_h'], 'listed_by project rejects');
  assert.deepEqual(logs.map(l => l.outcome), ['stalled', 'parked', 'ask_timeout_denied']);
  waiterHung.cancel(); h1.stop(); h2.stop();
});

test('0.4.8 M4: a hung reject reply times out, counts as a failed attempt and is retried', async () => {
  let at = 0, calls = 0; const logs = [];
  const m = createParkMonitor({ now: () => at, askTimeout: 1000, callTimeoutMs: 20, log: r => logs.push(r), reject: () => { calls++; return new Promise(() => {}); } });
  m.asked({ id: 'per_t', sessionID: 's', since: 0 });
  at = 1000; await m.tick();
  assert.equal(calls, 1); assert.equal(m.pending()[0].attempts, 1);
  at += 30_000; await m.tick(); assert.equal(calls, 2);
});

test('0.4.8 Low: timeout deny records carry parentSessionID from the parent lookup', async () => {
  let at = 0; const logs = [];
  const m = createParkMonitor({ now: () => at, askTimeout: 1000, log: r => logs.push(r), reject: async () => {}, parentSession: async sid => sid === 'child' ? 'root' : undefined });
  m.asked({ id: 'per_p', sessionID: 'child', since: 0 }); m.asked({ id: 'per_q', sessionID: 'root', since: 0 });
  at = 1000; await m.tick();
  assert.deepEqual(logs.filter(l => l.event === 'ask_timeout_denied').map(l => [l.requestID, l.parentSessionID]), [['per_p', 'root'], ['per_q', undefined]]);
});

test('M2: auto-approve is untouched: an ask is never approved, and asks under the timeout are never rejected', async () => {
  let at = 0; const p = project('/p/a'); const t = timers();
  const m = createParkMonitor({ now: () => at, askTimeout: ASK_TIMEOUT_MS });
  const h = installParkYield(p.ctx, { monitor: m, setTimer: t.setTimer, clearTimer: t.clearTimer });
  m.asked({ id: 'per_y', sessionID: 's', since: 0 });
  at = ASK_TIMEOUT_MS - 1; await m.sweep(); assert.equal(p.replies.length, 0);
  at = ASK_TIMEOUT_MS; await m.tick(); assert.equal(p.replies.length, 1); assert.equal(p.replies[0].decision, 'reject');
  h.stop();
});

test('M2: pending.json carries a heartbeat and is rewritten on every tick', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'asks', 'pending.json');
  const m = createParkMonitor({ publish: pendingAsksWriter({ file }) });
  await m.tick();
  const first = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(first.schemaVersion, 1); assert.deepEqual(first.asks, []); assert.equal(first.heartbeatMs, 10_000); assert.equal(first.pid, process.pid);
  fs.rmSync(file); await m.tick();
  assert.ok(fs.existsSync(file), 'written again with no change in asks');
});
