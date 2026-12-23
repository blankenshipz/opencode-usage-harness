// dec10 item 5 (a3 M5): shared size-capped telemetry append.
import './setup-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendTelemetry, appendTelemetrySync, telemetryMaxBytes, TELEMETRY_MAX_BYTES } from '../plugins/v2/telemetry-append.mjs';
import { logQuotaSample } from '../plugins/v2/quota-throttle.mjs';
import { parkLogger } from '../plugins/v2/park-yield.mjs';
import { installExecutionTiming } from '../plugins/v2/execution-timing.mjs';

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dec10-append-'));
const mode = file => fs.statSync(file).mode & 0o777;

test('dec10 #5: default cap is 8 MiB and the environment can override it', () => {
  assert.equal(TELEMETRY_MAX_BYTES, 8 * 1024 * 1024);
  assert.equal(telemetryMaxBytes({}), TELEMETRY_MAX_BYTES);
  assert.equal(telemetryMaxBytes({ HARNESS_TELEMETRY_MAX_BYTES: '4096' }), 4096);
  assert.equal(telemetryMaxBytes({ HARNESS_TELEMETRY_MAX_BYTES: 'x' }), TELEMETRY_MAX_BYTES);
});

test('dec10 #5: sync append creates 0600, rotates to .1 at the cap and keeps one older file', () => {
  const dir = temp(), file = path.join(dir, 'sub', 'a.jsonl');
  appendTelemetrySync(file, { n: 0 }, { maxBytes: 64 });
  assert.equal(mode(file), 0o600); assert.equal(mode(path.dirname(file)), 0o700);
  for (let n = 1; n < 10; n++) appendTelemetrySync(file, { n }, { maxBytes: 64 });
  assert.ok(fs.statSync(file).size <= 64);
  assert.ok(fs.existsSync(`${file}.1`));
  assert.ok(!fs.existsSync(`${file}.2`));
  const all = [...fs.readFileSync(`${file}.1`, 'utf8').trim().split('\n'), ...fs.readFileSync(file, 'utf8').trim().split('\n')].map(l => JSON.parse(l).n);
  assert.deepEqual(all, all.slice().sort((a, b) => a - b)); assert.equal(all.at(-1), 9);
  // An existing 0644 file is tightened on the next append.
  fs.chmodSync(file, 0o644); appendTelemetrySync(file, { n: 10 }, { maxBytes: 1 << 20 }); assert.equal(mode(file), 0o600);
});

test('dec10 #5: async append rotates the same way; an io without stat/rename just appends', async () => {
  const dir = temp(), file = path.join(dir, 'b.jsonl');
  for (let n = 0; n < 10; n++) await appendTelemetry(file, [{ n }, { n: n + 0.5 }], { maxBytes: 80 });
  assert.ok(fs.existsSync(`${file}.1`)); assert.ok(fs.statSync(file).size <= 80); assert.equal(mode(file), 0o600);
  const writes = [];
  await appendTelemetry('/x/c.jsonl', { a: 1 }, { io: { mkdir: async () => {}, appendFile: async (f, t) => writes.push([f, t]) } });
  assert.deepEqual(writes, [['/x/c.jsonl', '{"a":1}\n']]);
});

test('dec10 #5: quota-throttle rows are written 0600 and rotate', () => {
  const dir = temp(), file = path.join(dir, 'quota-throttle.jsonl');
  logQuotaSample({ anthropic: 'normal' }, undefined, { now: Date.parse('2026-12-10T10:00:00Z'), file, reason: 'read_failed' });
  assert.equal(mode(file), 0o600);
  fs.writeFileSync(file, 'x'.repeat(TELEMETRY_MAX_BYTES), { mode: 0o600 });
  logQuotaSample({ anthropic: 'normal' }, undefined, { now: Date.parse('2026-12-10T10:01:00Z'), file, reason: 'read_failed' });
  assert.equal(fs.statSync(`${file}.1`).size, TELEMETRY_MAX_BYTES);
  assert.match(fs.readFileSync(file, 'utf8'), /read_failed/);
});

test('dec10 #5: permission-park log rotates at the cap', () => {
  const dir = temp(), file = path.join(dir, 'permission-park.jsonl');
  fs.writeFileSync(file, 'x'.repeat(TELEMETRY_MAX_BYTES), { mode: 0o600 });
  parkLogger({ file })({ event: 'parked', requestID: 'req-dec10-rot', sessionID: 's' });
  assert.ok(fs.existsSync(`${file}.1`));
  assert.match(fs.readFileSync(file, 'utf8'), /req-dec10-rot/);
});

test('dec10 #5: execution-timing batches go through the capped append', async () => {
  const dir = temp(), file = path.join(dir, 'execution-timing.jsonl');
  const events = [];
  let wake;
  const stream = { subscribe: () => ({ async *[Symbol.asyncIterator]() { while (true) { if (events.length) yield events.shift(); else await new Promise(r => { wake = r; }); } } }) };
  fs.writeFileSync(file, 'y'.repeat(200), { mode: 0o600 });
  const stop = installExecutionTiming({ event: stream }, { file, flushMs: 0, maxBytes: 100 });
  events.push({ id: 'dec10-e1', type: 'session.step.started', created: 1, data: { sessionID: 's1', assistantMessageID: 'm1' } }); wake?.();
  for (let i = 0; i < 50 && !fs.existsSync(`${file}.1`); i++) await new Promise(r => setTimeout(r, 10));
  stop?.();
  assert.ok(fs.existsSync(`${file}.1`), 'old file rotated');
  assert.match(fs.readFileSync(file, 'utf8'), /s1/);
});
