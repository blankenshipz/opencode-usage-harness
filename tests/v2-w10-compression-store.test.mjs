import './setup-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createOutputStore } from '../plugins/v2/context-compression.mjs';
import { compactToolText } from '../plugins/v2/result-compactor.mjs';

const source = JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ very_long_name_for_identifier: i, very_long_name_for_status: 'ready' })), null, 2);
const compacted = compactToolText(source, 'json');
const base = { sessionID: 'session', messageID: 'message', tool: 'execute', input: {} };
const HOUR = 60 * 60 * 1000;
const LIMIT = { timeout: 20_000 };
const FILES = ['chunks.jsonl', 'metadata.json', 'original.txt'];
const UUID = '00000000-0000-4000-8000-000000000000';
const identity = value => ({ processIdentity: async () => value });

const temp = async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-w10-store-'));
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
const age = async (file, ms) => { const at = new Date(Date.now() - ms); await fs.utimes(file, at, at); };

// io whose first `times` calls of `method` on the lock fail with EIO, after running `onFail`.
const failingLock = (directory, method, times, onFail = async () => {}) => {
  const state = { failures: 0 };
  state.io = { ...fs, [method]: async (file, ...rest) => {
    if (file !== lockOf(directory) || state.failures >= times) return fs[method](file, ...rest);
    state.failures++;
    await onFail();
    throw failure('EIO');
  } };
  return state;
};
// io whose first `times` renames to `destination` fail with EIO.
const failingRename = (destination, times) => {
  const state = { attempts: [] };
  state.io = { ...fs, rename: async (from, to) => {
    if (to !== destination) return fs.rename(from, to);
    state.attempts.push(path.basename(from));
    if (state.attempts.length <= times) throw failure('EIO');
    return fs.rename(from, to);
  } };
  return state;
};
const publishRecord = async t => {
  const directory = await temp(t);
  assert.equal(await saver(directory)('a'), 'published');
  const [record] = await recordsOf(directory);
  const destination = path.join(directory, record);
  return { directory, record, destination, inode: (await fs.lstat(destination)).ino };
};
const breakRecord = async t => {
  const published = await publishRecord(t);
  await fs.rm(path.join(published.destination, 'metadata.json'));
  return published;
};
const assertOldChunks = async ({ destination, inode }) => {
  assert.equal((await fs.lstat(destination)).ino, inode);
  assert.deepEqual((await fs.readdir(destination)).sort(), ['chunks.jsonl', 'original.txt']);
  const chunks = (await fs.readFile(path.join(destination, 'chunks.jsonl'), 'utf8')).trim().split('\n');
  assert.equal(chunks.map(line => JSON.parse(line)).join(''), source);
};

// A1: releasing the lock.
test('one failure while releasing the lock is retried', LIMIT, async t => {
  for (const method of ['lstat', 'unlink']) {
    const directory = await temp(t), lock = failingLock(directory, method, 1);
    assert.equal(await saver(directory, { ...identity('boot:42'), io: lock.io })('a'), 'published', method);
    assert.equal(lock.failures, 1, method);
    await assertUnlocked(directory);
    assert.equal(await saver(directory, identity('boot:43'))('b'), 'published', method);
    await assertUnlocked(directory);
  }
});
test('a lock replaced between the two release attempts stays', LIMIT, async t => {
  for (const method of ['lstat', 'unlink']) {
    const directory = await temp(t), file = lockOf(directory), other = `${process.ppid} boot:42`;
    const lock = failingLock(directory, method, 1, async () => {
      await fs.writeFile(`${file}.other`, other);
      await fs.rename(`${file}.other`, file);
    });
    assert.equal(await saver(directory, { ...identity('boot:42'), io: lock.io })('a'), 'published', method);
    assert.equal(lock.failures, 1, method);
    assert.equal(await fs.readFile(file, 'utf8'), other, method);
    assert.equal(await saver(directory, identity('boot:42'))('b'), 'store_busy', method);
    assert.equal(await fs.readFile(file, 'utf8'), other, method);
  }
});
test('only the latest 64 leaked locks are remembered', { timeout: 60_000 }, async t => {
  const directories = [];
  for (let i = 0; i < 65; i++) {
    const directory = await temp(t), lock = failingLock(directory, 'unlink', Infinity);
    assert.equal(await saver(directory, { ...identity('boot:42'), io: lock.io })('a'), 'published');
    assert.equal(lock.failures, 2);
    directories.push(directory);
  }
  assert.equal(await saver(directories[0], identity('boot:42'))('b'), 'store_busy');
  assert.equal(await saver(directories[64], identity('boot:42'))('b'), 'published');
  await assertUnlocked(directories[64]);
});

// A2 and A3: a record moved aside for its replacement.
test('a failed rollback is retried', LIMIT, async t => {
  const broken = await breakRecord(t), rename = failingRename(broken.destination, 2);
  await assert.rejects(saver(broken.directory, { io: rename.io })('a'), { code: 'EIO' });
  assert.equal(rename.attempts.length, 3); // Publish, rollback, retry.
  assert.match(rename.attempts[1], new RegExp(`^\\.pending-${broken.record}-[0-9a-f-]{36}$`));
  assert.equal(rename.attempts[2], rename.attempts[1]);
  await assertOldChunks(broken);
  assert.deepEqual(await pendingOf(broken.directory), []);
  await assertUnlocked(broken.directory);
});
test('a record left aside is restored by the next write, whatever its age', LIMIT, async t => {
  for (const ageMs of [0, 2 * HOUR]) {
    const broken = await breakRecord(t), { directory, record, destination } = broken;
    const { io } = failingRename(destination, Infinity);
    await assert.rejects(saver(directory, { io })('a'), { code: 'EIO' });
    const [aside, ...rest] = await pendingOf(directory);
    assert.deepEqual(rest, []);
    assert.ok(aside.startsWith(`.pending-${record}-`));
    await age(path.join(directory, aside), ageMs);
    // It is kept while it cannot be restored.
    assert.equal(await saver(directory, { io })('b'), 'published');
    assert.deepEqual(await pendingOf(directory), [aside]);
    assert.equal(await saver(directory)('c'), 'published');
    await assertOldChunks(broken);
    assert.deepEqual(await pendingOf(directory), []);
    assert.equal((await recordsOf(directory)).length, 3);
  }
  // The same write that restores a record counts it toward the limits.
  const { directory, record, destination } = await breakRecord(t), evicted = [];
  await fs.rename(destination, path.join(directory, `.pending-${record}-${UUID}`));
  assert.equal(await saver(directory, { maxRecords: 1, onEvicted: ({ reason, count }) => evicted.push([reason, count]) })('b'), 'published');
  assert.deepEqual(evicted, [['unverifiable', 1]]);
  assert.equal((await recordsOf(directory)).length, 1);
});
test('an old moved-aside directory is removed when its record exists', LIMIT, async t => {
  const { directory, record, destination, inode } = await publishRecord(t);
  const contents = () => Promise.all(FILES.map(file => fs.readFile(path.join(destination, file), 'utf8')));
  const before = await contents(), aside = path.join(directory, `.pending-${record}-${UUID}`);
  await fs.mkdir(aside); await fs.writeFile(path.join(aside, 'original.txt'), 'old');
  assert.equal(await saver(directory)('b'), 'published');
  assert.deepEqual(await pendingOf(directory), [path.basename(aside)]); // Still under an hour old.
  await age(aside, 2 * HOUR);
  assert.equal(await saver(directory)('c'), 'published');
  assert.deepEqual(await pendingOf(directory), []);
  assert.equal((await fs.lstat(destination)).ino, inode);
  assert.deepEqual((await fs.readdir(destination)).sort(), FILES);
  assert.deepEqual(await contents(), before);
});
test('a duplicate whose metadata appears during the write is not replaced', LIMIT, async t => {
  const { directory, destination, inode } = await breakRecord(t), metadata = path.join(destination, 'metadata.json');
  let injected = 0;
  const io = { ...fs, open: async (file, ...rest) => {
    // The temporary directory is opened for sync just before the second metadata check.
    if (path.dirname(file) === directory && path.basename(file).startsWith('.pending-')) {
      injected++;
      await fs.writeFile(metadata, '{"late":true}');
    }
    return fs.open(file, ...rest);
  } };
  assert.equal(await saver(directory, { io })('a'), 'snapshot_conflict');
  assert.equal(injected, 1);
  assert.equal((await fs.lstat(destination)).ino, inode);
  assert.deepEqual((await fs.readdir(destination)).sort(), FILES);
  assert.equal(await fs.readFile(metadata, 'utf8'), '{"late":true}');
  assert.equal(await fs.readFile(path.join(destination, 'original.txt'), 'utf8'), source);
  assert.deepEqual(await pendingOf(directory), []);
  await assertUnlocked(directory);
});

// A4: a socket is an unsafe file, not a transient failure.
test('a record whose metadata is a socket is unsafe and evictable', LIMIT, async t => {
  const { directory, record, destination } = await breakRecord(t), server = net.createServer(), cwd = process.cwd();
  t.after(() => new Promise(resolve => server.close(resolve)));
  // A relative path, because socket paths are limited to about 100 bytes. Closing the server
  // unlinks the name it listened on, so that name is one that exists nowhere else.
  process.chdir(destination);
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen('harness-w10.sock', resolve); });
  } finally { process.chdir(cwd); }
  const metadata = path.join(destination, 'metadata.json');
  await fs.rename(path.join(destination, 'harness-w10.sock'), metadata);
  assert.ok((await fs.lstat(metadata)).isSocket());
  // Refused like every other unsafe artifact, instead of failing with ENXIO.
  await assert.rejects(saver(directory)('a'), error => error.code === undefined && error.message === 'unsafe cached artifact');
  const evicted = [];
  assert.equal(await saver(directory, { maxRecords: 1, onEvicted: ({ reason, count }) => evicted.push([reason, count]) })('b'), 'published');
  assert.deepEqual(evicted, [['unverifiable', 1]]);
  const records = await recordsOf(directory);
  assert.equal(records.length, 1);
  assert.notEqual(records[0], record);
});
