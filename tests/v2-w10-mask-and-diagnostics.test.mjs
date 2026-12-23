// Wave 10 chunk B: sessions that resume during a prune, honest eviction counts, mask state and size
// accounting after transient errors, and diagnostics whose target is swapped before the write.
import './setup-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCompressionDiagnostics } from '../plugins/v2/compression-diagnostics.mjs';
import { createMaskStore, createStateStore, installObservationMasking, placeholderText, pruneMaskStore,
  sessionStateName } from '../plugins/v2/observation-masking.mjs';
import { mergeTokenSavingConfig } from '../plugins/v2/token-saving.mjs';

const LIMIT = { timeout: 30_000 }; // A blocking open fails the test instead of hanging the run.
const DAY = 24 * 3600_000, OWNER = 'ses_owner', OTHER = 'ses_other';
const fail = code => { throw Object.assign(new Error(code), { code }); };
const exists = file => fs.lstat(file).then(() => true, () => false);
const setAge = (file, days) => { const at = new Date(Date.now() - days * DAY); return fs.utimes(file, at, at); };
const temp = async t => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-w10-mask-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  return base;
};

// One original of OWNER, 8 days old, and a state file of OTHER that refers to it and is 8 days idle.
async function pruneFixture(t, { state = true } = {}) {
  const base = await temp(t), maskDir = path.join(base, 'masked'), stateDir = path.join(base, 'state');
  const chunksPath = await createMaskStore(maskDir)({ sessionID: OWNER, id: 'c', text: 'x'.repeat(3000) });
  const record = path.dirname(chunksPath), metadata = path.join(record, 'metadata.json');
  const created = JSON.parse(await fs.readFile(metadata, 'utf8'));
  await fs.writeFile(metadata, JSON.stringify({ ...created, created_ms: Date.now() - 8 * DAY }));
  await setAge(record, 8);
  const stateFile = path.join(stateDir, sessionStateName(OTHER));
  if (state) {
    await createStateStore(stateDir).save(OTHER, new Map([['c', placeholderText({ name: 'execute', input: {}, chars: 3000, chunksPath })]]));
    await setAge(stateFile, 8);
  }
  const eio = { ...fs, open: async (file, ...rest) => file === metadata ? fail('EIO') : fs.open(file, ...rest) };
  // Low size limits: whatever may be evicted for size is.
  const prune = io => pruneMaskStore({ maskDir, stateDir, io, limits: { highWaterBytes: 0, lowWaterBytes: 0 } });
  return { maskDir, stateDir, stateFile, record, chunksPath, eio, prune };
}
// An `io` whose `nth` listing of `directory` runs `action` first.
const onListing = (io, directory, nth, action) => {
  let calls = 0;
  const wrapped = { ...io, readdir: async (dir, ...rest) => {
    if (dir === directory && ++calls === nth) await action();
    return io.readdir(dir, ...rest);
  } };
  return { io: wrapped, calls: () => calls };
};

// B1
test('a session that resumes after the first reference check keeps its state and the original', LIMIT, async t => {
  const f = await pruneFixture(t);
  // The scan lists the state files, then the first check lists and checks them again.
  let stats = 0;
  const io = { ...f.eio, lstat: async file => {
    const info = await fs.lstat(file);
    if (file === f.stateFile && ++stats === 2) await setAge(f.stateFile, 0); // right after the check has seen it idle
    return info;
  } };
  const result = await f.prune(io);
  assert.ok(stats > 2);
  assert.ok(await exists(f.chunksPath)); assert.ok(await exists(f.stateFile));
  assert.deepEqual([result.sessions, result.originals, result.reasons], [0, 0, {}]);
});
test('without a resume the idle state and the original are both evicted', LIMIT, async t => {
  const f = await pruneFixture(t), result = await f.prune(f.eio);
  assert.equal(await exists(f.record), false); assert.equal(await exists(f.stateFile), false);
  assert.deepEqual(result.reasons, { idle_state: 1, orphan: 1 });
  assert.equal(result.remainingBytes, 0);
});
test('an idle state file touched during the prune is kept', LIMIT, async t => {
  const f = await pruneFixture(t);
  await fs.rm(f.record, { recursive: true });
  const listing = onListing(fs, f.maskDir, 1, () => setAge(f.stateFile, 0));
  const result = await f.prune(listing.io);
  assert.equal(listing.calls(), 1); assert.ok(await exists(f.stateFile));
  assert.deepEqual([result.sessions, result.reasons], [0, {}]);
});
test('an original is kept when the state files cannot be listed again before eviction', LIMIT, async t => {
  const f = await pruneFixture(t);
  const listing = onListing(f.eio, f.stateDir, 3, () => fail('EMFILE')); // scan, first check, second check
  const result = await f.prune(listing.io);
  assert.equal(listing.calls(), 3); assert.ok(await exists(f.chunksPath));
  assert.equal(result.originals, 0); assert.deepEqual(result.reasons, { idle_state: 1 });
  assert.ok(result.remainingBytes > 0);
});

// B2
test('an unreadable original that cannot be removed is not reported as evicted',
  { ...LIMIT, skip: process.getuid?.() === 0 && 'root can remove everything' }, async t => {
    const f = await pruneFixture(t, { state: false });
    await fs.chmod(f.record, 0);
    try {
      for (let pass = 0; pass < 2; pass++) {
        const result = await f.prune(fs);
        assert.deepEqual([result.sessions, result.originals, result.reasons], [0, 0, {}]);
      }
    } finally { await fs.chmod(f.record, 0o700); } // so that the fixture can be removed
    assert.ok(await exists(f.record));
  });
test('an original without a state file whose removal fails does not count as a session', LIMIT, async t => {
  const f = await pruneFixture(t, { state: false });
  let attempts = 0;
  const result = await f.prune({ ...fs, rm: async (file, ...rest) => {
    if (file === f.record) { attempts++; fail('EACCES'); }
    return fs.rm(file, ...rest);
  } });
  assert.equal(attempts, 1, 'it is not tried again for size');
  assert.deepEqual([result.sessions, result.originals, result.freedBytes, result.reasons], [0, 0, 0, {}]);
  assert.ok(result.remainingBytes > 0);
  assert.deepEqual((await f.prune(fs)).reasons, { orphan: 1 }, 'a later pass removes it');
});

// B3
const saveText = (save, id) => save({ sessionID: OWNER, id, text: id.repeat(3000) });
test('after a failed count the next save counts again and respects the limit', LIMIT, async t => {
  const directory = path.join(await temp(t), 'masked');
  const record = path.dirname(await saveText(createMaskStore(directory), 'a'));
  for (const failing of [directory, record]) {
    let failures = 1;
    const io = { ...fs, readdir: async (dir, ...rest) => dir === failing && failures-- > 0 ? fail('EMFILE') : fs.readdir(dir, ...rest) };
    const save = createMaskStore(directory, { io, maxBytes: 7000 });
    await assert.rejects(saveText(save, 'b'), { code: 'EMFILE' });
    await assert.rejects(saveText(save, 'b'), { code: 'MASK_STORE_FULL' });
  }
  assert.deepEqual(await fs.readdir(directory), [path.basename(record)]);
});
test('concurrent first saves share one count', LIMIT, async t => {
  const directory = path.join(await temp(t), 'masked');
  const listing = onListing(fs, directory, 0, () => {});
  const save = createMaskStore(directory, { io: listing.io });
  await Promise.all(['a', 'b'].map(id => saveText(save, id)));
  assert.equal(listing.calls(), 1); assert.equal((await fs.readdir(directory)).length, 2);
});
test('the size limit still applies when a prune resets the count during a save', LIMIT, async t => {
  const directory = path.join(await temp(t), 'masked');
  let reset = true;
  const io = { ...fs, mkdtemp: async (...args) => { if (reset) { reset = false; save.resetUsage(); } return fs.mkdtemp(...args); } };
  const save = createMaskStore(directory, { io, maxBytes: 7000 });
  await saveText(save, 'a');
  await assert.rejects(saveText(save, 'b'), { code: 'MASK_STORE_FULL' });
});

// B4
test('after a transient error on load, the next request restores the masks and a new batch keeps them', LIMIT, async t => {
  const base = await temp(t), stateDir = path.join(base, 'state'), root = path.join(base, 'store'), stateFile = path.join(stateDir, sessionStateName(OWNER));
  const observationMasking = { ...mergeTokenSavingConfig({}, {}).observationMasking, triggerTokens: 1000, minBatchTokens: 1000 };
  let failures = 0;
  const io = { ...fs, open: async (file, ...rest) => file === stateFile && failures-- > 0 ? fail('EMFILE') : fs.open(file, ...rest) };
  const start = async logs => {
    const hooks = {};
    t.after(await installObservationMasking({ session: { hook: async (name, fn) => { hooks[name] = fn; } } }, {
      loadConfig: () => ({ observationMasking }), log: r => logs.push(r), storeRoot: root, saveOriginal: createMaskStore(path.join(root, 'masked')),
      state: createStateStore(stateDir, io), prune: null, setTimer: () => ({ unref() {} }), clearTimer: () => {} }));
    return async texts => {
      const messages = [{ role: 'user', content: [{ type: 'text', text: 'task' }] }];
      texts.forEach((value, i) => messages.push(
        { role: 'assistant', content: [{ type: 'tool-call', id: `c${i}`, name: 'execute', input: { i } }] },
        { role: 'tool', content: [{ type: 'tool-result', id: `c${i}`, name: 'execute', result: { type: 'text', value } }] }));
      for (let i = 0; i < observationMasking.keepRecentTurns; i++) messages.push({ role: 'assistant', content: [{ type: 'text', text: 'next' }] });
      await hooks.context({ sessionID: OWNER, agent: 'builder', system: [], messages });
      return messages.filter(m => m.role === 'tool').map(m => m.content[0].result.value);
    };
  };
  const savedIds = async () => Object.keys(JSON.parse(await fs.readFile(stateFile, 'utf8')).masked);
  const old = ['a'.repeat(20_000)], both = [...old, 'b'.repeat(20_000)];
  const masked = await (await start([]))(old);
  assert.notDeepEqual(masked, old); assert.deepEqual(await savedIds(), ['c0']);

  const logs = [], request = await start(logs); // a restart: the masks are only on disk
  failures = 1;
  assert.deepEqual(await request(both), both, 'the failed request goes out unmasked');
  assert.deepEqual(logs.map(r => r.event), ['observation_mask_error']);
  assert.deepEqual(await savedIds(), ['c0'], 'and leaves the saved masks alone');
  const after = await request(both);
  assert.equal(after[0], masked[0]); assert.notEqual(after[1], both[1]);
  assert.deepEqual(await savedIds(), ['c0', 'c1']);
});
test('mask state that is absent, corrupt or can never be read loads as empty', LIMIT, async t => {
  const stateDir = path.join(await temp(t), 'state'), file = path.join(stateDir, sessionStateName(OWNER));
  assert.equal((await createStateStore(stateDir).load(OWNER)).size, 0);
  await fs.mkdir(stateDir); await fs.writeFile(file, '{');
  assert.equal((await createStateStore(stateDir).load(OWNER)).size, 0);
  for (const code of ['EACCES', 'EPERM', 'EIO', 'ELOOP'])
    assert.equal((await createStateStore(stateDir, { ...fs, open: async () => fail(code) }).load(OWNER)).size, 0, code);
});

// B5
const fifo = file => assert.equal(spawnSync('mkfifo', [file]).status, 0);
for (const [name, swap] of [['a symlink', (file, outside) => fs.symlink(outside, file)], ['a FIFO', async file => fifo(file)],
  ['a FIFO with a reader', async (file, _outside, t) => {
    fifo(file);
    const reader = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    t.after(() => reader.close());
  }]])
  test(`diagnostics swapped for ${name} after the check write nothing and stop`, LIMIT, async t => {
    const base = await temp(t), file = path.join(base, 'records.jsonl'), outside = path.join(base, 'outside');
    await fs.writeFile(file, ''); await fs.writeFile(outside, 'keep'); await fs.chmod(outside, 0o644);
    let checks = 0;
    const io = { ...fs, lstat: async target => {
      const info = await fs.lstat(target);
      if (++checks === 1) { await fs.rename(file, `${file}.moved`); await swap(file, outside, t); }
      return info;
    } };
    const sink = createCompressionDiagnostics(file, { io });
    const send = async () => { sink.record({ type: 'candidate', sessionID: 's', reason: 'prepared' }); await sink.flush(); };
    await send();
    assert.equal(checks, 1);
    assert.equal(await fs.readFile(outside, 'utf8'), 'keep'); assert.equal((await fs.stat(outside)).mode & 0o777, 0o644);
    await fs.rm(file); await send();
    assert.equal(await exists(file), false, 'diagnostics stay disabled');
  });
test('diagnostics tighten the mode of an existing file and append to it', LIMIT, async t => {
  const file = path.join(await temp(t), 'records.jsonl');
  await fs.writeFile(file, 'first\n'); await fs.chmod(file, 0o644);
  const sink = createCompressionDiagnostics(file);
  sink.record({ type: 'candidate', sessionID: 's', reason: 'prepared' }); await sink.flush();
  const lines = (await fs.readFile(file, 'utf8')).split('\n');
  assert.equal(lines[0], 'first'); assert.equal(JSON.parse(lines[1]).reason, 'prepared');
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
});
