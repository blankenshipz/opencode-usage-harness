import './setup-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';
import { createOutputStore } from '../plugins/v2/context-compression.mjs';
import { compactToolText } from '../plugins/v2/result-compactor.mjs';

const source = JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ very_long_name_for_identifier: i, very_long_name_for_status: 'ready' })), null, 2);
const compacted = compactToolText(source, 'json');
const base = { sessionID: 'session', messageID: 'message', tool: 'execute', input: {} };
const MINUTE = 60 * 1000;
const LIMIT = { timeout: 20_000 };
const FILES = ['chunks.jsonl', 'metadata.json', 'original.txt'];

const temp = async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-w9-store-'));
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
const pendingOf = async directory => (await fs.readdir(directory)).filter(x => x.startsWith('.pending-'));
const lockOf = directory => path.join(directory, '.writer.lock');
const assertUnlocked = directory => assert.rejects(fs.lstat(lockOf(directory)), { code: 'ENOENT' });
const failure = code => Object.assign(new Error(code), { code });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// io whose first `method` call on the lock fails with EIO.
const leaky = (directory, method) => {
  let failed = false;
  return { ...fs,
    [method]: async (file, ...rest) => {
      if (file === lockOf(directory) && !failed) { failed = true; throw failure('EIO'); }
      return fs[method](file, ...rest);
    },
    // A pause before the lock is written, so that the write certainly changes its mtime.
    open: async (file, ...rest) => {
      const handle = await fs.open(file, ...rest);
      if (file === lockOf(directory)) {
        const write = handle.writeFile.bind(handle);
        handle.writeFile = async text => { await sleep(20); return write(text); };
      }
      return handle;
    } };
};

// Low 1 and 2: releasing the lock.
test('a lock this process failed to remove is removed by its next write', LIMIT, async t => {
  for (const method of ['lstat', 'unlink']) {
    const directory = await temp(t), options = { processIdentity: async () => 'boot:42' };
    assert.equal(await saver(directory, { ...options, io: leaky(directory, method) })('a'), 'published', method);
    assert.equal(await fs.readFile(lockOf(directory), 'utf8'), `${process.pid} boot:42`, method);
    // Another store in the same process recovers it too.
    assert.equal(await saver(directory, options)('b'), 'published', method);
    await assertUnlocked(directory);
    assert.equal((await recordsOf(directory)).length, 2, method);
  }
});
test('a leaked lock replaced by another live writer\'s lock stays', LIMIT, async t => {
  for (const method of ['lstat', 'unlink']) {
    const directory = await temp(t), lock = lockOf(directory), options = { processIdentity: async () => 'boot:42' };
    assert.equal(await saver(directory, { ...options, io: leaky(directory, method) })('a'), 'published');
    const other = `${process.ppid} boot:42`;
    await fs.writeFile(`${lock}.other`, other); await fs.rename(`${lock}.other`, lock);
    const before = await fs.lstat(lock);
    assert.equal(await saver(directory, options)('b'), 'store_busy', method);
    assert.equal(await fs.readFile(lock, 'utf8'), other);
    const after = await fs.lstat(lock);
    assert.deepEqual([after.ino, after.mtimeMs], [before.ino, before.mtimeMs]);
  }
});
test('the lock handle stays open until the lock is removed', LIMIT, async t => {
  const directory = await temp(t), lock = lockOf(directory), calls = [];
  const traced = method => async (file, ...rest) => { if (file === lock) calls.push(method); return fs[method](file, ...rest); };
  const io = { ...fs, lstat: traced('lstat'), unlink: traced('unlink'), open: async (file, ...rest) => {
    const handle = await fs.open(file, ...rest);
    if (file !== lock) return handle;
    return { stat: () => handle.stat(), writeFile: text => handle.writeFile(text), close: () => { calls.push('close'); return handle.close(); } };
  } };
  assert.equal(await saver(directory, { io })('a'), 'published');
  assert.deepEqual(calls, ['lstat', 'unlink', 'close']);
});

// Low 3: PIDs no process can have.
test('a lock with an impossible PID is unreadable, not live', LIMIT, async t => {
  const lockCase = async (content, ageMs) => {
    const directory = await temp(t), lock = lockOf(directory), at = new Date(Date.now() - ageMs);
    await fs.writeFile(lock, content); await fs.utimes(lock, at, at);
    const result = await saver(directory, { processIdentity: async () => 'boot:1' })('x');
    if (result === 'published') await assertUnlocked(directory);
    else assert.equal(await fs.readFile(lock, 'utf8'), content);
    return result;
  };
  assert.equal(await lockCase('2147483648 boot:1', 0), 'store_busy');
  assert.equal(await lockCase('2147483648 boot:1', 2 * MINUTE), 'published');
  assert.equal(await lockCase('9999999999 boot:1', 2 * MINUTE), 'published');
  assert.equal(await lockCase('2147483647 boot:1', 0), 'published'); // A valid PID, but dead.
});

// Low 4: abandoned writers.
test('an abandoned write releases its payload while the current writer is stalled', LIMIT, async t => {
  v8.setFlagsFromString('--expose-gc');
  const gc = vm.runInNewContext('gc');
  const directory = await temp(t);
  let release, enter, finished = false;
  const gate = new Promise(resolve => { release = resolve; }), entered = new Promise(resolve => { enter = resolve; });
  const alive = setInterval(() => {}, 1000); // The queue timer is unref'd and the gate is not a handle.
  t.after(() => { clearInterval(alive); release(); });
  t.mock.method(performance, 'now', () => 1000); // Frozen, so the second call queues.
  const io = { ...fs, rename: async (...args) => { enter(); await gate; return fs.rename(...args); } };
  const first = saver(directory, { io })('first').finally(() => { finished = true; });
  await entered;
  const store = createOutputStore(directory, { queueWaitMs: 20 });
  const abandon = async () => {
    const event = { ...base, id: 'second' };
    let reason;
    assert.equal(await store(event, 0, source, compacted, r => { reason = r; }), undefined);
    assert.equal(reason, 'store_busy');
    return new WeakRef(event);
  };
  const reference = await abandon();
  let cleared = false;
  for (let i = 0; i < 20 && !cleared; i++) {
    await new Promise(resolve => setImmediate(resolve));
    gc();
    cleared = reference.deref() === undefined;
  }
  assert.ok(cleared, 'the abandoned event is still reachable');
  assert.equal(finished, false);
  release();
  assert.equal(await first, 'published');
  assert.equal(await saver(directory)('later'), 'published');
});

// Low 8: duplicates without metadata.
const breakRecord = async (t, id = 'a') => {
  const directory = await temp(t);
  assert.equal(await saver(directory)(id), 'published');
  const [record] = await recordsOf(directory);
  const destination = path.join(directory, record);
  await fs.rm(path.join(destination, 'metadata.json'));
  return { directory, record, destination, inode: (await fs.lstat(destination)).ino };
};
const assertUnchanged = async ({ directory, destination, inode }) => {
  assert.equal((await fs.lstat(destination)).ino, inode);
  assert.deepEqual((await fs.readdir(destination)).sort(), ['chunks.jsonl', 'original.txt']);
  assert.equal(await fs.readFile(path.join(destination, 'original.txt'), 'utf8'), source);
  assert.deepEqual(await pendingOf(directory), []);
  await assertUnlocked(directory);
};
test('a duplicate without metadata is replaced without evicting another record', LIMIT, async t => {
  const { directory, record, destination } = await breakRecord(t);
  assert.equal(await saver(directory)('b'), 'published');
  const before = await recordsOf(directory), evicted = [];
  assert.equal(before.length, 2);
  const save = saver(directory, { maxRecords: 2, minRetentionMs: -1, onEvicted: x => evicted.push(x) });
  assert.equal(await save('a'), 'published');
  assert.deepEqual(await recordsOf(directory), before);
  assert.deepEqual(evicted, []);
  for (const name of before) assert.deepEqual((await fs.readdir(path.join(directory, name))).sort(), FILES);
  assert.equal(JSON.parse(await fs.readFile(path.join(destination, 'metadata.json'), 'utf8')).reference, record);
  assert.deepEqual(await pendingOf(directory), []);
  await assertUnlocked(directory);
  assert.equal(await save('a'), 'published'); // Now a verified duplicate.
});
test('replacing a duplicate does not follow symlinks inside it', LIMIT, async t => {
  const { directory, destination } = await breakRecord(t), outside = await temp(t);
  await fs.writeFile(path.join(outside, 'keep.txt'), 'keep');
  await fs.symlink(outside, path.join(destination, 'link'));
  assert.equal(await saver(directory)('a'), 'published');
  assert.deepEqual((await fs.readdir(destination)).sort(), FILES);
  assert.deepEqual(await fs.readdir(outside), ['keep.txt']);
  assert.equal(await fs.readFile(path.join(outside, 'keep.txt'), 'utf8'), 'keep');
  assert.deepEqual(await pendingOf(directory), []);
});
test('a skipped write leaves a duplicate without metadata unchanged', LIMIT, async t => {
  const broken = await breakRecord(t);
  assert.equal(await saver(broken.directory, { reserveBytes: Infinity })('a'), 'disk_reserve');
  await assertUnchanged(broken);
});
test('a failed replacement restores the old duplicate', LIMIT, async t => {
  for (const code of ['EIO', 'ENOTEMPTY']) {
    const broken = await breakRecord(t);
    let failed = false;
    const io = { ...fs, rename: async (from, to) => {
      if (to === broken.destination && !failed) { failed = true; throw failure(code); }
      return fs.rename(from, to);
    } };
    const save = saver(broken.directory, { io });
    if (code === 'EIO') await assert.rejects(save('a'), { code });
    else assert.equal(await save('a'), 'snapshot_conflict');
    assert.ok(failed);
    await assertUnchanged(broken);
    assert.equal(await save('a'), 'published', code); // The failure is not remembered.
  }
});
