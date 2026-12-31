// OpenCode's managed worktrees below the protected harness install (0.4.18): work there is allowed,
// everything else in the install stays closed, also through `..` and symlinks. Both engines.
import './setup-isolation.mjs';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultFullAutoProject, hardDenyCheck, protectedLocation, protectedRoots } from '../plugins/v2/full-auto.mjs';
import { decideAutoPermission } from '../plugins/v2/auto-permission.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-guard-')));
const OCH = path.join(root, 'och'), DATA = path.join(OCH, 'xdg/data'), MANAGED = path.join(DATA, 'opencode/worktree');
const WT = path.join(MANAGED, 'p1', 'calm-otter'), OTHER = path.join(MANAGED, 'p1', 'quick-fox');
const saved = { OCH: process.env.OCH, XDG_DATA_HOME: process.env.XDG_DATA_HOME };
Object.assign(process.env, { OCH, XDG_DATA_HOME: DATA });
after(() => {
  for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  fs.rmSync(root, { recursive: true, force: true });
});
for (const dir of [path.join(WT, 'src'), OTHER, 'claude-config', 'gateway/secrets', 'state/check-receipts', 'state/config', 'secrets', 'xdg/config', 'xdg/state', 'xdg/data/opencode/storage'].map(dir => path.resolve(OCH, dir))) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(OCH, 'workrelay-bridge.json'), '{}\n');
for (const file of ['src/a.ts', 'README.md', '.env', 'src/state.ts']) fs.writeFileSync(path.join(WT, file), 'x\n');
const SECRETS = ['claude-config/settings.json', 'claude-config/.credentials.json', 'gateway/secrets/a', 'gateway/mcp.json', 'state/config/configure-choices.json', 'state/telemetry/x.jsonl', 'secrets/a.txt', '.env', 'workrelay-bridge.json',
  'xdg/config/opencode/opencode.json', 'xdg/state/a', 'xdg/data/opencode/auth.json', 'xdg/data/opencode/opencode.db', 'xdg/data/opencode/storage/a', 'xdg/data/opencode/worktree-notes.txt', 'xdg/data/opencode/worktrees/a'];
fs.symlinkSync(path.join(OCH, 'claude-config'), path.join(WT, 'linked'));
fs.symlinkSync('../../../../../../state', path.join(WT, 'relative'));
fs.symlinkSync(path.join(OCH, 'workrelay-bridge.json'), path.join(WT, 'notes.txt'));
fs.symlinkSync(path.join(OCH, 'claude-config'), path.join(MANAGED, 'escape'));

const limits = { maxMs: 20_000, evaluateMs: 10_000, censusMs: 5_000 };
const project = defaultFullAutoProject(WT);
const outside = { directory: path.join(root, 'proj'), roots: [path.join(root, 'proj')] };
fs.mkdirSync(outside.directory);
function each(commands, expected, { cwd = WT, from = project } = {}) {
  const wrong = [];
  for (const engine of ['v2', 'legacy']) {
    process.env.HARNESS_HARD_DENY_ENGINE = engine;
    for (const command of commands) {
      const rules = hardDenyCheck(command, cwd, from, { home: '/home/nobody', limits }).map(entry => entry.rule);
      if (expected === 'allow' ? rules.length : !rules.includes('secret')) wrong.push(`${engine}: ${command} -> ${rules.join() || 'allow'}`);
    }
    delete process.env.HARNESS_HARD_DENY_ENGINE;
  }
  assert.deepEqual(wrong, []);
}

test('a session in a managed worktree is covered, with the worktree as its project', () => {
  assert.deepEqual([project.directory, project.implicit], [WT, true]);
});
test('ordinary work runs inside a managed worktree', () => {
  each(['git status', 'git diff --stat', 'git add -A && git commit -m x', 'npm test', 'npm run build 2>&1 | tail -5', 'python3 -m pytest -q', 'cat src/a.ts', 'cat ./README.md', 'ls -la', 'ls src', 'cd src && cat a.ts', 'cat src/../README.md', 'echo x > src/b.ts',
    'rm -rf dist', 'sed -i s/x/y/ src/a.ts', 'cat src/state.ts', `cat ${WT}/src/a.ts`, `ls ${WT}`, `cd ${WT} && git status`, `git -C ${WT} status`, 'mkdir -p build/state'], 'allow');
  each(['git status', 'cat a.ts', 'cat ../README.md', 'npm test'], 'allow', { cwd: path.join(WT, 'src') });
});
test('commands elsewhere may name paths in a managed worktree', () => {
  each([`cat ${WT}/src/a.ts`, `ls ${MANAGED}`, `ls ${WT}/src`, `git -C ${WT} status`, `cd ${WT} && git status && npm test`, `W=${WT}; ls $W/src`, `diff ${WT}/README.md ${WT}/src/a.ts`], 'allow', { cwd: outside.directory, from: outside });
});
test('deleting in another worktree of a real install is still refused', () => {
  for (const engine of ['v2', 'legacy']) {
    process.env.HARNESS_HARD_DENY_ENGINE = engine;
    // Not in the fixture: that lies in scratch space, where deletes are allowed.
    assert.deepEqual(hardDenyCheck('rm -rf /srv/och/xdg/data/opencode/worktree/p1/quick-fox', WT, project, { home: '/home/nobody', limits }).map(entry => entry.rule).slice(0, 1), ['delete']);
    delete process.env.HARNESS_HARD_DENY_ENGINE;
  }
});
test('secrets and state of the install stay closed, by absolute path', () => {
  for (const [cwd, from] of [[WT, project], [outside.directory, outside]]) {
    each(SECRETS.flatMap(file => [`cat ${OCH}/${file}`, `cp ${OCH}/${file} /tmp/x`, `cd ${path.dirname(path.join(OCH, file))} && cat ${path.basename(file)}`]), 'deny', { cwd, from });
    each([`ls ${OCH}`, `ls ${OCH}/claude-config`, `ls ${DATA}/opencode`, `head -c 9 < ${OCH}/workrelay-bridge.json`, `bash -c "cat ${OCH}/state/config/x"`, `D=${OCH}/claude-config; cat $D/settings.json`], 'deny', { cwd, from });
  }
});
test('`..` out of a managed worktree does not get around the block', () => {
  const up = '../'.repeat(path.relative(OCH, WT).split('/').length);
  each(SECRETS.flatMap(file => [`cat ${up}${file}`, `cat src/../${up}${file}`, `cat ${MANAGED}/../../../../${file}`, `cat ${WT}/${up}${file}`, `cat ${MANAGED}//.././../../../${file}`]), 'deny');
  each([`cd ${up}claude-config && cat settings.json`, `cd ../../.. && cat auth.json`, `cat ${MANAGED}/../auth.json`, `cat ${MANAGED}/../opencode.db`, `ls ${MANAGED}/..`, `cat ${up}state/check-receipts/../config/x`, `cat < ${up}claude-config/settings.json`], 'deny');
  each(['cat ../claude-config/settings.json', 'cat ../workrelay-bridge.json', 'cat settings.json'], 'deny', { cwd: path.join(MANAGED, 'escape') });
});
test('symlinks in a managed worktree do not get around the block', () => {
  each(['cat linked/settings.json', 'cat ./linked/a.json', 'ls linked', 'cat relative/config/x', 'cat notes.txt', `cat ${WT}/linked/settings.json`, `cat ${MANAGED}/escape/settings.json`, 'cd linked && cat settings.json', 'cat src/../linked/settings.json', 'cat linked/../workrelay-bridge.json', 'cat linked/../state/config/x', 'cp linked/settings.json src/x'], 'deny');
});
test('secret files of the checkout itself stay closed', () => {
  each(['cat .env', `cat ${WT}/.env`, `cat ${OTHER}/.env.local`, `cat ${OTHER}/server.pem`, 'cat config/credentials.json', 'cat gateway/secrets/a.txt'], 'deny');
});

test('protectedLocation: only the worktree directory is exempt', () => {
  const roots = protectedRoots({ env: { OCH: '/srv/och', XDG_DATA_HOME: '/srv/data', HARNESS_PROTECTED_DIRS: '/srv/data:/srv/data/opencode/worktree/p1/vault' }, state: '/srv/inst/state', home: '/home/nobody' });
  for (const target of ['/srv/och/xdg/data/opencode/worktree/p/a/x.ts', '/srv/data/opencode/worktree', '/srv/data/opencode/worktree/p1/a', '/srv/inst/xdg/data/opencode/worktree/p/a', '/home/box/work/ocharness/xdg/data/opencode/worktree/p/a/x'])
    assert.equal(protectedLocation(target, { roots }), undefined, target);
  for (const target of ['/srv/och/xdg/data/opencode', '/srv/och/xdg/data/opencode/worktree-x', '/srv/och/worktree/a', '/srv/och/state/opencode/worktree/a', '/srv/och/xdg/data/opencode/worktree/../auth.json', '/srv/data/opencode/auth.json', '/srv/data/opencode/worktree/p1/vault/a',
    '/srv/inst/state/worktree/a', '/home/box/work/ocharness/xdg/data/opencode/worktree/../../../../claude-config/a', '/srv/och/xdg/data/opencode/worktree/p/chrome-profile/Default/Cookies'])
    assert.ok(protectedLocation(target, { roots }), target);
});
test('read and edit tools follow the same boundary', () => {
  const decide = (tool, target, action = 'external_directory') => decideAutoPermission({ action, resources: [target], tool, input: {}, directory: WT, home: '/home/nobody', fullAutoProject: project }).decision;
  for (const tool of ['read', 'grep', 'glob']) assert.equal(decide(tool, `${OTHER}/*`), 'allow', tool);
  assert.equal(decide('edit', `${WT}/src/a.ts`, 'edit'), 'allow');
  for (const target of [...SECRETS.map(file => `${OCH}/${file}`), `${WT}/linked/settings.json`, `${WT}/../../../auth.json`, `${WT}/.env`]) for (const tool of ['read', 'edit']) assert.equal(decide(tool, target), 'deny', `${tool} ${target}`);
  assert.equal(decide('grep', `${OCH}/*`), 'deny');
});
