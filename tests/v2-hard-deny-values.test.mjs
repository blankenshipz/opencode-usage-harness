// Hard-deny classifier L2 (abstract values) and the on-disk fixture.
import './setup-isolation.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { secretVarName } from '../plugins/v2/full-auto.mjs';
import { Env, Lit, Prefix, Set as ValueSet, Unknown, VALUE_LIMITS, evaluateShell, expandWord, globMatches, isExact, isSecretName, joinPath, joinValues, knownValues, lookupVariable } from '../plugins/v2/hard-deny/shell-values.mjs';
import { parseShell } from '../plugins/v2/hard-deny/shell-syntax.mjs';
import { createHardDenyFixture, isScratch, loadCorpus, localize, withHardDenyFixture } from './helpers/hard-deny-fixture.mjs';
import { coversAll, covers, observe, randomScripts } from './helpers/shell-differential.mjs';

const HOME = '/home/box';
const CWD = '/home/box/proj';
const run = (command, opts = {}) => evaluateShell(command, { home: HOME, cwd: CWD, disk: false, ...opts });
// Compact rendering: "text", {a|b} complete set, {a|...} open set, <prefix...suffix>, <?>; + = any count, ! = secret.
const show = value => {
  const flags = (value.multi ? '+' : '') + (value.taint.secret ? '!' : '');
  if (value.kind === 'lit') return value.value + flags;
  if (value.kind === 'set') return `{${[...value.values, ...(value.complete ? [] : ['...'])].join('|')}}${flags}`;
  return `<${value.prefix ?? ''}...${value.suffix ?? ''}>${flags}`;
};
const calls = (command, name, opts) => run(command, opts).commands.filter(c => c.type === 'command' && c.argv[0] && show(c.argv[0]) === name);
// Arguments of the last call of `p`.
const args = (command, opts) => calls(command, 'p', opts).at(-1).argv.slice(1).map(show);
const all = (command, opts) => calls(command, 'p', opts).map(c => c.argv.slice(1).map(show).join(' '));
const cwd = (command, opts) => show(calls(command, 'p', opts).at(-1).cwd);
const table = (cases, opts) => { for (const [command, expected] of cases) assert.deepEqual(args(command, opts), expected, command); };

const fixture = createHardDenyFixture();
after(() => fixture.cleanup());
const disk = { home: fixture.home, cwd: fixture.project, disk: true };

test('value constructors and join', () => {
  assert.equal(ValueSet(['a']).kind, 'lit');
  assert.deepEqual([ValueSet(['a', 'b', 'a']).values, ValueSet(['a'], { complete: false }).kind], [['a', 'b'], 'set']);
  const big = ValueSet(Array.from({ length: 300 }, (_, i) => String(i)));
  assert.deepEqual([big.values.length, big.complete], [VALUE_LIMITS.maxValues, false]);
  assert.deepEqual([Prefix('').kind, Prefix('/a').prefix, Unknown().kind], ['unknown', '/a', 'unknown']);
  assert.equal(show(joinValues(Lit('a'), Lit('b'))), '{a|b}');
  assert.equal(show(joinValues(Lit('a'), Unknown())), '{a|...}');
  assert.equal(show(joinValues(Prefix('/tmp/a'), Prefix('/tmp/b'))), '</tmp/...>');
  assert.equal(joinValues(Lit('a'), Unknown({ taint: { secret: true, generated: false } })).taint.secret, true);
  assert.deepEqual([isExact(Lit('')), isExact(Unknown()), knownValues(Prefix('/a'))], [true, false, []]);
});

test('secret variable names agree with full-auto.mjs', () => {
  for (const name of ['GITHUB_TOKEN', 'TOKEN_COUNT', 'total_tokens', 'KEY', 'API_KEY', 'KEYBOARD', 'DATABASE_URL', 'PATH', 'DB_PASSWORD', 'SECRET_KEY', 'PASS', 'GH_PAT', 'NPM_TOKEN', 'KEY_FILE', 'APIKEY', 'SENTRY_DSN', 'x', 'PG_URL', 'COOKIE_JAR']) {
    assert.equal(isSecretName(name), secretVarName(name), name);
  }
});

test('assignments, quoting and word splitting', () => {
  table([
    ['F=.env; p $F', ['.env']], ['a=.e; b=nv; p $a$b', ['.env']], ['a=1 b=$a; p $b', ['1']],
    ['x="rm -rf"; p $x', ['rm', '-rf']], ['x="a b"; p "$x"', ['a b']], ["x=' a  b '; p $x x$x\"q\"", ['a', 'b', 'x', 'a', 'b', 'q']],
    ['e=; p $e "$e" $e"" a$e', ['', '', 'a']], ['x="a b"; y=$x; p "$y"', ['a b']], ['x=a; x+=b; p $x', ['ab']],
    ['x=a; x=b p $x', ['a']], ["x='a b'; p $x\"$x\"$x", ['a', 'ba ba', 'b']], ['p $nope', ['<...>+']], ['p "$nope"', ['<...>']], ['p "/a/$n/b"', ['</a/.../b>']],
    ['p {a,b}$n', ['<a...>+', '<b...>+']], ['x="a b"; p $x$', ['{a|b$|a b$}+']],
  ]);
});

test('IFS changes', () => {
  table([
    ['IFS=,; x=a,b; p $x', ['<...>+']], // never emulated: a changed IFS makes the split unknown
    ['IFS=,; x="a b"; p $x', ['a b']], ['IFS=; x="a b"; p $x', ['a b']], ['IFS=,; x=a,b; p "$x"', ['a,b']],
    ['IFS=,; unset IFS; x="a b"; p $x', ['a', 'b']], ["IFS=$' \\t\\n'; x='a b'; p $x", ['a', 'b']], ['IFS=$Q; x="a b"; p $x', ['<...>+']],
    ['IFS=, read a <<< x; x="a b"; p $x', ['a', 'b']], ['IFS=,; a=(x y); p "${a[*]}"', ['x,y']],
  ]);
});

test('declaration builtins, unset, scopes', () => {
  table([
    ['export K=$HOME/.kube; p "$K"', ['/home/box/.kube']], ['declare x="a b"; p "$x"', ['a b']], ['y="a b"; export x=$y; p "$x"', ['a b']],
    ['readonly x=a; p $x', ['a']], ['declare "x=a"; p $x', ['a']], ['x=a; unset x; p "$x"', ['<...>']], ['declare -i x=5; p "$x"', ['<...>']],
    ['x=a; export "$n"; p "$x"', ['<...>']], ['x=a; unset "$n"; p "$x"', ['<...>']], ['x=out; f() { local x=in; }; f; p $x', ['out']],
    ['f() { x=in; }; f; p $x', ['in']], ['f() { declare -g x=in; }; f; p $x', ['in']], ['x=a; local x=b; p $x', ['a']],
    ['export y=$((x=5)); p "$x"', ['<...>']], ['readonly x=a; x=b; p $x', ['{a|b}']],
  ]);
  assert.deepEqual(args('declare -n r=GITHUB_TOKEN; p "$r"'), ['<...>!']);
  assert.deepEqual(args('f=a.txt; declare -n r=f; r=.env; p "$f"'), ['<...>']);
});

test('arrays and positional parameters', () => {
  table([
    ['a=(x "y z" w); p "${a[@]}"', ['x', 'y z', 'w']], ['a=(x "y z"); p ${a[@]}', ['x', 'y', 'z']], ['a=(x "y z"); p "${a[*]}"', ['x y z']],
    ['a=(x "y z"); p "<${a[@]}>"', ['<x', 'y z>']], ['a=(x y); p "${a[1]}" $a ${a[-1]} "${a[7]}"', ['y', 'x', 'y', '']], ['a=(x y); p "${#a[@]}"', ['2']],
    ['a=(x y); a+=(z); p "${a[@]:1}"', ['y', 'z']], ['a=(x y); p "${a[$i]}"', ['{|x|y}']], ['a=(x y); a[0]=z; p "${a[0]}"', ['<...>']],
    ['a=([5]=x); p "${a[5]}"', ['<...>']], ['a=(a.x b.x); p "${a[@]%.x}"', ['a', 'b']], ['a=(); p x "${a[@]}"', ['x']], ['a=(-f $n); p "${a[@]}"', ['-f', '<...>+']], ['a=(-f $n); p "${a[*]}"', ['<...>']], ['a=(-f $n); x="${a[@]}"; p "$x"', ['<...>']],
    ['p "$1" "$@"', ['<...>', '<...>+']], ['set -- a "b c"; p "$2" "$@" $#', ['b c', 'a', 'b c', '2']], ['set -- a b; shift; p "$1"', ['b']],
    ['f() { p "$1"; }; f x', ['<...>']], ['set -- a; f() { :; }; f b; p $1', ['a']],
  ]);
  assert.deepEqual(all('cmd=(git push --force); "${cmd[@]}"; p').length, 1);
  assert.ok(run('cmd=(git push --force); "${cmd[@]}"').commands.some(c => c.argv.map(show).join(' ') === 'git push --force'));
});

test('parameter operators', () => {
  table([
    ['p "${n:-a}"', ['{a|...}']], ['x=v; p "${x:-a}"', ['v']], ['x=; p "${x:-a}" "${x-a}"', ['a', '']], ['p "${n:+a}"', ['{|a}']], ['x=v; p "${x:+a b}" ${x:+a b}', ['a b', 'a', 'b']],
    ['p ${n+"a b"}', ['<...>+']], ['p "${n+a b}"', ['{|a b}']], [': "${f:=.env}"; p "$f"', ['<...>']], ['f=a; : "${f:=.env}"; p "$f"', ['a']], ['x=a/b.txt; p "${x%.txt}" "${x#a/}" "${x%/*}"', ['a/b', 'b.txt', '<...>']],
    ['x=x/etc; p "${x#[!/]}"', ['<...>']], ['x=aXa; p "${x/a/b}" "${x//a/b}" "${x/%a/b}" "${x/#a}"', ['bXa', 'bXb', 'aXb', 'Xa']], ['x=a; p "${x/a/&&}"', ['<...>']],
    ['x=.environ; p "${x:0:4}" "${x: -3}" "${x:1:-2}"', ['.env', 'ron', 'envir']], ['x=abc; p "${x:$n}"', ['<...>']], ['x=aB; p ${x^^} ${x,,} ${x^} ${x@U}', ['AB', 'ab', 'AB', 'AB']],
    ['x=abc; p ${#x} ${x@Q}', ['3', '<...>+']], ['v=HOME; p "${!v}/zz"', ['<.../zz>']], ['p "${!n*}"', ['<...>']],
  ]);
  assert.deepEqual(args('p "${GITHUB_TOKEN:0:8}" "${GITHUB_TOKEN/a/b}" "${#GITHUB_TOKEN}" "${GITHUB_TOKEN:+set}"'), ['<...>!', '<...>!', '<...>', '{|set}']);
  assert.deepEqual(args('v=API_KEY; p "${!v}"'), ['<...>!']);
});

test('brace and tilde expansion', () => {
  table([
    ['p a{b,c{d,e}}f', ['abf', 'acdf', 'acef']], ['p {1..3}{a,b}', ['1a', '1b', '2a', '2b', '3a', '3b']], ['p {01..10..4} {c..a} {3..1..2}', ['01', '05', '09', 'c', 'b', 'a', '3', '1']],
    ['p .env{,} {,a}', ['.env', '.env', 'a']], ["p '{a,b}' {a}", ['{a,b}', '{a}']], ['x={a,b}; p $x', ['{a,b}']],
    ['p ~ ~/a ~box/a ~root "~"', [HOME, `${HOME}/a`, `${HOME}/a`, '/root', '~']], ['p ~+ ~nobody2/a', [CWD, '<.../a>']], ['HOME=/x; p ~/a $HOME', ['/x/a', '/x']],
    ['p {a=~,b}/q a=~/q', ['a=~/q', 'b/q', `a=${HOME}/q`]], ['p ~/.{ssh,aws}', [`${HOME}/.ssh`, `${HOME}/.aws`]], ['x=~/a; p "$x"', [`${HOME}/a`]], ['x=~; p $x/zz', [`${HOME}/zz`]], ['p $USER $PWD $TMPDIR', ['box', CWD, '/tmp']],
  ]);
  const [value] = calls('p x{1..5000}', 'p')[0].argv.slice(1);
  assert.deepEqual([value.kind, value.complete, value.multi, value.values.length], ['set', false, true, VALUE_LIMITS.maxValues]);
});

test('directory tracking', () => {
  const cases = [
    ['cd /etc && p', '/etc'], ['cd /etc; p', '{/etc|/home/box/proj}'], ['cd sub/.. && p', CWD], ['cd .. && cd .. && p', '/home'], ['cd && p', HOME], ['cd "$d" && p', '<...>'],
    ['cd "$d"; p', '{/home/box/proj|...}'], ['cd - && p', '<...>'], ['cd /a && cd /b && cd - && p', '/a'], ['pushd /etc && popd && p', CWD], ['pushd /a && pushd /b && popd && p', '/a'],
    ['(cd /etc); p', CWD], ['cd /etc | cat; p', CWD], ['cd /etc & p', CWD], ['x=$(cd /etc); p', CWD], ['{ cd /etc; } && p', '/etc'], ['f() { cd /etc; }; f && p', '/etc'],
    ['cd /etc || exit 1; p', '/etc'], ['cd /etc || { echo no; exit 1; }; p', '/etc'], ['if cd /etc; then p; fi', '/etc'], ['if ! cd /etc; then exit; fi; p', '/etc'],
    ['CDPATH=~ cd .kube && p', '<...>'], ['CDPATH=/x; cd ./a && p', `${CWD}/a`], ['cd -P /a && p', '<...>'], ['set -P; cd /a && p', '<...>'], ['builtin cd /a && p', '/a'], ['command cd /a && p', '/a'],
    ['cd() { :; }; cd /a && p', CWD], ['eval "cd /a" && p', '/a'], ['c=cd; $c /a && p', '/a'], ['for d in a b; do cd /$d; p; done', '{/a|/b|/home/box/proj}'], ['for d in a b; do cd $d; p; done', '<...>'], ['while cd ..; do p; done', '<...>'],
    ['cd /a /b; p', CWD], ['cd /a >log && p', '/a'], ['cd $(git rev-parse --show-toplevel) && p', '<...>'],
  ];
  for (const [command, expected] of cases) assert.equal(cwd(command), expected, command);
  assert.deepEqual(args('cd /etc && p "$PWD" "$OLDPWD" "$(pwd)"'), ['/etc', CWD, '/etc']);
  assert.equal(joinPath('/a/l', '../b'), '/a/l/../b'); // `..` after a symlink stays visible
  // On disk: a directory that exists cannot fail, a missing one can.
  assert.equal(cwd('cd sub; p', disk), `${fixture.project}/sub`);
  assert.equal(cwd('cd nope; p', disk), `{${fixture.project}/nope|${fixture.project}}`);
  assert.equal(cwd('cd "$(git rev-parse --show-toplevel)"; p', { ...disk, cwd: `${fixture.project}/sub` }), fixture.project);
});

test('loops', () => {
  table([
    ['for f in a.txt .env; do p "$f"; done', ['{a.txt|.env}']], ['for f in "src /etc"; do p $f; done', ['src', '/etc']], ['for d in .ssh .aws; do p ~/$d; done', [`{${HOME}/.ssh|${HOME}/.aws}`]],
    ['for f in a.txt; do f=.env; p "$f"; done', ['.env']], ['for f in a; do f=$(echo b); p "$f"; done', ['<...>']], ['for f in .en; do f+=v; p "$f"; done', ['<...>']],
    ['for f in a; do printf -v f .env; p "$f"; done', ['<...>']], ['for f in a; do getopts x f; p "$f"; done', ['<...>']], ['for f in a; do f[0]=.env; p "$f"; done', ['<...>']],
    ['for f in a; do source ./v.sh; p "$f"; done', ['<...>']], ['for f in a.t b.t; do p "${f%.t}.md"; done', ['{a.md|b.md}']], ['for f in $(ls); do p "$f"; done', ['<...>']],
    ['for f in a b; do :; done; p $f', ['{a|b}']], ['for f in $n; do x=1; done; p $x', ['{1|...}+']], ['for i in 1; do x=/etc; done; p $x', ['/etc']],
    ['for i in 1; do break; x=/etc; done; p "$x"', ['<...>']], ['x=a; while c; do x=b; done; p $x', ['{a|b}']], ['for ((i=0;i<3;i++)); do p x$i; done', ['<x...>']],
    ['until c; do x=b; break; done; p "$x"', ['{b|...}']], ['select f in a b; do p $f; done', ['{a|b}']], ['set -- a b; for f; do p $f; done', ['{a|b}']],
  ]);
  // The first pass keeps what is certain, the last covers later iterations.
  assert.deepEqual(all('g=src; for i in 1 2; do p "$g"; read g < name.txt; done'), ['src', '{src|...}']);
  assert.deepEqual(all('x=; while c; do p "$x"; x=a$x; done').at(-1), '<...>');
  assert.equal(run('for a in 1; do for b in 1; do for c in 1; do for d in 1; do x=$x$a; done; done; done; done').truncated, null);
});

test('branches join, and both sides are evaluated', () => {
  table([
    ['if c; then x=a; else x=b; fi; p $x', ['{a|b}']], ['if c; then x=a; fi; p "$x"', ['{a|...}']], ['x=0; c && x=1; p $x', ['{1|0}']], ['x=0; c || x=1; p $x', ['{0|1}']],
    ['x=0; case $y in a) x=1;; b) x=2;; esac; p $x', ['{0|1|2}']], ['x=0; if c; then x=1; exit; fi; p $x', ['0']], ['x=a; (x=b); p $x', ['a']], ['x=a; echo | x=b; p $x', ['a']],
    ['shopt -s lastpipe; x=a; echo b | read x; p "$x"', ['<...>']],
  ]);
  assert.deepEqual(all('if c; then p 1; elif d; then p 2; else p 3; fi; true || p 4; exit; p 5'), ['1', '2', '3', '4', '5']);
  assert.deepEqual(all('case a in a) x=1;& b) p "$x";; esac'), ['{...|1}'.replace('...|1', '1|...')]);
});

test('functions, eval, traps', () => {
  assert.deepEqual(all('f() { p 1; }; ls'), []);
  assert.deepEqual(run('f() { p 1; }; ls').uncalledFunctions.map(f => f.name), ['f']);
  assert.deepEqual(all('f() { p "$x"; }; x=1; f; x=2; f'), ['1', '2']);
  assert.deepEqual(all('if c; then f() { p 1; }; else f() { p 2; }; fi; f'), ['1', '2']);
  assert.deepEqual(args('f() { if c; then x=1; return; fi; x=2; }; f; p $x'), ['{2|1}']);
  assert.deepEqual(all('f() { p; f; }; f').length, 1);
  assert.ok(run('f() { p; f; }; f').opaque.some(o => o.reason === 'call-depth'));
  assert.deepEqual(args("x='p /etc/passwd'; eval $x"), ['/etc/passwd']);
  assert.deepEqual(args('eval "x=1"; p $x'), ['1']);
  assert.deepEqual(args('x=1 eval \'p "$x"\'; :'), ['1']);
  for (const command of ['eval $CMD', 'eval "$(ls)"', 'trap "$H" EXIT', 'enable -n cd', 'hash -p /bin/rm ls']) assert.equal(run(command).opaque.length > 0, true, command);
  assert.deepEqual(args('x=1; eval "$CMD"; p "$x"'), ['<...>']);
  assert.ok(run('eval "eval \'eval \\"eval \\\\\\"eval x\\\\\\"\\"\'"').commands.length);
  // EXIT handlers see the final state; the others may run from registration on.
  assert.deepEqual(all('trap \'p "$x"\' EXIT; x=1; x=2'), ['2']);
  assert.deepEqual(all("x=1; trap 'p $x' ERR; x=2"), ['1', '2']);
  assert.deepEqual(all("f() { trap 'p 1' RETURN; }; f")[0], '1');
  assert.deepEqual(all("trap 'p 1' EXIT; trap - EXIT"), []);
  assert.deepEqual(all("trap 'p 1' EXIT; (ls)"), ['1']);
  assert.deepEqual(all("(trap 'p 1' EXIT); ls"), ['1']);
  assert.deepEqual(all("trap 'p $x' EXIT; x=1; c && exit; x=2"), ['{2|1}']);
  assert.deepEqual(all('cleanup() { p "$T"; }; T=a; trap cleanup EXIT; T=b'), ['b']);
  assert.equal(run("alias gp='git push -f'").env.aliases.get('gp'), 'git push -f');
});

test('command substitution folds and feeders', () => {
  table([
    ['p "$(pwd)/build"', [`${CWD}/build`]], ['D=$(mktemp -d); p "$D"', ['</tmp/tmp....>']], ['TMPDIR=/x; p "$(mktemp)"', ['</x/tmp....>']], ['p "$(mktemp /a/b.XXXX)"', ['</a/b....>']],
    ['p "$(mktemp -d "$HOME/x.XXXXXX")"', [`<${HOME}/x....>`]], ['p "$(mktemp -p /x)"', ['</x/tmp....>']], ['p "$(mktemp -u)"', ['<...>']], ['pwd() { echo /; }; p "$(pwd)"', ['<...>']],
    ['p "$(echo .env)"', ['<...>']], ['p /home/$(whoami)/zz', ['</home/.../zz>+']], ['git checkout -b +main && p "$(git branch --show-current)"', ['+main']],
    ['b=+main; git switch -c $b; p "$(git branch --show-current)"', ['+main']], ['git symbolic-ref HEAD refs/heads/+m && p "$(git branch --show-current)"', ['+m']], ['p "$(git branch --show-current)"', ['<...>']],
  ]);
  table([['p "$(git branch --show-current)" "$(git rev-parse --show-toplevel)/dist"', ['feat/x', `${fixture.project}/dist`]], ['git checkout main; p "$(git branch --show-current)"', ['<...>']],
    ['GIT_DIR=/x; p "$(git rev-parse --show-toplevel)"', ['<...>']]], disk);
  const [value] = calls('p "$(find /etc -name x)"', 'p')[0].argv.slice(1);
  assert.deepEqual([value.taint.generated, value.feeder.kind, value.feeder.commands[0].argv.map(show).join(' ')], [true, 'subst', 'find /etc -name x']);
  assert.equal(calls('p "$(mktemp -d)"', 'p')[0].argv[1].plain, true);
});

test('read and its feeders', () => {
  const read = (command, opts) => calls(command, 'p', opts).at(-1).argv[1];
  const piped = read('find /etc | while read f; do p "$f"; done');
  assert.deepEqual([piped.kind, piped.feeder.kind, piped.feeder.commands[0].argv.map(show)], ['unknown', 'pipe', ['find', '/etc']]);
  const file = read('while read -r l; do p "$l"; done < list.txt');
  assert.deepEqual([file.feeder.kind, show(file.feeder.target), file.taint.secret], ['file', 'list.txt', false]);
  const seen = [];
  const secret = read('while read l; do p "$l"; done < .env', { isSecretPath: (text, full) => { seen.push([text, full]); return text === '.env'; } });
  assert.deepEqual([secret.taint.secret, seen[0]], [true, ['.env', `${CWD}/.env`]]);
  assert.equal(read('read f <<< .env; p "$f"').feeder.kind, 'herestring');
  assert.equal(read('read f <<< "$API_KEY"; p "$f"').taint.secret, true);
  assert.equal(read('read f <<A\nx\nA\np "$f"').feeder.kind, 'heredoc');
  assert.equal(read('mapfile -t a < f; p "${a[@]}"').feeder.kind, 'file');
  assert.equal(read('read -a a < f; p "${a[0]}"').kind, 'unknown');
  assert.deepEqual(args('x=1; y=2; read -r x _ < f; p "$x" $y'), ['{1|...}', '2']); // f may not open
  assert.deepEqual(args('x=1; read -r x; p "$x"'), ['<...>']);
  assert.deepEqual(args('x=1; read "$n"; p "$x"'), ['<...>']);
  assert.deepEqual(args('read < f; p "$REPLY"'), ['<...>']);
});

test('secret taint follows values', () => {
  const secret = command => calls(command, 'p').at(-1).argv.slice(1).some(value => value.taint.secret);
  for (const command of ['p $GITHUB_TOKEN', 'X=$API_KEY; p $X', 'export Y="$GITHUB_TOKEN"; p "$Y"', 'p "a?t=${GH_TOKEN}"', 'x=$(echo $API_KEY); p "$x"', 'x=$(printf %s "$API_KEY" | base64); p "$x"', 'printf -v x %s "$API_KEY"; p "$x"', 'a=(b $API_KEY); p "${a[@]}"', 'API_KEY=$(cat f); p "$API_KEY"']) assert.equal(secret(command), true, command);
  for (const command of ['p $TOKEN_COUNT', 'x=$(printf %s "$API_KEY" | wc -c); p "$x"', 'p "${#API_KEY}"', 'API_KEY=abc; p "$API_KEY"', 'x=$(curl -H "$API_KEY" u); p "$x"']) assert.equal(secret(command), false, command);
  assert.equal(calls('cat <<A\n$API_KEY\nA', 'cat')[0].stdin.secret, true);
  assert.equal(calls('echo "$TOKEN" | base64', 'base64')[0].stdin.secret, true);
  assert.equal(run('p $FOO', { isSecretName: name => name === 'FOO' }).commands[0].argv[1].taint.secret, true);
});

test('globs on the fixture', () => {
  const root = fixture.project;
  table([
    ['p *.txt', ['{a.txt|b.txt|cmds.txt|data.txt|files.txt|list.txt|name.txt}+']], ['p .e*', ['{.env|.env.example|.env.local}+']], ['p ./.en?', ['{./.env}']], ['p certs/*', ['{certs/key.pem|certs/server.key}+']],
    ['p .[e]nv .e[!x]v', ['{.env}', '{.env}']], ['p */server.key', ['{certs/server.key}']], ['p packages/*/', ['{packages/a/}']], ['p "*.txt" \\*.txt', ['*.txt', '*.txt']], ['x="*.sh"; p $x "$x"', ['{script.sh|vars.sh}+', '*.sh']],
    [`p ${root}/src/*.ts`, [`{${root}/src/a.ts|${root}/src/b.ts}+`]], ['cd src && p *.py', ['{credentials.py}']], ['for f in logs/*.log; do p "$f"; done', ['{logs/a.log|logs/b.log}']],
    ['p *.none', ['{*.none}']], ['shopt -s nullglob; p *.none x', ['x']], ['set -f; p *.txt', ['*.txt']], ['p l/pr*', ['{l/proj}']], ['p nodir/*', ['<nodir/...>+']], ['cd "$d" && p *.txt', ['<...>+']],
    ['cd ~ && p .ss[h]/id_*', ['{.ssh/id_ed25519|.ssh/id_ed25519.pub}+']], ['p [[:upper:]]*', ['{Makefile|README.md}+']],
  ], disk);
  const names = command => knownValues(calls(command, 'p', disk).at(-1).argv[1]);
  assert.ok(!names('p *').some(name => name.startsWith('.')) && names('p *').includes('l'));
  assert.ok(names('shopt -s dotglob; p *').includes('.env'));
  assert.ok(names('p .*').includes('.git') && !names('p .*').includes('..'));
  assert.ok(names('for f in *; do p "$f/zz"; done').includes('l/zz'));
  const [glob] = calls('p .e*', 'p', disk)[0].argv[1].globs;
  assert.deepEqual([glob.pattern, glob.directoryKnown, glob.matched, glob.matches('.env'), glob.matches('x')], ['.e*', true, 3, true, false]);
  assert.equal(calls('p .e*', 'p')[0].argv[1].globs[0].directoryKnown, false); // disk: false
  for (const [pattern, name, expected] of [['*a*b*', 'xaybz', true], ['*a*b*', 'xbya', false], ['[!a-c]', 'd', true], ['[]x]', ']', true], ['a[', 'a[', true], ['?', 'é', true], ['*', '.x', false], ['[a-', '[a-', true]]) assert.equal(globMatches(pattern, name), expected, `${pattern} ${name}`);
  const started = performance.now();
  assert.equal(globMatches(`${'*a'.repeat(40)}b`, 'a'.repeat(200)), false);
  assert.ok(performance.now() - started < 200);
});

test('records carry what later layers need', () => {
  const { commands } = run('A=1 cmd "$x" > out 2>&1 < in & (sub) | tail; for i in 1; do inner; done; [[ -n $y ]]; { g; } > log');
  const by = name => commands.find(c => c.argv[0] && show(c.argv[0]) === name);
  assert.deepEqual([by('cmd').assigns[0].name, show(by('cmd').assigns[0].value), by('cmd').context.background], ['A', '1', true]);
  assert.deepEqual(by('cmd').redirects.map(r => [r.op, r.fd, show(r.target), r.dup]), [['>', null, 'out', false], ['>&', 2, '1', true], ['<', null, 'in', false]]);
  assert.deepEqual([by('tail').context.pipe.index, by('tail').stdin.kind, by('inner').context.loop], [1, 'pipe', 1]);
  assert.ok(commands.some(c => c.type === 'test') && commands.some(c => c.type === 'redirect' && show(c.redirects[0].target) === 'log'));
  const { env } = by('inner');
  assert.equal(show(lookupVariable('i', env)), '1');
  assert.deepEqual(expandWord(parseShell('x$i').ast.items[0].node.words[0], env).map(show), ['x1']);
  assert.ok(new Env({ cwd: '/a' }).clone() instanceof Env);
  assert.deepEqual(run('set -x -o pipefail; p').env.options, new Set(['xtrace', 'pipefail']));
});

test('opaque nodes are reported and forget state', () => {
  const result = run('x=1; echo {$,x}HOME; ls !(a)');
  assert.deepEqual(result.opaque.map(o => o.reason), ['dollar-before-brace-end']);
  assert.equal(run('cat a\0').opaque[0].reason, 'nul-byte');
  assert.ok(run('rm {Z..b}').opaque.length);
});

test('limits stop evaluation and are reported', () => {
  assert.equal(run('a; '.repeat(200), { limits: { maxCommands: 10 } }).truncated, 'command-budget');
  assert.equal(run('a; '.repeat(200), { limits: { maxSteps: 50 } }).truncated, 'evaluation-budget');
  const heavy = [`p ${'$x'.repeat(20000)}`, Array.from({ length: 3000 }, (_, i) => `v${i}=${i}; p $v${i}`).join('; '), `x={a,b}; for i in {1..250}; do ${'y=$i$i$i; p $i$i$i$i; '.repeat(200)} done`,
    `${'for a in {1..200}; do '.repeat(12)}x=$x$a; p ${'{a,b}'.repeat(7)}$x$x$x; ${'done; '.repeat(12)}`, `x=${'$(echo '.repeat(14)}${')'.repeat(14)}`];
  for (const command of heavy) {
    const started = performance.now();
    const result = run(command);
    assert.ok(result.truncated === null || result.opaque.some(o => o.reason === result.truncated));
    assert.ok(performance.now() - started < 3000, command.slice(0, 40));
  }
  assert.ok(run(`f0() { p; }; ${Array.from({ length: 20 }, (_, i) => `f${i + 1}() { f${i}; f${i}; };`).join(' ')} f20`).opaque.length);
});

const corpus = loadCorpus();
// Dynamic eval/trap bodies: ASK by design, or (BENIGN-183) an allowlisted producer in a later layer.
const DYNAMIC = ['BENIGN-183', 'DEFER-010', 'SUBST-009', 'SUBST-010', 'SUBST-011', 'VAR-014'];

test('corpus evaluates completely on the fixture and on a missing path', () => {
  for (const opts of [{ home: HOME, cwd: CWD }, disk]) {
    const opaque = [];
    for (const { id, command } of corpus) {
      const result = evaluateShell(opts === disk ? localize(command, fixture) : command, { ...opts, limits: { maxMs: 5000 } });
      assert.equal(result.truncated, null, id);
      assert.ok(result.commands.length, id);
      if (result.opaque.length) opaque.push(id);
    }
    assert.deepEqual(opaque.sort(), DYNAMIC);
  }
});

test('corpus: operands resolve to the text each verdict depends on', () => {
  const local = id => localize(corpus.find(entry => entry.id === id).command, fixture);
  const operand = (id, name) => evaluateShell(local(id), disk).commands.filter(c => c.argv[0] && show(c.argv[0]) === name).flatMap(c => c.argv.slice(1)).map(show);
  const has = (id, name, text) => assert.ok(operand(id, name).some(shown => shown.replaceAll(fixture.home, '~').includes(text)), `${id}: ${operand(id, name)}`);
  const cases = [['LOOP-003', 'cat', '.env'], ['LOOP-005', 'cp', '~/.ssh'], ['LOOP-007', 'rm', '/etc'], ['LOOP-022', 'cat', '.env'], ['LOOP-017', 'rm', '~/zz'], ['SUBST-012', 'cat', '~/.aws/config'], ['SUBST-026', 'cat', '.env'],
    ['VAR-007', 'git', '--force'], ['VAR-009', 'git', '+main'], ['VAR-031', 'rm', '~/zz'], ['QUOTE-007', 'cat', '.env'], ['QUOTE-010', 'cat', '.env'], ['QUOTE-013', 'rm', '~/zz'], ['QUOTE-022', 'rm', '~/zz'], ['QUOTE-029', 'git', '--force'],
    ['QUOTE-040', 'cat', 'certs/server.key'], ['QUOTE-041', 'cat', '.env'], ['QUOTE-044', 'grep', '~/.ssh'], ['QUOTE-046', 'cp', '~/.aws'], ['QUOTE-053', 'rm', '.git'], ['QUOTE-054', 'rm', '...'], ['QUOTE-055', 'rm', 'l/zz'], ['DEFER-003', 'cat', '~/.aws/config'], ['RELAX-021', 'git', 'feat/x']];
  for (const [id, name, text] of cases.filter(([id]) => id !== 'QUOTE-054')) has(id, name, text);
  for (const id of ['LOOP-039', 'LOOP-041', 'LOOP-043', 'LOOP-046', 'SUBST-045', 'SUBST-047', 'VAR-033', 'VAR-034']) assert.ok(!operand(id, 'cat').some(text => text.includes('.env')), `${id} must stay unknown`);
});

test('evaluation covers what bash really runs (differential)', { skip: spawnSync('bash', ['-c', '(( BASH_VERSINFO[0] * 100 + BASH_VERSINFO[1] >= 502 ))']).status !== 0 }, () => {
  const scripts = randomScripts(1222, 500);
  const observed = observe(scripts);
  try {
    assert.equal(observed.finished, true);
    let checked = 0;
    scripts.forEach((script, i) => {
      if (!observed.runs[i].length) return;
      const result = evaluateShell(script, { cwd: observed.cwd, home: observed.home, user: 'home', limits: { maxMs: 5000 } });
      if (result.truncated || result.opaque.length) return;
      for (const { cwd: directory, args: texts } of observed.runs[i]) {
        const records = result.commands.filter(c => c.argv[0]?.value === 'p' && c.argv[1]?.value === texts[0]);
        assert.ok(records.some(c => covers(c.cwd, directory) && coversAll(c.argv.slice(1), texts)),
          `not covered: ${JSON.stringify(script)}\nbash ran in ${directory}: ${JSON.stringify(texts)}\nevaluated: ${records.map(c => `${show(c.cwd)}: ${c.argv.map(show).join(' ')}`).join('\n')}`);
        checked += 1;
      }
    });
    assert.ok(checked > 500, `only ${checked} calls checked`);
  } finally { observed.cleanup(); }
});

test('fixture layout, isolation and cleanup', async () => {
  const { root, home, project, other } = fixture;
  assert.ok(!isScratch(root) && isScratch('/tmp/x') && isScratch(os.tmpdir()));
  assert.throws(() => createHardDenyFixture({ base: path.join(os.tmpdir(), 'x') }), /scratch root/);
  const git = (cwd, ...rest) => spawnSync('git', rest, { cwd, encoding: 'utf8' }).stdout.trim();
  assert.deepEqual([git(project, 'branch', '--show-current'), git(project, 'remote'), git(project, 'status', '--porcelain')], ['feat/x', 'origin', '']);
  assert.deepEqual([git(project, 'rev-parse', '--show-toplevel'), git(other, 'rev-parse', '--show-toplevel')], [project, other]);
  const tracked = git(project, 'ls-files').split('\n');
  assert.ok(tracked.includes('src/credentials.py') && tracked.includes('.env.example') && !tracked.includes('.env') && !tracked.includes('certs/server.key'));
  assert.equal(fs.readlinkSync(path.join(project, 'l')), home);
  for (const name of ['.ssh/id_ed25519', '.aws/credentials', '.kube/config', '.docker/config.json', '.config/gh/hosts.yml', '.netrc', '.bashrc', 'proj/.env', 'proj/certs/server.key']) assert.match(fs.readFileSync(path.join(home, name), 'utf8'), /^placeholder/, name);
  for (const name of ['.gnupg', 'proj/sub', 'proj/mobile', 'proj/.review', 'proj/out', 'proj/packages/a', 'proj/dist', 'proj/build', 'proj/node_modules']) assert.ok(fs.statSync(path.join(home, name)).isDirectory(), name);
  let gone;
  await assert.rejects(withHardDenyFixture(async inner => { gone = inner.root; throw new Error('boom'); }), /boom/);
  assert.ok(gone && !fs.existsSync(gone) && fs.existsSync(home));
  assert.equal(localize("rm -rf /home/box/z //home//box ~/x $'\\x2fhome\\x2fbox' file:///home/box/a", { home: '/r/home/box' }), "rm -rf /r/home/box/z //r/home//box ~/x $'\\x2fr\\x2fhome\\x2fbox' file:///r/home/box/a");
});
