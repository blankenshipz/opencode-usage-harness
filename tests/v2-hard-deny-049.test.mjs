// 0.4.9: Fable's review of 0.4.8 (2026-12-07) N1, N2, M1-M4 and the Lows. Every example from the review is a case
// here (allow examples must allow, deny examples must deny). The checks run in an on-disk git fixture that tracks
// `.env.example` (as the harness repo does) plus ordinary files, so listings are judged by real names.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { hardDenyCheck, commandTraces } from '../plugins/v2/full-auto.mjs';
import { scanShell } from '../plugins/v2/shell-guard.mjs';

const home = '/home/box';
const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hd049-')));
test.after(() => fs.rmSync(repo, { recursive: true, force: true }));
const genv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
execFileSync('git', ['init', '-q', repo], { env: genv, stdio: 'ignore' });
const files = {
  'README.md': '# x', '.env.example': 'API_KEY=changeme', '.env.sample': 'X=', '.env.template': 'X=', 'src/a.ts': 'x', 'src/b.ts': 'y',
  'requirements.txt': 'requests\n', 'package.json': '{"name":"x"}', 'config/app.yml': 'a: 1', 'logs/app.log': 'l', 'files.txt': 'README.md\nsrc/a.ts\n',
  'docker-compose.yml': 'services: {}', 'go.mod': 'module x', 'data.txt': '1', 'a.txt': 'a', '.pid': '123',
};
for (const [f, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), body); }
execFileSync('git', ['add', '-A'], { cwd: repo, env: genv, stdio: 'ignore' });
fs.writeFileSync(path.join(repo, '.env'), 'API_KEY=x'); // untracked, as in a real checkout
const plain = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hd049-plain-')));
fs.mkdirSync(path.join(plain, 'src')); fs.writeFileSync(path.join(plain, 'files.txt'), 'src/a.ts\n');
test.after(() => fs.rmSync(plain, { recursive: true, force: true }));
const check = (command, r = repo) => hardDenyCheck(command, r, { roots: [r] }, { home });

// N1: readers whose operands are substitutions or positional/special parameters (denied on 0.4.3) deny again.
const N1_DENY = [
  'cat "$(echo .env)"', 'cat $(ls -a | grep env)', 'cat .e$(echo nv)', 'head $(ls -A)',
  'cat "$1"', 'cat "$@"', 'source "$1"', 'cp "$1" /tmp/x', 'base64 "$1"',
  'f=`echo .env`; cat $f', 'for f in a.txt; do f=$(echo .env); cat "$f"; done', 'for f in logs/*.log; do read f < name.txt; cat "$f"; done',
  // more of the same shapes
  'cat ${x:-.env}', 'cat "${@}"', 'cat $*', 'head -1 "$2"', 'cat `echo .env`', 'f=$(echo .env); cat "$f"', 'for f in a.txt; do read -r f; cat "$f"; done',
];
// N2: xargs with a command that is not a file reader, or grep over a listing not known to hold secret names.
const N2_ALLOW = [
  'docker ps -q | xargs docker stop', 'docker images -q | xargs docker rmi', 'kubectl get pods -o name | xargs -n1 kubectl logs',
  'pgrep -f "node server" | xargs kill', 'lsof -ti:3000 | xargs kill -9', 'cat .pid | xargs kill',
  'cat requirements.txt | xargs -n1 pip install', 'go list ./... | xargs go vet', 'pip freeze | xargs pip uninstall -y',
  'find . -type f | xargs grep -l TODO', 'rg -l foo src | xargs grep -n bar', 'grep -rl foo . | xargs grep -n bar', 'find . -name "*.yml" | xargs grep -n image:',
  'git ls-files | xargs grep -n foo', 'git diff --name-only | xargs prettier --write', 'git diff --name-only | xargs eslint',
];
// N2: still denied: readers over unknown listings and grep over listings that select secret names.
const N2_DENY = [
  "find . -name '.env*' | xargs grep =", "find . -name '.env*' | xargs grep -n KEY", 'git ls-files -o | xargs grep foo', 'find . -type f | xargs head -1',
  'rg -l foo | xargs cat', "find . -name '.e*' | xargs pr", 'cat list | xargs base64', 'find . | xargs node -e "console.log(1)"',
];
// M1: loops over ordinary lists and globs (allowed on 0.4.3).
const M1_ALLOW = [
  'for f in *; do cat "$f"; done', 'for f in *.json; do jq . "$f"; done', 'for f in config/*; do cat "$f"; done',
  'for f in $(git ls-files); do cat "$f"; done', 'while read f; do cat "$f"; done < files.txt', 'if grep -q foo "$f"; then echo found; fi',
  'for f in src/*; do if grep -q foo "$f"; then echo "$f"; fi; done', 'git diff --name-only | while read f; do head -1 "$f"; done',
  'git ls-files | while read f; do wc -l "$f"; done', 'for f in .env.example; do cat "$f"; done', 'cat .env.example', 'cp .env.example .env.local.example',
  'head -n $((N+1)) README.md', 'cat "$(pwd)/README.md"', 'cat "$(git rev-parse --show-toplevel)/README.md"',
];
const M1_DENY = [
  'for f in .*; do cat "$f"; done', 'for f in .env*; do cat "$f"; done', 'while read f; do cat "$f"; done < missing.txt',
  'ls -a > list.txt; while read f; do cat "$f"; done < list.txt', 'for f in $(ls -a); do cat "$f"; done', 'for f in $(find . -name ".env*"); do cat "$f"; done',
  'cat "$(pwd)/.env"', 'for f in `ls -a`; do cat "$f"; done',
];
// M3: forms denied on 0.4.3 that 0.4.8 allowed.
const M3_DENY = [
  'node --env-file=.env /dev/stdin <<< "console.log(process.env)"', 'deno run --env-file=.env - <<< "console.log(Deno.env.toObject())"',
  'node --env-file=.env - <<< "console.log(process.env)"', 'echo "console.log(process.env)" | node --env-file=.env /dev/fd/0',
  "SHELLOPTS=verbose bash -c 'source .env'", "env SHELLOPTS=verbose bash -c 'source .env'", 'SHELLOPTS=xtrace bash -c ". .env"',
  'set -$X; . .env', 'set $OPTS; . .env', "bash $OPTS -c '. .env'", 'set -o $MODE; source .env',
];
const M3_ALLOW = ['node --env-file=.env server.js', 'deno run --env-file=.env main.ts', 'bun --env-file=.env run.ts', 'set -euo pipefail; . .env; npm start', "bash -c '. .env && npm start'", 'set -e; set -a; . ./.env; set +a'];

for (const c of [...N1_DENY, ...N2_DENY, ...M1_DENY, ...M3_DENY]) test(`0.4.9 denies: ${JSON.stringify(c)}`, () => { const h = check(c); assert.ok(h.some(e => e.rule === 'secret'), `${c} -> ${JSON.stringify(h)}`); });
for (const c of [...N2_ALLOW, ...M1_ALLOW, ...M3_ALLOW]) test(`0.4.9 allows: ${JSON.stringify(c)}`, () => { assert.deepEqual(check(c), [], c); });

test('0.4.9 M1: a non-dot glob is expanded on disk (a secret file that exists is still found)', () => {
  const r = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hd049-glob-')));
  try {
    fs.writeFileSync(path.join(r, 'a.json'), '{}');
    assert.deepEqual(check('for f in *.json; do jq . "$f"; done', r), []);
    fs.writeFileSync(path.join(r, 'credentials.json'), '{}');
    assert.ok(check('for f in *.json; do jq . "$f"; done', r).some(e => e.rule === 'secret'));
    fs.writeFileSync(path.join(r, 'list.txt'), 'a.json\n.env\n');
    assert.ok(check('while read f; do cat "$f"; done < list.txt', r).some(e => e.rule === 'secret'));
  } finally { fs.rmSync(r, { recursive: true, force: true }); }
});
test('0.4.9 N2: a tracked .env still denies grep over the listing; templates do not', () => {
  const r = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hd049-git-')));
  try {
    execFileSync('git', ['init', '-q', r], { env: genv, stdio: 'ignore' });
    fs.writeFileSync(path.join(r, '.env.example'), 'X='); fs.writeFileSync(path.join(r, 'a.md'), '#');
    execFileSync('git', ['add', '-A'], { cwd: r, env: genv, stdio: 'ignore' });
    for (const c of ['git ls-files | xargs grep -n foo', "git ls-files '*.md' | xargs head -1", 'git ls-files | xargs head -1']) assert.deepEqual(check(c, r), [], c);
    fs.writeFileSync(path.join(r, '.env'), 'X=1'); execFileSync('git', ['add', '-f', '.env'], { cwd: r, env: genv, stdio: 'ignore' });
    for (const c of ['git ls-files | xargs grep -n foo', 'git ls-files | xargs head -1', 'for f in $(git ls-files); do cat "$f"; done']) assert.ok(check(c, r).some(e => e.rule === 'secret'), c);
  } finally { fs.rmSync(r, { recursive: true, force: true }); }
});
test('0.4.9 M3 commandTraces: SHELLOPTS and non-literal set/shell options', () => {
  const t = c => commandTraces(scanShell(c).segments);
  for (const c of ['SHELLOPTS=verbose bash -c true', 'env SHELLOPTS=xtrace bash', 'set -$X', 'set $OPTS', 'bash $OPTS -c true']) assert.equal(t(c), true, c);
  for (const c of ['set -euo pipefail', 'bash -c "$CMD"', 'bash script.sh "$1"', 'echo $OPTS']) assert.equal(t(c), false, c);
});

// Regression guard: everyday dev commands (0.4.8 part 2a corpus + the N2 and M1 lists + more) are allowed, both in
// the git fixture (tracked .env.example, untracked .env) and in a plain directory.
const CORPUS_048 = [
 'npm test','npm run build 2>&1 | tail -20','git status && git diff --stat','git log --oneline -5','git add -A && git commit -m "x"','git push -u origin feature/x',
 'tar -xzf dist.tgz -C build','tar -tzf dist.tgz | head','tar czf /tmp/out.tgz -C build .','cp -r src /tmp/backup','rsync -a src/ /tmp/src/',
 'find . -name "*.ts" | xargs wc -l','find . -type f -name "*.py" -exec python3 -m py_compile {} +','grep -rn TODO src','rg -n "foo" src',
 'awk \'{s+=$1} END {print s}\' data.txt',"sed -n '1,20p' README.md","sed -i 's/a/b/' src/x.ts",'python3 -c "import json;print(json.load(open(\'package.json\'))[\'name\'])"',
 'node -e "console.log(require(\'./package.json\').version)"','if [ -f package.json ]; then npm ci; fi','while read -r l; do echo "$l"; done < src/list.txt',
 'for f in src/*.ts; do echo "$f"; done','time npm test','timeout 60 npm test','docker compose up -d','kubectl get pods','ssh host "uptime"',
 'scp -i ~/.ssh/id_ed25519 dist.tgz host:/tmp/','git -c core.sshCommand="ssh -i ~/.ssh/deploy" fetch','ls -la ~/.ssh','cat ~/.ssh/known_hosts | wc -l',
 'set -euo pipefail; npm test','{ echo a; echo b; } > /tmp/out.txt','T=$(mktemp -d); trap \'rm -rf "$T"\' EXIT; cp src/a "$T"/','xargs -n1 echo < src/list.txt',
 'cat src/a.ts | sed -e "s/x/y/" -e "s/z/w/"','gawk -F: \'{print $1}\' /etc/passwd','printf "%s\\n" a b | sort | uniq -c','echo $HOME','cd src && ls',
 'pushd src && npm test && popd','du -sh ~/.cache','python3 -m http.server 8000','tar cf - src | (cd /tmp/x && tar xf -)', 'zip -r /tmp/src.zip src',
 'find . -name "*.log" -print0 | xargs -0 rm -f','git ls-files -z | xargs -0 wc -l','cp ~/.gitconfig /tmp/g','grep -r foo ~/notes','cat ~/.bashrc',
];
const CORPUS_049 = [
  'npm ci', 'npm run lint -- --fix', 'npx tsc --noEmit', 'pnpm -r test', 'yarn build', 'make -j8', 'cargo test', 'go test ./...', 'pytest -q', 'ruff check .',
  'git log --oneline | head', 'git stash && git pull && git stash pop', 'git diff --name-only | xargs npx prettier --check', 'git ls-files "*.py" | xargs ruff check',
  'find . -name "*.pyc" -delete', 'find src -name "*.ts" | xargs grep -n "TODO"', 'grep -rln "foo" src | xargs sed -i "s/foo/bar/g"', 'ls src | wc -l',
  'for f in src/*.ts; do npx eslint "$f"; done', 'for d in */; do echo "$d"; done', 'for i in 1 2 3; do echo $i; done', 'while read -r line; do echo "$line"; done < files.txt',
  'docker compose logs --tail 50', 'docker ps -aq | xargs docker rm', 'ps aux | grep node | awk \'{print $2}\' | xargs kill', 'jq .name package.json', 'head -50 README.md',
  'cat package.json | jq .scripts', 'tail -f logs/app.log | grep ERROR', 'wc -l $(git ls-files "*.ts")', 'diff <(sort a.txt) <(sort data.txt)', 'cp .env.example .env',
];
for (const r of [repo, null]) for (const c of [...CORPUS_048, ...N2_ALLOW, ...M1_ALLOW, ...CORPUS_049]) if (r || !/rev-parse --show-toplevel/.test(c)) test(`0.4.9 regression guard allows${r ? '' : ' (plain dir)'}: ${JSON.stringify(c)}`, () => {
  const root = r ?? plain; assert.deepEqual(check(c, root), [], c);
});

// M2: credential-directory reads still allowed on 0.4.8.
const M2_DENY = [
  'K=$HOME/.kube; cd $K; cat config', 'export K=$HOME/.kube; cd $K; cat config',
  'builtin cd ~/.kube && cat config', 'command cd ~/.kube && cat config', 'CDPATH=~ cd .kube && cat config',
  'cd ~ && fd config -x cat', 'docker run --mount type=bind,source=/home/box/.kube,target=/k alpine cat /k/config',
  'docker run -v ~:/h alpine cat /h/.kube/config', "script --comm 'cat .env' /dev/null",
  'docker run --mount=type=bind,src=/home/box/.ssh,dst=/s alpine true', "script --command='cat .env' /dev/null",
];
const M2_ALLOW = [
  'K=$HOME/proj; cd $K; ls', 'builtin cd src && cat a.ts', 'command cd src && ls', 'CDPATH=. cd src && cat a.ts', 'fd -e ts -x wc -l', 'fd config src -x cat',
  'docker run --mount type=bind,source="$PWD",target=/app node npm test', 'docker run -v "$PWD":/app node npm test', 'script -q /dev/null',
];
// M4: here-string substitutions inside double quotes with apostrophes, case substitutions, nested backticks.
const M4_DENY = [
  `cat <<< "it's $(cat .env) it's"`, `cat <<< "'$(cat .env)'"`,
  'cat <<EOF\n$(case x in x) cat .env;; esac)\nEOF', 'cat <<EOF\n`echo \\`cat .env\\``\nEOF',
];
const M4_ALLOW = [`cat <<< 'it"s $(cat .env)'`, `cat <<< "it's fine"`, "cat <<'EOF'\n$(case x in x) cat .env;; esac)\nEOF", 'cat <<EOF\nbuilt $(date) on `hostname`\nEOF'];
// Lows: popd / dirs after pushd ~.
const LOW_ALLOW = ['pushd ~ && ls && popd', 'pushd ~ && dirs && popd', 'pushd /tmp && dirs -v && popd'];

for (const c of [...M2_DENY, ...M4_DENY]) test(`0.4.9 denies: ${JSON.stringify(c)}`, () => { const h = check(c); assert.ok(h.length > 0, `${c} -> ${JSON.stringify(h)}`); });
for (const c of [...M2_ALLOW, ...M4_ALLOW, ...LOW_ALLOW]) test(`0.4.9 allows: ${JSON.stringify(c)}`, () => { assert.deepEqual(check(c), [], c); });
