// Differential soundness check for shell-values.mjs: generate random scripts, run them in real bash
// inside a throwaway directory, and require every observed call to be covered by the evaluation.
// The scripts only call the shell function `p` (which logs its directory and arguments), builtins,
// `cat`, and `echo`; they create and delete nothing.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function randomSource(seed) {
  let state = seed;
  const next = () => {
    state = (state + 0x6D2B79F5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = n => Math.floor(next() * n);
  return { int, pick: list => list[int(list.length)], chance: p => next() < p };
}

export function randomScripts(seed, count) {
  const { int, pick, chance } = randomSource(seed);
  const names = ['x', 'y', 'z', 'arr'];
  const quotable = ['a', 'b', '.env', 'a.txt', 'd1', '/', '..', '-n', 'a b', 'v=1', 'é'];
  let id = 0;
  const piece = () => pick([
    () => pick(['a', 'b', 'd1', '.e', 'nv', '/', '.', 'x', '1']),
    () => `'${pick(quotable)}'`, () => `"${pick(quotable)}"`, () => `\\${pick([' ', '*', 'a', '$', '"'])}`,
    () => `$'${pick(['\\x61', '\\056', '\\n', 'a\\0b', '\\u0062'])}'`,
    () => `$${pick(names)}`, () => `"$${pick(names)}"`, () => `\${${pick(names)}}`,
    () => `\${${pick(names)}${pick([':-', '-', ':+', '+', '%', '#', '%%', '##'])}${pick(['a', '.txt', '"a b"', 'a b', '*', '$y'])}}`,
    () => `"\${${pick(names)}${pick([':-', '-', ':+', '+', '%', '#'])}${pick(['a', '.txt', 'a b', '*', '$y'])}}"`,
    () => `\${${pick(names)}/${pick(['a', '.', 'b'])}/${pick(['Q', '', 'a b'])}}`,
    () => `\${${pick(names)}:${pick(['1', '0', '2:1', ' -1', '0:-1'])}}`, () => `\${#${pick(names)}}`, () => `\${${pick(names)}^^}`,
    () => `{${pick(['a', '', '$x', '"p q"'])},${pick(['b', '{c,d}', '.env'])}}`, () => `{${pick(['1..3', '3..1', 'a..c', '01..03', '1..5..2'])}}`,
    () => pick(['*', '?', '[ab]*', '.e*', 'd?', '*.txt', '[!a]*']),
    () => pick(['"${arr[@]}"', '${arr[@]}', '"${arr[*]}"', '"${arr[1]}"', '${#arr[@]}', '"${arr[@]:1}"', '"$@"', '$1']),
    () => pick(['$(pwd)', '$(echo hi)', '`echo "a b"`', '$((1+2))', '"$PWD"', '"${x:=dd}"', '$']),
  ])();
  const word = () => {
    const text = Array.from({ length: 1 + int(3) }, piece).join('');
    return chance(0.1) ? `${pick(['~', '~/x', '~+', '~x'])}${chance(0.3) ? `/${text}` : ''}` : text;
  };
  const call = () => `p ${++id} ${Array.from({ length: 1 + int(3) }, word).join(' ')}`;
  const quotedCall = () => call().replaceAll("'", '');
  const assign = () => pick([
    () => `${pick(['x', 'y', 'z'])}=${word()}`, () => `${pick(['x', 'y'])}+=${word()}`, () => `arr=(${word()} ${word()})`, () => `arr+=(${word()})`,
    () => `${pick(['export', 'declare'])} ${pick(['x', 'y'])}=${word()}`, () => `read -r ${pick(names)} < a.txt`, () => `printf -v x %s ${word()}`,
    () => `unset ${pick(names)}`, () => `set -- ${word()} ${word()}`,
    () => pick(['shift', 'IFS=,', 'IFS=', 'unset IFS', 'x=$((x+1))', '((y++))', 'shopt -s dotglob', 'shopt -s nullglob', 'set -f', 'arr[1]=k', 'local x=loc']),
  ])();
  const move = () => `${pick(['cd d1', 'cd d2', 'cd ..', 'cd d1/s', 'cd nope', 'cd -', 'cd', 'cd "$x"', 'pushd d1', 'popd', 'cd ./d1', 'cd ~/x', 'cd d1 d2'])} >/dev/null`;
  const simple = () => pick([call, assign, move])();
  const condition = () => pick([() => 'true', () => 'false', move, () => '[ -n "$x" ]', () => `${move()} && true`, () => `! ${move()}`])();
  const list = (depth, loop) => {
    const items = Array.from({ length: 1 + int(3) }, () => statement(depth));
    if (loop && chance(0.25)) items.splice(int(items.length), 0, pick(['break', 'continue', '[ -n "$y" ] && break', 'cd d1 || break']));
    if (chance(0.05)) items.push(pick(['exit', 'return', 'cd d2 || exit']));
    return items.join('; ');
  };
  const statement = depth => {
    if (depth <= 0 || chance(0.35)) return call();
    if (chance(0.45)) return chance(0.7) ? assign() : move();
    const d = depth - 1;
    return pick([
      () => `if ${condition()}; then ${list(d)}; else ${list(d)}; fi`,
      () => `if ${condition()}; then ${list(d)}; elif ${condition()}; then ${list(d)}; fi`,
      () => `for ${pick(['x', 'i'])} in ${word()} ${word()}; do ${list(d, true)}; done`,
      () => `( ${list(d)} )`, () => `{ ${list(d)}; }`, () => `! { ${list(d)}; }`,
      () => `n${depth}=0; while [ $n${depth} -lt 3 ]; do n${depth}=$((n${depth}+1)); ${list(d, true)}; done`,
      () => `n${depth}=0; until [ $n${depth} -gt 1 ]; do n${depth}=$((n${depth}+1)); ${list(d, true)}; done`,
      () => `for ((q${depth}=0;q${depth}<2;q${depth}++)); do ${list(d, true)}; done`,
      () => `${statement(d)} && ${statement(d)}`, () => `${simple()} || ${simple()}`,
      () => `f${depth}() { ${list(d)}; }; f${depth} ${word()}`,
      () => `eval '${quotedCall()}; x=ev'`, () => `trap '${quotedCall()}' EXIT`, () => `x=${word()} eval '${quotedCall()}'`,
      () => `case ${word()} in a*) ${list(d)};; *) ${list(d)}${pick([';;', ';&'])} b) ${list(d)};; esac`,
      () => `printf 'q\\nr\\n' | while read -r x; do ${list(d, true)}; done`,
      () => `p ${++id} "$(${list(d)})"`, () => `cat <<EOF >/dev/null\n$(${call()})\nEOF\n:`,
    ])();
  };
  return Array.from({ length: count }, () => {
    const setup = chance(0.6) ? `x=${pick(['a', '.env', '"a b"', 'd1'])}; y=${pick(["'b c'", 'a.txt', 'nv'])}; z=${pick(['.txt', "'*'", '.e'])}; arr=(p 'q r'); set -- u 'v w'; ` : '';
    return setup + list(3);
  });
}

/** True when a value can stand for `text`. */
export function covers(value, text) {
  if (value.kind === 'lit') return value.value === text;
  if (value.kind === 'set') return !value.complete || value.values.includes(text);
  return text.startsWith(value.prefix ?? '') && text.endsWith(value.suffix ?? '');
}
/** True when a list of values (some standing for any number of arguments) can produce `texts`. */
export function coversAll(values, texts, i = 0, j = 0) {
  if (i === values.length) return j === texts.length;
  const value = values[i];
  if (!value.multi) return j < texts.length && covers(value, texts[j]) && coversAll(values, texts, i + 1, j + 1);
  const free = value.kind === 'prefix' || value.kind === 'unknown';
  for (let k = j; ; k += 1) {
    if (coversAll(values, texts, i + 1, k)) return true;
    if (k >= texts.length || (!free && !covers(value, texts[k]))) return false;
  }
}

/** Run scripts in bash. Returns { cwd, home, runs: [[{ cwd, args }]] }, one entry per script. */
export function observe(scripts) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shell-differential-')));
  const cwd = path.join(root, 'w');
  const home = path.join(root, 'home');
  for (const name of ['w/d1/s', 'w/d2', 'w/.h', 'home/x']) fs.mkdirSync(path.join(root, name), { recursive: true });
  for (const name of ['w/a.txt', 'w/b.txt', 'w/.env', 'w/d1/a.txt', 'w/d1/s/q', 'w/d2/z z', 'w/x[1]']) fs.writeFileSync(path.join(root, name), 'l1\nl2\n');
  const quote = text => `'${text.replaceAll("'", "'\\''")}'`;
  const file = path.join(root, 'run.sh');
  fs.writeFileSync(file, `export HOME=${home} USER=home TMPDIR=/tmp
p() { printf '%s\\0' C "$PWD" "$#" "$@" >&9; echo out; }
${scripts.map((script, i) => `printf '%s\\0' S ${i} >&9
( ulimit -t 2; cd ${cwd}; unset OLDPWD x y z arr IFS i; set --; eval ${quote(script)} ) >/dev/null 2>&1 </dev/null`).join('\n')}\n`);
  const child = spawnSync('bash', [file], { stdio: ['ignore', 'ignore', 'ignore', ...Array(6).fill('ignore'), 'pipe'], maxBuffer: 1 << 28, timeout: 60_000, encoding: 'utf8' });
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true });
  const tokens = (child.output?.[9] ?? '').split('\0');
  const runs = scripts.map(() => []);
  let current = null;
  for (let i = 0; i < tokens.length - 1;) {
    if (tokens[i] === 'S') { current = runs[Number(tokens[i + 1])]; i += 2; continue; }
    const count = Number(tokens[i + 2]);
    current.push({ cwd: tokens[i + 1], args: tokens.slice(i + 3, i + 3 + count) });
    i += 3 + count;
  }
  return { cwd, home, runs, cleanup, finished: child.status !== null };
}
