import './setup-isolation.mjs';
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const { windowBurn, windowKey, resetBurnSamples } = await import('../plugins/v2/burn-pacing.mjs');
const { quotaPace } = await import('../plugins/v2/dispatch-routing.mjs');
const { installQuotaSampler } = await import('../plugins/v2/quota-throttle.mjs');
const { readBurnSamples, sanitizeBurnEntries, mergeBurnEntries } = await import('../plugins/v2/burn-sample-store.mjs');
const { statePath } = await import('../plugins/v2/paths.mjs');

const MIN = 60_000, H = 60 * MIN, t0 = Date.parse('2026-11-20T09:00:00Z'), resets = t0 + 99 * H;
const file = statePath('burn-pacing', 'samples.json'), directory = path.dirname(file);
const weekly = (used, extra) => ({ scope: 'account', used_percent: used, duration_minutes: 10080, resets_at: new Date(resets).toISOString(), pace_delta: 0, ...extra });
const flush = () => new Promise(resolve => setImmediate(resolve));
const restart = () => resetBurnSamples({ reload: true });
const saved = () => JSON.parse(fs.readFileSync(file, 'utf8'));
const entry = (key, list, extra) => ({ key, resets, list, ...extra });
const put = (value, mode = 0o600) => {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), { mode });
  fs.chmodSync(file, mode);
};

beforeEach(() => { fs.rmSync(directory, { recursive: true, force: true }); delete process.env.HARNESS_BURN_PERSIST; resetBurnSamples(); });

// Persistence cannot be switched off again in a process, so this test stays first.
test('nothing is written before a sampler is installed; installing one without a reader does not enable it', async () => {
  installQuotaSampler({}, {});
  windowBurn('anthropic', weekly(40), t0); await flush();
  assert.equal(fs.existsSync(directory), false);
  installQuotaSampler({}, { read: async () => ({}), setTimer: () => ({}), clearTimer: () => {} }).stop();
  windowBurn('anthropic', weekly(41), t0 + 10 * MIN); await flush();
  assert.equal(saved().entries[0].list.length, 2);
});

test('a caller-supplied store never touches the file', async () => {
  windowBurn('anthropic', weekly(40), t0, new Map()); await flush();
  assert.equal(fs.existsSync(directory), false);
});

test('the trailing burn is known on the first call after a restart, and HARNESS_BURN_PERSIST=off disables it', async () => {
  windowBurn('anthropic', weekly(40), t0);
  windowBurn('anthropic', weekly(42), t0 + 40 * MIN); await flush();
  restart();
  assert.equal(windowBurn('anthropic', weekly(42.1), t0 + 42 * MIN).ahead, true);
  await flush();
  const before = fs.readFileSync(file, 'utf8');
  process.env.HARNESS_BURN_PERSIST = 'off';
  restart();
  assert.equal(windowBurn('anthropic', weekly(42.5), t0 + 45 * MIN), undefined);
  await flush();
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'off does not save either');
});

test('quotaPace is ahead straight after a restart', async () => {
  const pace = (used, at) => quotaPace({ pools: { anthropic: { checked_at: new Date(at).toISOString(), windows: [weekly(used)] } } }, at, 'anthropic');
  assert.equal(pace(40, t0), 'normal');
  pace(42, t0 + 40 * MIN); await flush();
  resetBurnSamples();
  assert.equal(pace(42.1, t0 + 42 * MIN), 'normal', 'without the file the burst is invisible');
  fs.writeFileSync(file, JSON.stringify({ version: 1, entries: [entry(windowKey('anthropic', weekly(0)), [{ at: t0, used: 40 }])] }));
  restart();
  assert.equal(pace(42.1, t0 + 42 * MIN), 'ahead');
  await flush();
});

test('unusable files are ignored and the next save replaces them with a private one', async () => {
  const good = { version: 1, entries: [entry(windowKey('anthropic', weekly(0)), [{ at: t0 - H, used: 10 }])] };
  const target = path.join(path.dirname(directory), 'link-target.json');
  fs.writeFileSync(target, JSON.stringify(good), { mode: 0o600 });
  const cases = {
    garbage: () => put('{nope'),
    array: () => put([]),
    null: () => put('null'),
    version: () => put({ ...good, version: 2 }),
    'bad entries': () => put({ version: 1, entries: [null, 7, { key: 1 }, entry('k', 'x'), entry('k', [null, {}, { at: t0, used: 101 }]), entry('x'.repeat(513), [{ at: t0, used: 1 }])] }),
    oversized: () => put(JSON.stringify(good) + ' '.repeat(600 * 1024)),
    'group-readable': () => put(good, 0o644),
    symlink: () => { put(''); fs.rmSync(file); fs.symlinkSync(target, file); },
  };
  for (const [name, prepare] of Object.entries(cases)) {
    prepare(); restart();
    assert.equal(windowBurn('anthropic', weekly(40), t0), undefined, name);
    await flush();
    const stat = fs.lstatSync(file);
    assert.ok(stat.isFile(), name);
    assert.equal(stat.mode & 0o777, 0o600, name);
    assert.deepEqual(saved().entries.map(e => e.list), [[{ at: t0, used: 40 }]], name);
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), good, 'symlink target unchanged');
  put(good); // the same content is accepted from a regular private file
  assert.equal(readBurnSamples(file, t0).length, 1);
});

test('old and future samples, and windows past their reset, are dropped at load', () => {
  put({ version: 1, entries: [
    entry('mixed', [{ at: t0 + H, used: 9 }, { at: t0 - MIN, used: 6 }, { at: t0 - 4 * H, used: 1 }, { at: t0 - H, used: 5 }]),
    entry('old', [{ at: t0 - 4 * H, used: 1 }]),
    entry('reset', [{ at: t0 - MIN, used: 1 }], { resets: t0 - 1 }),
  ] });
  assert.deepEqual(readBurnSamples(file, t0), [entry('mixed', [{ at: t0 - H, used: 5 }, { at: t0 - MIN, used: 6 }])]);
  assert.deepEqual(sanitizeBurnEntries([entry('drop', [60, 61, 2, 3].map((used, i) => ({ at: t0 - (9 - i) * MIN, used })))], t0)[0].list.map(s => s.used), [2, 3]);
});

test('file size is bounded, the directory is private and no temporary file is left', async () => {
  for (let i = 0; i < 70; i++) windowBurn('openai', weekly(10, { name: `w${i}` }), t0 + i * 1000);
  await flush();
  assert.equal(saved().entries.length, 64);
  assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(directory), ['samples.json']);
  const many = Array.from({ length: 200 }, (_, i) => ({ at: t0 - (199 - i) * 1000, used: 10 }));
  assert.deepEqual(sanitizeBurnEntries([entry('many', many)], t0)[0].list, many.slice(-96));
  // Own windows win the slots even when another process sampled more recently.
  const group = (prefix, at) => Array.from({ length: 40 }, (_, i) => entry(`${prefix}${i}`, [{ at, used: 1 }]));
  const merged = mergeBurnEntries(group('own', t0 - H), group('disk', t0), t0);
  assert.equal(merged.length, 64);
  assert.equal(merged.filter(e => e.key.startsWith('own')).length, 40);
});

test('a window written by another process after load survives the next save', async () => {
  windowBurn('anthropic', weekly(40), t0); await flush();
  const foreign = entry('other-provider', [{ at: t0, used: 7 }]);
  put({ version: 1, entries: [...saved().entries, foreign] });
  windowBurn('anthropic', weekly(41), t0 + 10 * MIN); await flush();
  const { entries } = saved();
  assert.equal(entries.length, 2);
  assert.deepEqual(entries.find(e => e.key === foreign.key), foreign);
  assert.equal(entries.find(e => e.key !== foreign.key).list.length, 2);
});

test('a save makes the directory private and removes only stale temporary files of this store', async () => {
  fs.mkdirSync(directory, { recursive: true });
  fs.chmodSync(directory, 0o755);
  const temp = (pid, base = 'samples.json') => `.${base}.${pid}.${crypto.randomUUID()}.tmp`;
  const stale = temp(1), fresh = temp(2), foreign = temp(3, 'samplesXjson'), old = new Date(Date.now() - 11 * MIN);
  for (const name of [stale, fresh, foreign]) fs.writeFileSync(path.join(directory, name), '');
  for (const name of [stale, foreign]) fs.utimesSync(path.join(directory, name), old, old);
  windowBurn('anthropic', weekly(40), t0); await flush();
  assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(directory).sort(), [fresh, foreign, 'samples.json'].sort());
});

test('equal-label windows told apart by their reset stay separate across a restart', async () => {
  const later = used => weekly(used, { resets_at: new Date(resets + 2 * H).toISOString() });
  windowBurn('anthropic', weekly(40), t0); windowBurn('anthropic', later(10), t0);
  windowBurn('anthropic', weekly(42), t0 + 40 * MIN); windowBurn('anthropic', later(10), t0 + 40 * MIN); await flush();
  assert.equal(saved().entries.length, 2);
  restart();
  assert.equal(windowBurn('anthropic', later(10), t0 + 42 * MIN).ratePerHour, 0);
  assert.equal(windowBurn('anthropic', weekly(42), t0 + 42 * MIN).ahead, true);
  await flush();
  assert.deepEqual(saved().entries.map(e => [e.resets, e.list.map(s => s.used)]).sort((a, b) => a[0] - b[0]),
    [[resets, [40, 42, 42]], [resets + 2 * H, [10, 10, 10]]]);
});

test('two processes saving the same file leave one valid file and no temporary file', async () => {
  // Each child reports its first write, then keeps writing until its peer has reported too, and then
  // writes 50 more times. So the first one to finish did its last 50 writes while the other was still running.
  const code = `
    const fs = await import('node:fs'), path = await import('node:path');
    const [, store, file, key, peer, markers] = process.argv;
    const { writeBurnSamples } = await import(store);
    const write = () => writeBurnSamples(file, [{ key, resets: ${resets}, list: [{ at: ${t0}, used: 40 }] }]);
    write();
    fs.writeFileSync(path.join(markers, key), '');
    const deadline = Date.now() + 30_000;
    while (!fs.existsSync(path.join(markers, peer))) {
      if (Date.now() > deadline) process.exit(2);
      write();
    }
    for (let i = 0; i < 50; i++) write();`;
  const store = new URL('../plugins/v2/burn-sample-store.mjs', import.meta.url).href;
  const markers = fs.mkdtempSync(path.join(os.tmpdir(), 'burn-writers-'));
  try {
    // A failed spawn stops the other writer and resolves, so both are over before the markers are removed.
    const children = [];
    const statuses = await Promise.all([['a', 'b'], ['b', 'a']].map(([key, peer]) => new Promise(resolve => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', code, store, file, key, peer, markers], { stdio: ['ignore', 'ignore', 'inherit'] });
      children.push(child);
      child.once('error', error => { for (const each of children) each.kill(); resolve(error.message); });
      child.once('close', resolve);
    })));
    assert.deepEqual(statuses, [0, 0]);
  } finally { fs.rmSync(markers, { recursive: true, force: true }); }
  const entries = readBurnSamples(file, t0);
  assert.equal(entries.length, 1);
  assert.ok(['a', 'b'].includes(entries[0].key));
  assert.deepEqual(fs.readdirSync(directory), ['samples.json']);
});

// 40 -> 42 over 40 minutes, saved; then a restart unless told otherwise.
async function burst({ restarted = true } = {}) {
  windowBurn('anthropic', weekly(40), t0);
  windowBurn('anthropic', weekly(42), t0 + 40 * MIN); await flush();
  if (restarted) restart();
}

test('restored samples are dropped when the first reading jumps implausibly (another account)', async () => {
  await burst();
  const at = t0 + 45 * MIN;
  assert.equal(windowBurn('anthropic', weekly(60), at), undefined);
  assert.equal(windowBurn('anthropic', weekly(60), at), undefined, 'a second call at the same time agrees');
  await flush();
  assert.deepEqual(saved().entries, [entry(windowKey('anthropic', weekly(0)), [{ at, used: 60 }])], 'only the new sample, and no in-memory flag, is saved');
  assert.equal(windowBurn('anthropic', weekly(61), at + 30 * MIN).ratePerHour, 2, 'the guard warms up again from the new reading');
  await flush();
});

test('a plausible rise after a restart keeps the restored samples', async () => {
  await burst();
  const burn = windowBurn('anthropic', weekly(43), t0 + 45 * MIN);
  assert.equal(burn.ahead, true);
  assert.equal(burn.ratePerHour, 4, 'measured from the restored first sample');
  await flush();
});

test('the allowed rise grows with the downtime', async () => {
  for (const [used, kept] of [[52, true], [55, false]]) { // 2 h: up to 12 points
    fs.rmSync(directory, { recursive: true, force: true }); resetBurnSamples();
    await burst();
    assert.equal(windowBurn('anthropic', weekly(used), t0 + 40 * MIN + 2 * H) !== undefined, kept, String(used));
    await flush();
  }
});

test('the jump rule applies only to the first reading after a restart', async () => {
  await burst({ restarted: false });
  assert.equal(windowBurn('anthropic', weekly(60), t0 + 45 * MIN).ahead, true, 'no restart');
  await flush();
  restart();
  windowBurn('anthropic', weekly(60), t0 + 47 * MIN);
  assert.equal(windowBurn('anthropic', weekly(75), t0 + 50 * MIN).ahead, true, 'second reading after a restart');
  await flush();
});

test('a reset during the downtime clears the restored samples', async () => {
  windowBurn('anthropic', weekly(58), t0);
  windowBurn('anthropic', weekly(60), t0 + 40 * MIN); await flush();
  restart();
  assert.equal(windowBurn('anthropic', weekly(3), t0 + 80 * MIN), undefined);
  await flush();
});
