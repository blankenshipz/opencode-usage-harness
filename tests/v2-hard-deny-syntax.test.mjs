// Hard-deny classifier L0 (limits) and L1 (parser).
import './setup-isolation.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { LIMITS, checkLimits, collectOpaque, collectSimpleCommands, decodeAnsiC, isStaticWord, parseShell, staticText, walk } from '../plugins/v2/hard-deny/shell-syntax.mjs';
import { loadCorpus } from './helpers/hard-deny-fixture.mjs';
import { randomSource } from './helpers/shell-differential.mjs';

const hasBash = spawnSync('bash', ['-c', 'exit 0']).status === 0;
// Same command text, one bash process: returns whether bash accepts the syntax of each command.
function bashAccepts(commands) {
  const script = 'while IFS= read -r -d "" c; do if bash -n -c -- "$c" >/dev/null 2>&1; then echo 1; else echo 0; fi; done';
  const child = spawnSync('bash', ['-c', script], { input: commands.map(c => `${c}\0`).join(''), encoding: 'utf8', maxBuffer: 1 << 26 });
  return child.stdout.trim().split('\n').map(line => line === '1');
}
const parse = (command, opts) => {
  const result = parseShell(command, opts);
  assert.equal(result.ok, true, `${JSON.stringify(command)} -> ${result.reason}`);
  return result.ast;
};
const first = command => parse(command).items[0].node;
const words = command => first(command).words;
const part = (command, word = 1, index = 0) => words(command)[word].parts[index];
const argvs = command => collectSimpleCommands(parse(command)).map(node => node.words.map(word => staticText(word, { globs: true })));
const opaque = (command, reason) => {
  const result = parseShell(command);
  assert.equal(result.ok, false, `${JSON.stringify(command)} should not be fully understood`);
  if (reason) assert.equal(result.reason, reason, JSON.stringify(command));
  assert.ok(result.opaque.every(node => typeof node.reason === 'string' && typeof node.text === 'string'));
  return result;
};

test('L0 refuses input that must not be parsed, with a reason and the text kept', () => {
  const cases = [['x'.repeat(LIMITS.maxBytes + 1), 'too-large'], ['é'.repeat(LIMITS.maxBytes / 2 + 1), 'too-large'], ['cat .e\0nv', 'nul-byte'],
    ['cat\x1b[2J', 'control-character'], ['cat .env\r\n', 'control-character'], ['a\x7f', 'control-character'], ['echo \ud800', 'malformed-unicode']];
  for (const [command, reason] of cases) {
    const result = parseShell(command);
    assert.deepEqual([result.ok, result.violation, result.reason], [false, reason, reason]);
    assert.equal(result.ast.items[0].node.type, 'Opaque');
    assert.equal(result.ast.items[0].node.text, command);
  }
  for (const value of [undefined, null, 7, {}, ['ls']]) assert.equal(parseShell(value).violation, 'not-a-string');
  assert.equal(checkLimits(`echo ${'x'.repeat(LIMITS.maxBytes - 5)}`), null);
  assert.equal(checkLimits('printf "a\tb\nc é 😀"'), null);
  assert.equal(checkLimits('abcdef', { ...LIMITS, maxBytes: 5 }).reason, 'too-large');
});

test('L0 budgets stop deep or expensive input without throwing', () => {
  const cases = [`${'('.repeat(5000)}ls${')'.repeat(5000)}`, `${'$('.repeat(3000)}ls${')'.repeat(3000)}`, `echo ${'{'.repeat(20000)}`,
    `echo ${'{a,'.repeat(3000)}b${'}'.repeat(3000)}`, `echo ${'$(('.repeat(400)}1`, `echo ${'"${x:-'.repeat(2000)}`, '((('.repeat(3000), `echo ${'`'.repeat(20001)}`,
    `${'a[$('.repeat(2000)}`, `${'if '.repeat(5000)}`, 'case x in '.repeat(2000), `${'<<A '.repeat(5000)}\n`];
  for (const command of cases) {
    const started = performance.now();
    const result = parseShell(command);
    assert.equal(result.ast.type, 'List');
    assert.notEqual(result.reason, 'internal-error', command.slice(0, 20));
    assert.ok(performance.now() - started < 2000, `slow: ${command.slice(0, 20)}`);
  }
  assert.equal(parseShell('$( $( $( ls ) ) )', { limits: { maxSubstDepth: 2 } }).reason, 'substitution-depth');
  assert.equal(parseShell('( ( ( ls ) ) )', { limits: { maxDepth: 2 } }).reason, 'nesting-depth');
  assert.equal(parseShell('echo a b c d e f', { limits: { maxSteps: 5 } }).reason, 'parse-budget');
  // A budget failure keeps the commands that were already understood.
  const partial = parseShell('rm -rf /x; ( ( ( ls ) ) )', { limits: { maxDepth: 2 } });
  assert.equal(staticText(partial.ast.items[0].node.words[0]), 'rm');
});

test('a shell other than bash is only trusted with portable plain commands', () => {
  assert.equal(parseShell('git status && ls "a b"', { shell: '/bin/zsh' }).ok, true);
  assert.equal(parseShell('git status && ls "a b"', { shell: '/usr/bin/bash' }).ok, true);
  for (const command of ['rm $x', 'ls *', 'for f in a; do ls; done', 'cat <<< x', 'echo $(ls)', 'x=1']) {
    assert.equal(parseShell(command, { shell: 'zsh' }).reason, 'shell-dialect', command);
  }
});

test('lists, and-or chains, pipelines', () => {
  const list = parse('a; b & c\nd && e || f; ! g | h |& i');
  assert.deepEqual(list.items.map(item => [item.node.type, item.op]), [['Simple', ';'], ['Simple', '&'], ['Simple', '\n'], ['AndOr', ';'], ['Pipeline', '']]);
  assert.deepEqual(list.items[3].node.ops, ['&&', '||']);
  const { negated, ops, commands } = list.items[4].node;
  assert.deepEqual([negated, ops, commands.length], [true, ['|', '|&'], 3]);
  assert.deepEqual(argvs('a &&\n\n# note\n b |\n c'), [['a'], ['b'], ['c']]);
  assert.deepEqual(argvs('a # rm -rf /; b\nc#d'), [['a'], ['c#d']]);
  assert.deepEqual(argvs('a \\\n b\\\nc'), [['a', 'bc']]);
  assert.equal(parse('').items.length, 0);
  assert.equal(parse('  \n# only a comment\n').items.length, 0);
  assert.equal(first('! ! ls').type, 'Simple');
});

test('compound commands', () => {
  const branch = first('if a; then b; elif c; then d; else e; fi > log');
  assert.deepEqual([branch.type, branch.clauses.length, Boolean(branch.otherwise), branch.redirects.length], ['If', 2, true, 1]);
  const loop = first('for f in a "b c" *.md; do cat "$f"; done');
  assert.deepEqual([loop.type, loop.name, loop.words.length], ['For', 'f', 3]);
  assert.equal(first('for f; do ls; done').words, null);
  assert.equal(first('for f do ls; done').words, null);
  assert.equal(first('for f\nin a\ndo ls; done').words.length, 1);
  assert.equal(first('for f in a; { ls; }').body.items.length, 1);
  assert.equal(first('select f in a b; do ls; done').type, 'Select');
  const arith = first('for ((i=0; i<$(n); i++)); do ls; done');
  assert.equal(arith.type, 'ArithFor');
  assert.ok(arith.cond.parts.some(p => p.type === 'CmdSubst'));
  assert.deepEqual([first('while a; do b; done').until, first('until a; do b; done').until], [false, true]);
  const choice = first('case $x in a|"b c") one;; (*) two;& c) ;; d) last\nesac');
  assert.deepEqual(choice.items.map(item => [item.patterns.length, item.body.items.length, item.term]), [[2, 1, ';;'], [1, 1, ';&'], [1, 0, ';;'], [1, 1, '']]);
  assert.deepEqual([first('( a; b )').type, first('{ a; b; }').type], ['Subshell', 'Group']);
  assert.deepEqual([first('(( x += 1 ))').type, first('[[ -n $x && ( a < b || $y =~ ^(a|b)\\ c$ ) ]]').type], ['ArithCommand', 'Cond']);
  // `((` that is not arithmetic is a nested subshell.
  assert.deepEqual(argvs('((ls a); (ls b))'), [['ls', 'a'], ['ls', 'b']]);
});

test('functions, coproc, time', () => {
  for (const command of ['f() { ls; }', 'f ( ) { ls; }', 'function f { ls; }', 'function f() { ls; }', 'f()\n{ ls; }', 'f() ( ls )', 'f() if a; then ls; fi']) {
    const node = first(command);
    assert.deepEqual([node.type, node.name], ['Function', 'f'], command);
  }
  assert.deepEqual([first('coproc cat .env').name, first('coproc W { cat; }').name], ['COPROC', 'W']);
  assert.equal(first('coproc W { cat; }').command.type, 'Group');
  assert.equal(first('time -p cat .env').timed, true);
  assert.deepEqual(argvs('time cat .env'), [['cat', '.env']]);
  assert.deepEqual(argvs('time -v cat .env'), [['time', '-v', 'cat', '.env']]); // the external program
});

test('reserved words are only special where bash treats them so', () => {
  assert.deepEqual(argvs('echo if then fi } { ! done'), [['echo', 'if', 'then', 'fi', '}', '{', '!', 'done']]);
  assert.deepEqual(argvs('"if" x; \\for y; i""f z'), [['if', 'x'], ['for', 'y'], ['if', 'z']]);
  for (const command of ['fi', 'done', 'then ls', '}', 'if a; then fi', 'for f in a; do done', 'a && && b', '; a', 'a | | b', '( )', 'a ;; b', 'f() ls', 'echo (a)', 'a )']) opaque(command);
});

test('assignments', () => {
  const node = first('A=1 B+=x C[2]=y D= cmd E=5');
  assert.deepEqual(node.assigns.map(a => [a.name, a.append, Boolean(a.index)]), [['A', false, false], ['B', true, false], ['C', false, true], ['D', false, false]]);
  assert.deepEqual(node.words.map(word => staticText(word)), ['cmd', 'E=5']);
  assert.equal(staticText(node.assigns[3].value), '');
  const array = first('a=(x "y z" [5]=w\n # note\n $(ls))').assigns[0].array;
  assert.deepEqual(array.map(item => item.type), ['Word', 'Word', 'Assign', 'Word']);
  const [, plain, list] = words('declare x=~/y z=(1 2)');
  assert.deepEqual([plain.assign.name, list.assign.name, list.assign.array.length, isStaticWord(list)], ['x', 'z', 2, false]);
  assert.equal(words('declare x={a,b}')[1].assign, undefined); // two arguments, not one assignment
  assert.ok(first('a[$(rm x)]=1').assigns[0].index.parts.some(p => p.type === 'CmdSubst'));
  assert.deepEqual(argvs("'A'=1 b"), [['A=1', 'b']]);
});

test('redirects', () => {
  const list = first('cmd < in > out >> log 2>&1 <> rw >| force &> both &>> all 3<&0 4>&- {fd}> var <<< word >& file').redirects;
  assert.deepEqual(list.map(r => [r.op, r.fd, r.dup]), [['<', null, false], ['>', null, false], ['>>', null, false], ['>&', 2, true], ['<>', null, false], ['>|', null, false],
    ['&>', null, false], ['&>>', null, false], ['<&', 3, true], ['>&', 4, true], ['>', '{fd}', false], ['<<<', null, false], ['>&', null, false]]);
  assert.deepEqual(argvs('> f'), [[]]);
  assert.deepEqual([first('echo a2>f').words.length, first('echo a 2>f').redirects[0].fd], [2, 2]);
  assert.equal(first('while a; do b; done < .env').redirects[0].op, '<');
  assert.equal(first('f > >(tee x)').redirects[0].target.parts[0].type, 'ProcSubst');
  assert.equal(words('diff <(a) <(b)').length, 3);
  assert.deepEqual([part('tar -T<(ls)', 1, 1).type, part('x >(cat)').direction], ['ProcSubst', '>']);
});

test('heredocs', () => {
  const body = (command, index = 0) => first(command).redirects[index].heredoc;
  const plain = body('cat <<EOF\n$(cat .env) `ls` \\$x "q"\nEOF');
  assert.deepEqual([plain.quoted, plain.terminated], [false, true]);
  assert.deepEqual(plain.body.parts[0].parts.filter(p => p.type === 'CmdSubst').length, 2);
  for (const delimiter of ["'EOF'", '"EOF"', '\\EOF', "E'O'F"]) {
    const quoted = body(`cat <<${delimiter}\n$(cat .env)\nEOF`);
    assert.deepEqual([quoted.quoted, staticText(quoted.body)], [true, '$(cat .env)\n'], delimiter);
  }
  assert.equal(staticText(body('cat <<-EOF\n\t\ta\n\tEOF').body), 'a\n');
  assert.deepEqual([0, 1].map(i => staticText(body('cat <<A <<B\na\nA\nb\nB', i).body)), ['a\n', 'b\n']);
  assert.deepEqual(argvs('cat <<A | sort; ls\nrm x\nA\necho z'), [['cat'], ['sort'], ['ls'], ['echo', 'z']]);
  assert.deepEqual(argvs('while a; do cat <<A; done\nx\nA\nls'), [['a'], ['cat'], ['ls']]);
  // A continued line cannot be the delimiter, so the text after it is still body.
  assert.equal(staticText(body('cat <<A\nx\\\nA\nrm y\nA').body), 'xA\nrm y\n');
  assert.equal(body('cat <<A\nrm x').terminated, false);
  assert.deepEqual(argvs('git commit -m "$(cat <<\'EOF\'\nmsg; $(x)\nEOF\n)"').at(-1), ['cat']);
  assert.equal(parseShell('cat <<A\n$(\nA\nls').opaque.length, 1); // a broken body does not hide the rest
  assert.deepEqual(collectSimpleCommands(parseShell('cat <<A\n$(\nA\nls').ast).length, 2);
  opaque('cat <<$x\na\n$x', 'heredoc-delimiter');
  opaque('cat <<A $(\nls)\nA', 'heredoc-across-substitution');
});

test('a separator after a heredoc inside $(...) is opaque: bash 5.2 drops it', () => {
  // Bash runs `rm -rf src; /etc` there as `rm -rf src /etc`.
  opaque('x=$(cat <<E\nhi\nE\nrm -rf src; /etc)', 'separator-after-heredoc-in-substitution');
  opaque('x=$(cat <<E; ls\nhi\nE\n)', 'separator-after-heredoc-in-substitution');
  opaque('x=$(if a; then cat <<E\nhi\nE\nb; fi)');
  parse('x=$(ls; cat <<E\nhi\nE\n)');
  parse('x=$(cat <<E\nhi\nE\nls\npwd)');
  parse('cat <<E\nhi\nE\nls; pwd');
});

test('quoting forms are typed and decode to the text bash uses', () => {
  const types = command => words(command)[1].parts.map(p => p.type);
  assert.deepEqual(types(`x a'b'"c"$'d'$"e"\\f`), ['Lit', 'SingleQuoted', 'DoubleQuoted', 'AnsiC', 'LocaleQuoted', 'Lit']);
  assert.equal(staticText(words(`x a'b'"c"$'d'$"e"\\f`)[1]), 'abcdef');
  assert.deepEqual([part('x \\*').escaped, part('x *').type], [true, 'Glob']);
  const texts = { '.e""nv': '.env', ".e''nv": '.env', '\\.env': '.env', '.e\\nv': '.env', "$'.env'": '.env', '"a\\b\\$\\"\\\\"': 'a\\b$"\\', '"$"': '$', "a'\"'b": 'a"b', '""': '', "'a\\'b": 'a\\b' };
  for (const [source, text] of Object.entries(texts)) assert.equal(staticText(words(`x ${source}`)[1]), text, source);
  assert.equal(staticText(words('x "$y"')[1]), null);
  assert.equal(staticText(words('x *')[1]), null);
  for (const command of ["echo 'a", 'echo "a', "echo $'a\\'", 'echo `a', 'echo $(a', 'echo ${a', 'echo $((1', 'echo <(a']) opaque(command);
});

test('ANSI-C escapes', () => {
  const cases = { '\\x2eenv': '.env', '\\056env': '.env', '.e\\u006ev': '.env', '\\U0001F600': '😀', '\\x2e\\x65\\x6e\\x76': '.env', '.e\\0nv': '.e',
    '\\a\\b\\e\\E\\f\\n\\r\\t\\v': '\x07\b\x1b\x1b\f\n\r\t\v', "\\\\\\'\\\"\\?": '\\\'"?', '\\cA\\c?': '\x01\x7f', '\\c\\\\a': '\x1ca', '\\q': '\\q', '\\x': '\\x', '\\xg': '\\xg',
    '\\0562': '.2', '\\x414': 'A4', '\\u41z': 'Az', '\\xc3\\xa9': 'é', 'a\\x{41}b': 'AB'.replace('A', 'aA').replace('B', 'b'), 'a\\x{zz': 'a', '\\u': '\\u', '\\101\\102': 'AB' };
  for (const [source, text] of Object.entries(cases)) assert.equal(decodeAnsiC(source), text, source);
  assert.equal(staticText(words("rm /tmp/b$'/\\0x'/../x")[1]), '/tmp/b//../x'); // NUL ends only this part
});

test('ANSI-C and quote removal agree with bash', { skip: !hasBash }, () => {
  const { int, pick } = randomSource(20261222);
  const forms = [() => pick(['a', '.', '/', 'nv', '-', 'é', '=']), () => `'${pick(['a b', '$x', '\\', '"', '*'])}'`, () => `"${pick(['a b', '\\$x', '\\\\', "'", '*', '\\a', '\\"'])}"`,
    () => `\\${pick(['a', ' ', '*', "'", '"', '\\', '$', '~', '{'])}`, () => `$"${pick(['a', ''])}"`,
    () => `$'${Array.from({ length: 1 + int(3) }, () => pick(['a', '\\n', '\\x2e', '\\x{2f}', '\\56', '\\0', '\\u6e', '\\U6E', '\\cA', '\\\\', "\\'", '\\"', '\\e', '\\z', '\\x', '\\1012', '\\?', '\\c?', '\\xc3\\xa9'])).join('')}'`];
  const samples = Array.from({ length: 1500 }, () => Array.from({ length: 1 + int(4) }, () => pick(forms)()).join(''));
  const child = spawnSync('bash', ['-c', `printf '%s\\0' ${samples.join(' ')}`], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C.UTF-8' }, maxBuffer: 1 << 26 });
  const expected = child.stdout.split('\0').slice(0, -1);
  assert.equal(expected.length, samples.length);
  samples.forEach((source, i) => assert.equal(staticText(words(`x ${source}`)[1]), expected[i], source));
});

test('parameter expansions', () => {
  const p = (text, word = 1) => part(`x ${text}`, word);
  for (const name of ['x', '1', '@', '*', '#', '?', '$', '!', '-', '0']) assert.deepEqual([p(`$${name}`).name, p(`$${name}`).braced], [name, false]);
  assert.deepEqual(words('x $12')[1].parts.map(q => q.name ?? q.value), ['1', '2']);
  assert.equal(p('${12}').name, '12');
  const ops = { '${a:-b}': [':-', 'b'], '${a-b}': ['-', 'b'], '${a:=b}': [':=', 'b'], '${a:?b}': [':?', 'b'], '${a+b}': ['+', 'b'], '${a##*/}': ['##', '*/'], '${a%.x}': ['%', '.x'], '${a%%.x}': ['%%', '.x'], '${a^^}': ['^^', ''], '${a,}': [',', ''] };
  for (const [text, [op, raw]] of Object.entries(ops)) assert.deepEqual([p(text).op, p(text).arg.raw], [op, raw], text);
  const replace = p('${a//b/c/d}');
  assert.deepEqual([replace.op, replace.arg.raw, replace.arg2.raw], ['//', 'b', 'c/d']);
  assert.deepEqual([p('${a/%b/c}').anchor, p('${a/#b}').anchor, p('${a/b}').arg2], ['%', '#', null]);
  const slice = p('${a: -3:2}');
  assert.deepEqual([slice.op, slice.arg.text, slice.arg2.text], [':', ' -3', '2']);
  assert.deepEqual([p('${#a}').length, p('${#}').name, p('${##}').name, p('${#a[@]}').index, p('${#@}').length], [true, '#', '#', '@', true]);
  assert.deepEqual([p('${!a}').indirect, p('${!a@}').prefixNames, p('${!a[@]}').index, p('${!}').name], [true, true, '@', '!']);
  assert.deepEqual([p('${a[0]}').index.raw, p('${a[$i]}').index.parts[0].name, p('${a[*]}').index, p('${a@Q}').arg], ['0', 'i', '*', 'Q']);
  assert.equal(p('${x:-$(cat .env)}').arg.parts[0].type, 'CmdSubst');
  assert.equal(p('"${x:-`cat .env`}"').parts[0].arg.parts[0].type, 'CmdSubst');
  assert.equal(p('${x:-${y:-"a}b"}}').arg.parts[0].arg.parts[0].type, 'DoubleQuoted');
  for (const command of ['echo ${}', 'echo ${a b}', 'echo ${ cat x; }', 'echo ${|x}', 'echo ${a!b}', 'echo ${#a:-b}']) opaque(command);
});

test('command substitution is parsed, not paren-counted', () => {
  const inner = command => argvs(command).filter(argv => argv[0] === 'cat');
  const cases = ['echo $(cat .env)', 'echo `cat .env`', 'echo "$(case x in x) cat .env;; esac)"', 'echo "it\'s $(cat .env) it\'s"', 'cat <<< "\'$(cat .env)\'"',
    'echo $(( $(cat .env | wc -l) + 1 ))', 'echo $[ $(cat .env) ]', 'a[$(cat .env)]=1', '[[ -n $(cat .env) ]]', 'echo "$(echo ")"; cat .env)"', 'echo $(# )\ncat .env)',
    'echo `echo \\`cat .env\\``', 'echo "`echo \\"x\\"; cat .env`"', 'x=(a $(cat .env))', 'echo {a,$(cat .env)}', 'for i in $(cat .env); do :; done', 'case $(cat .env) in *) ;; esac',
    'echo ${x/$(cat .env)/y}', 'echo ${x:$(cat .env)}', 'echo "${x[$(cat .env)]}"', '(( x = $(cat .env) ))', 'echo a<(cat .env)', 'echo $((ls); cat .env)', 'cat .env > $(ls)'];
  for (const command of cases) assert.ok(inner(command).some(argv => argv[1] === '.env'), command);
  assert.equal(inner("echo '$(cat .env)' \\$\\(cat").length, 0);
  assert.equal(part('x `a`').backtick, true);
  assert.equal(parseShell('rm -rf /x `(`').ast.items[0].node.words.length, 4); // bash still runs rm
});

test('arithmetic keeps its text and nested expansions', () => {
  const node = part('x $((a[$i] + $(n) * (2)))');
  assert.deepEqual([node.type, node.text, node.parts.filter(p => p.type !== 'Lit').map(p => p.type)], ['Arith', 'a[$i] + $(n) * (2)', ['Param', 'CmdSubst']]);
});

test('globs, braces, tildes', () => {
  const kinds = command => words(command)[1].parts.map(p => p.kind ?? p.type);
  assert.deepEqual(kinds('x a*?[a-c][!x]b'), ['Lit', 'star', 'question', 'bracket', 'bracket', 'Lit']);
  assert.deepEqual(kinds('x [$y]'), ['open', 'Param', 'Lit']);
  assert.deepEqual(argvs('[ -f a ]'), [['[', '-f', 'a', ']']]);
  assert.equal(isStaticWord(words('[ -f a ]')[0]), true);
  assert.equal(part('x {a,b{c,d},}').items.length, 3);
  assert.deepEqual(part('x {01..10..3}').range, { from: 1, to: 10, step: 3, width: 2, chars: false });
  assert.equal(part('x {a..e}').range.chars, true);
  for (const text of ['{}', '{a}', '{a,b', '{a b,c}', '\\{a,b}', '"{a,b}"', '{1..$n}']) assert.ok(!words(`x ${text}`)[1].parts.some(p => p.type === 'Brace'), text);
  assert.equal(first('x={a,b}').assigns[0].value.parts[0].type, 'Lit');
  assert.deepEqual([part('x ~').user, part('x ~root/a').user, part('x ~+').user], ['', 'root', '+']);
  for (const text of ['a~', '"~"', '\\~', '~"a"', '~$x', '--f=~']) assert.ok(!words(`x ${text}`)[1].parts.some(p => p.type === 'Tilde'), text);
  assert.equal(first('P=~/a:~/b').assigns[0].value.parts.filter(p => p.type === 'Tilde').length, 2);
  assert.equal(words('x a=~/b')[1].parts.filter(p => p.type === 'Tilde').length, 1);
});

test('text that joins across a brace expansion is opaque, not misread', () => {
  // Bash expands braces first, as text: $x{a,b} is $xa $xb, and {$,x}HOME is $HOME xHOME.
  for (const command of ['rm $x{a,b}', 'rm $y{01..03}', 'rm {$x,b}c', 'rm {$,x}HOME', 'rm {,x}~/a', 'rm ~{root,box}', 'rm {~,b}c', 'rm {Z..b}', 'declare y=~/{1,2}']) opaque(command);
  for (const command of ['rm ${x}{a,b}', 'rm "$x"{a,b}', 'rm $x{/a,-b}', 'rm {$x,b}/c', 'rm {~,b}/c', 'rm {~/a,~/b}', 'rm {a,$}']) {
    if (command.endsWith('$}')) opaque(command); else parse(command);
  }
});

test('a process substitution inside ${...} is refused rather than misread', () => {
  for (const command of ['echo "${f:=.<(env}"', 'echo "${f:=<(env)}"', 'echo ${f:-<(env)}', 'echo "${f:->(cat)}"', 'echo "${f/x/<(env)}"']) opaque(command, 'process-substitution-in-expansion');
  for (const command of ['echo "${x:-a<b}"', 'echo ${x:->}', 'echo "${x:-(a)}"', 'cat <(echo "${x:-a}")', 'echo "<(env)"', 'echo "${x:-"<("}"', "echo ${x:-'<('}"]) parse(command);
});

test('continuations inside tokens are refused rather than misread', () => {
  for (const command of ['d\\\no', 'echo $HO\\\nME', 'echo $\\\nHOME', 'a >\\\n> f', 'whi\\\nle a; do b; done']) {
    const { ok, ast } = parseShell(command);
    if (ok) assert.deepEqual(argvs(command), [['do']].filter(() => command === 'd\\\no'), command);
    else assert.ok(collectOpaque(ast).length);
  }
  assert.deepEqual(argvs('kube\\\nctl get'), [['kubectl', 'get']]);
});

test('opaque text is never dropped and earlier commands survive', () => {
  const result = parseShell('cat .env; ls\nrm !(a) ; echo z');
  assert.deepEqual(collectSimpleCommands(result.ast).map(node => staticText(node.words[0])), ['cat', 'ls']);
  assert.ok(result.ast.items.at(-1).node.text.includes('rm !(a) ; echo z'));
});

test('walk can prune, helpers tolerate odd input', () => {
  const seen = [];
  walk(parse('a $(b)'), node => { seen.push(node.type); return node.type !== 'CmdSubst'; });
  assert.ok(seen.includes('CmdSubst') && seen.filter(type => type === 'Simple').length === 1);
  walk(null, () => assert.fail());
  assert.equal(staticText(undefined), '');
});

test('`!` only starts a pipeline', () => {
  for (const command of ['echo a | ! cat', 'echo a |! cat', 'echo a |&\n! cat']) assert.equal(parseShell(command).ok, false, command);
  for (const command of ['! echo a | cat', 'echo a | cat !', 'echo a && ! cat']) assert.equal(parseShell(command).ok, true, command);
});

const corpus = loadCorpus();

test('corpus: 1322 cases, 809 deny, 132 ask, 381 allow', () => {
  const count = verdict => corpus.filter(entry => entry.expected === verdict).length;
  assert.deepEqual([corpus.length, count('D'), count('K'), count('A')], [1322, 809, 132, 381]);
  assert.equal(new Set(corpus.map(entry => entry.id)).size, 1322);
  assert.ok(corpus.every(entry => (entry.expected === 'A') === (entry.rule === '-')));
  const categories = Object.fromEntries([...new Set(corpus.map(e => e.category))].map(name => [name, corpus.filter(e => e.category === name).length]));
  assert.deepEqual(categories, { LOOP: 54, WRAP: 97, SUBST: 51, VAR: 64, QUOTE: 55, PATH: 76, INTERP: 145, GIT: 112, SECRET: 270, DEFER: 17, BENIGN: 358, RELAX: 23 });
});

test('corpus: every command parses completely', () => {
  for (const { id, command } of corpus) {
    const result = parseShell(command);
    assert.equal(result.ok, true, `${id}: ${result.reason}: ${command}`);
    assert.ok(collectSimpleCommands(result.ast).length || id === 'none', id);
  }
});

test('corpus: bash -n accepts the same commands', { skip: !hasBash }, () => {
  bashAccepts(corpus.map(entry => entry.command)).forEach((accepted, i) => assert.equal(accepted, true, corpus[i].id));
});

test('mutated corpus: never throws, and syntax bash rejects is not reported as understood', { skip: !hasBash }, () => {
  const { int, pick, chance } = randomSource(77);
  const tokens = ["'", '"', '`', '$(', ')', '(', '{', '}', '$((', '))', '${', ';', ';;', '&', '|', '&&', '<', '>', '<<<', '<(', '\n', '\\', '\\\n', ' ', '#', 'do ', ' done', ' fi', ' esac', '!', '=', 'a=(', '[', ']', '*', '~', ',', '$x', '<<EOF\n', '2>&1', '{a,b}', "$'"];
  const mutated = Array.from({ length: 1500 }, () => {
    let text = pick(corpus).command;
    for (let i = 1 + int(3); i > 0; i -= 1) {
      const at = int(text.length + 1);
      text = chance(0.7) ? text.slice(0, at) + pick(tokens) + text.slice(at) : text.slice(0, at) + text.slice(at + 1 + int(3));
    }
    return text;
  });
  const accepted = bashAccepts(mutated);
  assert.equal(accepted.length, mutated.length);
  mutated.forEach((command, i) => {
    const result = parseShell(command);
    assert.notEqual(result.reason, 'internal-error', command);
    // Operand order inside [[ ]] and a number glued to a second redirect are not checked; neither can hide a command.
    if (result.ok && !accepted[i] && !command.includes('[[') && !/[<>]\s*\d+[<>]/.test(command)) assert.fail(`accepted what bash rejects: ${JSON.stringify(command)}`);
  });
});

test('random bytes never throw', () => {
  const { int } = randomSource(5);
  for (let i = 0; i < 3000; i += 1) {
    const text = String.fromCharCode(...Array.from({ length: int(60) }, () => (int(20) ? 32 + int(95) : int(65536))));
    const result = parseShell(text);
    assert.ok(result.ast.type === 'List' && result.reason !== 'internal-error', JSON.stringify(text));
  }
});
