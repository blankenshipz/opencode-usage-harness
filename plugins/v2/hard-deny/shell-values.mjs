// Hard-deny classifier, layer L2: abstract values.
//
// evaluateShell() walks the AST of shell-syntax.mjs and reports every command that can run, with
// each argument as an abstract value and the directory and variables in force at that point.
// Nothing is executed. The only I/O is bounded, read-only: directory listings for globs, `stat`
// for `cd` targets, and `.git/HEAD`.
//
// Values
//   { kind: 'lit', value }               exactly this string
//   { kind: 'set', values, complete }    one of these strings; complete: false = or something else
//   { kind: 'prefix', prefix }           starts with this text
//   { kind: 'unknown' }                  anything
// plus, on any kind:
//   taint   { secret, generated }        derived from a secret variable/file; from command output
//   multi   may stand for any number of arguments (glob, unquoted unknown, "$@")
//   suffix  known trailing text of a prefix/unknown value
//   plain   the unknown part has no `/`, blank or glob character (number, mktemp name)
//   globs   [{ pattern, directoryKnown, matched, matches(name) }] the patterns it came from
//   feeder  where unknown data comes from: { kind: 'pipe'|'subst'|'file'|'herestring'|'heredoc'|'stdin',
//           commands?, target?, secret }
//   hint    why it is unknown, for messages and rules ({ env }, { positional }, { trim }, ...)
//
// Rule for anything this file does not model: the result is Unknown, never a guess and never empty.

import fs from 'node:fs';
import path from 'node:path';
import { parseShell, staticText } from './shell-syntax.mjs';

export const VALUE_LIMITS = Object.freeze({
  maxValues: 256,        // members of one Set, fields of one brace expansion
  maxSteps: 60_000,      // evaluation work units
  maxCommands: 5_000,    // reported command records
  maxCallDepth: 6,       // eval, function and trap nesting
  maxDirEntries: 20_000, // directory entries read for globs
  maxMs: 150,
});

const CLEAN = Object.freeze({ secret: false, generated: false });
const DEFAULT_IFS = ' \t\n';
const GLOB_CHARS = /[*?[]/;

// --- constructors ---

export function Lit(value, extra = {}) { return { kind: 'lit', value, taint: CLEAN, ...extra }; }
export function Unknown(extra = {}) { return { kind: 'unknown', taint: CLEAN, ...extra }; }
export function Prefix(prefix, extra = {}) {
  return prefix === '' ? Unknown(extra) : { kind: 'prefix', prefix, taint: CLEAN, ...extra };
}
/** Bounded set of strings. A complete one-member set without glob origin is a Lit. */
export function SetOf(values, { complete = true, ...extra } = {}) {
  const unique = [...new Set(values)];
  const kept = unique.slice(0, VALUE_LIMITS.maxValues);
  const whole = complete && kept.length === unique.length;
  if (!kept.length && !whole) return Unknown(extra);
  if (kept.length === 1 && whole && !extra.globs) return Lit(kept[0], extra);
  return { kind: 'set', values: kept, complete: whole, taint: CLEAN, ...extra };
}

export function mergeTaint(...taints) {
  const secret = taints.some(taint => taint?.secret);
  const generated = taints.some(taint => taint?.generated);
  return secret || generated ? { secret, generated } : CLEAN;
}
/** The strings a value is known to be able to take ([] when nothing is known). */
export function knownValues(value) {
  return value.kind === 'lit' ? [value.value] : value.kind === 'set' ? value.values : [];
}
/** True when knownValues() is the full list. */
/** What says that a directory came from an item of parallel or xargs that is not known; one reached from it is not known either. */
export const unfilled = ({ placeholder, filled }) => ({ ...(placeholder && { placeholder }), ...(filled && { filled }) });
export const isExact = value => value.kind === 'lit' || (value.kind === 'set' && value.complete);

function commonPrefix(texts) {
  let out = texts[0] ?? '';
  for (const text of texts) while (!text.startsWith(out)) out = out.slice(0, -1);
  return out;
}
const reversed = text => [...text].reverse().join('');
const commonSuffix = texts => reversed(commonPrefix(texts.map(reversed)));

const plainText = text => /^[\w.+-]*$/.test(text);
function sharedExtra(a, b) {
  const extra = { taint: mergeTaint(a.taint, b.taint) };
  if (a.multi || b.multi) extra.multi = true;
  if (a.globs || b.globs) extra.globs = [...new Set([...(a.globs ?? []), ...(b.globs ?? [])])];
  const feeder = a.feeder ?? b.feeder;
  if (feeder) extra.feeder = feeder;
  return extra;
}
/** The value after two execution paths meet. Keeps known members so a proven violation stays proven. */
export function joinValues(a, b) {
  if (a === b || sameValue(a, b)) return a;
  const extra = sharedExtra(a, b);
  const known = [...knownValues(a), ...knownValues(b)];
  if (isExact(a) && isExact(b)) return SetOf(known, extra);
  if ([a, b].every(value => value.plain || (isExact(value) && knownValues(value).every(plainText)))) extra.plain = true;
  const hint = a.hint ?? b.hint;
  if (hint) extra.hint = hint;
  if (known.length) return SetOf(known, { ...extra, complete: false });
  const prefix = a.kind === 'prefix' && b.kind === 'prefix' ? commonPrefix([a.prefix, b.prefix]) : '';
  if (a.suffix && b.suffix) extra.suffix = commonSuffix([a.suffix, b.suffix]);
  return Prefix(prefix, extra);
}
export function sameValue(a, b) {
  return a === b || (a.kind === b.kind && a.value === b.value && a.prefix === b.prefix && a.complete === b.complete
    && a.suffix === b.suffix && Boolean(a.multi) === Boolean(b.multi) && Boolean(a.plain) === Boolean(b.plain)
    && a.taint.secret === b.taint.secret && a.taint.generated === b.taint.generated
    && (a.values?.length ?? 0) === (b.values?.length ?? 0) && (a.values ?? []).every(value => b.values.includes(value)));
}
function mapValue(value, fn) {
  const extra = { taint: value.taint };
  if (value.multi) extra.multi = true;
  if (value.feeder) extra.feeder = value.feeder;
  return SetOf(knownValues(value).map(fn), { ...extra, complete: isExact(value) });
}
const forget = (value, hint) => Unknown({ taint: value.taint, ...(value.feeder && { feeder: value.feeder }), ...(value.multi && { multi: true }), hint });
const NUMBER = () => Unknown({ plain: true, hint: { number: true } });

// Default test for a variable name that holds a secret. Must agree with secretVarName in
// full-auto.mjs (tests/v2-hard-deny-values.test.mjs checks); importing it would create a cycle.
const SECRET_TOKEN = /^(KEY|APIKEY|TOKEN|SECRET|SECRETS|PASSWORD|PASSWD|PASS|PAT|CREDENTIAL|CREDENTIALS|DSN|WEBHOOK|COOKIE|PRIVATE|PASSPHRASE|BEARER)$/;
const NOT_SECRET_NEXT = /^(COUNT|COUNTS|LIMIT|LIMITS|LEN|LENGTH|USAGE|BUDGET|SIZE|MAX|MIN|TYPE|NAME|ID|FILE|PATH|DIR|URL_BASE)$/;
export function isSecretName(name) {
  const upper = String(name).toUpperCase();
  if (/(^|_)(DATABASE|DB|REDIS|MONGO[A-Z]*|POSTGRES[A-Z]*|PG|AMQP|SENTRY|MYSQL)_(URL|URI|DSN)$/.test(upper)) return true;
  if (/^[A-Z0-9]*(APIKEY|TOKEN|SECRET|PASSWORD)$/.test(upper)) return true;
  const tokens = upper.split('_').filter(Boolean);
  if (tokens.length === 1 && /^(KEY|PASS|PAT|COOKIE|PRIVATE|DSN|BEARER|CREDENTIAL)$/.test(tokens[0])) return false;
  return tokens.some((token, i) => SECRET_TOKEN.test(token) && !NOT_SECRET_NEXT.test(tokens[i + 1] ?? ''));
}

// --- environment ---

// Copy-on-write: clone() is cheap, and every command record keeps a snapshot.
export class Env {
  constructor(opts = {}) {
    this.vars = new Map(opts.vars);  // name -> { value, items, array, nameref, opaque, readonly, unset }
    this.shared = false;
    this.functions = new Map();  // name -> [body]
    this.aliases = new Map();
    this.options = new Set(opts.options);  // set -o / shopt names that are on ('?' = an unknown option changed)
    this.traps = new Map();      // signal -> [handler value]
    this.cwd = opts.cwdValue ?? Lit(opts.cwd ?? '/');
    this.dirs = [];              // pushd stack below the current directory; null = unknown
    this.branch = null;          // branch name set by an earlier git command of this script
  }
  clone() {
    const copy = Object.assign(Object.create(Env.prototype), this);
    this.shared = true;
    copy.shared = true;
    return copy;
  }
  setBinding(name, binding) {
    if (this.shared) { this.vars = new Map(this.vars); this.shared = false; }
    if (binding) this.vars.set(name, binding); else this.vars.delete(name);
  }
}

const scalar = (value, extra) => ({ value, items: null, array: false, ...extra });
const unknownArray = value => ({ value, items: null, array: true });
const sameItems = (a, b) => a === b || (a && b && a.length === b.length && a.every((item, i) => sameValue(item, b[i])));

class BudgetExceeded { constructor(reason) { this.reason = reason; } }

const NO_CONTEXT = Object.freeze({ subshell: 0, loop: 0, substitution: 0, background: false, function: null, trap: null, via: null, pipe: null });
const STATE_BUILTINS = new Set(['cd', 'pushd', 'popd', 'export', 'declare', 'typeset', 'local', 'readonly', 'unset', 'read',
  'mapfile', 'readarray', 'printf', 'getopts', 'let', 'eval', 'source', '.', 'trap', 'set', 'shopt', 'shift', 'exit', 'return',
  'break', 'continue', 'alias', 'unalias', 'wait', 'enable', 'hash']);

class Evaluator {
  constructor(opts) {
    this.opts = opts;
    this.home = opts.home ?? null;
    this.user = opts.user ?? (this.home ? path.posix.basename(this.home) : null);
    this.isSecretName = opts.isSecretName ?? isSecretName;
    this.isSecretPath = opts.isSecretPath ?? (() => false);
    this.limits = { ...VALUE_LIMITS, ...opts.limits };
    this.steps = 0;
    this.entries = 0;
    this.deadline = performance.now() + this.limits.maxMs;
    this.commands = [];
    this.opaque = [];
    this.called = new Set();
    this.defined = new Map();
    this.context = NO_CONTEXT;
    this.stdin = opts.stdin ?? { kind: 'stdin', secret: false };
    this.frame = { exits: [], returns: null, loops: [], locals: null };
    this.callDepth = 0;
    this.callStack = [];
    this.pipes = 0;
  }
  tick(cost = 1) {
    this.steps += cost;
    if (this.steps > this.limits.maxSteps) throw new BudgetExceeded('evaluation-budget');
    if (performance.now() > this.deadline) throw new BudgetExceeded('evaluation-time');
  }
  // Run with some fields of `this` replaced, restoring them afterwards.
  scoped(fields, run) {
    const saved = {};
    for (const key in fields) { saved[key] = this[key]; this[key] = fields[key]; }
    try { return run(); } finally { Object.assign(this, saved); }
  }
  within(context, run) { return this.scoped({ context: { ...this.context, ...context } }, run); }
  markOpaque(reason, env, detail = {}) { this.opaque.push({ reason, env: env.clone(), context: this.context, ...detail }); }

  // --- variables ---

  binding(env, name, seen = 0) {
    const found = env.vars.get(name);
    return found?.nameref && seen < 8 ? this.binding(env, found.nameref, seen + 1) ?? scalar(this.inherited(env, found.nameref)) : found;
  }
  // A variable the script has not assigned.
  inherited(env, name) {
    if (name === 'PWD') return env.cwd;
    if (name === 'HOME' && this.home) return Lit(this.home);
    if ((name === 'USER' || name === 'LOGNAME') && this.user) return Lit(this.user);
    if (name === 'TMPDIR') return Lit(this.opts.tmpdir ?? '/tmp');
    if (/^([?$!#]|RANDOM|SRANDOM|SECONDS|EPOCHSECONDS|UID|EUID|PPID|LINENO|BASHPID|SHLVL|COLUMNS|LINES)$/.test(name)) return NUMBER();
    if (/^[@*\d]/.test(name)) return Unknown({ hint: { positional: name } });
    return Unknown({ hint: { env: name }, taint: this.isSecretName(name) ? { secret: true, generated: false } : CLEAN });
  }
  lookup(env, name) {
    const found = this.binding(env, name);
    if (!found) return this.inherited(env, name);
    if (!found.array) return found.value;
    if (!found.items) return found.value;
    if (!found.items.length) return Unknown({ hint: { emptyArray: name } });
    const first = found.items[0];
    return first.multi ? forget(first, { array: name }) : first;
  }
  assign(env, name, value, { append = false, items = null, array = false } = {}) {
    const old = env.vars.get(name);
    if (old?.nameref) { // writing through a reference: the target changes in a way we do not track
      env.setBinding(old.nameref, scalar(forget(value, { nameref: name })));
      return;
    }
    if (append) {
      if (this.context.loop) value = forget({ ...value, taint: mergeTaint(value.taint, this.lookup(env, name).taint) }, { appendInLoop: name });
      else if (array || old?.array) {
        items = items && old?.items ? [...old.items, ...items] : null;
        array = true;
      } else value = this.concat([this.lookup(env, name), value]);
      if (this.context.loop) { items = null; array = array || Boolean(old?.array); }
    }
    if (old?.opaque) { value = forget(value, { attribute: name }); items = null; }
    if (value.kind !== 'lit' && !isExact(value) && this.isSecretName(name)) value = { ...value, taint: mergeTaint(value.taint, { secret: true }) };
    let next = { value, items, array, opaque: old?.opaque, readonly: old?.readonly };
    if (old?.readonly) next = this.joinBindings(old, next);
    env.setBinding(name, next);
  }
  invalidate(env, name, hint, extra = {}) {
    this.assign(env, name, Unknown({ hint, ...extra }), { array: Boolean(this.binding(env, name)?.array) });
  }
  // Something may have changed any variable. HOME, USER, TMPDIR and the directory are kept:
  // what a script file does is outside the classifier's reach by design.
  invalidateAll(env, hint) {
    for (const name of [...env.vars.keys()]) env.setBinding(name, scalar(forget(this.lookup(env, name), hint)));
  }
  // Perform an assignment; returns the assigned value.
  applyAssign(env, node) {
    if (node.index) {
      this.single(node.index, env);
      const value = node.value ? this.single(node.value, env) : Unknown();
      env.setBinding(node.name, unknownArray(forget({ ...value, multi: false }, { subscript: node.name })));
      return Unknown({ hint: { assignment: node.name }, taint: value.taint });
    }
    if (node.array) {
      const { items, value } = this.arrayItems(node.array, env);
      this.assign(env, node.name, value, { append: node.append, items, array: true });
      return Unknown({ hint: { assignment: node.name }, taint: value.taint });
    }
    const value = this.single(node.value, env);
    this.assign(env, node.name, value, { append: node.append });
    return value;
  }
  arrayItems(nodes, env) {
    let keyed = false;
    const items = [];
    for (const node of nodes) {
      if (node.type === 'Assign') {
        keyed = true;
        this.single(node.index, env);
        items.push(this.single(node.value, env));
      } else items.push(...this.fields(node, env));
    }
    const taint = mergeTaint(...items.map(item => item.taint));
    return { items: keyed ? null : items, value: Unknown({ taint, hint: { array: true } }) };
  }

  joinBindings(a, b) {
    if (a === b) return a;
    const array = Boolean(a.array || b.array);
    const items = a.array && b.array && sameItems(a.items, b.items) ? a.items : null;
    const flat = binding => (binding.items ? binding.items.reduce(joinValues, binding.value) : binding.value);
    return { value: joinValues(flat(a), flat(b)), items, array, opaque: a.opaque || b.opaque || Boolean(a.nameref || b.nameref) || undefined,
      readonly: a.readonly && b.readonly, nameref: a.nameref === b.nameref ? a.nameref : undefined };
  }
  join(...envs) {
    let out = null;
    for (const env of envs) {
      if (!env || env === out) continue;
      out = out ? this.joinTwo(out, env) : env;
    }
    return out;
  }
  joinTwo(a, b) {
    const out = a.clone();
    if (a.vars !== b.vars) {
      this.tick(1 + (a.vars.size + b.vars.size >> 3));
      for (const name of new Set([...a.vars.keys(), ...b.vars.keys()])) {
        let [left, right] = [a, b].map(env => env.vars.get(name) ?? scalar(this.inherited(env, name)));
        // A reference on one path only: keep what it can read (and its taint), and stay open.
        if (left.nameref !== right.nameref) [left, right] = [a, b].map(env => scalar(this.lookup(env, name), { opaque: true }));
        if (left !== right) out.setBinding(name, this.joinBindings(left, right));
      }
    }
    if (a.cwd !== b.cwd) out.cwd = { ...joinValues(a.cwd, b.cwd), ...unfilled(a.cwd), ...unfilled(b.cwd) };
    if (a.dirs !== b.dirs) out.dirs = sameItems(a.dirs, b.dirs) ? a.dirs : null;
    if (a.branch !== b.branch) out.branch = a.branch && b.branch ? joinValues(a.branch, b.branch) : Unknown({ hint: { branch: true } });
    if (a.aliases !== b.aliases) out.aliases = new Map([...a.aliases, ...b.aliases]);
    for (const key of ['functions', 'traps']) {
      if (a[key] === b[key]) continue;
      out[key] = new Map(a[key]);
      for (const [name, list] of b[key]) out[key].set(name, [...new Set([...(out[key].get(name) ?? []), ...list])]);
    }
    if (a.options !== b.options) {
      out.options = new Set([...a.options, ...b.options]);
      // `name?` = on along one path only. For the other options "on" is the wider assumption.
      for (const name of ['noglob', 'nullglob']) if (a.options.has(name) !== b.options.has(name)) { out.options.delete(name); out.options.add(`${name}?`); }
    }
    return out;
  }
  sameState(a, b, except) {
    if (!sameValue(a.cwd, b.cwd)) return false;
    for (const key of ['functions', 'traps']) {
      if (a[key] !== b[key] && (a[key].size !== b[key].size || [...b[key]].some(([name, list]) => a[key].get(name)?.length !== list.length))) return false;
    }
    if (a.options !== b.options && (a.options.size !== b.options.size || [...b.options].some(name => !a.options.has(name)))) return false;
    if (a.vars === b.vars) return true;
    for (const name of new Set([...a.vars.keys(), ...b.vars.keys()])) {
      if (name === except) continue;
      const [left, right] = [a, b].map(env => env.vars.get(name) ?? scalar(this.inherited(env, name)));
      if (left !== right && !(sameValue(left.value, right.value) && sameItems(left.items, right.items) && Boolean(left.array) === Boolean(right.array))) return false;
    }
    return true;
  }

  // --- words ---
  //
  // A word becomes a list of atoms { v: Value, q, split } in order: q = quoted (no splitting, no
  // globbing), split = result of an unquoted expansion. { gap: true } separates array elements.

  ifs(env) {
    const found = env.vars.get('IFS');
    if (!found || found.unset) return DEFAULT_IFS;
    if (found.array || found.value.kind !== 'lit') return null;
    return found.value.value;
  }
  atoms(parts, env, quoted, memo) {
    return parts.flatMap(part => {
      if (memo?.has(part)) return memo.get(part);
      const made = this.partAtoms(part, env, quoted);
      memo?.set(part, made);
      return made;
    });
  }
  partAtoms(part, env, quoted) {
    this.tick();
    switch (part.type) {
      case 'Lit': return [{ v: Lit(part.value), q: quoted || part.escaped, ...(part.bareDollar && { bareDollar: true }) }];
      case 'SingleQuoted': case 'AnsiC': return [{ v: Lit(part.value), q: true }];
      case 'DoubleQuoted': case 'LocaleQuoted':
        return part.parts.length ? this.atoms(part.parts, env, true) : [{ v: Lit(''), q: true }];
      case 'Glob': return [{ v: Lit(part.value), q: quoted }];
      case 'Tilde': return [{ v: this.tilde(part.user, env), q: true }];
      case 'Param': return this.param(part, env, quoted);
      case 'Arith': this.arith(part, env); return [{ v: NUMBER(), q: quoted, split: !quoted }];
      case 'CmdSubst': {
        const v = this.substitution(part, env);
        return [{ v, q: quoted, split: !quoted }];
      }
      case 'ProcSubst': {
        const commands = this.subshell(part.body, env, { substitution: this.context.substitution + 1 });
        return [{ v: Prefix('/dev/fd/', { plain: true, taint: this.outputTaint(commands), feeder: { kind: 'subst', commands, secret: this.outputTaint(commands).secret },
          hint: { processSubstitution: part.direction } }), q: true }];
      }
      case 'Brace': // only reached where bash does not expand braces
        return [{ v: Unknown({ hint: { brace: true } }), q: quoted, split: !quoted }];
      default:
        this.markOpaque(part.reason ?? 'unsupported-part', env, { text: part.text });
        return [{ v: Unknown({ hint: { opaque: part.reason } }), q: quoted, split: !quoted }];
    }
  }
  tilde(user, env) {
    if (user === '') return this.lookup(env, 'HOME');
    if (user === '+') return this.lookup(env, 'PWD');
    if (user === '-') return this.lookup(env, 'OLDPWD');
    if (user === this.user) return Lit(this.home);
    if (user === 'root') return Lit('/root');
    return Unknown({ hint: { tildeUser: user } });
  }

  // Concatenate values as one string.
  concat(values) { return this.combine(values.map(v => ({ v, q: true }))); }
  combine(atoms) {
    const values = atoms.map(atom => atom.v);
    const extra = values.reduce(sharedExtra, { taint: CLEAN });
    if (atoms.length === 1) return values[0];
    if (values.every(value => knownValues(value).length)) {
      const complete = values.every(isExact);
      const product = this.product(values.map(knownValues));
      return SetOf(product.list.map(list => list.join('')), { ...extra, complete: complete && !product.cut });
    }
    if (values.filter(value => !isExact(value)).every(value => value.plain)) extra.plain = true;
    let prefix = '';
    let at = 0;
    for (; at < values.length; at += 1) {
      const value = values[at];
      if (isExact(value)) {
        const known = knownValues(value);
        prefix += commonPrefix(known);
        if (known.length > 1) break;
        continue;
      }
      if (value.kind === 'prefix') prefix += value.prefix;
      break;
    }
    let suffix = '';
    for (let i = values.length - 1; i > at || (i === at && !isExact(values[i])); i -= 1) {
      if (!isExact(values[i])) { suffix = (values[i].suffix ?? '') + suffix; break; }
      const known = knownValues(values[i]);
      suffix = commonSuffix(known) + suffix;
      if (known.length > 1) break;
    }
    if (suffix) extra.suffix = suffix;
    const hint = values.find(value => value.hint)?.hint;
    if (hint) extra.hint = hint;
    return Prefix(prefix, extra);
  }
  product(lists) {
    let list = [[]];
    let cut = false;
    for (const options of lists) {
      const next = [];
      for (const head of list) {
        for (const option of options) {
          if (next.length >= this.limits.maxValues) { cut = true; break; }
          next.push([...head, option]);
        }
      }
      this.tick(1 + (next.length >> 3));
      list = next;
    }
    return { list, cut };
  }

  /** Expand where bash neither splits nor globs: assignments, here-strings, case words. */
  single(word, env) {
    return this.combineAll(this.atoms(word.parts, env, true));
  }

  /** Expand a command argument: braces, then expansions, splitting and globbing. */
  fields(word, env) {
    const memo = new Map();
    const { lists, cut } = this.braces(word.parts);
    const out = [];
    for (const parts of lists) {
      let segment = [];
      const atoms = this.atoms(parts, env, false, memo);
      if (atoms.some(atom => atom.gap) && atoms.some(atom => atom.v?.multi) && atoms.some((atom, i) => !atom.gap && atoms[i + 1] && !atoms[i + 1].gap)) {
        // x"${a[@]}" with an element that may vanish: x can end up joined to any element.
        out.push(Unknown({ multi: true, hint: { array: true }, taint: mergeTaint(...atoms.map(atom => atom.v?.taint)) }));
        continue;
      }
      for (const atom of atoms) {
        if (atom.gap) { out.push(...this.segment(segment, env)); segment = []; } else segment.push(atom);
      }
      out.push(...this.segment(segment, env));
    }
    if (!cut) return out;
    return [SetOf(out.flatMap(knownValues), { complete: false, multi: true, hint: { braceLimit: true }, taint: mergeTaint(...out.map(v => v.taint)) })];
  }
  braces(parts) {
    let lists = [[]];
    let cut = false;
    for (const part of parts) {
      let options = [[part]];
      if (part.type === 'Brace') {
        options = [];
        for (const item of part.items ?? []) {
          const inner = this.braces(item);
          cut ||= inner.cut;
          options.push(...inner.lists);
        }
        if (part.range) {
          const { from, to, width, chars } = part.range;
          const step = Math.abs(part.range.step) || 1;
          for (let n = from; from <= to ? n <= to : n >= to; n += from <= to ? step : -step) {
            if (options.length >= this.limits.maxValues) { cut = true; break; }
            const digits = String(Math.abs(n));
            const text = chars ? String.fromCharCode(n) : (n < 0 ? '-' : '') + digits.padStart(width - (n < 0 ? 1 : 0), '0');
            options.push([{ type: 'Lit', value: text, escaped: false }]);
          }
        }
      }
      const product = this.product([lists, options]);
      cut ||= product.cut;
      lists = product.list.map(([head, tail]) => [...head, ...tail]);
    }
    return { lists, cut };
  }
  // One run of atoms without array gaps -> zero or more field values.
  segment(atoms, env) {
    if (!atoms.length) return [];
    this.tick();
    if (atoms.length === 1 && atoms[0].q) return [atoms[0].v];
    const ifs = this.ifs(env);
    if (!atoms.every(atom => isExact(atom.v))) return [this.unresolvedField(atoms, env, ifs)];
    const product = this.product(atoms.map(atom => knownValues(atom.v)));
    const extra = atoms.map(atom => atom.v).reduce(sharedExtra, { taint: CLEAN });
    const outcomes = product.list.map(texts => this.split(texts.map((text, i) => ({ text, q: atoms[i].q, split: atoms[i].split })), ifs));
    // In bash a literal unquoted `$` after an expansion can turn splitting off for the whole word.
    if (atoms.some(atom => atom.bareDollar) && atoms.some(atom => atom.split)) {
      outcomes.push(...product.list.map(texts => [texts.map((text, i) => ({ text, q: atoms[i].q }))]));
    }
    if (outcomes.includes(null)) return [Unknown({ ...extra, multi: true, hint: { ifs: true } })];
    const expanded = outcomes.map(fields => fields.flatMap(field => this.glob(field, env, extra)));
    if (expanded.length === 1) return expanded[0];
    const width = expanded[0].length;
    if (!product.cut && width && expanded.every(fields => fields.length === width && !fields.some(field => field.multi))) {
      return expanded[0].map((_, i) => expanded.map(fields => fields[i]).reduce(joinValues));
    }
    const all = expanded.flat();
    const merged = all.reduce(sharedExtra, extra);
    const complete = !product.cut && all.every(isExact);
    const multi = Boolean(merged.multi) || expanded.some(fields => fields.length !== 1);
    return [SetOf(all.flatMap(knownValues), { ...merged, ...(multi && { multi }), complete })];
  }
  // Word splitting of fully known text. Returns lists of runs, or null when a changed IFS decides
  // the outcome (treated as unknown rather than emulated).
  split(runs, ifs) {
    const fields = [];
    let current = null;
    for (const run of runs) {
      if (!run.split) { (current ??= []).push(run); continue; }
      if (ifs === DEFAULT_IFS) {
        const pieces = run.text.split(/([ \t\n]+)/);
        for (let i = 0; i < pieces.length; i += 1) {
          if (i % 2) { if (current) fields.push(current); current = null; } else if (pieces[i]) (current ??= []).push({ text: pieces[i], q: false });
        }
        continue;
      }
      if (ifs === null ? run.text !== '' : [...run.text].some(c => ifs.includes(c))) return null;
      if (run.text) (current ??= []).push(run);
    }
    if (current) fields.push(current);
    return fields;
  }
  unresolvedField(atoms, env, ifs) {
    const value = this.combine(atoms);
    // A number or similar cannot split or glob, unless the text known around it can.
    const inert = v => v.plain && (ifs === DEFAULT_IFS || ifs === '') && ![v.prefix, v.suffix, ...knownValues(v)].some(text => /[\s*?[]/.test(text ?? ''));
    const open = atoms.some(atom => atom.split && !isExact(atom.v) && !inert(atom.v));
    const active = atoms.filter(atom => !atom.q && isExact(atom.v) && knownValues(atom.v).some(text => GLOB_CHARS.test(text)));
    const out = { ...value };
    // Even with IFS= an unquoted expansion that is empty leaves no argument.
    if ((open && (ifs !== '' || (value.kind === 'unknown' && !value.suffix))) || atoms.some(atom => atom.split && isExact(atom.v) && knownValues(atom.v).some(text => /\s/.test(text)))) out.multi = true;
    if (!active.length) return out;
    // Glob characters around an unknown part: only text before the first one is certain.
    if (value.kind === 'prefix' || value.kind === 'set') {
      const texts = [];
      for (const atom of atoms) {
        if (active.includes(atom) || !isExact(atom.v)) break;
        texts.push(commonPrefix(knownValues(atom.v)));
      }
      const { value: _v, values: _s, complete: _c, kind: _k, prefix: _p, ...rest } = out;
      return Prefix(texts.join(''), { ...rest, multi: true, hint: out.hint ?? { glob: true } });
    }
    return { ...out, multi: true };
  }

  // --- globbing ---

  glob(field, env, extra) {
    const text = field.map(run => run.text).join('');
    const active = field.some(run => !run.q && GLOB_CHARS.test(run.text));
    if (!active || env.options.has('noglob')) return [Lit(text, extra)];
    if (field.some(run => run.split && run.text.includes('\\'))) return [Unknown({ ...extra, multi: true, hint: { glob: text } })];
    const chars = field.flatMap(run => [...run.text].map(c => ({ c, q: run.q })));
    const components = [[]];
    for (const item of chars) { if (item.c === '/') components.push([]); else components.at(-1).push(item); }
    const patterns = components.map(compilePattern);
    const first = patterns.findIndex(Boolean);
    if (first < 0) return [Lit(text, extra)]; // an unclosed `[`
    const nocase = env.options.has('nocaseglob');
    const dots = env.options.has('dotglob');
    const literal = items => items.map(item => item.c).join('');
    const before = components.slice(0, first).map(literal).join('/') + (first ? '/' : '');
    const info = { pattern: text, directoryKnown: false, matched: 0,
      matches: name => patterns.at(-1) ? matchTokens(patterns.at(-1), name, { nocase, dots }) : literal(components.at(-1)) === name };
    const globs = [...(extra.globs ?? []), info];
    const bases = before.startsWith('/') ? ['/'] : isExact(env.cwd) ? knownValues(env.cwd) : [];
    const lead = before + literal(components[first].slice(0, components[first].findIndex(item => !item.q && GLOB_CHARS.test(item.c))));
    // With globstar a component that is exactly `**` stands for any number of directories.
    const isStar = items => items.length === 2 && items.every(item => item.c === '*' && !item.q);
    const starred = (env.options.has('globstar') || env.options.has('?')) && components.some(isStar);
    const certain = starred && env.options.has('globstar');
    if (certain) info.globstar = true;
    const unresolved = () => [Prefix(lead, { ...extra, globs, multi: true, hint: { glob: text, ...(starred && { globstar: true }) } })];
    if (this.opts.disk === false || !bases.length) return unresolved();
    let matches = [];
    let known = 0;
    let misses = 0;
    let cut = false;
    const visit = (prefix, base, index) => {
      if (matches.length > (starred ? this.limits.maxDirEntries : this.limits.maxValues)) { cut = true; return; }
      const last = index === components.length - 1;
      const absolute = path.posix.isAbsolute(prefix) ? prefix : `${base}/${prefix}`;
      if (!patterns[index]) {
        const next = prefix + literal(components[index]);
        if (last) { if (next && exists(next.startsWith('/') ? next : `${base}/${next}`)) matches.push(next); } else visit(`${next}/`, base, index + 1);
        return;
      }
      if (starred && isStar(components[index])) {
        // Zero directories, then every directory below. Bash does not follow symlinks here: a
        // link is only listed by `**/`. A plain `*` (globstar only possibly on) does follow it.
        if (!last) visit(prefix, base, index + 1); else if (prefix && prefix === before) matches.push(prefix);
        if (!last && isStar(components[index + 1])) return; // `**/**` is `**`
        const directories = new Set();
        for (const name of this.list(absolute, directories) ?? []) {
          if (name.startsWith('.') && !dots) continue;
          if (last) matches.push(prefix + name);
          if (directories.has(name)) visit(`${prefix}${name}/`, base, index);
          else if (!last && (!certain || (index + 2 === components.length && !components[index + 1].length)) && isDirectory(`${absolute}/${name}`)) visit(`${prefix}${name}/`, base, index + 1);
        }
        return;
      }
      for (const name of this.list(absolute) ?? []) {
        if (!matchTokens(patterns[index], name, { nocase, dots })) continue;
        if (last) matches.push(prefix + name);
        else if (isDirectory(`${absolute}/${name}`)) visit(`${prefix}${name}/`, base, index + 1);
      }
    };
    for (const base of bases) {
      const root = before.startsWith('/') ? before : `${base}/${before}`;
      if (this.list(root) === null) continue;
      known += 1;
      const count = matches.length;
      visit(before, base, first);
      if (matches.length === count) misses += 1; // the pattern itself, or nothing with nullglob
    }
    if (!known) return unresolved();
    const unsure = name => env.options.has(`${name}?`) || env.options.has('?');
    if (unsure('noglob')) misses += 1;
    info.directoryKnown = true;
    info.matched = matches.length;
    const complete = !cut && known === bases.length && this.entries <= this.limits.maxDirEntries;
    const nullglob = env.options.has('nullglob');
    if (!matches.length && nullglob && complete) return [];
    if (starred) matches = [...new Set(matches)];
    matches.sort();
    // Only the first maxValues members are kept: put the ones that matter in front.
    if (starred && matches.length > this.limits.maxValues) {
      const rank = new Map(matches.map(name => [name, this.opts.isSecretPath?.(name, null) ? 0 : 1]));
      matches.sort((a, b) => rank.get(a) - rank.get(b));
    }
    const all = misses && !nullglob ? [...matches, text] : matches;
    const multi = matches.length > 1 || !complete || (misses > 0 && (nullglob || unsure('nullglob')));
    return [SetOf(all, { ...extra, globs, ...(multi && { multi }), complete })];
  }
  // directories: a Set that receives the entries that are directories themselves, not links to one.
  list(directory, directories) {
    this.tick();
    if (this.entries > this.limits.maxDirEntries) return [];
    const names = readNames(directory, this.limits.maxDirEntries - this.entries + 1, directories);
    this.entries += names?.length ?? 0;
    return names;
  }

  // --- parameter expansion ---

  param(node, env, quoted) {
    const atom = v => [{ v, q: quoted, split: !quoted }];
    const evaluateUnused = word => { if (word?.parts) this.atoms(word.parts, env.clone(), true); };
    if (node.indirect) {
      evaluateUnused(node.arg);
      if (node.index?.parts) this.single(node.index, env);
      const names = node.prefixNames ? [] : knownValues(this.lookup(env, node.name));
      const taint = mergeTaint(...names.map(name => (/^[A-Za-z_]\w*$/.test(name) ? this.lookup(env, name).taint : CLEAN)));
      return [{ v: Unknown({ hint: { indirect: node.name }, taint, multi: !quoted || node.index === '@' || node.index === '*' }), q: quoted, split: !quoted }];
    }
    const whole = node.index === '@' || node.index === '*' || (!node.index && (node.name === '@' || node.name === '*'));
    if (whole) return this.arrayParam(node, env, quoted);
    if (node.length) {
      if (node.index) this.single(node.index, env);
      const value = this.element(node, env);
      return atom(isExact(value) ? { ...mapValue(value, text => String([...text].length)), taint: CLEAN } : NUMBER());
    }
    return this.operate(node, env, quoted, this.element(node, env), evaluateUnused);
  }
  element(node, env) {
    if (/^\d+$/.test(node.name)) {
      const items = this.binding(env, '@')?.items;
      if (node.name === '0' || !items || items.some(item => item.multi)) return this.inherited(env, node.name);
      return items[Number(node.name) - 1] ?? Lit('');
    }
    if (node.name === '#') {
      const items = this.binding(env, '@')?.items;
      return items && !items.some(item => item.multi) ? Lit(String(items.length)) : NUMBER();
    }
    if (!node.index) return this.lookup(env, node.name);
    const index = this.single(node.index, env);
    const found = this.binding(env, node.name);
    if (found && !found.array && index.kind === 'lit' && index.value === '0') return found.value;
    if (!found?.items) return forget(this.lookup(env, node.name), { subscript: node.name });
    if (found.items.some(item => item.multi)) return found.items.reduce(joinValues, found.value);
    if (index.kind === 'lit' && /^-?\d+$/.test(index.value)) return found.items.at(Number(index.value)) ?? Lit('');
    return found.items.reduce(joinValues, Lit('')); // any element, or empty
  }
  arrayParam(node, env, quoted) {
    const positional = node.name === '@' || node.name === '*';
    const star = node.index === '*' || node.name === '*';
    const found = this.binding(env, positional ? '@' : node.name);
    // A scalar is a one-element array, unless it may be unset.
    let items = found?.array ? found.items : found && isExact(found.value) ? [found.value] : null;
    if (node.length) return [{ v: items && !items.some(item => item.multi) ? Lit(String(items.length)) : NUMBER(), q: quoted, split: !quoted }];
    const op = node.op ?? '';
    const isDefault = /^:?[-=?+]$/.test(op);
    let argument = null;
    if (isDefault) argument = this.atoms(node.arg.parts, env, quoted);
    if (!items) {
      const base = found?.value ?? this.inherited(env, node.name);
      if (node.arg?.parts && !isDefault) this.atoms(node.arg.parts, env.clone(), true);
      const taint = mergeTaint(base.taint, ...(argument ?? []).map(a => a.v?.taint));
      return [{ v: Unknown({ taint, multi: !(star && quoted), ...(base.feeder && { feeder: base.feeder }), hint: base.hint ?? { array: node.name } }), q: quoted, split: !quoted }];
    }
    if (isDefault) {
      if (op.endsWith('+')) { if (!items.length) return []; return argument; }
      if (!items.length) return argument;
    } else if (op === ':') {
      const [from, count] = [node.arg, node.arg2].map(part => (part ? literalInteger(part) : undefined));
      [node.arg, node.arg2].forEach(part => part && this.arith(part, env));
      if (items.some(item => item.multi) || from === null || count === null || from < 0 || count < 0 || (positional && from === 0)) {
        return [{ v: { ...forget(items.reduce(joinValues, Unknown()), { slice: node.name }), multi: true }, q: quoted, split: !quoted }];
      }
      const start = positional ? from - 1 : from;
      items = items.slice(start, count === undefined ? undefined : start + count);
    } else if (op) {
      items = items.flatMap(item => this.operate({ ...node, index: null }, env, true, item, () => {}).map(a => a.v));
    }
    if (star && quoted) {
      const ifs = this.ifs(env);
      if (ifs === null) return [{ v: Unknown({ hint: { ifs: true } }), q: true }];
      return [{ v: this.combineAll(items.flatMap((item, i) => (i ? [{ gap: true }] : []).concat({ v: item, q: true })), ifs[0] ?? ''), q: true }];
    }
    return items.flatMap((item, i) => (i ? [{ gap: true }] : []).concat({ v: item, q: quoted, split: !quoted }));
  }
  operate(node, env, quoted, value, evaluateUnused) {
    const { op } = node;
    const atom = v => [{ v, q: quoted, split: !quoted }];
    if (!op) return atom(value);
    if (/^:?[-=]$/.test(op)) {
      const colon = op[0] === ':';
      const settled = isExact(value);
      const known = knownValues(value);
      const keep = settled && (!colon || known.every(Boolean));
      if (keep) { evaluateUnused(node.arg); return atom(value); }
      const argument = this.atoms(node.arg.parts, env, quoted);
      if (op.endsWith('=')) this.invalidate(env, node.name, { assignedDefault: node.name }, { taint: value.taint });
      if (settled && known.every(text => !text)) return argument.map(a => (!a.q && !a.gap ? { ...a, split: true } : a));
      const kept = settled ? mapValue({ ...value, kind: 'set', values: known.filter(Boolean) }, text => text) : value;
      return atom(this.maybeArgument(kept, argument, quoted));
    }
    if (/^:?\+$/.test(op)) {
      const argument = this.atoms(node.arg.parts, env, quoted);
      if (isExact(value)) {
        const known = knownValues(value);
        if (op === '+' || known.every(Boolean)) return argument.map(a => (!a.q && !a.gap ? { ...a, split: true } : a));
        if (known.every(text => !text)) return atom(Lit(''));
      }
      return atom(this.maybeArgument(Lit(''), argument, quoted));
    }
    if (/^:?\?$/.test(op)) { evaluateUnused(node.arg); return atom(value); }
    if (op === '@') {
      const change = { U: t => t.toUpperCase(), L: t => t.toLowerCase(), u: t => t.slice(0, 1).toUpperCase() + t.slice(1) }[node.arg];
      return atom(change ? this.fold(value, change, node) : forget(value, { transform: node.arg }));
    }
    if (op === ':') {
      this.arith(node.arg, env);
      if (node.arg2) this.arith(node.arg2, env);
      const from = literalInteger(node.arg);
      const count = node.arg2 ? literalInteger(node.arg2) : undefined;
      if (from === null || count === null) return atom(forget(value, { substring: node.name }));
      return atom(this.fold(value, text => {
        const chars = [...text];
        const start = from < 0 ? chars.length + from : from;
        if (start < 0) return '';
        return chars.slice(start, count === undefined ? undefined : count < 0 ? chars.length + count : start + count).join('');
      }, node));
    }
    const pattern = this.literalPattern(node.arg, env);
    const unknown = () => atom(forget(value, { trim: node.name }));
    if (/^[\^,]/.test(op)) {
      if (pattern !== '') return unknown();
      const change = op[0] === '^' ? text => text.toUpperCase() : text => text.toLowerCase();
      return atom(this.fold(value, op.length === 2 ? change : text => change(text.slice(0, 1)) + text.slice(1), node));
    }
    if (op[0] === '/') {
      const replacement = node.arg2 ? this.single(node.arg2, env) : Lit('');
      const taint = mergeTaint(value.taint, replacement.taint);
      if (pattern === null || replacement.kind !== 'lit' || /[&\\]/.test(replacement.value)) return atom(forget({ ...value, taint }, { replace: node.name }));
      const to = replacement.value;
      return atom(this.fold(value, text => {
        if (node.anchor === '#') return text.startsWith(pattern) ? to + text.slice(pattern.length) : text;
        if (node.anchor === '%') return text.endsWith(pattern) ? text.slice(0, text.length - pattern.length) + to : text;
        if (!pattern) return text;
        return op === '//' ? text.split(pattern).join(to) : text.replace(pattern, () => to);
      }, node));
    }
    if (pattern === null) return unknown();
    // Trimming a literal suffix keeps the directory, so a `for f in *.txt` value keeps its origin.
    if (op[0] === '%' && value.hint?.glob && !isExact(value) && !pattern.includes('/')) return atom({ ...value, suffix: undefined, trimmed: true });
    return atom(this.fold(value, op[0] === '#'
      ? text => (text.startsWith(pattern) ? text.slice(pattern.length) : text)
      : text => (text.endsWith(pattern) ? text.slice(0, text.length - pattern.length) : text), node));
  }
  // `value` or the operand of ${x:-...}. One atom cannot say that only the operand is quoted, so an
  // operand whose quoting matters makes the result unknown.
  maybeArgument(value, argument, quoted) {
    const fallback = this.combineAll(argument);
    const quotingMatters = !quoted && argument.some(a => a.q && knownValues(a.v).some(text => /[\s*?[\\]/.test(text)));
    return quotingMatters ? Unknown({ multi: true, taint: mergeTaint(value.taint, fallback.taint), hint: { operand: true } }) : joinValues(value, fallback);
  }
  // Apply a string function when every possible value is known.
  fold(value, fn, node) { return isExact(value) ? mapValue(value, fn) : forget(value, { transform: node.name }); }
  // Join atoms into one string, array elements separated by `separator`.
  combineAll(atoms, separator = ' ') {
    if (!atoms.length) return Lit('');
    const value = atoms.some(atom => atom.gap) && atoms.some(atom => atom.v?.multi)
      ? Unknown({ hint: { array: true }, taint: mergeTaint(...atoms.map(atom => atom.v?.taint)) }) // an element may vanish
      : this.combine(atoms.map(atom => (atom.gap ? { v: Lit(separator), q: true } : atom)));
    return value.multi ? { ...value, multi: false } : value;
  }
  // The text of a pattern operand that contains no active glob character, else null.
  literalPattern(word, env) {
    let out = '';
    for (const { v, q } of this.atoms(word.parts, env, false)) {
      if (v?.kind !== 'lit' || (!q && /[*?[\\]/.test(v.value))) return null;
      out += v.value;
    }
    return out;
  }
  arith(node, env) {
    let text = '';
    for (const part of node.parts) {
      if (part.type === 'Lit') text += part.value;
      else { text += ' '; this.partAtoms(part, env, true); }
    }
    // Assignments: x=1, x+=1, x++, ++x, a[i]=1 (not ==, <=, >=, !=).
    for (const found of text.matchAll(/([A-Za-z_]\w*)\s*(?:\[[^\]]*\]\s*)?(?:(?:<<|>>|[-+*/%&|^])?=(?!=)|\+\+|--)|(?:\+\+|--)\s*([A-Za-z_]\w*)/g)) {
      const name = found[1] ?? found[2];
      // The expression can fail to evaluate (y='b c'; ((y++))), which leaves the old value.
      const old = this.lookup(env, name);
      const numeric = old.plain || /^\s*\w+\s*=\s*\d+\s*$/.test(text) || (isExact(old) && knownValues(old).every(value => /^\d*$/.test(value)));
      this.assign(env, name, numeric ? NUMBER() : joinValues(old, NUMBER()), { array: Boolean(this.binding(env, name)?.array) });
    }
  }

  // --- command substitution ---

  substitution(node, env) {
    const commands = this.subshell(node.body, env, { substitution: this.context.substitution + 1 });
    const folded = this.foldOutput(node.body, commands, env);
    if (folded) return folded;
    const { secret } = this.outputTaint(commands);
    return Unknown({ taint: { secret, generated: true }, feeder: { kind: 'subst', commands, secret } });
  }
  // Output that can be known without running anything.
  foldOutput(body, commands, env) {
    if (!body.items.length) return Lit('');
    if (body.items.length !== 1 || body.items[0].node.type !== 'Simple' || body.items[0].op === '&') return null;
    const record = commands.find(command => command.node === body.items[0].node);
    if (!record || record.assigns.length || record.redirects.some(r => r.fd !== 2)) return null;
    if (!record.argv.length || !record.argv.every(value => value.kind === 'lit')) return this.foldMktemp(record);
    const [name, ...args] = record.argv.map(value => value.value);
    if (env.functions.has(name)) return null;
    if (name === 'pwd' && args.every(arg => arg === '-L')) return env.cwd;
    const git = `${name} ${args.join(' ')}`;
    if (git === 'git rev-parse --show-toplevel') return this.gitFact(env, 'toplevel');
    if (['git branch --show-current', 'git rev-parse --abbrev-ref HEAD', 'git symbolic-ref --short HEAD'].includes(git)) {
      return env.branch ?? this.gitFact(env, 'branch');
    }
    return this.foldMktemp(record);
  }
  gitFact(env, fact) {
    const unknown = Unknown({ hint: { git: fact }, taint: { secret: false, generated: true } });
    if (!isExact(env.cwd) || ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_CEILING_DIRECTORIES'].some(name => env.vars.has(name))) return unknown;
    const facts = knownValues(env.cwd).map(cwd => (this.opts.gitInfo ?? (this.opts.disk === false ? () => null : readGitInfo))(cwd)?.[fact]);
    return facts.every(value => typeof value === 'string') ? SetOf(facts) : unknown;
  }
  foldMktemp(record) {
    if (record.argv[0]?.kind !== 'lit' || record.argv[0].value !== 'mktemp' || record.env.functions.has('mktemp')) return null;
    let directory = this.lookup(record.env, 'TMPDIR');
    let template = null;
    let inDirectory = false;
    const args = record.argv.slice(1);
    for (let i = 0; i < args.length; i += 1) {
      const text = args[i].kind === 'lit' ? args[i].value : null;
      if (args[i].multi) return null;
      if (text !== null && /^(-[dqu]+|--directory|--quiet|--dry-run)$/.test(text)) { if (text.includes('u') || text === '--dry-run') return null; continue; }
      if (text === '--tmpdir' || text === '-t') { inDirectory = true; continue; }
      if (text?.startsWith('--tmpdir=')) { inDirectory = true; directory = Lit(text.slice(9)); continue; }
      if (text === '-p') { inDirectory = true; directory = args[i += 1] ?? Unknown(); continue; }
      if (text?.startsWith('-') || template) return null;
      template = args[i];
    }
    const extra = { plain: true, hint: { mktemp: true }, taint: { secret: false, generated: true } };
    let name = Prefix('tmp.', extra);
    if (template) {
      if (template.kind === 'lit') {
        const found = /^(.*?)X{3,}([^/X]*)$/.exec(template.value);
        if (!found) return null;
        name = Prefix(found[1], { ...extra, ...(found[2] && { suffix: found[2] }) });
      } else if (template.kind === 'prefix' && /^[^/X]*X{3,}$/.test(template.suffix?.split('/').at(-1) ?? '')) name = { ...template, suffix: undefined };
      else return null;
    }
    return template && !inDirectory ? name : { ...this.concat([directory, Lit('/'), name]), taint: extra.taint };
  }
  // Can the output of these commands carry a secret-tainted value? Which files a command reads is
  // for the rules layer to judge, through feeder.commands.
  outputTaint(commands) {
    // Commands of a nested $(...) feed arguments, not this output.
    const level = Math.min(...commands.map(command => command.context.substitution));
    const top = commands.filter(command => command.context.substitution === level);
    const last = top.at(-1);
    const counted = commandName(last ?? { argv: [] }) === 'wc' ? last.context.pipe?.id : undefined;
    const secret = top.some(command => (counted === undefined || command.context.pipe?.id !== counted)
      && (command.stdin.secret || (/^(echo|printf)$/.test(commandName(command) ?? '') && command.argv.some(value => value.taint.secret))));
    return secret ? { secret: true, generated: true } : CLEAN;
  }

  // --- redirects ---

  redirects(nodes, env) {
    let stdin = null;
    const list = nodes.map(node => {
      const record = { node, op: node.op, fd: node.fd, dup: node.dup, target: null, body: null };
      if (node.heredoc) {
        record.target = Lit(node.heredoc.delimiter);
        record.body = this.single(node.heredoc.body, env);
        stdin = { kind: 'heredoc', value: record.body, secret: record.body.taint.secret };
      } else if (node.op === '<<<') {
        record.target = this.single(node.target, env);
        stdin = { kind: 'herestring', value: record.target, secret: record.target.taint.secret };
      } else {
        const fields = this.fields(node.target, env);
        record.target = fields.length === 1 ? fields[0] : { ...fields.reduce(joinValues, Unknown()), multi: true };
        if ((node.op === '<' || node.op === '<>') && !node.fd) {
          const { target } = record;
          const secret = target.taint.secret && Boolean(target.feeder)
            || knownValues(target).some(text => this.absolute(env, text).some(full => this.isSecretPath(text, full)));
          stdin = { kind: 'file', target, secret, ...(target.feeder && { commands: target.feeder.commands }) };
        } else if (node.op === '<&' && !node.fd) stdin = { kind: 'stdin', secret: false };
      }
      return record;
    });
    return { list, stdin };
  }
  absolute(env, text) {
    if (text.startsWith('/')) return [text];
    return knownValues(env.cwd).map(cwd => joinPath(cwd, text));
  }

  // --- commands ---
  //
  // Every eval method owns the env it is given and returns { ok, fail }: the state after success and
  // after failure, each null when that outcome cannot happen (`exit`, `cd` to an existing directory).

  record(node, env, fields) {
    if (this.commands.length >= this.limits.maxCommands) throw new BudgetExceeded('command-budget');
    const record = { type: 'command', node, argv: [], assigns: [], redirects: [], stdin: this.stdin, env: env.clone(), cwd: env.cwd,
      context: this.context, ...fields };
    this.commands.push(record);
    return record;
  }
  both(env) { return { ok: env, fail: env }; }
  // Continue after `result`. When no outcome continues, later text is unreachable; it is still
  // evaluated (reachability is not a proof) from `fallback`, but its state is dropped.
  after(result, fallback) { return this.join(result.ok, result.fail) ?? fallback; }

  list_(node, env) {
    let state = env;
    let dead = false;
    let result = this.both(env);
    for (const { node: item, op } of node.items) {
      const fallback = state.clone();
      if (op === '&') {
        this.subshell(item, state, { background: true });
        result = this.both(state);
      } else result = this.run(item, state);
      if (!result.ok && !result.fail) dead = true;
      state = this.after(result, fallback);
    }
    if (dead) return { ok: null, fail: null };
    return result.ok === result.fail ? this.both(state) : result;
  }
  andOr(node, env) {
    let result = this.run(node.items[0], env.clone());
    let last = env;
    node.ops.forEach((op, index) => {
      const enters = op === '&&' ? result.ok : result.fail;
      const start = enters ?? this.after(result, last);
      last = start;
      const next = this.run(node.items[index + 1], start.clone());
      if (!enters) return;
      result = op === '&&' ? { ok: next.ok, fail: this.join(result.fail, next.fail) } : { ok: this.join(result.ok, next.ok), fail: next.fail };
    });
    return result;
  }
  pipeline(node, env) {
    if (node.commands.length === 1) {
      const result = this.run(node.commands[0], env);
      return node.negated ? { ok: result.fail, fail: result.ok } : result;
    }
    const id = ++this.pipes;
    let { stdin } = this;
    node.commands.forEach((command, index) => {
      const commands = this.scoped({ stdin }, () => this.subshell(command, env,
        { pipe: { id, index, count: node.commands.length, outer: this.context.pipe } }));
      stdin = { kind: 'pipe', commands, secret: this.outputTaint(commands).secret };
    });
    // With lastpipe the last stage runs in this shell; its changes are not tracked.
    if (env.options.has('lastpipe') || env.options.has('?')) {
      this.invalidateAll(env, { lastpipe: true });
      env.cwd = joinValues(env.cwd, Unknown({ hint: { lastpipe: true } }));
    }
    return this.both(env);
  }
  // Run in a child shell: state changes are dropped, traps reset. Returns the commands it reported.
  subshell(node, env, context) {
    const start = this.commands.length;
    const child = env.clone();
    // DEBUG still fires for a simple command sent to the background or into a pipe.
    child.traps = new Map([...child.traps].filter(([signal]) => signal === 'DEBUG'));
    const { returns, loops, locals } = this.frame;
    const exits = []; // `return` and `break` inherited from outside also end only the child
    const frame = { exits, returns: returns && exits, loops: loops.length ? [{ breaks: exits, continues: exits }] : [], locals: locals && new Map(locals) };
    this.scoped({ frame }, () => this.within({ ...context, subshell: this.context.subshell + 1 }, () => {
      const result = this.run(node, child);
      this.finish(this.join(result.ok, result.fail, ...this.frame.exits) ?? child);
    }));
    return this.commands.slice(start);
  }
  // The shell ends in this state: EXIT traps run now, other handlers may have run at any point.
  finish(env) {
    for (const [signal, handlers] of env.traps) {
      for (const handler of handlers) this.handler(handler, env.clone(), signal);
    }
  }
  handler(value, env, signal) { this.within({ trap: signal }, () => this.text(value, env, 'trap')); }

  // Evaluate a value as shell text (eval, trap). Returns the state afterwards.
  text(value, env, via) {
    if (!isExact(value) || value.multi || knownValues(value).length > 16) {
      this.markOpaque(`dynamic-${via}`, env, { value });
      this.invalidateAll(env, { via });
      return this.both(env);
    }
    if (this.callDepth >= this.limits.maxCallDepth) {
      this.markOpaque('call-depth', env, { value });
      this.invalidateAll(env, { via });
      return this.both(env);
    }
    const results = this.scoped({ callDepth: this.callDepth + 1 }, () => this.within({ via }, () => knownValues(value).map(text => {
      const parsed = parseShell(text, this.opts.parse);
      return this.list_(parsed.ast, env.clone());
    })));
    return { ok: this.join(...results.map(r => r.ok)), fail: this.join(...results.map(r => r.fail)) };
  }

  run(node, env) {
    this.tick();
    switch (node.type) {
      case 'List': return this.list_(node, env);
      case 'AndOr': return this.andOr(node, env);
      case 'Pipeline': return this.pipeline(node, env);
      case 'Simple': return this.simple(node, env);
      case 'Function': {
        env.functions = new Map(env.functions).set(node.name, [node.body]);
        this.defined.set(node.body, node.name);
        return { ok: env, fail: null };
      }
      case 'Coproc':
        env.setBinding(node.name, unknownArray(NUMBER()));
        this.subshell(node.command, env, { background: true });
        return this.both(env);
      case 'Opaque':
        this.markOpaque(node.reason, env, { text: node.text });
        this.invalidateAll(env, { opaque: node.reason });
        return this.both(env);
      default: return this.compound(node, env);
    }
  }
  compound(node, env) {
    if (!node.redirects?.length) return this.compoundBody(node, env, this.stdin);
    const before = env.clone();
    const redirects = this.redirects(node.redirects, env);
    const stdin = redirects.stdin ?? this.stdin;
    this.scoped({ stdin }, () => this.record(node, env, { type: 'redirect', redirects: redirects.list }));
    return this.orSkipped(redirects.list, this.compoundBody(node, env, stdin), before);
  }
  // A command whose redirect cannot be opened does not run: keep the state before it as possible.
  orSkipped(redirects, result, before) {
    const safe = redirects.every(({ op, dup, target }) => dup || op.startsWith('<<') || litOf(target) === '/dev/null');
    return safe ? result : { ok: result.ok, fail: this.join(result.fail, before) };
  }
  compoundBody(node, env, stdin) {
    return this.scoped({ stdin }, () => {
      switch (node.type) {
        case 'Group': return this.list_(node.body, env);
        case 'Subshell': this.subshell(node.body, env, {}); return this.both(env);
        case 'If': return this.ifCommand(node, env);
        case 'For': case 'Select': return this.forCommand(node, env);
        case 'ArithFor': {
          this.arith(node.init, env);
          return this.loop(env, { cond: e => { this.arith(node.cond, e); return this.both(e); }, body: node.body, step: e => this.arith(node.step, e) });
        }
        case 'While':
          return this.loop(env, { body: node.body, cond: e => {
            const result = this.list_(node.cond, e);
            return node.until ? { ok: result.fail, fail: result.ok } : result;
          } });
        case 'Case': return this.caseCommand(node, env);
        case 'Cond': {
          const argv = node.items.filter(item => item.type === 'Word').map(word => this.single(word, env));
          this.record(node, env, { type: 'test', argv });
          return this.both(env);
        }
        case 'ArithCommand': this.arith(node.arith, env); return this.both(env);
        default:
          this.markOpaque('unsupported-command', env);
          return this.both(env);
      }
    });
  }
  ifCommand(node, env) {
    const done = [];
    let state = env;
    let reachable = true;
    for (const { cond, body } of node.clauses) {
      const fallback = state.clone();
      const test = this.list_(cond, state);
      const result = this.list_(body, (test.ok ?? this.after(test, fallback)).clone());
      if (reachable && test.ok) done.push(result);
      reachable &&= Boolean(test.fail);
      state = (test.fail ?? this.after(test, fallback)).clone();
    }
    const last = node.otherwise ? this.list_(node.otherwise, state) : { ok: state, fail: null };
    if (reachable) done.push(last);
    return { ok: this.join(...done.map(r => r.ok)), fail: this.join(...done.map(r => r.fail)) };
  }
  caseCommand(node, env) {
    this.single(node.word, env);
    const done = [];
    let falling = null;
    for (const { patterns, body, term } of node.items) {
      for (const pattern of patterns) this.single(pattern, env);
      const start = this.join(env.clone(), falling);
      const result = this.list_(body, start.clone());
      falling = term === ';&' || term === ';;&' ? this.after(result, start) : null;
      done.push(result);
    }
    return { ok: this.join(env, ...done.map(r => r.ok)), fail: this.join(...done.map(r => r.fail)) };
  }
  forCommand(node, env) {
    const items = node.words ? node.words.flatMap(word => this.fields(word, env))
      : this.arrayParam({ name: '@', index: null }, env, true).filter(atom => !atom.gap).map(atom => atom.v);
    let value = null;
    for (const item of items) value = value ? joinValues(value, item) : item;
    value = value ? { ...value, multi: false } : Unknown({ hint: { emptyList: true } });
    const certain = node.type === 'For' && items.some(item => !item.multi);
    if (node.type === 'Select') env.setBinding('REPLY', scalar(Unknown({ feeder: this.stdin, taint: { secret: false, generated: true } })));
    return this.loop(env, { body: node.body, certain, name: node.name, cond: e => {
      this.assign(e, node.name, value);
      return this.both(e);
    }, bounded: true });
  }
  // Loop bodies are evaluated once from the entry state and again from the joined state until
  // nothing changes; whatever still changes after that becomes unknown. Every pass is reported.
  loop(env, { cond, body, step, name, certain = false, bounded = false }) {
    let entry = env;
    const exits = certain ? [] : [env.clone()];
    for (let pass = 0; ; pass += 1) {
      this.tick(4);
      const frame = { breaks: [], continues: [] };
      this.frame.loops.push(frame);
      let end;
      let test;
      const start = entry.clone();
      try {
        test = this.within({ loop: this.context.loop + 1 }, () => cond(start));
        const from = test.ok ?? this.after(test, entry);
        const result = this.within({ loop: this.context.loop + 1 }, () => this.list_(body, from.clone()));
        end = this.join(result.ok, result.fail, ...frame.continues);
        if (end && step) { end = end.clone(); this.within({ loop: this.context.loop + 1 }, () => step(end)); }
      } finally { this.frame.loops.pop(); }
      exits.push(...frame.breaks);
      if (bounded) { if (end) exits.push(end); } else if (test.fail) exits.push(test.fail);
      if (!end) break;
      const next = this.joinTwo(entry, end);
      if (this.sameState(entry, next, name)) break;
      if (pass >= 1) this.widen(entry, next);
      if (pass >= 3) break;
      entry = next;
    }
    const after = this.join(...exits);
    return this.both(after);
  }
  widen(before, env) {
    for (const [name, binding] of env.vars) {
      const old = before.vars.get(name);
      if (old !== binding && !(old && sameValue(old.value, binding.value) && sameItems(old.items, binding.items))) {
        env.setBinding(name, { ...binding, value: forget(binding.items ? binding.items.reduce(joinValues, binding.value) : binding.value, { loop: name }), items: null });
      }
    }
    if (!sameValue(before.cwd, env.cwd)) env.cwd = Unknown({ hint: { loop: 'PWD' }, ...unfilled(before.cwd), ...unfilled(env.cwd) });
  }

  simple(node, env) {
    const args = [];
    for (const word of node.words) {
      if (word.assign) args.push({ value: null, word });
      else for (const value of this.fields(word, env)) args.push({ value, word });
    }
    const { list: redirects, stdin } = this.redirects(node.redirects, env);
    const before = redirects.length ? env.clone() : env;
    const local = node.assigns.length && args.length ? env.clone() : env;
    const assigns = node.assigns.map(assign => ({ name: assign.name, node: assign, value: this.applyAssign(local, assign) }));
    // Declaration arguments (`export x=...`) are assignments: evaluated once, applied below.
    const declared = local.clone();
    for (const arg of args) {
      if (!arg.word.assign) continue;
      const { name, append, array, index } = arg.word.assign;
      const value = this.applyAssign(declared, arg.word.assign);
      arg.value = array || index ? value : this.concat([Lit(`${name}${append ? '+' : ''}=`), value]);
      arg.binding = declared.vars.get(arg.word.assign.name);
    }
    // Side effects inside the values (`export x=$((y=1))`) reach this shell.
    if (declared.vars !== local.vars) {
      const targets = new Set(args.map(arg => arg.word.assign?.name));
      for (const [name, binding] of declared.vars) if (!targets.has(name) && binding !== local.vars.get(name)) env.setBinding(name, binding);
    }
    return this.scoped({ stdin: stdin ?? this.stdin }, () => {
      const record = this.record(node, env, { argv: args.map(arg => arg.value), assigns, redirects });
      if (!args.length) return this.both(env);
      const result = this.effect(args, record, env, local, assigns);
      return redirects.length ? this.orSkipped(redirects, result, before) : result;
    });
  }
  // The state change a command makes in the current shell.
  effect(args, record, env, local, assigns) {
    let rest = args;
    let direct = true; // not reached through `command`/`builtin`, which skip functions
    while (rest.length && ['command', 'builtin'].includes(litOf(rest[0].value))) {
      rest = rest.slice(1);
      direct = false;
      while (rest.length && /^(-p|--)$/.test(litOf(rest[0].value) ?? '')) rest = rest.slice(1);
      if (/^-[pvV]+$/.test(litOf(rest[0]?.value) ?? '')) return this.both(env); // command -v name
    }
    if (!rest.length) return this.both(env);
    const first = rest[0].value;
    const names = knownValues(first);
    const bodies = direct ? names.flatMap(name => (env.functions.get(name) ?? []).map(body => ({ name, body }))) : [];
    if (bodies.length) return this.callFunction(bodies, env, local, assigns);
    if (first.kind !== 'lit') {
      if (names.some(name => STATE_BUILTINS.has(name))) {
        this.invalidateAll(env, { dynamicCommand: true });
        env.cwd = joinValues(env.cwd, Unknown({ hint: { dynamicCommand: true } }));
      }
      return this.both(env);
    }
    const name = first.value;
    if (name === 'true' || name === ':') return { ok: env, fail: null };
    if (name === 'false') return { ok: null, fail: env };
    const handler = STATE_BUILTINS.has(name) ? BUILTINS[name] : name === 'git' ? BUILTINS.git : null;
    if (!handler) return this.both(env);
    return handler.call(this, rest.slice(1), env, { name, local, assigns, record }) ?? this.both(env);
  }
  callFunction(bodies, env, local, assigns) {
    const results = [];
    for (const { name, body } of bodies) {
      this.called.add(body);
      if (this.callStack.includes(body) || this.callDepth >= this.limits.maxCallDepth) {
        this.markOpaque('call-depth', env, { function: name });
        const lost = env.clone();
        this.invalidateAll(lost, { recursion: name });
        results.push(this.both(lost));
        continue;
      }
      const start = local.clone();
      const locals = new Map(assigns.map(assign => [assign.name, env.vars.get(assign.name)]));
      locals.set('@', env.vars.get('@'));
      start.setBinding('@', unknownArray(Unknown({ hint: { positional: '@' } })));
      const frame = { exits: this.frame.exits, returns: [], loops: [], locals };
      const result = this.scoped({ frame, callDepth: this.callDepth + 1, callStack: [...this.callStack, body] },
        () => this.within({ function: name }, () => this.run(body, start)));
      const restore = state => {
        if (!state) return null;
        const out = state.clone();
        for (const [variable, binding] of locals) out.setBinding(variable, binding);
        return out;
      };
      results.push({ ok: restore(this.join(result.ok, ...frame.returns)), fail: restore(this.join(result.fail, ...frame.returns)) });
    }
    return { ok: this.join(...results.map(r => r.ok)), fail: this.join(...results.map(r => r.fail)) };
  }

  // --- directory changes ---

  changeDirectory(env, target, apply) {
    const old = env.cwd;
    const success = env.clone();
    let certain = false;
    if (target.kind === 'unknown' || target.kind === 'prefix') {
      success.cwd = target.kind === 'prefix' && target.prefix.startsWith('/') ? { ...target, multi: false } : Unknown({ taint: target.taint, hint: { cd: true }, ...unfilled(old) });
    } else {
      const known = knownValues(target).flatMap(text => (text.startsWith('/') ? [text] : knownValues(old).map(cwd => joinPath(cwd, text)))).map(normalize);
      const relative = knownValues(target).some(text => !text.startsWith('/'));
      const complete = isExact(target) && (!relative || isExact(old));
      success.cwd = SetOf(known, { complete, ...(relative && unfilled(old)) });
      certain = complete && this.opts.disk !== false && known.length > 0 && known.every(isDirectory);
    }
    success.setBinding('PWD', undefined);
    success.setBinding('OLDPWD', scalar(old));
    apply?.(success, old);
    return { ok: success, fail: certain ? null : env };
  }

  result(env) {
    const commands = this.commands;
    return { commands, opaque: this.opaque, env,
      uncalledFunctions: [...this.defined].filter(([body]) => !this.called.has(body)).map(([body, name]) => ({ name, body })) };
  }
}

// --- builtins that change shell state: handler(args, env, call) -> { ok, fail } | undefined ---

const litOf = value => (value?.kind === 'lit' ? value.value : null);
const isName = text => /^[A-Za-z_]\w*$/.test(text ?? '');
const baseName = text => /^([A-Za-z_]\w*)(?:\[.*\])?$/s.exec(text ?? '')?.[1] ?? null;

// Set the variables named by `values` to data read at run time; an unresolvable name hits them all.
function bindNames(evaluator, env, values, extra, array = false) {
  for (const value of values) {
    const names = isExact(value) && !value.multi ? knownValues(value).map(baseName) : [null];
    for (const name of names) {
      if (!name) { evaluator.invalidateAll(env, { dynamicName: true }); continue; }
      if (array) env.setBinding(name, unknownArray(Unknown(extra)));
      else evaluator.invalidate(env, name, extra.hint, extra);
    }
  }
}
// Split builtin options from operands. `takes` lists the letters with an argument.
function options(args, takes) {
  const flags = new Map();
  let i = 0;
  for (; i < args.length; i += 1) {
    const text = litOf(args[i].value);
    if (text === '--') { i += 1; break; }
    if (!text || !/^-./.test(text)) break;
    for (let j = 1; j < text.length; j += 1) {
      if (!takes.includes(text[j])) { flags.set(text[j], true); continue; }
      flags.set(text[j], j + 1 < text.length ? Lit(text.slice(j + 1)) : args[i += 1]?.value ?? Unknown());
      break;
    }
  }
  return { flags, rest: args.slice(i) };
}

function cdTarget(evaluator, args, env, local) {
  const { flags, rest } = options(args, '');
  if (!rest.length) return evaluator.lookup(local, 'HOME');
  let target = rest[0].value;
  if (rest.length > 1 && !target.multi) return null; // too many arguments: cd fails
  if (litOf(target) === '-') target = evaluator.lookup(env, 'OLDPWD');
  if (litOf(target) === '') return env.cwd;
  if (local.vars.has('CDPATH') && !(isExact(target) && knownValues(target).every(text => /^\.{0,2}\//.test(text) || text === '.' || text === '..'))) return Unknown();
  // Physical mode resolves symlinks, and cdable_vars reads names as variables; neither is modelled.
  if (flags.has('P') || ['physical', 'cdable_vars', '?'].some(name => env.options.has(name))) return Unknown();
  return target.multi && !isExact(target) ? Unknown({ taint: target.taint }) : target;
}

function declare(args, env, { name }) {
  const flags = new Set();
  const operands = [];
  for (const arg of args) {
    const text = litOf(arg.value);
    if (!arg.word.assign && !operands.length && text && /^[-+][A-Za-z]+$/.test(text)) {
      for (const letter of text.slice(1)) flags.add(text[0] === '-' ? letter : `+${letter}`);
    } else operands.push(arg);
  }
  if (flags.has('p') || flags.has('f') || flags.has('F')) return;
  if (name === 'local' && !this.frame.locals) return; // an error outside a function
  const functionLocal = this.frame.locals && !flags.has('g') && ['local', 'declare', 'typeset'].includes(name);
  for (const { value, word, binding } of operands) {
    let target;
    let assigned = null;
    if (word.assign) { target = word.assign.name; assigned = binding; } else if (isExact(value) && !value.multi) {
      const found = knownValues(value).map(text => /^([A-Za-z_]\w*)(?:(\+?=)([\s\S]*))?$/.exec(text));
      if (found.length !== 1 || !found[0]) { this.invalidateAll(env, { dynamicName: true }); continue; }
      target = found[0][1];
      if (found[0][2]) assigned = scalar(found[0][2] === '=' ? Lit(found[0][3], { taint: value.taint }) : Unknown());
    } else {
      // `export "NAME=$value"`: the name is known when the literal prefix reaches the `=`.
      const known = value.kind === 'prefix' && !value.multi ? /^([A-Za-z_]\w*)=/.exec(value.prefix)?.[1] : null;
      if (!known) { this.invalidateAll(env, { dynamicName: true }); continue; }
      target = known;
      assigned = scalar(Unknown({ taint: value.taint }));
    }
    if (functionLocal && !this.frame.locals.has(target)) {
      this.frame.locals.set(target, env.vars.get(target));
      env.setBinding(target, scalar(Unknown({ hint: { declared: target } })));
    }
    if (flags.has('n')) {
      const to = assigned ? litOf(assigned.value) : null;
      env.setBinding(target, isName(to) && to !== target ? { ...scalar(Unknown()), nameref: to } : scalar(Unknown({ hint: { nameref: target } }), { opaque: true }));
      if (!isName(to)) this.invalidateAll(env, { nameref: target });
      continue;
    }
    if (assigned) this.assign(env, target, assigned.value, { items: assigned.items, array: assigned.array });
    if (['a', 'A'].some(flag => flags.has(flag)) && !assigned) env.setBinding(target, unknownArray(Unknown({ hint: { declared: target } })));
    if (['i', 'u', 'l', 'c', 'A'].some(flag => flags.has(flag))) {
      const old = env.vars.get(target) ?? scalar(this.inherited(env, target));
      env.setBinding(target, { ...old, value: forget(old.value, { attribute: target }), items: null, opaque: true });
    }
    if ((name === 'readonly' || flags.has('r')) && env.vars.has(target)) env.setBinding(target, { ...env.vars.get(target), readonly: true });
  }
}

function setOptions(env, name, on) {
  env.options = new Set(env.options);
  env.options.delete(`${name}?`);
  if (on) env.options.add(name); else env.options.delete(name);
}
const SET_LETTERS = { a: 'allexport', b: 'notify', e: 'errexit', f: 'noglob', h: 'hashall', k: 'keyword', m: 'monitor', n: 'noexec', p: 'privileged',
  u: 'nounset', v: 'verbose', x: 'xtrace', B: 'braceexpand', C: 'noclobber', E: 'errtrace', H: 'histexpand', P: 'physical', T: 'functrace' };

function source(args, env) {
  if (args.length) this.invalidateAll(env, { sourced: true });
}
function mapfile(args, env) {
  const { rest } = options(args, 'dnOsuCc');
  bindNames(this, env, rest.length ? [rest[0].value] : [Lit('MAPFILE')],
    { feeder: this.stdin, multi: true, taint: { secret: this.stdin.secret, generated: true }, hint: { read: true } }, true);
}
// `break`, `continue`, `exit`, `return`: this path stops here.
function leave(env, targets) {
  for (const target of targets) target.push(env.clone());
  return { ok: null, fail: null };
}
function leaveLoops(evaluator, env, key) {
  const { loops } = evaluator.frame;
  if (!loops.length) return undefined;
  // The level argument may be dynamic; every enclosing loop accounts for this state.
  return leave(env, loops.map((loop, i) => (i === loops.length - 1 ? loop[key] : loop.breaks)));
}

const BUILTINS = {
  cd(args, env, { local }) {
    const target = cdTarget(this, args, env, local);
    return target ? this.changeDirectory(env, target) : undefined;
  },
  pushd(args, env, { local }) {
    const { rest } = options(args.filter(arg => litOf(arg.value) !== '-n'), '');
    const text = litOf(rest[0]?.value);
    if (!rest.length || /^[+-]\d+$/.test(text ?? '')) { // rotates the stack
      const next = !rest.length ? env.dirs?.[0] ?? Unknown() : Unknown();
      return this.changeDirectory(env, next, (after, old) => { after.dirs = after.dirs && !rest.length && after.dirs.length ? [old, ...after.dirs.slice(1)] : null; });
    }
    const target = cdTarget(this, rest, env, local);
    return target ? this.changeDirectory(env, target, (after, old) => { after.dirs = after.dirs && [old, ...after.dirs]; }) : undefined;
  },
  popd(args, env) {
    const plain = !args.length;
    if (plain && env.dirs && !env.dirs.length) return { ok: null, fail: env }; // empty stack
    return this.changeDirectory(env, plain && env.dirs ? env.dirs[0] : Unknown(), after => { after.dirs = plain && after.dirs ? after.dirs.slice(1) : null; });
  },
  export: declare, declare, typeset: declare, local: declare, readonly: declare,
  unset(args, env) {
    const { flags, rest } = options(args, '');
    for (const { value } of rest) {
      const names = isExact(value) && !value.multi ? knownValues(value).map(baseName) : [null];
      for (const name of names) {
        if (flags.has('f')) {
          env.functions = new Map(env.functions);
          if (name && names.length === 1) env.functions.delete(name);
          continue;
        }
        if (!name) { this.invalidateAll(env, { dynamicName: true }); continue; }
        env.setBinding(name, scalar(Unknown({ hint: { unset: name } }), { unset: true }));
      }
    }
  },
  read(args, env) {
    const { flags, rest } = options(args, 'adinNptu');
    const feeder = flags.has('u') ? { kind: 'stdin', secret: false } : this.stdin;
    const extra = { feeder, taint: { secret: feeder.secret, generated: true }, hint: { read: true } };
    if (flags.has('a')) bindNames(this, env, [flags.get('a')], { ...extra, multi: true }, true);
    else bindNames(this, env, rest.length ? rest.map(arg => arg.value) : [Lit('REPLY')], extra);
  },
  mapfile, readarray: mapfile,
  printf(args, env) {
    const { flags, rest } = options(args, 'v');
    if (!flags.has('v')) return;
    bindNames(this, env, [flags.get('v')], { taint: mergeTaint(...rest.map(arg => arg.value.taint)), hint: { printf: rest.map(arg => arg.value) } });
  },
  getopts(args, env) {
    if (args[1]) bindNames(this, env, [args[1].value], { hint: { getopts: true } });
    bindNames(this, env, [Lit('OPTARG'), Lit('OPTIND')], { hint: { getopts: true } });
  },
  let(args, env) {
    for (const { value } of args) {
      if (!isExact(value)) { this.invalidateAll(env, { let: true }); continue; }
      for (const text of knownValues(value)) this.arith({ parts: [{ type: 'Lit', value: text }] }, env);
    }
  },
  eval(args, env, { local, assigns }) {
    if (!args.length) return undefined;
    const values = args.flatMap((arg, i) => (i ? [Lit(' '), arg.value] : [arg.value]));
    const text = this.concat(values);
    const result = this.text(args.some(arg => arg.value.multi) ? { ...forget(text, { eval: true }), multi: true } : text, assigns.length ? local.clone() : env, 'eval');
    if (!assigns.length) return result;
    for (const state of new Set([result.ok, result.fail])) {
      if (state) for (const { name } of assigns) state.setBinding(name, env.vars.get(name));
    }
    return result;
  },
  source, '.': source,
  trap(args, env) {
    const { flags, rest } = options(args, '');
    if (flags.has('p') || flags.has('l') || rest.length < 2) return;
    const handler = rest[0].value;
    const signals = rest.slice(1).flatMap(({ value }) => (isExact(value) ? knownValues(value).map(text => {
      const upper = text.toUpperCase().replace(/^SIG/, '');
      return upper === '0' ? 'EXIT' : upper;
    }) : ['EXIT', 'DEBUG']));
    env.traps = new Map(env.traps);
    const reset = ['-', ''].includes(litOf(handler));
    for (const signal of signals) { if (reset) env.traps.delete(signal); else env.traps.set(signal, [handler]); }
    // An EXIT handler sees the final state (evaluated in finish). Others can run from now on.
    const early = signals.filter(signal => ['DEBUG', 'RETURN', 'ERR'].includes(signal) || (signal !== 'EXIT' && !signals.includes('EXIT')));
    if (!reset && early.length) this.handler(handler, env.clone(), early[0]);
  },
  set(args, env) {
    for (let i = 0; i < args.length; i += 1) {
      const text = litOf(args[i].value);
      if (text === null) {
        setOptions(env, '?', true);
        env.setBinding('@', unknownArray(Unknown({ hint: { positional: '@' } })));
        return;
      }
      if (text === '--' || text === '-' || !/^[-+]/.test(text)) {
        const items = args.slice(/^--?$/.test(text) ? i + 1 : i).map(arg => arg.value);
        if (items.length || text === '--') env.setBinding('@', { value: Unknown(), items, array: true });
        return;
      }
      for (const letter of text.slice(1)) {
        if (letter !== 'o') { setOptions(env, SET_LETTERS[letter] ?? '?', text[0] === '-'); continue; }
        const name = args[i + 1] && litOf(args[i + 1].value);
        if (args[i + 1]) { setOptions(env, name ?? '?', name === null || text[0] === '-'); i += 1; }
      }
    }
  },
  shopt(args, env) {
    const { flags, rest } = options(args, '');
    if (!flags.has('s') && !flags.has('u')) return;
    for (const { value } of rest) for (const name of isExact(value) ? knownValues(value) : ['?']) setOptions(env, name, name === '?' || flags.has('s'));
  },
  shift(args, env) {
    const items = this.binding(env, '@')?.items;
    const count = args.length ? Number(litOf(args[0].value) ?? NaN) : 1;
    const known = items && !items.some(item => item.multi) && Number.isInteger(count) && count <= items.length && !this.context.loop;
    env.setBinding('@', known ? { value: Unknown(), items: items.slice(count), array: true } : unknownArray(Unknown({ hint: { positional: '@' } })));
  },
  exit(args, env) { return leave(env, [this.frame.exits]); },
  return(args, env) { return this.frame.returns ? leave(env, [this.frame.returns]) : undefined; },
  break(args, env) { return leaveLoops(this, env, 'breaks'); },
  continue(args, env) { return leaveLoops(this, env, 'continues'); },
  alias(args, env) {
    env.aliases = new Map(env.aliases);
    for (const { value } of args) {
      for (const text of knownValues(value)) {
        const found = /^([^=]+)=([\s\S]*)$/.exec(text);
        if (found) env.aliases.set(found[1], found[2]);
      }
    }
  },
  // Both can change what a command name means (`enable -n cd`, `hash -p /bin/rm ls`).
  enable(args, env) { if (args.length) this.markOpaque('builtin-redefined', env); },
  hash(args, env) {
    const { flags } = options(args, 'pdt');
    if (flags.has('p') || args.some(arg => !isExact(arg.value))) this.markOpaque('command-redefined', env);
  },
  unalias(args, env) { void args; env.aliases = new Map(); },
  wait(args, env) {
    const { flags } = options(args, 'p');
    if (flags.has('p')) bindNames(this, env, [flags.get('p')], { plain: true, hint: { number: true } });
  },
  // Track the branch name for $(git branch --show-current).
  git(args, env) {
    const texts = args.map(arg => arg.value);
    const command = litOf(texts[0]);
    if (command === null || command.startsWith('-')) {
      if (texts.some(value => value.kind !== 'lit' || /^(checkout|switch|symbolic-ref|branch)$/.test(value.value))) env.branch = Unknown({ hint: { git: 'branch' } });
      return;
    }
    if (!/^(checkout|switch|symbolic-ref|branch|rebase|bisect|worktree)$/.test(command)) return;
    const rest = texts.slice(1);
    const at = pattern => rest.findIndex(value => pattern.test(litOf(value) ?? ''));
    let named = null;
    if (command === 'checkout') named = at(/^(-[bB]|--orphan)$/);
    if (command === 'switch') named = at(/^(-[cC]|--create|--force-create|--orphan)$/);
    if (named !== null && named >= 0) { env.branch = rest[named + 1] ?? Unknown(); return; }
    if (command === 'symbolic-ref') {
      const operands = rest.filter(value => !litOf(value)?.startsWith('-'));
      if (operands.length < 2) return;
      env.branch = isExact(operands[1]) ? mapValue(operands[1], text => text.replace(/^refs\/heads\//, '')) : Unknown();
      return;
    }
    if (command === 'branch' && at(/^(-[mM]|--move)$/) < 0) return;
    if (command === 'checkout' && at(/^--$/) >= 0) return;
    env.branch = Unknown({ hint: { git: 'branch' } });
  },
};

function commandName(record) { return litOf(record.argv[0]); }

// --- glob matching ---

// Tokens of one path component, or null when it has no active glob character.
function compilePattern(chars) {
  const tokens = [];
  let active = false;
  for (let i = 0; i < chars.length; i += 1) {
    const { c, q } = chars[i];
    if (q || !GLOB_CHARS.test(c)) { tokens.push({ c }); continue; }
    if (c === '*') { active = true; if (!tokens.at(-1)?.any) tokens.push({ any: true }); continue; }
    if (c === '?') { active = true; tokens.push({ one: true }); continue; }
    const set = bracket(chars, i);
    if (!set) { tokens.push({ c }); continue; }
    active = true;
    tokens.push(set.token);
    i = set.end;
  }
  return active ? tokens : null;
}
const CLASSES = { alpha: /\p{L}/u, digit: /[0-9]/, alnum: /[\p{L}\p{N}]/u, upper: /\p{Lu}/u, lower: /\p{Ll}/u, space: /\s/, blank: /[ \t]/,
  punct: /[!-/:-@[-`{-~]/, print: /[^\p{Cc}]/u, graph: /[^\p{Cc}\s]/u, cntrl: /\p{Cc}/u, xdigit: /[0-9a-fA-F]/, word: /\w/, ascii: /[\0-\x7f]/ };
function bracket(chars, start) {
  let i = start + 1;
  const negated = chars[i] && !chars[i].q && (chars[i].c === '!' || chars[i].c === '^');
  if (negated) i += 1;
  const tests = [];
  for (let first = true; ; first = false) {
    const item = chars[i];
    if (!item) return null;
    if (item.c === ']' && !item.q && !first) break;
    if (item.c === '[' && !item.q && chars[i + 1]?.c === ':') {
      const text = chars.slice(i).map(x => x.c).join('');
      const found = /^\[:(\w+):\]/.exec(text);
      if (found && CLASSES[found[1]]) { tests.push(c => CLASSES[found[1]].test(c)); i += found[0].length; continue; }
    }
    const dash = chars[i + 1];
    const to = chars[i + 2];
    if (dash?.c === '-' && !dash.q && to && !(to.c === ']' && !to.q)) {
      const [low, high] = [item.c.codePointAt(0), to.c.codePointAt(0)];
      tests.push(c => c.codePointAt(0) >= low && c.codePointAt(0) <= high);
      i += 3;
      continue;
    }
    tests.push(c => c === item.c);
    i += 1;
  }
  return { end: i, token: { test: c => tests.some(test => test(c)) !== Boolean(negated) } };
}
// Linear-time wildcard match with single-star backtracking.
function matchTokens(tokens, name, { nocase = false, dots = false } = {}) {
  if (name.startsWith('.') && tokens[0]?.c !== '.' && !dots) return false;
  const chars = [...name];
  const equal = (a, b) => a === b || (nocase && a.toLowerCase() === b.toLowerCase());
  const accepts = (token, c) => token.one || (token.test ? token.test(c) || (nocase && (token.test(c.toLowerCase()) || token.test(c.toUpperCase()))) : equal(token.c, c));
  let t = 0, i = 0, star = -1, mark = 0;
  while (i < chars.length) {
    if (tokens[t]?.any) { star = t; mark = i; t += 1; } else if (t < tokens.length && accepts(tokens[t], chars[i])) { t += 1; i += 1; } else if (star >= 0) { t = star + 1; mark += 1; i = mark; } else return false;
  }
  while (tokens[t]?.any) t += 1;
  return t === tokens.length;
}
/** Test one name against an unquoted glob pattern (a single path component). */
export function globMatches(pattern, name, options) {
  const chars = [...pattern].map(c => ({ c, q: false }));
  const tokens = compilePattern(chars);
  return tokens ? matchTokens(tokens, name, options) : pattern === name;
}

// --- file system and paths ---

function isDirectory(target) { try { return fs.statSync(target).isDirectory(); } catch { return false; } }
function exists(target) { try { fs.lstatSync(target); return true; } catch { return false; } }
function readNames(directory, max, directories) {
  let handle;
  try {
    handle = fs.opendirSync(directory);
    const names = [];
    for (let entry = handle.readSync(); entry && names.length < max; entry = handle.readSync()) { names.push(entry.name); if (entry.isDirectory()) directories?.add(entry.name); }
    return names.sort();
  } catch { return null; } finally { try { handle?.closeSync(); } catch { /* already closed */ } }
}
function literalInteger(arith) {
  const text = (arith.text ?? '').trim();
  return /^-?\d{1,9}$/.test(text) && !/^-?0\d/.test(text) ? Number(text) : null;
}
// The shell's own (logical) idea of a directory. Not for operands: `rm ../x` is resolved by the
// kernel through symlinks, so operand paths must keep their `..` (see joinPath).
const normalize = target => path.posix.normalize(target).replace(/(?<=.)\/$/, '');
/** Join without normalising, so `..` after a symlink is still visible to the caller. */
export function joinPath(cwd, target) {
  if (target.startsWith('/')) return target;
  return cwd.endsWith('/') ? cwd + target : `${cwd}/${target}`;
}
/** { toplevel, branch } of the repository containing `cwd`, or null. */
export function readGitInfo(cwd) {
  let directory;
  try { directory = fs.realpathSync(cwd); } catch { return null; }
  for (;;) {
    const dot = path.posix.join(directory, '.git');
    let gitDir = null;
    try {
      const stat = fs.statSync(dot);
      if (stat.isDirectory()) gitDir = dot;
      else if (stat.size < 4096) gitDir = path.posix.resolve(directory, /^gitdir: (.*)/.exec(fs.readFileSync(dot, 'utf8'))?.[1] ?? '.git');
    } catch { /* no repository here */ }
    if (gitDir) {
      let head = '';
      try { head = fs.readFileSync(path.posix.join(gitDir, 'HEAD'), 'utf8').slice(0, 1024); } catch { return null; }
      return { toplevel: directory, branch: /^ref: refs\/heads\/(.+)$/m.exec(head)?.[1] ?? null };
    }
    const parent = path.posix.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

// --- entry points ---

/**
 * Evaluate a command string (or a parseShell() result).
 * opts: cwd (or cwdValue, an abstract value), vars/options/stdin (initial state of a child shell),
 *       home, user, tmpdir, isSecretName(name), isSecretPath(text, absolute),
 *       gitInfo(cwd) -> { toplevel, branch }, disk (false: no file system access), limits, parse
 * Returns { commands, opaque, env, uncalledFunctions, truncated }.
 *   commands  in evaluation order; a loop body can be reported more than once. Each record:
 *             { type: 'command'|'redirect'|'test', node, argv, assigns, redirects, stdin, env, cwd, context }
 *   opaque    everything that could not be understood; non-empty means "not proven safe"
 *   truncated reason when a limit stopped the evaluation (also listed in opaque), else null
 * Exceeding a limit never throws. A bug does: the caller must turn an exception into a denial.
 */
export function evaluateShell(command, opts = {}) {
  const parsed = typeof command === 'string' ? parseShell(command, opts.parse) : command;
  const evaluator = new Evaluator(opts);
  const env = new Env(opts);
  let final = env;
  let truncated = null;
  try {
    const result = evaluator.run(parsed.ast, env.clone());
    final = evaluator.join(result.ok, result.fail, ...evaluator.frame.exits) ?? env;
    evaluator.finish(final);
  } catch (error) {
    if (!(error instanceof BudgetExceeded)) throw error;
    truncated = error.reason;
    evaluator.opaque.push({ reason: truncated, env: env.clone(), context: NO_CONTEXT });
  }
  return { ...evaluator.result(final), truncated };
}

/** Expand one word (argument rules) in an environment, for callers holding a command record's env. */
export function expandWord(word, env, opts = {}) { return new Evaluator(opts).fields(word, env.clone()); }

/** Variable value in a record's environment. */
export function lookupVariable(name, env, opts = {}) { return new Evaluator(opts).lookup(env, name); }

export { SetOf as Set, staticText };
