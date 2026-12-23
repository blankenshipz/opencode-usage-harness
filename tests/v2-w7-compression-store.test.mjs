import './setup-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createOutputStore } from '../plugins/v2/context-compression.mjs';
import { compactToolText } from '../plugins/v2/result-compactor.mjs';

const source = JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ very_long_name_for_identifier: i, very_long_name_for_status: 'ready' })), null, 2);
const compacted = compactToolText(source, 'json');
const base = { sessionID: 'session', messageID: 'message', tool: 'execute', input: {} };
const MINUTE = 60 * 1000, HOUR = 60 * MINUTE;
const LIMIT = { timeout: 20_000 }; // A blocking read fails the test instead of hanging the run.

const temp = async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-w7-store-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
};
const saver = (directory, options, event = {}) => {
  const store = createOutputStore(directory, options);
  return async id => {
    let reason;
    return await store({ ...base, id, ...event }, 0, source, compacted, r => { reason = r; }) ? 'published' : reason;
  };
};
const recordsOf = async directory => (await fs.readdir(directory)).filter(x => /^[a-f0-9]{64}$/.test(x)).sort();
const pendingOf = async directory => (await fs.readdir(directory)).filter(x => x.startsWith('.pending-'));
const seed = async (directory, name, created_ms) => {
  await fs.mkdir(path.join(directory, name));
  await fs.writeFile(path.join(directory, name, 'metadata.json'), JSON.stringify({ created_ms }));
  return name;
};
const lockOf = directory => path.join(directory, '.writer.lock');
const assertUnlocked = (directory, message) => assert.rejects(fs.lstat(lockOf(directory)), { code: 'ENOENT' }, message);
// io whose rename waits for release(); `entered` resolves once a writer is waiting there.
const gated = t => {
  let release, enter;
  const gate = new Promise(resolve => { release = resolve; }), entered = new Promise(resolve => { enter = resolve; });
  const alive = setInterval(() => {}, 1000); // The queue timer is unref'd and the gate is not a handle.
  t.after(() => { clearInterval(alive); release(); });
  return { release, entered, io: { ...fs, rename: async (...args) => { enter(); await gate; return fs.rename(...args); } } };
};
// The queue's clock, advanced by hand so that a slow machine does not change which path is tested.
const clock = t => {
  let value = 1000;
  t.mock.method(performance, 'now', () => value);
  return { advance: ms => { value += ms; } };
};
const lockCounter = directory => {
  const counter = { opens: 0 };
  counter.io = { ...fs, open: async (file, ...rest) => { if (file === lockOf(directory)) counter.opens++; return fs.open(file, ...rest); } };
  return counter;
};

// A1: metadata size cap.
test('metadata too large to read back is refused before anything is evicted or written', LIMIT, async t => {
  const directory = await temp(t), now = Date.now(), old = await seed(directory, 'a'.repeat(64), now - 2 * HOUR);
  const options = { maxRecords: 1, now: () => now };
  assert.equal(await saver(directory, options, { sessionID: 's'.repeat(4000) })('big'), 'metadata_over_budget');
  assert.deepEqual(await fs.readdir(directory), [old]);
  assert.equal(await saver(directory, options, { sessionID: 's'.repeat(3000) })('fits'), 'published');
  const [record, ...rest] = await recordsOf(directory);
  assert.ok(record !== old && rest.length === 0); // The seeded record was evictable all along.
  assert.ok((await fs.stat(path.join(directory, record, 'metadata.json'))).size <= 4096);
});
test('a missing session ID still publishes', LIMIT, async t => {
  assert.equal(await saver(await temp(t), {}, { sessionID: undefined })('a'), 'published');
});

// A2: bounded queue wait.
test('a writer whose turn does not come in time is busy and never runs', LIMIT, async t => {
  const directory = await temp(t), gate = gated(t), counter = lockCounter(directory);
  clock(t); // Frozen, so the call queues instead of being turned away at once.
  const first = saver(directory, { io: gate.io })('first');
  await gate.entered;
  assert.equal(await saver(directory, { io: counter.io, queueWaitMs: 20 })('second'), 'store_busy');
  gate.release();
  assert.equal(await first, 'published');
  assert.equal(await saver(directory)('later'), 'published'); // Queued behind the abandoned job.
  assert.equal(counter.opens, 0);
  assert.equal((await recordsOf(directory)).length, 2);
});
test('a call behind a stalled writer is turned away without waiting', LIMIT, async t => {
  const directory = await temp(t), gate = gated(t), counter = lockCounter(directory), time = clock(t);
  const first = saver(directory, { io: gate.io })('first');
  await gate.entered;
  time.advance(60_001);
  // Waiting the full minute would exceed the test timeout.
  const save = saver(directory, { io: counter.io, queueWaitMs: 60_000 });
  assert.equal(await save('second'), 'store_busy');
  assert.equal(counter.opens, 0);
  gate.release();
  assert.equal(await first, 'published'); // Running this long did not time it out.
  assert.equal(await save('later'), 'published');
});
test('a queued writer reports its own skip reason', LIMIT, async t => {
  const directory = await temp(t), gate = gated(t), counter = lockCounter(directory);
  const first = saver(directory, { io: gate.io })('first');
  await gate.entered;
  const second = saver(directory, { io: counter.io, reserveBytes: Infinity, queueWaitMs: 15_000 })('second');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(counter.opens, 0); // Still queued.
  gate.release();
  assert.deepEqual(await Promise.all([first, second]), ['published', 'disk_reserve']);
  assert.equal(await saver(directory)('later'), 'published');
});
test('abandoned writers give up their queue slot exactly once', LIMIT, async t => {
  const directory = await temp(t), gate = gated(t);
  clock(t);
  const first = saver(directory, { io: gate.io })('first');
  await gate.entered;
  const impatient = saver(directory, { queueWaitMs: 20 }), patient = saver(directory, { queueWaitMs: 15_000 });
  const ids = prefix => Array.from({ length: 31 }, (_, i) => `${prefix}-${i}`);
  assert.deepEqual(await Promise.all(ids('gone').map(impatient)), Array(31).fill('store_busy'));
  // 31 slots are free again, and no more: of 32 further calls exactly one is turned away.
  let busy = 0;
  const waiting = [...ids('kept'), 'extra'].map(id => patient(id).then(result => {
    if (result === 'store_busy' && ++busy === 1) gate.release();
    return result;
  }));
  assert.deepEqual((await Promise.all(waiting)).sort(), [...Array(31).fill('published'), 'store_busy']);
  assert.equal(await first, 'published');
  assert.equal((await recordsOf(directory)).length, 32);
});

// A3: one queue per real directory.
test('stores reaching one directory through a symlinked parent share a queue', LIMIT, async t => {
  const root = await temp(t);
  await fs.mkdir(path.join(root, 'real')); await fs.symlink(path.join(root, 'real'), path.join(root, 'link'));
  const linked = path.join(root, 'link', 'store');
  const one = saver(linked, { queueWaitMs: 15_000 }), two = saver(path.join(root, 'real', 'store'), { queueWaitMs: 15_000 });
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) => [one(`one-${i}`), two(`two-${i}`)]).flat());
  assert.deepEqual(results, Array(20).fill('published'));
  // The marker keeps the caller's path.
  const text = await createOutputStore(linked)({ ...base, id: 'marker' }, 0, source, compacted);
  assert.ok(text.includes(`native read ${linked}/`));
});

// A4: stale lock detection.
const lockCase = async (t, content, ageMs, options) => {
  const directory = await temp(t), at = new Date(Date.now() - ageMs);
  await fs.writeFile(lockOf(directory), content); await fs.utimes(lockOf(directory), at, at);
  const result = await saver(directory, options)('x');
  if (result === 'published') await assertUnlocked(directory);
  else assert.equal(await fs.readFile(lockOf(directory), 'utf8'), content);
  return result;
};
test('a live PID is stale only with another identity, or without one after 15 minutes', LIMIT, async t => {
  const known = { processIdentity: async () => 'boot:42' }, unknown = { processIdentity: async () => undefined };
  for (const pid of [process.ppid, process.pid]) {
    assert.equal(await lockCase(t, `${pid} boot:41`, 0, known), 'published');
    assert.equal(await lockCase(t, `${pid} boot:42`, 20 * MINUTE, known), 'store_busy');
    assert.equal(await lockCase(t, `${pid} boot:41`, 20 * MINUTE, unknown), 'store_busy');
    assert.equal(await lockCase(t, String(pid), 2 * MINUTE, known), 'store_busy');
    assert.equal(await lockCase(t, String(pid), 20 * MINUTE, known), 'published');
  }
});
test('a dead PID is stale whatever its identity', LIMIT, async t => {
  const dead = spawnSync(process.execPath, ['--eval', '']).pid;
  assert.equal(await lockCase(t, `${dead} boot:42`, 0, { processIdentity: async () => 'boot:42' }), 'published');
});
test('an oversized lock is unparseable: busy while fresh, removed later', LIMIT, async t => {
  assert.equal(await lockCase(t, 'x'.repeat(4096), 0), 'store_busy');
  assert.equal(await lockCase(t, 'x'.repeat(4096), 2 * MINUTE), 'published');
});
test('a FIFO as the lock is busy and does not block, even when swapped in after the type check', LIMIT, async t => {
  const directory = await temp(t), lock = lockOf(directory);
  const mkfifo = () => assert.equal(spawnSync('mkfifo', [lock]).status, 0);
  mkfifo();
  assert.equal(await saver(directory)('x'), 'store_busy');
  await fs.rm(lock); await fs.writeFile(lock, String(process.ppid));
  let swapped = false;
  const io = { ...fs, lstat: async file => {
    const stat = await fs.lstat(file);
    if (file === lock && !swapped) { swapped = true; await fs.rm(lock); mkfifo(); }
    return stat;
  } };
  assert.equal(await saver(directory, { io })('x'), 'store_busy');
  assert.ok(swapped && (await fs.lstat(lock)).isFIFO());
});
test('a lock taken again after a stale one was removed stays busy', LIMIT, async t => {
  const directory = await temp(t), lock = lockOf(directory);
  await fs.writeFile(lock, `${process.ppid} boot:41`);
  let attempts = 0;
  const io = { ...fs, open: async (file, flags, ...rest) => {
    if (file === lock && flags === 'wx' && ++attempts === 2) await fs.writeFile(lock, `${process.ppid} boot:42`);
    return fs.open(file, flags, ...rest);
  } };
  assert.equal(await saver(directory, { io, processIdentity: async () => 'boot:42' })('x'), 'store_busy');
  assert.equal(attempts, 2);
  assert.equal(await fs.readFile(lock, 'utf8'), `${process.ppid} boot:42`);
});
test('the lock names this process and its identity', LIMIT, async t => {
  const content = async options => {
    const directory = await temp(t), gate = gated(t), saved = saver(directory, { ...options, io: { ...gate.io, ...options.io } })('a');
    await gate.entered;
    const text = await fs.readFile(lockOf(directory), 'utf8');
    gate.release();
    assert.equal(await saved, 'published');
    return text;
  };
  assert.equal(await content({ processIdentity: async () => 'boot:42' }), `${process.pid} boot:42`);
  assert.equal(await content({ processIdentity: async () => undefined }), String(process.pid));
  // The default identity, from a simulated procfs so that it runs on any platform.
  const stat = `${process.pid} (odd) name)) S ${Array.from({ length: 30 }, (_, i) => i + 1).join(' ')}\n`; // starttime is the 19th.
  const procfs = boot => ({ readFile: async (file, ...rest) => {
    if (file === `/proc/${process.pid}/stat`) return stat;
    if (file !== '/proc/sys/kernel/random/boot_id') return fs.readFile(file, ...rest);
    if (boot instanceof Error) throw boot;
    return boot;
  } });
  const failure = code => Object.assign(new Error(code), { code });
  assert.equal(await content({ io: procfs('0a1b-2c\n') }), `${process.pid} 0a1b-2c:19`);
  assert.equal(await content({ io: procfs(failure('ENOENT')) }), `${process.pid} 19`);
  assert.equal(await content({ io: procfs(failure('EMFILE')) }), String(process.pid)); // Unknown, not shortened.
});

// A5: releasing the lock.
test('a lock taken over by another writer is not removed', LIMIT, async t => {
  const directory = await temp(t), gate = gated(t), lock = lockOf(directory);
  const saved = saver(directory, { io: gate.io })('a');
  await gate.entered;
  await fs.writeFile(`${lock}.other`, 'other'); await fs.rename(`${lock}.other`, lock);
  gate.release();
  assert.equal(await saved, 'published');
  assert.equal(await fs.readFile(lock, 'utf8'), 'other');
});
test('a lock handle that fails to close or stat leaves no lock behind', LIMIT, async t => {
  for (const method of ['close', 'stat']) {
    const directory = await temp(t), lock = lockOf(directory);
    const io = { ...fs, open: async (file, ...rest) => {
      const handle = await fs.open(file, ...rest);
      if (file !== lock) return handle;
      const wrapped = { stat: () => handle.stat(), writeFile: text => handle.writeFile(text), close: () => handle.close() };
      wrapped[method] = async () => { if (method === 'close') await handle.close(); throw new Error(`${method} failed`); };
      return wrapped;
    } };
    await assert.rejects(saver(directory, { io })('a'), new RegExp(`${method} failed`));
    await assertUnlocked(directory, method);
    assert.equal(await saver(directory)('b'), 'published', method);
  }
});

// A6: damaged duplicates.
test('a damaged record at the destination is a snapshot conflict', LIMIT, async t => {
  const damage = {
    'missing metadata': file => fs.rm(file),
    'corrupt metadata': file => fs.writeFile(file, '{"digest":'),
    'null metadata': file => fs.writeFile(file, 'null'),
  };
  for (const [name, apply] of Object.entries(damage)) {
    const directory = await temp(t), save = saver(directory);
    assert.equal(await save('a'), 'published');
    const [record] = await recordsOf(directory);
    await apply(path.join(directory, record, 'metadata.json'));
    assert.equal(await save('a'), 'snapshot_conflict', name);
    assert.deepEqual(await pendingOf(directory), [], name);
    await assertUnlocked(directory, name);
    assert.equal(await save('b'), 'published', name);
  }
});
