// Wave 9 chunk B: pruning originals whose metadata cannot be read because of a lasting error.
import './setup-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createMaskStore, createStateStore, placeholderText, pruneMaskStore, sessionStateName } from '../plugins/v2/observation-masking.mjs';

const LIMIT = { timeout: 30_000 };
const DAY = 24 * 3600_000, OWNER = 'ses_owner', ACTIVE = 'ses_active';
const fail = code => { throw Object.assign(new Error(code), { code }); };

// Prunes a store with one original of `ageDays` whose metadata.json fails to open with `code`.
// The only state file belongs to another, active session.
async function prune(t, { code, ageDays, referenced = false, stateAgeDays = 0, io: faults = () => ({}) }) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-w9-mask-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const maskDir = path.join(base, 'masked'), stateDir = path.join(base, 'state'), now = Date.now();
  const chunksPath = await createMaskStore(maskDir)({ sessionID: OWNER, id: 'c', text: 'x'.repeat(3000) });
  const record = path.dirname(chunksPath), stateFile = path.join(stateDir, sessionStateName(ACTIVE));
  const placeholder = referenced ? placeholderText({ name: 'execute', input: {}, chars: 3000, chunksPath }) : 'placeholder';
  await createStateStore(stateDir).save(ACTIVE, new Map([['c', placeholder]]));
  const setAge = (file, days) => fs.utimes(file, new Date(now - days * DAY), new Date(now - days * DAY));
  await setAge(record, ageDays); await setAge(stateFile, stateAgeDays);
  const opened = [];
  const tracked = { ...fs, open: async (file, ...rest) => {
    opened.push(file);
    if (file === path.join(record, 'metadata.json')) fail(code);
    return fs.open(file, ...rest);
  } };
  const io = { ...tracked, ...faults({ io: tracked, record, stateDir, stateFile }) };
  const result = await pruneMaskStore({ maskDir, stateDir, io, now, limits: { highWaterBytes: 1, lowWaterBytes: 0 } });
  const exists = await fs.lstat(chunksPath).then(() => true, () => false);
  assert.equal(exists, result.originals === 0);
  return { result, stateReads: opened.filter(file => file === stateFile).length };
}

for (const code of ['EIO', 'EACCES', 'EPERM'])
  test(`${code}: an unreferenced original of 8 days is evicted as an orphan`, LIMIT, async t => {
    const { result } = await prune(t, { code, ageDays: 8 });
    assert.equal(result.originals, 1); assert.deepEqual(result.reasons, { orphan: 1 }); assert.equal(result.remainingBytes, 0);
  });

const kept = async (t, options) => {
  const { result, stateReads } = await prune(t, options);
  assert.equal(result.originals, 0); assert.ok(result.remainingBytes > 0);
  return stateReads;
};
test('EMFILE: an original of 8 days is kept', LIMIT, async t => {
  assert.equal(await kept(t, { code: 'EMFILE', ageDays: 8 }), 0, 'no state file is read');
});
test('EIO: an original of 6 days is kept, even above the size limit', LIMIT, async t => {
  assert.equal(await kept(t, { code: 'EIO', ageDays: 6 }), 0, 'no state file is read');
});
test('EIO: an original whose directory cannot be checked is kept', LIMIT, async t => {
  await kept(t, { code: 'EIO', ageDays: 8, io: ({ record }) => ({ lstat: async file => file === record ? fail('EIO') : fs.lstat(file) }) });
});
test('EIO: an original of 8 days that an active session refers to is kept', LIMIT, async t => {
  assert.equal(await kept(t, { code: 'EIO', ageDays: 8, referenced: true }), 1);
});
test('EIO: a reference from a session idle for 8 days does not keep the original', LIMIT, async t => {
  const { result } = await prune(t, { code: 'EIO', ageDays: 8, referenced: true, stateAgeDays: 8 });
  assert.equal(result.originals, 1);
});

// Without every active state file it is unknown whether the original is still used.
const unknown = {
  'an active state file cannot be read': ({ io, stateFile }) => ({ open: async (file, ...rest) => file === stateFile ? fail('EIO') : io.open(file, ...rest) }),
  'a state file cannot be checked': ({ stateFile }) => ({ lstat: async file => file === stateFile ? fail('EIO') : fs.lstat(file) }),
  'the state directory cannot be listed': ({ stateDir }) => ({ readdir: async (dir, ...rest) => dir === stateDir ? fail('EACCES') : fs.readdir(dir, ...rest) }),
};
for (const [name, io] of Object.entries(unknown))
  test(`EIO: an original of 8 days is kept when ${name}`, LIMIT, async t => { await kept(t, { code: 'EIO', ageDays: 8, io }); });
