// Wave 7 chunk B: transient versus unsafe adoption failures, legacy adoption telemetry, the mask
// metadata cap, pruning after a failed metadata read, and diagnostics that recover.
import './setup-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCompressionDiagnostics } from '../plugins/v2/compression-diagnostics.mjs';
import { createOutputStore } from '../plugins/v2/context-compression.mjs';
import { adoptExistingOriginal, createMaskStore, createStateStore, installObservationMasking, pruneMaskStore,
  sessionStateName } from '../plugins/v2/observation-masking.mjs';
import { mergeTokenSavingConfig } from '../plugins/v2/token-saving.mjs';

const LIMIT = { timeout: 30_000 }; // A blocking read fails the test instead of hanging the run.
const SESSION = 'ses_w7', HOUR = 3600_000;
const temp = async t => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-w7-mask-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  return base;
};
const recordOf = text => path.dirname(text.match(/Original: native read (\S+) offset/)[1]);
const dropDigest = async text => {
  const file = path.join(recordOf(text), 'metadata.json');
  const { projected_digest, ...rest } = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.ok(projected_digest);
  await fs.writeFile(file, JSON.stringify(rest));
};
const failingOpen = (matches, code) => ({ ...fs, open: async (file, ...rest) => {
  if (matches(file)) throw Object.assign(new Error(code), { code });
  return fs.open(file, ...rest);
} });
// `count` real compression records with the shipped marker and metadata.
async function fixture(t, count = 1) {
  const base = await temp(t), root = path.join(base, 'store');
  const publish = createOutputStore(root, { reserveBytes: 0 });
  const originals = [], texts = [];
  for (let i = 0; i < count; i++) {
    originals.push(`original ${i}\n`.padEnd(30_000, 'o'));
    texts.push(await publish({ sessionID: SESSION, messageID: 'm', id: `c${i}` }, 0, originals[i], { text: `${i}:`.padEnd(20_000, 'x'), strategy: 'json' }));
  }
  return { base, root, originals, texts, adopt: (text = texts[0], io = fs) => adoptExistingOriginal(text, root, { sessionID: SESSION, io }) };
}
// Runs one request through a fresh masking instance and returns its model-facing results.
async function mask({ base, root, texts, sessionID = SESSION, logs }) {
  const hooks = {}, observationMasking = { ...mergeTokenSavingConfig({}, {}).observationMasking, triggerTokens: 1000, minBatchTokens: 1000 };
  const stop = await installObservationMasking({ session: { hook: async (name, fn) => { hooks[name] = fn; } } }, {
    loadConfig: () => ({ observationMasking }), log: r => logs.push(r), storeRoot: root, saveOriginal: createMaskStore(path.join(root, 'masked')),
    state: createStateStore(path.join(base, 'state')), prune: null, setTimer: () => ({ unref() {} }), clearTimer: () => {} });
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'task' }] }];
  texts.forEach((value, i) => messages.push(
    { role: 'assistant', content: [{ type: 'tool-call', id: `c${i}`, name: 'execute', input: { i } }] },
    { role: 'tool', content: [{ type: 'tool-result', id: `c${i}`, name: 'execute', result: { type: 'text', value } }] }));
  for (let i = 0; i < observationMasking.keepRecentTurns; i++) messages.push({ role: 'assistant', content: [{ type: 'text', text: 'next' }] });
  await hooks.context({ sessionID, agent: 'builder', system: [], messages });
  stop();
  assert.deepEqual(logs.filter(r => r.event === 'observation_mask_error'), []);
  return messages.filter(m => m.role === 'tool').map(m => m.content[0].result.value);
}

// B1
test('a read error is reported as io, a wrong file as unsafe and an absent one as missing', LIMIT, async t => {
  const f = await fixture(t), record = recordOf(f.texts[0]), original = path.join(record, 'original.txt');
  for (const [name, code] of [['metadata.json', 'EMFILE'], ['original.txt', 'EACCES'], ['original.txt', 'EIO']])
    assert.deepEqual(await f.adopt(f.texts[0], failingOpen(file => path.basename(file) === name, code)), { reason: 'io' }, code);
  assert.deepEqual(await f.adopt(), { original: f.originals[0], foreignSession: false, legacy: false });
  await fs.rename(original, `${original}.moved`); await fs.symlink(`${original}.moved`, original);
  assert.deepEqual(await f.adopt(), { reason: 'unsafe' });
  await fs.rm(original); assert.equal(spawnSync('mkfifo', [original]).status, 0);
  assert.deepEqual(await f.adopt(), { reason: 'unsafe' });
  await fs.rm(record, { recursive: true });
  assert.deepEqual(await f.adopt(), { reason: 'missing' });
});

// B2
test('only the digest detects a same-length forgery; a legacy record accepts it and says so', LIMIT, async t => {
  const f = await fixture(t), forged = f.texts[0].replace('0:xxx', 'FORGE');
  assert.equal(forged.length, f.texts[0].length); assert.notEqual(forged, f.texts[0]);
  assert.deepEqual(await f.adopt(forged), { reason: 'projection' });
  await dropDigest(f.texts[0]);
  // Known residual risk for records written before projected_digest existed.
  assert.deepEqual(await f.adopt(forged), { original: f.originals[0], foreignSession: false, legacy: true });
});
test('a batch counts legacy adoptions separately', LIMIT, async t => {
  const f = await fixture(t, 2), logs = [];
  await dropDigest(f.texts[0]);
  await mask({ ...f, logs });
  const [batch] = logs.filter(r => r.event === 'observation_mask_batch');
  assert.equal(batch.adopted, 2); assert.equal(batch.adoptedLegacy, 1); assert.equal(batch.adoptFallback, 0);
});

// B3
test('mask metadata too large to read back is refused, and the result stays verbatim', LIMIT, async t => {
  const base = await temp(t), root = path.join(base, 'store'), masked = path.join(root, 'masked'), sessionID = 's'.repeat(4000);
  await assert.rejects(createMaskStore(masked)({ sessionID, id: 'c', text: 'x'.repeat(3000) }), /mask metadata too large/);
  assert.deepEqual(await fs.readdir(masked), []);
  const logs = [], texts = ['a'.repeat(20_000), 'b'.repeat(20_000)];
  assert.deepEqual(await mask({ base, root, texts, sessionID, logs }), texts);
  assert.deepEqual(logs, []);
  assert.deepEqual(await fs.readdir(masked), []);
  // The same request with a normal session ID is masked.
  assert.notDeepEqual(await mask({ base, root, texts, logs }), texts);
});

// B4
test('pruning keeps an original whose metadata read fails transiently, and evicts corrupt ones', LIMIT, async t => {
  const base = await temp(t), maskDir = path.join(base, 'masked'), stateDir = path.join(base, 'state');
  const chunks = await createMaskStore(maskDir)({ sessionID: SESSION, id: 'c', text: 'x'.repeat(3000) });
  const record = path.dirname(chunks), file = path.join(record, 'metadata.json'), now = Date.now() + 7 * HOUR;
  await createStateStore(stateDir).save(SESSION, new Map([['c', 'placeholder']]));
  await fs.utimes(path.join(stateDir, sessionStateName(SESSION)), new Date(now), new Date(now)); // The session is active.
  const old = new Date(now - 7 * HOUR);
  const prune = async (io = fs, at = now) => {
    await fs.utimes(record, old, old);
    return pruneMaskStore({ maskDir, stateDir, io, now: at, limits: { highWaterBytes: 1, lowWaterBytes: 0 } });
  };
  let bytes = 0;
  for (const name of await fs.readdir(record)) bytes += (await fs.stat(path.join(record, name))).size;
  for (const [code, at] of [['EMFILE', now], ['EIO', now], ['EMFILE', now + 8 * 24 * HOUR]]) {
    const result = await prune(failingOpen(x => x === file, code), at);
    assert.equal(result.originals, 0, code); assert.equal(result.remainingBytes, bytes, code);
    assert.ok((await fs.lstat(chunks)).isFile());
    await createStateStore(stateDir).save(SESSION, new Map([['c', 'placeholder']])); // The last case prunes the idle state.
    await fs.utimes(path.join(stateDir, sessionStateName(SESSION)), new Date(now), new Date(now));
  }
  assert.equal((await prune()).originals, 0, 'its session is active');
  await fs.writeFile(file, '{');
  const result = await prune();
  assert.equal(result.originals, 1); assert.deepEqual(result.reasons, { size: 1 }); assert.equal(result.remainingBytes, 0);
});

// B7
const diagnostics = async (t, options = {}) => {
  const file = path.join(await temp(t), 'records.jsonl');
  const state = { fail: 0, attempts: 0, now: 0 };
  const io = { ...fs, appendFile: async (...args) => {
    state.attempts++;
    if (state.fail > 0) { state.fail--; throw Object.assign(new Error('full'), { code: 'ENOSPC' }); }
    return fs.appendFile(...args);
  } };
  const sink = createCompressionDiagnostics(file, { io, now: () => state.now, retryMs: 1000, ...options });
  const send = async (...reasons) => {
    for (const reason of reasons) sink.record({ type: 'candidate', sessionID: 's', reason });
    await sink.flush();
  };
  const written = async () => (await fs.readFile(file, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line).reason);
  return { file, state, send, written };
};
test('fewer than three failures in a row do not pause diagnostics', LIMIT, async t => {
  const d = await diagnostics(t);
  for (const round of ['a', 'b']) {
    d.state.fail = 2;
    await d.send(`${round}1`); await d.send(`${round}2`); await d.send(`${round}3`);
  }
  assert.deepEqual(await d.written(), ['a3', 'b3'], 'a success resets the count');
});
test('three failures drop events until the retry time, then writing resumes', LIMIT, async t => {
  const d = await diagnostics(t);
  d.state.fail = 3;
  await d.send('1', '2', '3', 'queued');
  assert.equal(d.state.attempts, 3, 'events already queued are dropped too');
  d.state.now = 999; await d.send('paused');
  assert.equal(d.state.attempts, 3);
  d.state.now = 1000; d.state.fail = 1; await d.send('retry');
  assert.equal(d.state.attempts, 4);
  await d.send('paused again');
  assert.equal(d.state.attempts, 4, 'one failed retry pauses again');
  d.state.now = 2000; await d.send('resumed', 'next');
  assert.deepEqual(await d.written(), ['resumed', 'next']);
});
test('dropped and failed events do not use up queue slots', LIMIT, async t => {
  const d = await diagnostics(t, { maxPending: 3 });
  d.state.fail = 3; await d.send('1', '2', '3');
  await d.send('4', '5', '6');
  d.state.now = 1000; await d.send('7', '8', '9', 'over the limit');
  assert.deepEqual(await d.written(), ['7', '8', '9']);
});
test('a symlink target disables diagnostics for good', LIMIT, async t => {
  const d = await diagnostics(t), outside = `${d.file}.outside`;
  await fs.writeFile(outside, ''); await fs.symlink(outside, d.file);
  await d.send('1');
  await fs.rm(d.file); d.state.now = 1_000_000;
  await d.send('2');
  assert.equal(d.state.attempts, 0); assert.equal(await fs.readFile(outside, 'utf8'), '');
});
