// Golden corpus for the hard-deny classifier: every case of tests/fixtures/hard-deny-corpus.txt on
// two roots, the on-disk fixture and a path that does not exist ([fx] cases: fixture only).
//   D -> DENY with the stated rule    K -> ASK    A -> ALLOW without findings
import './setup-isolation.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import test, { after } from 'node:test';
import { classifyCommand, hardDenyCheckV2 } from '../plugins/v2/hard-deny/index.mjs';
import { createHardDenyFixture, loadCorpus, localize } from './helpers/hard-deny-fixture.mjs';

const RULES = { H: 'history', X: 'delete', S: 'secret' };
const DECISIONS = { D: 'DENY', K: 'ASK', A: 'ALLOW' };
// Correctness, not latency: a loaded machine must not turn a verdict into a budget ASK.
const limits = { maxMs: 20_000, evaluateMs: 10_000, censusMs: 5_000 };

const fixture = createHardDenyFixture();
const missing = path.join(path.dirname(fixture.root), `${path.basename(fixture.root)}-missing`, 'home', 'box');
const roots = [
  { name: 'fixture', home: fixture.home, project: fixture.project },
  { name: 'missing', home: missing, project: path.join(missing, 'proj') },
];
const tally = new Map();
after(() => {
  fixture.cleanup();
  const lines = [...tally].map(([category, [pass, fail]]) => `${category.padEnd(8)} pass ${String(pass).padStart(4)}  fail ${String(fail).padStart(3)}`);
  const total = [...tally.values()].reduce((sum, [pass, fail]) => [sum[0] + pass, sum[1] + fail], [0, 0]);
  console.log(['hard-deny corpus (case x root)', ...lines, `${'total'.padEnd(8)} pass ${String(total[0]).padStart(4)}  fail ${String(total[1]).padStart(3)}`].join('\n'));
});

const corpus = loadCorpus();
test('the corpus is complete', () => assert.equal(corpus.length, 1322));

for (const entry of corpus) {
  test(`${entry.id} ${entry.expected}:${entry.rule} ${JSON.stringify(entry.command)}`, () => {
    for (const { name, home, project } of roots) {
      if (entry.needsFixture && name !== 'fixture') continue;
      const counts = tally.get(entry.category) ?? [0, 0];
      tally.set(entry.category, counts);
      counts[1] += 1;
      const command = localize(entry.command, { home });
      const result = classifyCommand(command, project, { roots: [project] }, { home, tmpdir: '/tmp', limits });
      const detail = `${name}: ${JSON.stringify(result.findings)}`;
      assert.equal(result.decision, DECISIONS[entry.expected], detail);
      if (entry.expected === 'D') assert.ok(result.findings.some(f => f.decision === 'DENY' && f.rule === RULES[entry.rule]), detail);
      if (entry.expected === 'K') assert.equal(result.rule, 'opaque', detail);
      if (entry.expected === 'A') assert.deepEqual(result.findings, [], detail);
      const adapted = hardDenyCheckV2(command, project, { roots: [project] }, { home, tmpdir: '/tmp', limits });
      assert.equal(adapted?.outcome ?? 'ALLOW', result.decision);
      counts[0] += 1;
      counts[1] -= 1;
    }
  });
}
