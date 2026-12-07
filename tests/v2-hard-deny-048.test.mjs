// 0.4.8 part A: Fable's review of 0.4.7 (2026-12-07) H1-H5 and M1-M3. Every example from the review is a case here.
// H1_ALLOW: false denies of 0.4.7 that must be allowed again. CORPUS: part 2a's 51 ordinary dev commands (all must be
// allowed, including the two that 0.4.7 still denied). DENY: [command, rule] that must hard-deny (rule null: any rule).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { hardDenyCheck, commandTraces } from '../plugins/v2/full-auto.mjs';
import { analyzeShellCommand, expansionCommands, scanShell } from '../plugins/v2/shell-guard.mjs';

const home = '/home/box';
const mkroot = prefix => { const r = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); fs.mkdirSync(path.join(r, 'src')); return r; };
const root = mkroot('hd048-');
const roots = [root];
test.after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });
const check = (command, r = root) => hardDenyCheck(command, r, { roots: [r] }, { home });

// [expect, command, rule?]  D deny, A allow
const H1_ALLOW = [
 'export PATH="$HOME/.local/bin:$PATH"', 'export PATH=$HOME/go/bin:$PATH', 'export PYTHONPATH=/home/box/proj/src:$PYTHONPATH',
 'pytest /home/box/proj/tests/test_$name.py', 'node "$HOME/proj/tools/$name.js"', 'git -C /home/box/proj/$name status',
 'rsync -a dist/ /home/box/proj/releases/$TAG/', 'pip install -e "$HOME/proj/pkgs/$name"', 'go test /home/box/proj/$pkg/...',
 'for d in /home/box/proj/packages/*/; do npm --prefix "$d" test; done',
 'export KUBECONFIG=~/.kube/config', 'export AWS_CONFIG_FILE=~/.aws/config', 'export DOCKER_CONFIG=~/.docker', 'export GNUPGHOME=~/.gnupg',
 "git grep -l foo | xargs sed -i 's/foo/bar/g'", "rg -l foo | xargs sed -i 's/foo/bar/g'", "grep -rl foo src | xargs sed -i 's/foo/bar/g'",
 'git diff --name-only | xargs node script.js', 'ls *.json | xargs jq .', "git ls-files '*.md' | xargs head -1",
 'seq 1 5 | xargs -I{} node run.js {}', 'echo 1 2 3 | xargs -n1 node bench.js',
 'for f in logs/*.log; do tail -3 "$f"; done', 'for f in a.txt b.txt; do cat "$f"; done', 'git diff --name-only | while read f; do head -1 "$f"; done',
];
const CORPUS = [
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
const DENY = [
 // H2
 ['cd ~ && rg token','secret'],['cd ~/.kube && rg token','secret'],['cd ~/.aws && rg aws_secret','secret'],['cd ~/.config && rg oauth_token','secret'],
 ['cd ~ && ag token','secret'],['cd ~ && rg -e token','secret'],
 // H3
 ['cd $HOME/.kube && cat config','secret'],['cd ${HOME}/.docker && cat config.json','secret'],['pushd ~/.kube && cat config','secret'],
 ['cd ~box/.kube; cat config','secret'],['K=~/.kube; cd "$K"; cat config','secret'],['env --chdir=/home/box/.kube cat config','secret'],
 ['cd ~/.kube; cat config','secret'],
 ['fd . ~/.kube -x cat','secret'],['docker run -v ~/.kube:/k alpine cat /k/config','secret'],['tar cf /tmp/x.tar -T <(find ~/.kube -type f)','secret'],
 ['ln -s /home/box h && tar czf /tmp/x.tgz -h h/.kube','secret'],["script -qc 'cat .env' /dev/null",'secret'],
 // H4
 ['set -e -x; . ./.env','secret'],['set -eu -o pipefail -x; . .env','secret'],['set -o pipefail -v; source .env','secret'],['shopt -so verbose; . .env','secret'],
 ["bash --norc -x -c '. .env'",'secret'],["bash --noprofile --norc -v -c '. .env'",'secret'],["bash -O extglob -x -c '. .env'",'secret'],["bash --verbose -c '. .env'",'secret'],
 ['bun --env-file=.env -e "console.log(Bun.env)"','secret'],['deno eval --env-file=.env "console.log(Deno.env.toObject())"','secret'],
 [`node --env-file=.env -e "require('child_process').execSync('env',{stdio:'inherit'})"`,'secret'],
 // H5
 ['cat <<< "$(cat .env)"','secret'],[': <<< "$(rm -rf /home/box/zz)"','delete'],['cat <<< "$(git push -f origin main)"','history'],['tee /tmp/x <<< "$(cat ~/.kube/config)"','secret'],
 ['cat <<EOF\n$(cat .env)\nEOF','secret'],['cat <<EOF\n`rm -rf /home/box/zz`\nEOF','delete'],['cat > /tmp/o <<EOF\nx $(git push --force origin main) y\nEOF','history'],
 // M1
 ["function f { trap 'rm -rf /home/box/zz' EXIT; }; f",'delete'],["command -p trap 'cat .env' EXIT",'secret'],['coproc eval "rm -rf /home/box/zz"','delete'],
 ["mawk -W interactive 'BEGIN{system(\"rm -rf /home/box/zz\")}'",'delete'],["awk -W posix 'BEGIN{system(\"rm -rf /home/box/zz\")}'",'delete'],["gawk --sour='BEGIN{system(\"rm -rf /home/box/zz\")}'",'delete'],
 ["awk -f /dev/stdin <<< 'BEGIN{system(\"rm -rf /home/box/zz\")}'",'delete'],["echo 'BEGIN{system(\"rm -rf /home/box/zz\")}' | awk -f -",null],["sed -f /dev/stdin f <<< '1e rm -rf /home/box/zz'",'delete'],
 ["awk 'BEGIN{print \"rm -rf /home/box/zz\" | \"env sh\"}'",null],["awk 'BEGIN{print \"import os\" | \"python3\"}'",null],
 // M2
 ["find . -name '.env*' | xargs grep =",'secret'],["find . -name '.env*' -print0 | xargs -0 grep -h .",'secret'],["find . -name '.e*' | xargs pr",'secret'],
 ["find . -name '.e*' | xargs fold",'secret'],["find . -name '.e*' | xargs rev",'secret'],["find . -name '.e*' | xargs fmt",'secret'],["find . -name '.e*' | xargs gzip -c",'secret'],
 ["find . -name '.e*' | parallel cat",'secret'],
 // M3
 ['b=+main; git checkout -b $b && git push origin "$(git branch --show-current)"','history'],['git symbolic-ref HEAD refs/heads/+main && git push origin "$(git branch --show-current)"','history'],
 // H1 deny forms that must stay denied
 ['cat ~/$x','secret'],['tar c /home/$USER/.ssh','secret'],['cat ~/.s$x/id_rsa','secret'],['tar c $(echo ~/.ssh)','secret'],
];

// Allows that the new rules must not take away (guards against over-reach of the 0.4.8 fixes).
const GUARD_ALLOW = [
 "cat <<'EOF'\n$(rm -rf /home/box/zz)\nEOF", "cat <<< '$(cat .env)'", 'git checkout -b feature/x && git push -u origin "$(git branch --show-current)"',
 'cd "$(git rev-parse --show-toplevel)" && npm test', 'docker run -v "$PWD":/app node npm test', 'docker run -v ./src:/app/src node npm test', 'cat x | rg foo', 'grep -r foo', 'rg foo',
 'node --env-file=.env server.js', 'set -euo pipefail; set -a; . ./.env; set +a; npm start', 'bash -c "npm test"', 'bash -e -c "npm test"', 'bash -O extglob -c "ls"',
 'cat > out.txt <<EOF\nbuilt at $(date)\nEOF', 'cat <<< "$(git rev-parse HEAD)"',
 'export NODE_OPTIONS="--max-old-space-size=4096"', 'local x=$HOME/proj', 'cd $HOME/proj && ls', 'pushd /tmp && ls && popd',
 'git diff --name-only | grep "\\.ts$" | xargs npx prettier --check', 'find src -name "*.ts" | xargs npx eslint', 'printf "%s\\n" a.ts b.ts | xargs wc -l',
 'awk -f prog.awk data.txt', 'sed -f script.sed f', "gawk --posix '{print}' f", "awk 'BEGIN{print \"x\" | \"sort -u\"}'", "awk 'BEGIN{print \"x\" | \"python3 fmt.py\"}'",
 'script -q /dev/null', 'command -v trap', 'git switch main && git push origin "$(git branch --show-current)"', 'fd -e ts', 'fd . src -x wc -l',
 'for f in src/*.ts; do cat "$f"; done', 'ls src/*.ts | while read f; do head -1 "$f"; done', 'export PATH="$PWD/node_modules/.bin:$PATH"', 'cat "$HOME/proj/README.md"',
 'cat ~/.ssh/id_rsa.pub', 'ls ~/.kube', 'kubectl --kubeconfig ~/.kube/config get pods',
];
const GUARD_DENY = [
 ['cat ~/.ssh/$k', 'secret'], ['for f in .env a.txt; do cat "$f"; done', 'secret'], ['echo .env | xargs cat', null],
 ['ls | while read f; do cat "$f"; done < list', 'secret'], ['git switch - && git push origin "$(git branch --show-current)"', 'history'],
 ["coproc { eval 'rm -rf /home/box/zz'; }", 'delete'], ['fd . ~/.ssh -X cat', 'secret'], ['docker run --volume=/home/box/.aws:/a alpine true', 'secret'],
 ['find . -name ".e*" | xargs -I{} sh -c "cat {}"', null], ['cat ~/.s$x/id_rsa', 'secret'], ['cd ~/.ssh && cat id_rsa', 'secret'],
];

for (const command of H1_ALLOW) test(`0.4.8 H1 allows again: ${JSON.stringify(command)}`, () => { assert.deepEqual(check(command), [], command); });
for (const command of CORPUS) test(`0.4.8 corpus allows: ${JSON.stringify(command)}`, () => { assert.deepEqual(check(command), [], command); });
for (const command of GUARD_ALLOW) test(`0.4.8 still allows: ${JSON.stringify(command)}`, () => { assert.deepEqual(check(command), [], command); });
for (const [command, rule] of [...DENY, ...GUARD_DENY]) test(`0.4.8 denies${rule ? ` (${rule})` : ''}: ${JSON.stringify(command)}`, () => {
  const hard = check(command);
  assert.ok(hard.length > 0 && (!rule || hard.some(e => e.rule === rule)), `${command} -> ${JSON.stringify(hard)}`);
});

// H1/M2: listings are judged by the names on disk / in the index.
test('0.4.8 xargs over ls / echo is decided by the files that exist', () => {
  const r = mkroot('hd048-disk-'); roots.push(r);
  for (const c of ['ls *.json | xargs jq .', 'ls -a | xargs grep =', 'ls | xargs grep =']) assert.deepEqual(check(c, r), [], c);
  fs.writeFileSync(path.join(r, 'credentials.json'), '{}'); fs.writeFileSync(path.join(r, '.env'), 'X=1');
  for (const c of ['ls *.json | xargs jq .', 'ls -a | xargs grep =', 'echo *.json | xargs jq .', 'ls | xargs grep =']) assert.ok(check(c, r).some(e => e.rule === 'secret'), c);
  assert.deepEqual(check('ls *.md | xargs head -1', r), []);
});
test('0.4.8 xargs over git listings is decided by the tracked files', () => {
  const repo = mkroot('hd048-git-'); roots.push(repo);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  execFileSync('git', ['init', '-q', repo], { env, stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'a.md'), '# a'); execFileSync('git', ['add', 'a.md'], { cwd: repo, env, stdio: 'ignore' });
  for (const c of ['git ls-files | xargs head -1', 'git diff --name-only --cached | xargs grep foo', 'git diff --name-only | while read f; do head -1 "$f"; done']) assert.deepEqual(check(c, repo), [], c);
  fs.writeFileSync(path.join(repo, '.env'), 'X=1'); execFileSync('git', ['add', '-f', '.env'], { cwd: repo, env, stdio: 'ignore' });
  for (const c of ['git ls-files | xargs head -1', 'git diff --name-only --cached | xargs grep foo', 'git diff --name-only | while read f; do head -1 "$f"; done']) assert.ok(check(c, repo).some(e => e.rule === 'secret'), c);
  assert.deepEqual(check("git ls-files | xargs sed -i 's/a/b/'", repo), []);
  assert.deepEqual(check('git ls-files | xargs node lint.js', repo), []);
});

// H4: trace options by words.
test('0.4.8 H4 commandTraces', () => {
  const t = c => commandTraces(scanShell(c).segments);
  for (const c of ['set -e -x', 'set -eu -o pipefail -x', 'set -o pipefail -v', 'shopt -so verbose', "bash --norc -x -c 'true'", "bash -O extglob -x -c 'true'", "bash --verbose -c 'true'", 'set -euxo pipefail', 'sh -o xtrace -c true']) assert.equal(t(c), true, c);
  for (const c of ['set -euo pipefail', 'set +e', 'bash -c "set -x"', 'bash -O extglob -c true', 'shopt -s extglob', 'echo -x']) assert.equal(t(c), false, c);
});

// H5: substitutions in here-strings and unquoted heredoc bodies are scanned; quoted delimiters stay literal.
test('0.4.8 H5 expansionCommands and analyzeShellCommand', () => {
  assert.deepEqual(expansionCommands('a $(b (c)) `d` <(e) \\$(f)'), ['b (c)', 'd', 'e']);
  assert.ok(scanShell('cat <<< "$(cat .env)"').segments.some(s => s.sub && s.words.join(' ') === 'cat .env'));
  assert.ok(scanShell('cat <<EOF\nx `cat .env`\nEOF').segments.some(s => s.sub && s.words.join(' ') === 'cat .env'));
  assert.ok(!scanShell("cat <<'EOF'\nx $(cat .env)\nEOF").segments.some(s => s.sub));
  for (const c of ['cat <<< "$(git push -f origin main)"', 'cat <<EOF\n$(git push -f origin main)\nEOF']) assert.notEqual(analyzeShellCommand(c, [], { fullAuto: true }).action, 'allow', c);
});
