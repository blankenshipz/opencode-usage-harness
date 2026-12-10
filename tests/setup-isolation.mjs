// Test-runner isolation, loaded with `node --import ./tests/setup-isolation.mjs --test ...`
// (see package.json "test"). Every test process gets a fresh HARNESS_STATE_DIR under the OS
// temp dir, so plugin code that resolves statePath() at import time can never write telemetry,
// pending asks or pacing history into a live install. An inherited HARNESS_STATE_DIR (or
// HARNESS_OPENCODE_DB) that points outside the temp dir aborts the run instead of being used.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function resolveLoose(value) {
  // realpath the longest existing ancestor so /tmp symlinks (macOS /var -> /private/var) compare equal.
  let current = path.resolve(value);
  const rest = [];
  for (;;) {
    try { return path.join(realpathSync(current), ...rest.reverse()); } catch {}
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(value);
    rest.push(path.basename(current));
    current = parent;
  }
}

export function underTemp(value, tempRoot = os.tmpdir()) {
  if (!value) return false;
  const root = resolveLoose(tempRoot);
  const target = resolveLoose(value);
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

for (const name of ['HARNESS_STATE_DIR', 'HARNESS_OPENCODE_DB']) {
  const inherited = process.env[name];
  if (inherited && !underTemp(inherited)) {
    process.stderr.write(`refusing to run tests: inherited ${name} is not under the OS temp dir (${os.tmpdir()}); unset it or point it at a mktemp dir\n`);
    process.exit(2);
  }
}

const state = mkdtempSync(path.join(os.tmpdir(), 'harness-test-state-'));
process.env.HARNESS_STATE_DIR = state;
process.env.HARNESS_TEST_ISOLATED = '1';
process.on('exit', () => { try { rmSync(state, { recursive: true, force: true }); } catch {} });
