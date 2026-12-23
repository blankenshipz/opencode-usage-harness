import './setup-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readRegularFile } from '../plugins/v2/bounded-read.mjs';
import { createOutputStore } from '../plugins/v2/context-compression.mjs';
import { compactToolText } from '../plugins/v2/result-compactor.mjs';

const source = JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ very_long_name_for_identifier: i, very_long_name_for_status: 'ready' })), null, 2);
const compacted = compactToolText(source, 'json');
const base = { sessionID: 'session', messageID: 'message', tool: 'execute', input: {} };
const HOUR = 60 * 60 * 1000;
const LIMIT = { timeout: 20_000 }; // A blocking read fails the test instead of hanging the run.

const temp = async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-w5-store-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
};
const saver = (directory, options) => {
  const store = createOutputStore(directory, options);
  return async id => {
    let reason;
    return await store({ ...base, id }, 0, source, compacted, r => { reason = r; }) ? 'published' : reason;
  };
};
const recordsOf = async directory => (await fs.readdir(directory)).filter(x => /^[a-f0-9]{64}$/.test(x)).sort();
const seed = async (directory, name, created_ms) => {
  await fs.mkdir(path.join(directory, name));
  await fs.writeFile(path.join(directory, name, 'metadata.json'), JSON.stringify({ created_ms }));
  return name;
};
const mkfifo = file => assert.equal(spawnSync('mkfifo', [file]).status, 0);
const count = (results, value) => results.filter(x => x === value).length;

// A1: in-process writer queue.
test('concurrent saves on one store all publish', LIMIT, async t => {
  const directory = await temp(t), save = saver(directory);
  assert.deepEqual(await Promise.all(['a', 'b', 'c', 'd', 'e'].map(save)), Array(5).fill('published'));
  assert.equal((await recordsOf(directory)).length, 5);
  await assert.rejects(fs.lstat(path.join(directory, '.writer.lock')), { code: 'ENOENT' });
});
test('two stores on the same directory share one queue', LIMIT, async t => {
  const directory = await temp(t), one = saver(directory), two = saver(`${directory}/../${path.basename(directory)}`);
  assert.deepEqual(await Promise.all([one('a'), two('b'), one('c'), two('d')]), Array(4).fill('published'));
});
test('a failing writer rejects only its own caller', LIMIT, async t => {
  const directory = await temp(t);
  let failures = 1;
  const io = { ...fs, statfs: async (...args) => { if (failures-- > 0) throw new Error('statfs failed'); return fs.statfs(...args); } };
  const save = saver(directory, { io });
  const results = await Promise.allSettled([save('a'), save('b')]);
  assert.deepEqual(results.map(x => x.status).sort(), ['fulfilled', 'rejected']);
  assert.match(results.find(x => x.status === 'rejected').reason.message, /statfs failed/);
  assert.equal(results.find(x => x.status === 'fulfilled').value, 'published');
  assert.equal(await save('c'), 'published');
});
test('the queue is bounded at 32 and usable again once drained', LIMIT, async t => {
  const directory = await temp(t);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const io = { ...fs, rename: async (...args) => { await gate; return fs.rename(...args); } };
  const save = saver(directory, { io });
  let busy = 0;
  // The first writer stays in rename until the 8 calls over the limit have been turned away.
  const pending = Array.from({ length: 40 }, (_, i) => save(`call-${i}`).then(result => {
    if (result === 'store_busy' && ++busy === 8) release();
    return result;
  }));
  const results = await Promise.all(pending);
  assert.equal(count(results, 'published'), 32);
  assert.equal(count(results, 'store_busy'), 8);
  assert.equal(await save('later'), 'published');
});

// A2: bounded, no-follow reads.
test('readRegularFile accepts only a bounded regular file and always closes it', LIMIT, async t => {
  const directory = await temp(t), at = name => path.join(directory, name);
  await fs.writeFile(at('file'), 'héllo'); await fs.writeFile(at('empty'), '');
  await fs.symlink(at('file'), at('link')); await fs.mkdir(at('dir')); mkfifo(at('fifo'));
  let open = 0;
  const io = { open: async (...args) => {
    const handle = await fs.open(...args); open++;
    return { stat: () => handle.stat(), read: (...rest) => handle.read(...rest), close: () => { open--; return handle.close(); } };
  } };
  assert.equal(await readRegularFile(io, at('file'), 6), 'héllo');
  assert.equal(await readRegularFile(io, at('empty'), 6), '');
  await assert.rejects(readRegularFile(io, at('file'), 5), { code: 'EUNSAFE' });
  await assert.rejects(readRegularFile(io, at('link'), 100), { code: 'ELOOP' });
  await assert.rejects(readRegularFile(io, at('fifo'), 100), { code: 'EUNSAFE' });
  await assert.rejects(readRegularFile(io, at('dir'), 100), { code: 'EUNSAFE' });
  await assert.rejects(readRegularFile(io, at('missing'), 100), { code: 'ENOENT' });
  assert.equal(open, 0);
});
test('readRegularFile rejects a file that grows after fstat and joins short reads', LIMIT, async t => {
  const file = path.join(await temp(t), 'file');
  await fs.writeFile(file, 'abcdef');
  const wrap = overrides => ({ open: async (...args) => {
    const handle = await fs.open(...args);
    return { stat: () => handle.stat(), read: (...rest) => handle.read(...rest), close: () => handle.close(), ...overrides(handle) };
  } });
  const short = wrap(handle => ({ read: (buffer, offset, length, position) => handle.read(buffer, offset, Math.min(length, 2), position) }));
  assert.equal(await readRegularFile(short, file, 100), 'abcdef');
  const growing = wrap(handle => ({ stat: async () => { const stat = await handle.stat(); await fs.appendFile(file, 'more'); return stat; } }));
  await assert.rejects(readRegularFile(growing, file, 100), { code: 'EUNSAFE' });
});
test('a record with unsafe metadata neither blocks the write nor survives a full store', LIMIT, async t => {
  const now = Date.now(), valid = JSON.stringify({ created_ms: now });
  const cases = {
    fifo: async file => mkfifo(file),
    symlink: async (file, outside) => { await fs.writeFile(outside, valid); await fs.symlink(outside, file); },
    oversize: async file => fs.writeFile(file, valid.padEnd(5000)),
  };
  for (const [name, make] of Object.entries(cases)) {
    const directory = await temp(t), outside = path.join(await temp(t), 'metadata.json');
    const week = await seed(directory, 'a'.repeat(64), now - 9 * 24 * HOUR), bad = 'b'.repeat(64);
    await fs.mkdir(path.join(directory, bad)); await make(path.join(directory, bad, 'metadata.json'), outside);
    assert.equal(await saver(directory, { maxRecords: 2, now: () => now })('new'), 'published', name);
    const left = await recordsOf(directory);
    assert.ok(left.includes(week) && !left.includes(bad), name);
    if (name === 'symlink') assert.equal(await fs.readFile(outside, 'utf8'), valid); // Only the link is removed.
  }
});
test('a duplicate save refuses unsafe snapshot files without hanging', LIMIT, async t => {
  for (const [name, replace] of [['original.txt', mkfifo], ['metadata.json', mkfifo], ['chunks.jsonl', mkfifo], ['metadata.json', file => fs.writeFile(file, ' '.repeat(5000))]]) {
    const directory = await temp(t), save = saver(directory);
    assert.equal(await save('a'), 'published');
    assert.equal(await save('a'), 'published'); // An intact snapshot is reused.
    const [record] = await recordsOf(directory), file = path.join(directory, record, name);
    await fs.rm(file); await replace(file);
    await assert.rejects(save('a'), /unsafe cached artifact/, name);
    assert.equal(await save('b'), 'published', name);
  }
});

// A3: cold scan outside the lock.
test('the first write reads existing records before it takes the lock, at most 8 at a time', LIMIT, async t => {
  const directory = await temp(t), now = Date.now(), lock = path.join(directory, '.writer.lock'), calls = [];
  for (let i = 0; i < 50; i++) await seed(directory, i.toString(16).padStart(64, '0'), now);
  const seeded = file => path.relative(directory, String(file)).startsWith('0'.repeat(60));
  let active = 0, peak = 0;
  const traced = method => async (file, ...rest) => {
    if (file === lock) calls.push(`lock:${method}`);
    if (!seeded(file)) return fs[method](file, ...rest);
    calls.push('record'); peak = Math.max(peak, ++active);
    try { return await fs[method](file, ...rest); } finally { active--; }
  };
  const io = { ...fs, lstat: traced('lstat'), open: traced('open'), readdir: traced('readdir'), unlink: traced('unlink') };
  assert.equal(await saver(directory, { io, now: () => now })('new'), 'published');
  const from = calls.indexOf('lock:open'), to = calls.indexOf('lock:unlink');
  assert.ok(from > 0 && to > from);
  assert.equal(count(calls.slice(0, from), 'record'), 150);
  assert.deepEqual(calls.slice(from, to).filter(x => x === 'record'), []);
  assert.ok(peak > 1 && peak <= 8, `peak ${peak}`);
});
test('a record removed after the early scan is not counted', LIMIT, async t => {
  const directory = await temp(t), now = Date.now(), gone = await seed(directory, 'a'.repeat(64), now);
  const lock = path.join(directory, '.writer.lock');
  let warmed = false;
  const io = { ...fs, open: async (file, ...rest) => {
    if (file === path.join(directory, gone, 'metadata.json')) warmed = true;
    if (file === lock) { assert.ok(warmed); await fs.rm(path.join(directory, gone), { recursive: true, force: true }); }
    return fs.open(file, ...rest);
  } };
  assert.equal(await saver(directory, { io, maxRecords: 1, now: () => now })('new'), 'published');
});
test('a failure during the early scan is retried under the lock', LIMIT, async t => {
  const now = Date.now(), name = 'a'.repeat(64);
  for (const method of ['open', 'readdir']) {
    const directory = await temp(t), old = await seed(directory, name, now - 2 * HOUR);
    const target = method === 'open' ? path.join(directory, old, 'metadata.json') : directory;
    let calls = 0;
    const io = { ...fs, [method]: async (file, ...rest) => {
      if (file === target && calls++ === 0) throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
      return fs[method](file, ...rest);
    } };
    // Evicting the record requires its age, so publishing proves the second read succeeded.
    assert.equal(await saver(directory, { io, maxRecords: 1, now: () => now })('new'), 'published', method);
    assert.equal(calls, 2, method);
    assert.ok(!(await recordsOf(directory)).includes(old), method);
  }
});

// A4: projected_digest.
test('metadata binds a record to the exact projected text', LIMIT, async t => {
  const directory = await temp(t);
  const text = await createOutputStore(directory)({ ...base, id: 'a' }, 0, source, compacted);
  const [record] = await recordsOf(directory);
  const raw = await fs.readFile(path.join(directory, record, 'metadata.json'), 'utf8');
  assert.equal(JSON.parse(raw).projected_digest, crypto.createHash('sha256').update(text).digest('hex'));
  assert.equal(JSON.parse(raw).projected_chars, text.length);
  assert.ok(Buffer.byteLength(raw) < 4096);
});
