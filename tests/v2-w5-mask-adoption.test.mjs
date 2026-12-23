// Wave 5 chunk B: strict adoption of compression originals, its telemetry, the end-to-end
// compression -> masking pipeline, adoption racing eviction, and FIFO-safe masking reads.
import './setup-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createOutputStore, installContextCompression } from '../plugins/v2/context-compression.mjs';
import { adoptExistingOriginal, createMaskStore, createStateStore, installObservationMasking, pruneMaskStore,
  sessionStateName } from '../plugins/v2/observation-masking.mjs';
import { mergeTokenSavingConfig } from '../plugins/v2/token-saving.mjs';

const LIMIT = { timeout: 30_000 }; // A blocking read fails the test instead of hanging the run.
const SESSION = 'ses_adopt';
const sha = text => crypto.createHash('sha256').update(text).digest('hex');
const mkfifo = file => assert.equal(spawnSync('mkfifo', [file]).status, 0);
const maskConfig = (over = {}) => () => ({ observationMasking: { ...mergeTokenSavingConfig({}, {}).observationMasking, ...over } });
const batches = logs => logs.filter(r => r.event === 'observation_mask_batch');
const temp = async t => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-w5-mask-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  return base;
};
const recordOf = text => path.dirname(text.match(/Original: native read (\S+) offset/)[1]);
const editMetadata = async (text, change) => {
  const file = path.join(recordOf(text), 'metadata.json');
  await fs.writeFile(file, JSON.stringify({ ...JSON.parse(await fs.readFile(file, 'utf8')), ...change }));
};
const replaceWithFifo = async file => { await fs.rm(file); mkfifo(file); };

// Runs one request through a fresh masking instance, as after a restart, and returns the
// model-facing results. `results` are provider result values, one per tool call.
async function mask({ root, stateDir, results, logs = [], sessionID = SESSION, config, wrapSave = save => save, ...options }) {
  const hooks = {}, maskDir = path.join(root, 'masked');
  const stop = await installObservationMasking({ session: { hook: async (name, fn) => { hooks[name] = fn; } } }, {
    loadConfig: maskConfig(config), log: r => logs.push(r), storeRoot: root, saveOriginal: wrapSave(createMaskStore(maskDir)),
    state: createStateStore(stateDir), prune: null, setTimer: () => ({ unref() {} }), clearTimer: () => {}, ...options });
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'task' }] }];
  results.forEach((result, i) => messages.push(
    { role: 'assistant', content: [{ type: 'tool-call', id: `c${i}`, name: 'execute', input: { i } }] },
    { role: 'tool', content: [{ type: 'tool-result', id: `c${i}`, name: 'execute', result }] }));
  await hooks.context({ sessionID, agent: 'builder', system: [], messages });
  stop();
  assert.deepEqual(logs.filter(r => r.event === 'observation_mask_error'), []);
  return messages.filter(m => m.role === 'tool').map(m => m.content[0].result);
}
// What a model recovers by following a placeholder.
async function recovered(result, root) {
  const pointer = result.value.match(/^\[harness cleared .*Original: native read (\S+) offset/)[1];
  assert.ok(pointer.startsWith(path.join(root, 'masked') + path.sep), 'the placeholder points into the mask store');
  return (await fs.readFile(pointer, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).join('');
}

// `count` real compression records with the shipped marker and metadata.
async function fixture(t, count = 1) {
  const base = await temp(t), root = path.join(base, 'store'), stateDir = path.join(base, 'state');
  const publish = createOutputStore(root, { reserveBytes: 0 });
  const originals = [], texts = [];
  for (let i = 0; i < count; i++) {
    originals.push(`original ${i} é\n`.padEnd(30_000, 'o'));
    texts.push(await publish({ sessionID: SESSION, messageID: 'm', id: `c${i}` }, 0, originals[i], { text: `${i}:`.padEnd(20_000, 'x'), strategy: 'json' }));
  }
  return { base, root, stateDir, originals, texts,
    adopt: (i = 0, options = {}) => adoptExistingOriginal(texts[i], root, { sessionID: SESSION, ...options }),
    request: options => mask({ root, stateDir, results: texts.map(value => ({ type: 'text', value })), ...options }) };
}

// B1: strict, race-safe adoption.
test('a valid record is adopted; text without a trusted marker is not considered', LIMIT, async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.adopt(), { original: f.originals[0], foreignSession: false, legacy: false });
  assert.equal(await adoptExistingOriginal('plain', f.root), undefined);
  assert.equal(await adoptExistingOriginal(f.texts[0], path.join(f.base, 'elsewhere')), undefined);
});
test('a record from another session is adopted and reported', LIMIT, async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.adopt(0, { sessionID: 'ses_fork' }), { original: f.originals[0], foreignSession: true, legacy: false });
});
test('projected_digest is optional, so records from earlier versions are still adopted', LIMIT, async t => {
  const f = await fixture(t);
  await editMetadata(f.texts[0], { projected_digest: undefined });
  assert.equal((await f.adopt()).original, f.originals[0]);
});
test('metadata that does not match the result text exactly is rejected', LIMIT, async t => {
  const f = await fixture(t), file = path.join(recordOf(f.texts[0]), 'metadata.json');
  const valid = await fs.readFile(file, 'utf8');
  for (const [change, reason] of [
    [{ projected_chars: undefined }, 'length'], [{ projected_chars: String(f.texts[0].length) }, 'length'],
    [{ projected_chars: f.texts[0].length + 1 }, 'length'],
    [{ projected_digest: sha('other') }, 'projection'], [{ projected_digest: null }, 'projection'],
    [{ reference: 'a'.repeat(64) }, 'metadata'], [{ reference: undefined }, 'metadata'],
    [{ digest: sha('other') }, 'digest'], [{ digest: undefined }, 'digest'],
  ]) {
    await fs.writeFile(file, JSON.stringify({ ...JSON.parse(valid), ...change }));
    assert.deepEqual(await f.adopt(), { reason }, JSON.stringify(change));
  }
  for (const [text, reason] of [['{', 'metadata'], ['null', 'metadata'], ['[]', 'metadata'], [valid.padEnd(4097), 'unsafe']]) {
    await fs.writeFile(file, text);
    assert.deepEqual(await f.adopt(), { reason }, text.slice(0, 10));
  }
  await fs.writeFile(file, valid);
  assert.equal((await f.adopt()).original, f.originals[0]);
});
test('a FIFO in a record is rejected promptly', LIMIT, async t => {
  const f = await fixture(t, 3);
  for (const [i, name] of ['original.txt', 'metadata.json', 'chunks.jsonl'].entries()) {
    await replaceWithFifo(path.join(recordOf(f.texts[i]), name));
    assert.deepEqual(await f.adopt(i), { reason: 'unsafe' }, name);
  }
});
test('nothing is adopted through a symlinked store root', LIMIT, async t => {
  const f = await fixture(t), outside = path.join(f.base, 'outside');
  await fs.rename(f.root, outside); await fs.symlink(outside, f.root);
  assert.deepEqual(await f.adopt(), { reason: 'unsafe' });
});
test('a record directory swapped while it is read is rejected', LIMIT, async t => {
  const f = await fixture(t), record = recordOf(f.texts[0]);
  const io = { ...fs, open: async (file, ...rest) => {
    if (path.basename(file) === 'original.txt') {
      const old = path.join(f.base, 'old'); // Kept, so its inode cannot be reused.
      await fs.rename(record, old); await fs.cp(old, record, { recursive: true });
    }
    return fs.open(file, ...rest);
  } };
  assert.deepEqual(await f.adopt(0, { io }), { reason: 'unsafe' });
  assert.equal((await f.adopt()).original, f.originals[0], 'the copy itself is valid');
});

// B2: telemetry.
test('a batch of compressed results logs every one as adopted', LIMIT, async t => {
  const f = await fixture(t, 30), logs = [];
  const results = await f.request({ logs });
  const [batch] = batches(logs);
  assert.equal(batch.results, 22); assert.equal(batch.adopted, 22); assert.equal(batch.adoptFallback, 0);
  assert.equal(batch.adoptedChars, 22 * 30_000); assert.equal(batch.adoptedForeignSession, 0);
  assert.deepEqual(batch.adoptFallbackReasons, {});
  assert.equal(await recovered(results[21], f.root), f.originals[21]);
});
test('a mixed batch counts each fallback reason; unmarked results count in neither', LIMIT, async t => {
  const f = await fixture(t, 30), logs = [], { texts } = f;
  await fs.rm(recordOf(texts[0]), { recursive: true });
  await fs.rm(recordOf(texts[1]), { recursive: true });
  await replaceWithFifo(path.join(recordOf(texts[2]), 'original.txt'));
  await editMetadata(texts[3], { reference: 'b'.repeat(64) });
  await editMetadata(texts[4], { projected_chars: undefined });
  await editMetadata(texts[5], { projected_digest: sha('other') });
  await fs.writeFile(path.join(recordOf(texts[6]), 'original.txt'), 'tampered');
  await editMetadata(texts[7], { session_id: 'ses_parent' });
  texts[8] = 'never compressed'.padEnd(20_000, 'z');
  const results = await f.request({ logs });
  const [batch] = batches(logs);
  assert.equal(batch.results, 22); assert.equal(batch.adopted, 14); assert.equal(batch.adoptedChars, 14 * 30_000);
  assert.equal(batch.adoptedForeignSession, 1); assert.equal(batch.adoptFallback, 7);
  assert.deepEqual(batch.adoptFallbackReasons, { missing: 2, unsafe: 1, metadata: 1, length: 1, projection: 1, digest: 1 });
  for (let i = 0; i < 9; i++) assert.equal(await recovered(results[i], f.root), i === 7 ? f.originals[i] : texts[i], `c${i}`);
});
test('results that do not enter the batch are not counted', LIMIT, async t => {
  const f = await fixture(t, 30), logs = [];
  await f.request({ logs, wrapSave: save => async item => {
    if (item.id === 'c0') throw new Error('disk error');
    return save(item);
  } });
  assert.equal(batches(logs)[0].results, 21); assert.equal(batches(logs)[0].adopted, 21);
});

// B3: end to end, and adoption racing eviction.
test('compression then masking: every placeholder recovers the exact tool output', LIMIT, async t => {
  const base = await temp(t), root = path.join(base, 'store'), stateDir = path.join(base, 'state');
  const hooks = {}, observed = [];
  const stop = await installContextCompression({ tool: { hook: async (name, fn) => { hooks[name] = fn; } } },
    { snapshotDirectory: root, diagnostics: { record: event => observed.push(event) } });
  t.after(stop);
  const run = async event => { await hooks['execute.before'](event); await hooks['execute.after'](event); return event.result.content; };
  const source = i => JSON.stringify(Array.from({ length: 100 }, (_, n) => ({ very_long_name_for_identifier: i * 1000 + n, very_long_name_for_status: 'ready é' })), null, 2);
  const execute = (id, content) => run({ sessionID: SESSION, messageID: 'm', id, tool: 'execute', input: {}, status: 'completed', result: { content } });
  const sources = Array.from({ length: 30 }, (_, i) => source(i));
  const contents = await Promise.all(sources.map((text, i) => execute(`c${i}`, text)));
  assert.ok(contents.every(text => text.includes('[harness compacted')), 'all results were compressed');

  const config = { triggerTokens: 10_000, minBatchTokens: 1000 }, logs = [];
  const request = (results, more = {}) => mask({ root, stateDir, config, results, ...more });
  const asText = contents.map(value => ({ type: 'text', value }));
  const first = await request(structuredClone(asText), { logs });
  const [batch] = batches(logs);
  assert.equal(batch.results, 22); assert.equal(batch.adopted, batch.results); assert.equal(batch.adoptFallback, 0);
  for (let i = 0; i < 22; i++) assert.equal(await recovered(first[i], root), sources[i], `c${i}`);
  assert.deepEqual(first.slice(22), asText.slice(22));

  // Evicting every compression record changes nothing after a restart.
  for (const text of contents) await fs.rm(recordOf(text), { recursive: true });
  const later = [];
  assert.equal(JSON.stringify(await request(structuredClone(asText), { logs: later })), JSON.stringify(first));
  assert.deepEqual(batches(later), []);

  // Reading a masked original is recognized and left alone by the compression hook.
  const chunks = `${recordOf(first[0].value)}/chunks.jsonl`, body = await fs.readFile(chunks, 'utf8');
  observed.length = 0;
  assert.equal(await run({ sessionID: SESSION, messageID: 'm', id: 'read', tool: 'read', input: { path: chunks }, status: 'completed', result: { content: body } }), body);
  assert.deepEqual(observed.filter(e => e.type === 'native_original_retrieval'),
    [{ type: 'native_original_retrieval', sessionID: SESSION, reason: 'masked' }]);

  // Two text blocks are joined for masking; the last record covers only its own block.
  const value = await execute('two', [{ type: 'text', text: source(90) }, { type: 'text', text: source(91) }]);
  assert.ok(value.every(block => block.text.includes('[harness compacted')));
  const mixed = structuredClone(asText); mixed[0] = { type: 'content', value };
  const mixedLogs = [], other = await request(mixed, { sessionID: 'ses_two', logs: mixedLogs });
  assert.equal(batches(mixedLogs)[0].adoptFallbackReasons.length, 1); // key `length`, not a size
  assert.equal(await recovered(other[0], root), value.map(block => block.text).join('\n'));
});
test('a record evicted while its original is opened falls back to the projection, stable across a reload', LIMIT, async t => {
  const f = await fixture(t, 30), logs = [];
  const target = path.join(recordOf(f.texts[0]), 'original.txt');
  const adoptionIo = { ...fs, open: async (file, ...rest) => {
    if (file === target) await fs.rm(path.dirname(file), { recursive: true });
    return fs.open(file, ...rest);
  } };
  const first = await f.request({ logs, adoptionIo });
  assert.deepEqual(batches(logs)[0].adoptFallbackReasons, { missing: 1 });
  assert.equal(batches(logs)[0].adopted, 21);
  assert.equal(await recovered(first[0], f.root), f.texts[0]);
  const later = [];
  assert.deepEqual(await f.request({ logs: later }), first);
  assert.deepEqual(batches(later), []);
});
test('a record evicted between adoption and saving is still adopted', LIMIT, async t => {
  const f = await fixture(t, 30), logs = [];
  const wrapSave = save => async item => {
    await fs.rm(recordOf(f.texts[Number(item.id.slice(1))]), { recursive: true });
    return save(item);
  };
  const first = await f.request({ logs, wrapSave });
  assert.equal(batches(logs)[0].adopted, 22);
  for (let i = 0; i < 22; i++) assert.equal(await recovered(first[i], f.root), f.originals[i], `c${i}`);
  assert.deepEqual(await f.request(), first);
});

// B4: the other masking reads.
test('pruning does not block on a FIFO metadata file', LIMIT, async t => {
  const base = await temp(t), maskDir = path.join(base, 'masked'), stateDir = path.join(base, 'state');
  const save = createMaskStore(maskDir), now = Date.now();
  const record = path.dirname(await save({ sessionID: SESSION, id: 'c', text: 'x'.repeat(3000) }));
  await replaceWithFifo(path.join(record, 'metadata.json'));
  assert.equal((await pruneMaskStore({ maskDir, stateDir, now })).originals, 0);
  // Without readable metadata the directory's age decides, as for any other orphan.
  assert.equal((await pruneMaskStore({ maskDir, stateDir, now: now + 8 * 24 * 3600_000 })).originals, 1);
});
test('loading mask state does not block on a FIFO or follow a symlink', LIMIT, async t => {
  const stateDir = await temp(t), state = createStateStore(stateDir), file = path.join(stateDir, sessionStateName(SESSION));
  await state.save(SESSION, new Map([['c0', 'placeholder']]));
  assert.deepEqual([...await state.load(SESSION)], [['c0', 'placeholder']]);
  await fs.rename(file, `${file}.moved`); await fs.symlink(`${file}.moved`, file);
  assert.equal((await state.load(SESSION)).size, 0);
  await replaceWithFifo(file);
  assert.equal((await state.load(SESSION)).size, 0);
});
