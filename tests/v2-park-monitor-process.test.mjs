// 0.4.7 (M2): one park monitor per process across plugin instances and release reloads.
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
  assert.equal(PARK_MONITOR_KEY.description, 'opencode-usage-harness.park-monitor.v1');
});

test('M2: two instances plus a reload share one timer, one reject per ask, from the owning directory only', async () => {
  let at = 0; const t = timers();
  const sessions = { sa: '/p/a', sb: '/p/b/sub' };
  const logs = [];
  const m = createParkMonitor({ now: () => at, askTimeout: ASK_TIMEOUT_MS, log: r => logs.push(r), sessionDirectory: async sid => sessions[sid] });
  const a = project('/p/a'), b = project('/p/b'), b2 = project('/p/b');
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

test('M2: 200 ticks on a reject that keeps failing give 3 attempts and one log line', async () => {
  let at = 0, calls = 0; const logs = [];
  const m = createParkMonitor({ now: () => at, askTimeout: 1000, log: r => logs.push(r), reject: async () => { calls++; throw new Error('x'); } });
  m.asked({ id: 'per_r', sessionID: 's', since: 0 });
  for (let i = 0; i < 200; i++) { at += 10_000; await m.tick(); }
  assert.equal(calls, 3); assert.equal(logs.filter(l => l.event === 'ask_timeout_reply_failed').length, 1); assert.equal(m.pending().length, 0);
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
