// no_push_deploy and no_push_main_or_deploy (0.4.18), on both hard-deny engines.
import './setup-isolation.mjs';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fullAutoProjectFor, hardDenyCheck, hardDenyMessage, loadFullAutoProjects, pushDeployDanger } from '../plugins/v2/full-auto.mjs';
import { installShellGuard } from '../plugins/v2/shell-guard.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'push-flags-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
const repo = (name, branch, ...settings) => {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'x');
  if (branch !== 'main') git(dir, 'checkout', '-q', '-b', branch);
  for (const [key, value] of settings) git(dir, 'config', key, value);
  return dir;
};
const FEATURE = repo('feature', 'feat/x', ['alias.p', 'push'], ['alias.ship', '!git push origin main']);
const MAIN = repo('main', 'main'), MASTER = repo('master', 'master');
const none = dir => ({ directory: dir, roots: [dir] });
const noDeploy = dir => ({ ...none(dir), noPushDeploy: true });
const noMain = dir => ({ ...none(dir), noPushMainOrDeploy: true });
const limits = { maxMs: 20_000, evaluateMs: 10_000, censusMs: 5_000 }; // verdicts, not latency

const ENGINES = ['v2', 'legacy'];
function verdict(engine, command, project, cwd = project.directory) {
  process.env.HARNESS_HARD_DENY_ENGINE = engine;
  try {
    const found = hardDenyCheck(command, cwd, project, { home: '/home/nobody', limits });
    return !found.length ? 'allow' : found.some(entry => entry.rule === 'publish') ? 'deny' : [...new Set(found.map(entry => entry.rule))].join('+');
  } finally { delete process.env.HARNESS_HARD_DENY_ENGINE; }
}
const each = (commands, project, expected, { cwd, engines = ENGINES } = {}) => {
  const wrong = [];
  for (const engine of engines) for (const command of commands) { const got = verdict(engine, command, project, cwd); if (got !== expected) wrong.push(`${engine}: ${command} -> ${got}, expected ${expected}`); }
  assert.deepEqual(wrong, []);
};

const DEPLOYS = [
  'gh pr merge 1 --squash', 'gh release create v1', 'gh workflow run deploy.yml', 'gh api -X PUT repos/o/r/pulls/1/merge',
  'railway up', 'railway up --detach', 'railway --service api up', 'railway deploy', 'railway redeploy', 'wrangler deploy', 'wrangler publish', 'npx wrangler@3 pages deploy dist', 'wrangler --env production deploy',
  'eas submit -p ios', 'eas update --branch production', 'eas build --platform ios --auto-submit', 'npx eas-cli submit', 'vercel', 'vercel deploy', 'vercel --prod', 'npx vercel@latest --prod', 'vercel --token t deploy --prod',
  'npm publish', 'npm publish --access public', 'yarn publish', 'yarn npm publish', 'pnpm -r publish', 'npm --workspace a publish', 'npm run deploy', 'npm run deploy:prod', 'yarn deploy', 'pnpm exec wrangler deploy',
  'docker push registry.example.com/a', 'docker compose push', 'docker buildx build --push -t a .', 'docker image push a', 'fly deploy', 'flyctl deploy --remote-only', 'fly -a app deploy', 'netlify deploy --prod', 'firebase deploy',
  'heroku container:release web', 'terraform apply -auto-approve', 'kubectl apply -f k8s', 'kubectl -n prod rollout restart deploy/api', 'helm upgrade a ./chart', 'gcloud run deploy api', 'gcloud app deploy',
  'aws s3 sync dist s3://bucket', 'aws lambda update-function-code --function-name f', 'twine upload dist/a', 'cargo publish', 'make deploy', './scripts/deploy.sh', 'bash scripts/deploy.sh', 'bash -e scripts/deploy.sh', 'node scripts/deploy.mjs',
  'rsync -a dist/ host:/srv/app', 'scp a.txt user@host:/srv/a.txt',
];
const DEPLOY_BYPASSES = [
  'npm test && railway up', 'true; vercel --prod', 'false || npm publish', 'echo x | railway up', '(cd sub && fly deploy)', 'if true; then npm publish; fi', 'bash -c "railway up"', 'sh -c "cd sub && npm publish"', 'CI=1 railway up',
  'env CI=1 npm publish', 'timeout 60 railway up', 'nohup fly deploy &', 'command npm publish', '/usr/local/bin/railway up', './node_modules/.bin/vercel --prod', 'T=up; railway $T', 'eval "npm publish"',
];
const HARMLESS = [
  'git status', 'git fetch origin', 'git pull --ff-only', 'git commit -m "deploy: push to main"', 'git log --grep push', 'gh pr view 1', 'gh pr checks', 'gh api repos/o/r/pulls/1', 'railway logs', 'railway status', 'vercel ls', 'vercel env ls',
  'vercel build', 'npm test', 'npm ci', 'npm run build', 'npm run test:unit', 'yarn install', 'pnpm install', 'docker build -t a .', 'docker compose up -d', 'eas build --platform ios --profile preview', 'eas build:list', 'eas update:list',
  'wrangler dev', 'fly logs', 'kubectl get pods', 'kubectl rollout status deploy/api', 'terraform plan', 'helm repo update', 'aws s3 cp s3://bucket/a a', 'aws s3 ls', 'make test', 'grep -rn vercel src', 'echo railway up', 'ls scripts/deploy.sh', 'cargo build',
];

test('no_push_deploy: every push is refused', () => {
  each([
    'git push', 'git push origin feat/x', 'git push -u origin feat/x', 'git push origin main', 'git push --dry-run', 'git push --tags', `git -C ${FEATURE} push`, 'git -C sub push', 'git --no-pager push', 'git -c core.pager=cat push',
    'gh pr create --fill', 'git send-pack origin feat/x', 'git subtree push --prefix sub origin feat/x', 'git lfs push origin feat/x',
    'npm test && git push', 'git add -A; git commit -m x; git push', 'git status | git push', 'cd sub && git push', '(git push)', 'bash -c "git push"', 'sh -c "true && git push origin feat/x"', 'env A=1 git push', 'A=1 git push', 'timeout 9 git push',
    '/usr/bin/git push', 'eval "git push"', 'if true; then git push; fi', 'git p origin feat/x', 'git ship', 'P=push; git $P', 'ssh host "cd a && git push"', 'python3 -c "import subprocess; subprocess.run(\'git push\', shell=True)"',
  ], noDeploy(FEATURE), 'deny');
});
for (const [name, flagged] of [['no_push_deploy', noDeploy], ['no_push_main_or_deploy', noMain]]) {
  test(`${name}: deploys and publishes are refused, also when wrapped or chained`, () => {
    each(DEPLOYS, flagged(FEATURE), 'deny');
    each(DEPLOY_BYPASSES, flagged(FEATURE), 'deny');
  });
  test(`${name}: ordinary work is allowed`, () => each(HARMLESS, flagged(FEATURE), 'allow'));
}
test('v2 sees deploys in heredocs, functions, inline code and loops', () => {
  each(['bash <<EOF\nrailway up\nEOF', 'f() { npm publish; }; f', 'for t in vercel; do $t --prod; done', "node -e \"require('child_process').execSync('npm publish')\"", 'echo "railway up" | bash', 'xargs -n1 railway up < a.txt', "trap 'git push origin main' EXIT"], noDeploy(FEATURE), 'deny', { engines: ['v2'] });
});
test('without a flag nothing changes', () => {
  for (const command of ['git push', 'git push origin main', 'railway up', 'npm publish', 'vercel --prod', 'gh pr merge 1']) each([command], none(FEATURE), 'allow');
  assert.equal(pushDeployDanger(['git', 'push'], none(FEATURE)), undefined);
});

test('no_push_main_or_deploy: named feature branches may be pushed', () => {
  each([
    'git push -u origin feat/my-branch', 'git push origin feat/x', 'git push --set-upstream origin fix/main-menu', 'git push origin HEAD:feat/x', 'git push origin HEAD:refs/heads/feat/x', 'git push origin main:feat/from-main',
    'git push -o ci.skip origin feat/x', 'git push origin feat/x feat/y', 'git push origin maintenance', 'git push origin feature/master', 'git push origin tag v1', 'git checkout -b feat/z && git push -u origin feat/z', 'cd sub && git push origin feat/x',
    'gh pr create --fill', 'git -C sub push origin feat/x',
  ], noMain(FEATURE), 'allow');
  each(['B=feat/x; git push origin $B'], noMain(FEATURE), 'allow', { engines: ['v2'] }); // legacy refuses every variable in a push
  // On a feature branch a push without a branch goes to that branch.
  each(['git push', 'git push origin', 'git push -u origin HEAD', 'git push origin @', 'git add -A && git commit -m x && git push'], noMain(FEATURE), 'allow');
});
test('no_push_main_or_deploy: every form that reaches main or master is refused', () => {
  each([
    'git push origin main', 'git push origin master', 'git push origin HEAD:main', 'git push origin HEAD:master', 'git push origin HEAD:refs/heads/main', 'git push origin feat/x:main', 'git push origin feat/x:refs/heads/master', 'git push origin refs/heads/main',
    'git push origin heads/main', 'git push origin feat/x main', 'git push --all', 'git push --all origin', 'git push origin --all', 'git push --branches origin', 'git push --al origin', 'git push origin :', "git push origin 'refs/heads/*:refs/heads/*'",
    'git push -u origin main', 'git push -o ci.skip origin main', 'git push --repo origin origin main', 'git push -- origin main', 'git push https://example.com/r.git main', `git -C ${FEATURE} push origin main`, 'git -C sub push origin main', 'git --git-dir=.git push origin main',
    'npm test && git push origin main', 'git push origin feat/x && git push origin main', 'git push origin feat/x; git push origin HEAD:main', '(git push origin main)', 'bash -c "git push origin main"', 'env A=1 git push origin main', 'git p origin main', 'git ship',
    'B=main; git push origin $B', 'B=main; git push origin HEAD:$B', 'git send-pack origin main', 'git send-pack origin', 'git subtree push --prefix sub origin main', 'eval "git push origin main"',
  ], noMain(FEATURE), 'deny');
  for (const command of ['git push --mirror', 'git push origin +main', 'git push --force origin main']) for (const engine of ENGINES) assert.match(verdict(engine, command, noMain(FEATURE)), /deny|history/, `${engine} ${command}`);
  for (const dir of [MAIN, MASTER]) each(['git push', 'git push origin', 'git push origin HEAD', 'git push -u origin @', 'git commit -m x && git push', 'cd sub && git push'], noMain(dir), 'deny');
  each([`git -C ${MAIN} push`, `cd ${MAIN} && git push`], noMain(FEATURE), 'deny');
});
test('no_push_main_or_deploy: a branch name from a substitution is resolved or refused', () => {
  const forms = ['git push origin "$(git branch --show-current)"', 'git push origin $(git rev-parse --abbrev-ref HEAD)', 'B=$(git branch --show-current); git push -u origin "$B"', 'git push origin HEAD:$(git branch --show-current)', 'git push origin "$(cat branch.txt)"'];
  for (const command of forms) for (const dir of [MAIN, MASTER]) for (const engine of ENGINES) assert.notEqual(verdict(engine, command, noMain(dir)), 'allow', `${engine} ${dir} ${command}`);
  each(forms.slice(0, 1), noMain(FEATURE), 'allow', { engines: ['v2'] });
});
test('no_push_main_or_deploy: push settings that lead to main are followed', () => {
  each(['git push origin feat/x', 'git push'], noMain(repo('mapped', 'feat/x', ['remote.origin.push', 'refs/heads/feat/x:refs/heads/main'])), 'deny');
  each(['git push origin feat/x', 'git push'], noMain(repo('upstream', 'feat/x', ['push.default', 'upstream'], ['branch.feat/x.remote', 'origin'], ['branch.feat/x.merge', 'refs/heads/main'])), 'deny');
  each(['git push'], noMain(repo('matching', 'feat/x', ['push.default', 'matching'])), 'deny');
  each(['git push origin feat/x', 'git push'], noMain(repo('mirror', 'feat/x', ['remote.origin.mirror', 'true'])), 'deny');
});
test('no_push_main_or_deploy: an ambiguous push does not run and asks for the branch name', () => {
  const ambiguous = ['git switch main && git push', 'git checkout main; git push', 'git push origin "$BRANCH"', 'git push origin HEAD:$BRANCH', 'git config push.default upstream && git push origin feat/x'];
  for (const engine of ENGINES) for (const command of ambiguous) assert.notEqual(verdict(engine, command, noMain(FEATURE)), 'allow', `${engine} ${command}`);
  each(['git push'], noMain(path.join(root, 'not-a-repository')), 'opaque', { engines: ['v2'] });
  const entries = hardDenyCheck('git switch main && git push', FEATURE, noMain(FEATURE), { limits });
  assert.match(hardDenyMessage(entries, 'git push'), /name the feature branch: git push -u origin <feature-branch>/);
});
test('no_push_main_or_deploy: sudo and ssh are refused, ssh keys and look-alikes are not', () => {
  each(['sudo ls', 'sudo -u deploy ls', 'doas ls', 'true && sudo systemctl restart x', 'bash -c "sudo ls"', 'ssh host', 'ssh host ls', 'ssh -i k user@host "ls"', '/usr/bin/ssh host ls', 'env A=1 ssh host ls', 'sftp host', 'scp host:/srv/a a', 'rsync host:/srv/a a', 'ssh host sudo ls'], noMain(FEATURE), 'deny');
  each(['ssh-keygen -l -f a.pub', 'ssh -V', 'echo sudo', 'grep -rn ssh src', 'rsync -a a/ b/', 'GIT_SSH_COMMAND="ssh -i k" git fetch'], noMain(FEATURE), 'allow');
  // no_push_deploy alone is about publishing; copying from a host is not.
  each(['sudo ls', 'ssh host ls', 'scp host:/srv/a a'], noDeploy(FEATURE), 'allow');
});
test('both flags together: the stricter answer wins', () => {
  const both = { ...noDeploy(FEATURE), noPushMainOrDeploy: true };
  each(['git push origin feat/x', 'gh pr create --fill', 'sudo ls', 'ssh host ls', 'railway up'], both, 'deny');
});

// --- configuration, worktrees and the installed guard ---

const choices = path.join(root, 'choices.json');
const load = entries => { fs.writeFileSync(choices, JSON.stringify({ full_auto_projects: entries })); return loadFullAutoProjects({ choicesPath: choices }); };
test('the flags are read from configure-choices.json', () => {
  const [a, b, c, d] = load([{ directory: FEATURE, no_push_deploy: true }, { directory: MAIN, no_push_main_or_deploy: true }, { directory: MASTER, no_push_deploy: false }, { directory: path.join(root, 'odd'), no_push_deploy: 'true' }]);
  assert.deepEqual([a.noPushDeploy, a.noPushMainOrDeploy], [true, undefined]);
  assert.deepEqual([b.noPushDeploy, b.noPushMainOrDeploy], [undefined, true]);
  assert.equal(c.noPushDeploy, undefined);
  assert.equal(d.noPushDeploy, true); // written by hand: anything but false counts
});
test('a linked worktree and a nested project keep the flags of the repository', () => {
  const linked = path.join(root, 'data', 'opencode', 'worktree', 'id', 'calm-otter');
  fs.mkdirSync(path.dirname(linked), { recursive: true });
  git(FEATURE, 'worktree', 'add', '-q', '-b', 'opencode/calm-otter', linked);
  const projects = load([{ directory: root }, { directory: FEATURE, no_push_deploy: true }]);
  for (const dir of [linked, FEATURE, path.join(FEATURE, 'sub')]) {
    const project = fullAutoProjectFor(dir, projects);
    assert.equal(project.noPushDeploy, true, dir);
    each(['git push origin opencode/calm-otter', 'railway up'], project, 'deny', { cwd: dir });
  }
  assert.equal(fullAutoProjectFor(MAIN, projects).noPushDeploy, undefined);
  // Not below any listed project: the default profile, plus the flag.
  const alone = fullAutoProjectFor(linked, load([{ directory: FEATURE, no_push_main_or_deploy: true }]));
  assert.deepEqual([alone.directory, alone.noPushMainOrDeploy], [linked, true]);
  each(['git push', 'git push -u origin opencode/calm-otter'], alone, 'allow');
  each(['git push origin HEAD:main'], alone, 'deny');
});
test('the installed guard throws on a refused push and stays silent on an allowed one', async () => {
  const projects = load([{ directory: FEATURE, no_push_main_or_deploy: true }]);
  const hooks = {}, evaluate = [], log = [];
  const ctx = { location: { directory: FEATURE }, agent: { list: async () => [] }, tool: { hook: async (name, fn) => { hooks[name] = fn; } }, permission: { hook: async (_, fn) => { evaluate.push(fn); }, assert: async () => { throw new Error('asked'); } } };
  await installShellGuard(ctx, { fullAutoProjects: () => projects, denyLog: record => { log.push(record.rule); } });
  const call = (id, command) => hooks['execute.before']({ tool: 'shell', sessionID: 's', agent: 'harness-builder', messageID: 'm', id, input: { command } });
  await assert.rejects(call('1', 'git push origin main'), /HARD DENY .*no_push_main_or_deploy.*Record a resumable blocker/s);
  assert.deepEqual(log, ['publish']);
  // The native ask for an allowed push is answered, although its resource has no directory.
  for (const [id, command] of [['2', 'git push'], ['3', 'git push -u origin feat/x']]) {
    await call(id, command);
    const event = { action: 'shell', sessionID: 's', agent: 'harness-builder', resources: [command], source: { type: 'tool', messageID: 'm', id }, effect: 'ask' };
    for (const hook of evaluate) await hook(event);
    assert.equal(event.effect, 'allow', command);
  }
});
