import './setup-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { underTemp } from './setup-isolation.mjs';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const setup = fileURLToPath(new URL('./setup-isolation.mjs', import.meta.url));

test('the runner isolation setup is loaded: HARNESS_STATE_DIR is a fresh dir under the OS temp dir', () => {
  assert.equal(process.env.HARNESS_TEST_ISOLATED, '1', 'run the suite with `npm test` (node --import ./tests/setup-isolation.mjs --test ...)');
  assert.ok(underTemp(process.env.HARNESS_STATE_DIR), process.env.HARNESS_STATE_DIR);
});

test('every Node test file imports the isolation setup first, so running it directly is isolated too', async () => {
  const missing = [];
  for (const name of (await readdir(path.join(root, 'tests'))).filter(name => name.endsWith('.test.mjs'))) {
    const first = (await readFile(path.join(root, 'tests', name), 'utf8')).split('\n').find(line => /^\s*import\b/.test(line));
    if (first !== "import './setup-isolation.mjs';") missing.push(name);
  }
  assert.deepEqual(missing, []);
});

test('no plugin module resolves its state path outside the OS temp dir', async () => {
  const modules = ['paths.mjs', 'park-yield.mjs', 'deny-records.mjs', 'task-outcomes.mjs', 'short-window-pacing.mjs']
    .map(name => new URL(`../plugins/v2/${name}`, import.meta.url).href);
  const script = `const out = {};
    for (const url of ${JSON.stringify(modules)}) Object.assign(out, await import(url));
    console.log(JSON.stringify({ stateRoot: out.stateRoot, managedConfigRoot: out.managedConfigRoot, pending: out.PENDING_ASKS_FILE, sample: out.statePath('telemetry', 'permission-park.jsonl') }));
    process.exit(0);`;
  const { stdout } = await exec(process.execPath, ['--input-type=module', '--eval', script], { env: process.env });
  const paths = JSON.parse(stdout);
  for (const [name, value] of Object.entries(paths)) assert.ok(underTemp(value), `${name}=${value} is outside ${os.tmpdir()}`);
});

test('every plugin and bin script takes its state root from paths.mjs or HARNESS_STATE_DIR', async () => {
  const offenders = [];
  for (const dir of ['plugins/v2', 'bin']) {
    for (const name of await readdir(path.join(root, dir))) {
      if (!name.endsWith('.mjs')) continue;
      const text = await readFile(path.join(root, dir, name), 'utf8');
      for (const line of text.split('\n')) {
        if (!/local\/state|ocharness', 'state'/.test(line)) continue;
        if (name === 'paths.mjs' || /HARNESS_STATE_DIR/.test(line)) continue;
        offenders.push(`${dir}/${name}: ${line.trim()}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});

test('the setup refuses an inherited HARNESS_STATE_DIR or HARNESS_OPENCODE_DB outside the temp dir', async () => {
  for (const name of ['HARNESS_STATE_DIR', 'HARNESS_OPENCODE_DB']) {
    const env = { ...process.env, [name]: path.join(path.parse(os.tmpdir()).root, 'harness-not-a-temp-state') };
    await assert.rejects(exec(process.execPath, ['--import', setup, '--eval', 'console.log("ran")'], { env }),
      error => error.code === 2 && /refusing to run tests/.test(error.stderr) && !/ran/.test(error.stdout));
  }
  const ok = await exec(process.execPath, ['--import', setup, '--eval', 'console.log(process.env.HARNESS_STATE_DIR)'], { env: process.env });
  const fresh = ok.stdout.trim();
  assert.ok(underTemp(fresh));
  assert.notEqual(fresh, process.env.HARNESS_STATE_DIR);
});
