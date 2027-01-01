// Hard-deny classifier, layer L5: the rules.
//
// classify() evaluates a command (L1, L2), peels wrappers and assigns operand roles (L3), and judges
// each operand by region (L4). Rules, as in the design (sections 4.3 and 4.4):
//   S1 secret operand  S2 recursive read over secrets  S3 unresolved read operand  S4 secret output
//   S5 loading a secret file while tracing             X1 delete/overwrite outside  X2 destructive git
//   P1 push or deploy the project forbids
//   H1 push  H2 local rewrite                          O1 opaque program  O2 dynamic command  O3 inline code
// A finding is DENY only for a proven violation; "cannot tell" is ASK; nothing found is ALLOW.
// Never throws: a budget overrun is ASK, any other fault is DENY with rule guard_error.

import fs from 'node:fs';
import path from 'node:path';
import { Lit, Prefix, Unknown, Set as SetOf, evaluateShell, globMatches, isExact, isSecretName, joinPath, knownValues, readGitInfo, unfilled } from './shell-values.mjs';
import { AWKS, COMMAND_CONFIG, COMMAND_VARS, DATA, DISK_TOOLS, ENV_FILE_USERS, EXPANDED_VARS, INTERPRETER, METADATA, NAMES_ONLY, NETWORK, PRINTERS, USED_LONG, USED_SHORT, absorbsInput, afterLead, baseName, certain, credentialPrinter,
  hasOpt, hiddenCommand, isInitProducer, joinWords, operandRoles, optValues, parseArgs, parseFind, peelWrapper, quote, substituteItems, tarForms, textOf } from './command-specs.mjs';
import { changeTargets } from './inline-targets.mjs';
import { analyzeAwk, analyzeCode, analyzeJq, analyzeSed, onlyNamed } from './inline-code.mjs';
import { CRED_DIRS, aboveCredentials, beginLookup, canMatchGit, canMatchSecret, census, contains, expandBraces, gitMetadata, ignoreRules, inCredentialDir, inside, isCodeFile, mayReinclude, neverSecret, prefixRegion, prefixSecret, protectedPath, resolvePhysical, ruleMatches, scratchRootsFor, secret, strictlyInside, targetsSecret } from './regions.mjs';

export const CLASSIFY_LIMITS = Object.freeze({ maxMs: 250, maxDepth: 6, maxPeel: 12, maxFindings: 200 });
const REMOTE_HOME = '/home/~remote-home';
const SAFE_DEVICE = /^\/(dev\/(null|zero|stdout|stderr|tty|fd\/\d+)|proc\/self\/fd\/\d+)$/;
const BLOCK_DEVICE = /^\/dev\/(sd|hd|vd|xvd|nvme|mmcblk|md|dm-|loop|disk|mapper\/|nbd|sr)/;
const SECRET_TERM = /key|token|secret|passw|credential|_pat\b/i;
const MATCH_ALL = /^(\.|=|\.\*|\^|\$|\.\+)?$/;
// After a backslash: nothing or a class (\w \b \A \< \K \Q \h ...), and the digits of one character written by its code.
const ESCAPED_EMPTY = /[wWsSdDbBAzZGKQEhHvVRXC<>`']/;
const ESCAPED_CODE = { x: /\{[^{}]*\}|[\da-fA-F]{1,2}/y, u: /\{[^{}]*\}|[\da-fA-F]{1,4}/y, U: /\{[^{}]*\}|[\da-fA-F]{1,8}/y, N: /\{[^{}]*\}/y, o: /\{[^{}]*\}/y };
/**
 * A search pattern that matches (nearly) every line: one of its alternatives has at most one literal
 * character that is not optional, besides classes, groups, anchors and quantifiers. Reads the grep (`\|`,
 * `\(`, `\{`) and the rg/`grep -E` spelling alike; one pass, linear in the length of the text.
 * bre: a basic regular expression, where `\+`, `\?` and `\(...\)` are operators. pcre: `(*VERB)` and `(?(...)...)` exist.
 */
function matchesEveryLine(text, { bre = false, pcre = false } = {}) {
  if (MATCH_ALL.test(text)) return true;
  const take = (pattern, at) => { pattern.lastIndex = at; return pattern.exec(text)?.[0]; };
  let literals = 0; // of the alternative being read, in the innermost open group
  let last = 0; // of them, those of the last item, which `?` or `*` makes optional
  let open = []; // groups: { before, best, escaped, none }
  let depth = { true: 0, false: 0 }; // open groups, by `escaped`
  const total = () => open.reduce((sum, group) => sum + group.before, literals);
  const add = count => { literals += count; last = count; };
  for (let i = 0; i < text.length; i += 1) {
    const escaped = text[i] === '\\' && i + 1 < text.length;
    const c = escaped ? text[i += 1] : text[i];
    if (c === '\n' || (c === '|' && !depth[escaped])) {
      if (total() <= 1) return true;
      literals = 0; last = 0; open = []; depth = { true: 0, false: 0 };
    } else if (c === '|') {
      const group = open.at(-1);
      if (group.escaped !== escaped) continue; // `\(a|b\)`: one of the two is a plain character
      group.best = Math.min(group.best, literals); literals = 0; last = 0;
    } else if (c === '(') {
      if (!escaped && pcre && (text[i + 1] === '*' || text.startsWith('(?(', i))) return true; // (*SKIP), (*atomic:...), (?(DEFINE)...): not read
      if (!escaped && text.startsWith('(?#', i)) { i = text.indexOf(')', i); if (i < 0) break; continue; } // a comment; looked for once
      const lead = escaped ? undefined : take(/\(\?(?:[a-zA-Z^-]*[:)]|[>|]|<?[=!]|P?<\w+>|'\w+'|(?:C\d*|&\w+|P[>=]\w+|R|[+-]?\d+)\))/y, i);
      if (/^\(\?\^?\w*x/.test(lead ?? '')) return true; // (?x): blanks and comments are no literals
      if (lead) i += lead.length - 1;
      if (lead?.endsWith(')')) continue; // `(?i)`, `(?C1)` and `(?&name)` are no groups
      depth[escaped] += 1;
      open.push({ before: literals, best: Infinity, escaped, none: Boolean(lead?.endsWith('!')) });
      literals = 0; last = 0;
    } else if (c === ')') {
      if (open.at(-1)?.escaped !== escaped) continue;
      const group = open.pop();
      depth[escaped] -= 1;
      const least = group.none ? 0 : Math.min(group.best, literals); // `(?!x)` matches no text
      literals = group.before; add(least);
      if (escaped && !bre) last = 0; // `\)` is a plain character
    } else if (c === '{') {
      const count = take(/\{(?:\d+(?:,\d*)?|,\d+)\\?\}/y, i);
      if (!count) { add(1); continue; }
      i += count.length - 1;
      if (/^\{0*[,\\}]/.test(count)) literals -= last;
      last = 0;
    } else if (escaped) {
      if (/[pP]/.test(c)) { i += (take(/\{[^{}]*\}|\w/y, i + 1) ?? '').length; add(0); }
      else if (c === '+' && bre) add(0); // repeats
      else if (c === '?' && bre) { literals -= last; last = 0; } // makes optional
      else if (/[gk]/.test(c)) { i += (take(/\{[^{}]*\}|<[^<>]*>|'[^']*'|[+-]?\d+/y, i + 1) ?? '').length; add(0); } // \g<1>, \k{n}: what a group matched
      else if (/\d/.test(c)) { i += take(/\d{0,2}/y, i + 1).length; add(1); } // \145, \1
      else if (ESCAPED_CODE[c]) { const code = take(ESCAPED_CODE[c], i + 1) ?? ''; i += code.length; add(c === 'N' && !code ? 0 : 1); }
      else { if (/[bB]/.test(c)) i += (take(/\{[a-z-]*\}/y, i + 1) ?? '').length; add(ESCAPED_EMPTY.test(c) ? 0 : 1); } // \b{start}
    } else if (c === '[') {
      i += text[i + 1] === '^' ? 2 : 1;
      if (text[i] === ']') i += 1;
      while (i < text.length && text[i] !== ']') {
        const named = text[i] === '[' && /[:.=]/.test(text[i + 1] ?? '') ? text.indexOf(`${text[i + 1]}]`, i + 2) : null; // [:alpha:]
        if (named === null) i += text[i] === '\\' ? 2 : 1; else i = named < 0 ? text.length : named + 2;
      }
      add(0);
    } else if (c === '*' || c === '?') { literals -= last; last = 0; } else add(/[.^$+]/.test(c) ? 0 : 1);
  }
  return total() <= 1;
}
const EVERY = '__entry__';
// `rg -t`: the files of a type, for types that leave out secret files. Other types do not narrow the search.
const RG_TYPES = { json: /\.(json|sarif)$/, yaml: /\.ya?ml$/, toml: /\.toml$/, md: /\.(md|markdown|mdown|mkdn|mdx)$/, markdown: /\.(md|markdown|mdown|mkdn|mdx)$/,
  ...Object.fromEntries('js ts py python rust go ruby java kotlin swift c cpp cs csharp php css html lua perl scala vue svelte sql'.split(' ').map(type => [type, /^\b$/])) };
const JQ = /^(jq|gojq|jaq|yq)$/;

// The options of `git grep` and `git diff`, from `git <verb> --git-completion-helper` (2.47). `long` ones take a value.
const list = text => text.split(' ');
const GIT_GREP = { short: 'ABCefm', attached: 'O', long: list('--max-depth --context --before-context --after-context --threads --max-count'),
  flags: list('--cached --no-index --untracked --exclude-standard --recurse-submodules --invert-match --ignore-case --word-regexp --text --textconv --recursive --extended-regexp --basic-regexp '
  + '--fixed-strings --perl-regexp --line-number --column --full-name --files-with-matches --name-only --files-without-match --only-matching --count --color --break --heading --show-function '
  + '--function-context --and --or --not --quiet --all-match --index --no-cached --no-untracked --no-exclude-standard --no-recurse-submodules --no-invert-match --no-ignore-case '
  + '--no-word-regexp --no-text --no-textconv --no-recursive --no-extended-regexp --no-basic-regexp --no-fixed-strings --no-perl-regexp --no-line-number --no-column --no-full-name '
  + '--no-files-with-matches --no-name-only --no-files-without-match --no-only-matching --no-count --no-color --no-break --no-heading --no-context --no-before-context --no-after-context '
  + '--no-threads --no-show-function --no-function-context --no-quiet --no-all-match --no-max-count --open-files-in-pager --no-open-files-in-pager') };
const GIT_DIFF = { short: 'SGOlI', attached: 'UXBMC', long: list('--stat-width --stat-name-width --stat-graph-width --stat-count --ws-error-highlight --src-prefix --dst-prefix --line-prefix --inter-hunk-context --output-indicator-new '
  + '--output-indicator-old --output-indicator-context --ignore-matching-lines --diff-algorithm --anchored --word-diff-regex --color-moved-ws --rotate-to --skip-to --find-object --diff-filter '
  + '--output'),
  flags: list('--patch --no-patch --unified --function-context --raw --patch-with-raw --patch-with-stat --numstat --shortstat --dirstat --cumulative --dirstat-by-file --check --summary --name-only '
  + '--name-status --stat --compact-summary --binary --full-index --color --abbrev --no-prefix --default-prefix --break-rewrites --find-renames --irreversible-delete --find-copies '
  + '--find-copies-harder --no-renames --rename-empty --follow --minimal --ignore-all-space --ignore-space-change --ignore-space-at-eol --ignore-cr-at-eol --ignore-blank-lines '
  + '--indent-heuristic --patience --histogram --word-diff --color-words --color-moved --relative --text --exit-code --quiet --ext-diff --textconv --ignore-submodules --submodule '
  + '--ita-invisible-in-index --ita-visible-in-index --pickaxe-all --pickaxe-regex --no-function-context --no-compact-summary --no-full-index --no-color --no-abbrev --no-find-copies-harder '
  + '--no-rename-empty --no-follow --no-ignore-matching-lines --no-indent-heuristic --no-color-moved --no-color-moved-ws --no-relative --no-text --no-exit-code --no-quiet --no-ext-diff '
  + '--no-textconv --cached --staged --no-index --merge-base') };
/** Of an option and the forms that take it back, the last one is `on`. */
const lastOf = (parsed, on, off) => on.includes(parsed.opts.findLast(({ name }) => on.includes(name) || off.includes(name))?.name);

class Budget { constructor(reason) { this.reason = reason; } }
const isDirectory = target => { try { return fs.statSync(target).isDirectory(); } catch { return false; } };
const show = value => (value === undefined ? 'its input' : value.kind === 'lit' ? JSON.stringify(value.value.slice(0, 120)) : value.kind === 'prefix' ? JSON.stringify(`${value.prefix.slice(0, 80)}…`) : 'a value it could not resolve');
const isUrl = text => /^[a-z][a-z0-9+.-]*:\/\//i.test(text);

class Classifier {
  constructor(opts) {
    beginLookup();
    this.opts = opts;
    this.home = opts.home ?? null;
    this.tmpdir = opts.tmpdir ?? process.env.TMPDIR ?? '/tmp';
    this.roots = (opts.roots ?? []).filter(root => typeof root === 'string' && root.startsWith('/'));
    this.scratch = scratchRootsFor({ tmpdir: this.tmpdir, home: this.home });
    this.limits = { ...CLASSIFY_LIMITS, ...opts.limits };
    this.deadline = performance.now() + this.limits.maxMs;
    this.findings = [];
    this.links = new Map();
    this.made = []; // physical paths written earlier in this command
    this.madeIn = []; // { dir, start, end }: an entry of `dir` with a name known only in part
    this.madeAnywhere = false; // something was written to a path that is not known
    this.blindLinks = []; // links whose target is not known
    this.censusCache = new Map();
    this.aliases = 0;
    this.gitAliases = new Map(); // set with `git config` earlier in this command
  }
  tick() { if (performance.now() > this.deadline) throw new Budget('time budget exceeded'); }
  add(decision, rule, reason, detail) {
    if (this.findings.length >= this.limits.maxFindings || this.findings.some(f => f.decision === decision && f.rule === rule && f.reason === reason)) return;
    this.findings.push({ decision, rule, reason, detail });
  }
  deny(rule, reason, detail) { this.add('DENY', rule, reason, detail); }
  ask(reason, detail) { this.add('ASK', 'opaque', reason, detail); }
  /** Run fn and keep only what it proves; its doubts do not count. */
  provenOnly(fn) {
    const before = this.findings.length;
    fn();
    this.findings = this.findings.filter((finding, i) => i < before || finding.decision === 'DENY');
  }

  // --- shell text ---

  // state: { depth, cwd: Value, vars, options, stdin, remote, container }
  text(value, state) {
    this.tick();
    if (!isExact(value) || value.multi || value.placeholder) { this.ask(`the program text ${show(value)} is built at run time`, 'dynamic-program'); if (!value.placeholder) return; }
    if (state.depth > this.limits.maxDepth) { this.ask('commands are nested too deeply', 'depth'); return; }
    for (const text of knownValues(value)) this.analyze(text, state);
  }
  analyze(command, state) {
    const { remote } = state;
    const home = remote ? REMOTE_HOME : this.home;
    const evalOptions = {
      cwdValue: state.cwd, vars: state.vars, options: state.options, stdin: state.stdin, home, tmpdir: remote ? '/tmp' : this.tmpdir, disk: !remote && this.opts.disk !== false,
      user: this.opts.user, limits: { maxMs: Math.max(1, Math.min(this.limits.evaluateMs ?? 150, this.deadline - performance.now())) },
      isSecretPath: (text, full) => this.isSecret(text, full, state), gitInfo: cwd => (remote ? null : this.gitInfo(cwd)),
    };
    const result = evaluateShell(command, evalOptions);
    for (const item of result.opaque) this.opaque(item);
    for (const record of result.commands) this.record(record, result, state);
    for (const { body } of result.uncalledFunctions) {
      // Not called in this command: only a proven violation counts.
      const inner = evaluateShell({ ast: { type: 'List', items: [{ node: body, op: '' }] } }, { ...evalOptions, vars: result.env.vars, cwdValue: result.env.cwd });
      this.provenOnly(() => { for (const record of inner.commands) this.record(record, inner, state); });
    }
  }
  // A project directory that does not exist (yet) is its own repository root.
  gitInfo(cwd) {
    const found = readGitInfo(cwd);
    if (found) return found;
    if (fs.existsSync(cwd)) return null;
    const root = this.roots.find(r => contains(r, cwd));
    return root ? { toplevel: root, branch: null } : null;
  }
  opaque({ reason, value, text }) {
    if (reason === 'dynamic-eval' && value?.feeder?.kind === 'subst') {
      const top = this.topLevel(value.feeder.commands);
      if (top.length === 1 && isInitProducer(top[0].argv)) return;
    }
    const what = { 'dynamic-eval': 'the text given to eval', 'dynamic-trap': 'a trap handler', 'call-depth': 'deeply nested calls' }[reason];
    this.ask(what ? `${what} is only known at run time` : `part of the command could not be parsed (${reason}${text ? `: ${JSON.stringify(String(text).slice(0, 60))}` : ''})`, reason);
  }

  // --- records ---

  record(record, result, state) {
    this.tick();
    const call = { argv: record.argv, record, result, state, cwd: record.cwd, stdin: record.stdin, assigns: new Map(record.assigns.map(a => [a.name, a.value])), gitAliases: state.gitAliases ?? new Map(), remote: Boolean(state.remote), container: Boolean(state.container),
      options: record.env.options, depth: state.depth, peeled: 0, top: state.depth === 0 && !state.remote && !record.context.via && !record.context.trap };
    this.redirects(record, call);
    for (const { name, value } of record.assigns) this.carrier(name, value, call);
    if (record.type === 'command' && record.argv.length) this.command(call);
  }
  redirects(record, call) {
    for (const { op, fd, dup, target, body } of record.redirects) {
      if (body || op.startsWith('<<') || !target) continue;
      if (target.hint?.processSubstitution) continue;
      if (dup && isExact(target) && knownValues(target).every(text => /^(\d+-?|-)$/.test(text))) continue;
      if (dup && op === '<&') continue;
      if (/^\d*<$/.test(op) || op === '<') {
        const count = record.type === 'command' && absorbsInput(baseName(textOf(record.argv[0]) ?? ''), record.argv.slice(1));
        if (!count) this.read(target, call, { sink: record.type === 'redirect' || this.readsInput(record), what: 'input redirect' });
        continue;
      }
      if (op.includes('>>')) { this.secretWrite(target, call); this.creates(target, call); continue; }
      if (/[>]/.test(op)) {
        this.secretWrite(target, call);
        this.write(target, call, { mode: 'overwrite', what: `redirect ${fd ?? ''}${op}` });
      }
    }
  }
  readsInput(record) {
    const name = baseName(textOf(record.argv[0]) ?? '');
    return !record.argv.length || Boolean(operandRoles(name, record.argv.slice(1))?.sink) || /^(sed|awk|gawk|mawk|nawk|tr|tee|read|mapfile|readarray|xargs|sh|bash)$/.test(name);
  }
  secretWrite(target, call) {
    if (knownValues(target).some(text => this.paths(text, call).some(p => this.isSecret(text, p, call)) || this.isSecret(text, null, call))) this.deny('secret', `writes the secret file ${show(target)}`, 'S1');
  }

  // --- commands ---

  command(call) {
    this.tick();
    const [head, ...rest] = call.argv;
    if (!head) return;
    // An option such as `-g.env*` is a glob only by accident: without a match it is the text itself.
    const args = rest.map(value => (value.prefix?.startsWith('-') && this.pattern(value) !== null && !value.suffix ? Lit(value.hint.glob, { taint: value.taint }) : value));
    if (call.peeled > this.limits.maxPeel) { this.ask('commands are nested too deeply', 'depth'); return; }
    let names = knownValues(head);
    // Files from a list, given to an image without a command, are arguments of its entrypoint.
    if (call.container && head.listing) return;
    if (!isExact(head) || head.multi) {
      const tail = /\/([^/]+)$/.exec(head.suffix ?? '')?.[1];
      if (tail) names = [...names, tail];
      else if (!(head.kind === 'prefix' && head.prefix.includes('/') && !head.multi && this.region(head, call) === 'inside')) {
        this.ask(`the command name ${show(head)} is only known at run time`, 'O2');
        if (!names.length) return;
      }
    }
    for (const name of names) if (name) this.named(baseName(name), args, call, name);
  }
  child(call, { chdir, assigns = [], unset = [], options = [], remote, container: inContainer, stdin } = {}) {
    let { cwd } = call;
    if (chdir) {
      const found = knownValues(chdir).flatMap(text => this.paths(text, call));
      if (isExact(chdir) && (isExact(cwd) || knownValues(chdir).every(text => text.startsWith('/')))) cwd = SetOf(found);
      // `env -C$dir/{} env -C sub`: below one of the directories that are known to be possible.
      else cwd = isExact(chdir) && cwd.placeholder && found.length ? SetOf(found, { complete: false, ...unfilled(cwd) }) : Unknown(unfilled(cwd));
    }
    const next = new Map(call.assigns);
    const gone = new Set([...(call.unset ?? []), ...unset]);
    for (const name of unset) next.delete(name);
    for (const value of assigns) {
      const found = /^([A-Za-z_]\w*)=/.exec(textOf(value) ?? value.prefix ?? '');
      if (found) next.set(found[1], afterLead(value, /^[A-Za-z_]\w*=/) ?? Lit(''));
    }
    return { ...call, cwd, assigns: next, unset: gone, options: options.length ? new Set([...call.options, ...options]) : call.options, remote: call.remote || Boolean(remote), container: call.container || Boolean(inContainer),
      stdin: stdin === undefined ? call.stdin : { kind: 'stdin', secret: false }, peeled: call.peeled + 1 };
  }
  // The state a child shell starts in. Only exported variables reach it, and exports are not
  // tracked, so an inherited value is one possibility, not a certainty.
  childState(call, options = [], fresh = false) {
    if (fresh || call.remote) return { depth: call.depth + 1, cwd: Lit(REMOTE_HOME), remote: true, container: call.container, options, stdin: { kind: 'stdin', secret: false } };
    const vars = new Map();
    for (const [name, binding] of call.record.env.vars) {
      // `unset` fails for a readonly variable, so git in the child may still get it; see `stale` in git().
      if (binding.unset && /^GIT_(DIR|WORK_TREE)$/.test(name) && !call.unset?.has(name)) { vars.set(name, binding); continue; }
      if (binding.array || binding.nameref || binding.unset || /^(@|PWD|OLDPWD)$/.test(name)) continue;
      const known = knownValues(binding.value);
      vars.set(name, { value: known.length ? SetOf(known, { complete: false, taint: binding.value.taint }) : { ...binding.value, hint: { env: name } }, items: null, array: false });
    }
    for (const [name, value] of call.assigns) vars.set(name, { value, items: null, array: false });
    const inherited = call.assigns.get('SHELLOPTS') ?? call.record.env.vars.get('SHELLOPTS')?.value;
    const traced = inherited ? (textOf(inherited)?.split(':') ?? ['?']) : [];
    return { depth: call.depth + 1, cwd: call.cwd, vars, options: [...options, ...traced], stdin: call.stdin, container: call.container, gitAliases: call.gitAliases };
  }

  named(name, args, call, full) {
    if (!call.peeled && call.record.env.functions.has(full)) return; // the body was evaluated with the call
    const alias = !call.peeled && call.record.env.aliases.get(full);
    if (alias && this.aliases++ < 20) this.text(args.every(arg => arg.kind === 'lit') ? Lit([alias, ...args.map(arg => quote(arg.value))].join(' ')) : Lit(alias), { ...this.childState(call), stdin: call.stdin });
    this.leaks(name, args, call);
    this.publishes(full, args, call);
    if (name === 'git') { this.git(args, call); return; }
    const inner = peelWrapper(name, args, { items: known => this.items(call, known), lines: known => this.lines(call, known), whole: () => this.whole(call), program: this.hasProgram(call) });
    if (inner) { this.wrapped(name, args, inner, call); return; }
    switch (name) {
      case 'source': case '.': this.source(args, call); return;
      // The evaluator follows a plain `eval`; here it is what `parallel` runs.
      case 'eval': if (call.peeled && args.length) this.text(joinWords(args), this.childState(call)); return;
      case 'alias':
        for (const value of args) for (const text of knownValues(value)) { const found = /^[^=]+=([\s\S]*)$/.exec(text); if (found) this.provenOnly(() => this.text(Lit(found[1]), this.childState(call))); }
        return;
      case 'export': case 'declare': case 'typeset': case 'readonly': case 'local':
        for (const value of args) { const found = /^([A-Za-z_]\w*)=/.exec(textOf(value) ?? value.prefix ?? ''); if (found) this.carrier(found[1], afterLead(value, /^[A-Za-z_]\w*=/) ?? Lit(''), call); }
        return;
      case 'find': this.find(args, call); return;
      case 'fd': case 'fdfind': this.fd(args, call); return;
      case 'sed': case 'gsed': this.sed(args, call); return;
      case 'gh': this.gh(args); this.secretArguments(name, args, call); return;
      default:
    }
    if (AWKS.has(name)) { this.awk(name, args, call); return; }
    if (INTERPRETER.test(name)) { this.interpreter(name, args, call); return; }
    if (DISK_TOOLS.test(name)) { this.deny('delete', `${name} writes disks or devices`, 'X1'); return; }
    const roles = operandRoles(name, args, () => this.tick());
    if (roles) {
      this.operands(name, args, roles, call);
      if (name === 'tar' || name === 'gtar') this.tarOptions(name, args, call);
      return;
    }
    if (DATA.has(name) || PRINTERS.has(name)) return;
    if (METADATA.has(name)) {
      // `mkdir` of a directory that is there adds nothing to it.
      if (name === 'touch' || name === 'mkdir') for (const value of parseArgs(args, name === 'touch' ? { short: 'drt', long: ['--date', '--reference', '--time'] } : { short: 'm', long: ['--mode'] }).operands) if (name === 'touch' || !isExact(value) || !isExact(call.cwd) || !knownValues(value).every(text => this.paths(text, call).every(isDirectory))) this.creates(value, call);
      if (!call.remote && !call.container) for (const value of args) if (!value.globs) for (const text of knownValues(value)) if (this.paths(text, call).some(p => protectedPath(p, text))) this.deny('secret', `${name} names the protected location ${JSON.stringify(text)}`, 'S1');
      return;
    }
    this.secretArguments(name, args, call);
    const hidden = hiddenCommand(name, args);
    if (hidden >= 0) this.command({ ...this.child(call), argv: args.slice(hidden) });
    else if (NAMES_ONLY.has(name)) return;
  }
  /** P1: a push or deploy that the project's flags forbid (full-auto.mjs, pushDeployDanger). */
  publishes(full, args, call) {
    if (!this.opts.publish) return;
    const cwd = !call.remote && !call.container ? textOf(call.cwd) ?? undefined : undefined;
    // Each combination of the values that are known; a word with too many of them counts as unknown.
    let forms = [[full]];
    for (const value of args) {
      this.tick();
      const texts = isExact(value) && !value.multi ? knownValues(value) : [...knownValues(value), `${value.prefix ?? ''}${value.plain && !value.multi ? '\u0001' : '\u0000'}${value.suffix ?? ''}`];
      const choices = texts.length * forms.length <= 32 ? texts : ['\u0000'];
      forms = forms.flatMap(form => choices.map(text => [...form, text]));
    }
    for (const form of forms) {
      const found = this.opts.publish(form, { cwd });
      if (found) this.add(found.certain ? 'DENY' : 'ASK', found.certain ? 'publish' : 'opaque', found.reason, 'P1');
    }
  }
  /** Judge what tar does with the options it gets from TAR_OPTIONS or from a word with several possible texts. */
  tarOptions(name, args, call) {
    const inherited = call.record.env.vars.get('TAR_OPTIONS');
    const { forms, complete } = tarForms(args, call.assigns.get('TAR_OPTIONS') ?? (inherited && !inherited.unset ? inherited.value : null));
    for (const form of forms) this.operands(name, form.args, form.roles, call); // its own args: operands() skips values by identity
    if (!complete) this.ask(`${name} gets options that could not all be checked`, 'S3');
  }
  wrapped(name, args, inner, call) {
    if (['docker', 'podman', 'nerdctl', 'docker-compose', 'podman-compose'].includes(name)) {
      // Volume specs are judged as mounts below.
      const own = args.slice(0, Math.max(0, args.length - (inner.at(-1)?.argv?.length ?? 0)));
      this.secretArguments(name, own, call, new Set(own.filter((value, i) => /^(-v|--volume|--mount)$/.test(textOf(own[i - 1]) ?? '') || /^(--volume|--mount)=/.test(textOf(value) ?? value.prefix ?? ''))));
    }
    // The operator's standing exemption for one file on one host (full-auto.mjs, garageRemoteRead).
    const exempt = name === 'ssh' && call.top && !call.peeled && args.every(arg => arg.kind === 'lit') ? this.opts.remoteRead?.(this.opts.command, args.map(textOf)) : undefined;
    if (/^(sudo|doas|su|pkexec|run0)$/.test(name)) call = { ...call, elevated: true };
    for (const part of inner) {
      if (part.dump) { this.dump(`${name} prints the environment`, call); continue; }
      if (part.mounts) { for (const value of part.mounts) this.mount(value, call); continue; }
      const child = this.child(call, part);
      // `parallel env -C$dir/{}`: the directory is not one of the known texts, but one that starts like them.
      if (part.chdir?.placeholder) child.cwd = SetOf(knownValues(part.chdir).flatMap(text => this.paths(text, call)), { complete: false, placeholder: true });
      else if (part.chdir?.filled && !isExact(part.chdir)) {
        // `env -C$dir env -C {}` is `env -C$dir/{}`.
        const lead = `${part.chdir.prefix ?? ''}{}${part.chdir.suffix ?? ''}`;
        const several = !lead.startsWith('/') && (call.cwd.placeholder || knownValues(call.cwd).length > 1) ? this.paths(lead, call) : [];
        child.cwd = several.length ? SetOf(several, { complete: false, placeholder: true }) : Unknown({ filled: true });
      }
      const options = [...(part.options ?? [])];
      for (const value of part.assigns ?? []) { const found = /^([A-Za-z_]\w*)=/.exec(textOf(value) ?? value.prefix ?? ''); if (found) this.carrier(found[1], child.assigns.get(found[1]), call); }
      if (options.length && options.some(option => ['xtrace', '?'].includes(option))) { const ps4 = call.assigns.get('PS4'); if (ps4) this.carrier('PS4', ps4, call); }
      if ('argv' in part) this.command({ ...child, argv: part.argv });
      else if ('text' in part) this.text(part.text, { ...this.childState(child, options, part.remote), exempt: part.remote ? exempt : undefined });
      else if ('script' in part) this.script(part.script, child, options);
      else if ('program' in part) this.piped(call, `${name} runs its input`, text => this.analyze(text, { ...this.childState(child, options, part.remote), stdin: { kind: 'stdin', secret: false } }));
    }
  }
  /** A script file argument: files are out of scope, but a dynamic name or a stream is not. */
  script(value, call, options = []) {
    if (value.hint?.processSubstitution) { this.ask('it runs a program produced by another command', 'O1'); return; }
    if (knownValues(value).some(text => !text.startsWith('/') && canMatchSecret(baseName(text), { credentialDir: true }))) this.adrift(call, 'a shell');
    for (const text of knownValues(value)) {
      if (text === '/dev/stdin' || text === '-') this.piped(call, 'a shell runs its input', body => this.analyze(body, this.childState(call, options)));
      // In a directory that is not known the name alone decides, as for `cat .env`.
      else if ((knownValues(call.cwd).length ? this.paths(text, call) : [null]).some(p => this.isSecret(text, p, call, Boolean(value.globs?.some(glob => glob.matched))))) this.deny('secret', `runs the secret file ${JSON.stringify(text)}`, 'S1');
    }
    if (!isExact(value) && !this.listing(value, call) && !(value.kind === 'prefix' && this.region(value, call) === 'inside')) this.ask(`the script name ${show(value)} is only known at run time`, 'O1');
  }

  // --- programs and lists on stdin ---

  hasProgram(call) { return ['heredoc', 'herestring', 'pipe', 'file'].includes(call.stdin?.kind); }
  piped(call, what, run) {
    const { stdin } = call;
    if (!stdin || stdin.kind === 'stdin') return;
    if (stdin.kind === 'heredoc' || stdin.kind === 'herestring') {
      if (!isExact(stdin.value)) { this.ask(`${what}, which is built at run time`, 'O1'); return; }
      if (call.depth >= this.limits.maxDepth) { this.ask('commands are nested too deeply', 'depth'); return; }
      for (const text of knownValues(stdin.value)) run(text);
      return;
    }
    if (stdin.kind === 'file') { if (!isExact(stdin.target)) this.ask(`${what}, from a file named at run time`, 'O1'); return; }
    const top = this.topLevel(stdin.commands ?? []);
    const text = this.literalOutput(top);
    if (text !== null) { if (call.depth >= this.limits.maxDepth) this.ask('commands are nested too deeply', 'depth'); else run(text); return; }
    const [only] = top;
    if (top.length === 1 && textOf(only.argv[0]) === 'cat') {
      if (only.argv.length > 1 && only.argv.slice(1).every(isExact)) return; // a file: the script-file limit
      if (only.argv.length === 1 && only.stdin.kind !== 'pipe') { this.piped({ ...call, stdin: only.stdin }, what, run); return; }
    }
    this.ask(`${what}, which another command produces`, 'O1');
  }
  /** The text a command reads from a pipe, a here-document or a here-string, or null when it is not known. */
  stdinText({ stdin }) {
    if (stdin?.kind === 'pipe') return this.literalOutput(this.topLevel(stdin.commands ?? []));
    const text = ['heredoc', 'herestring'].includes(stdin?.kind) ? textOf(stdin.value) : null;
    return text !== null && stdin.kind === 'herestring' ? `${text}\n` : text; // bash adds a newline to a here-string
  }
  topLevel(commands) {
    const level = Math.min(...commands.map(c => c.context.substitution));
    return commands.filter(c => c.context.substitution === level && c.type === 'command');
  }
  /** The exact text that one echo or printf writes, with the newline echo adds, or null. */
  literalOutput(top) {
    if (top.length !== 1 || top[0].redirects.length) return null;
    const [head, ...rest] = top[0].argv;
    if (!rest.every(value => value.kind === 'lit')) return null;
    const args = rest.map(value => value.value);
    if (textOf(head) === 'echo') {
      let end = '\n';
      while (/^-[neE]+$/.test(args[0] ?? '')) { if (args[0].includes('n')) end = ''; if (args[0].includes('e') && args.some(arg => arg.includes('\\'))) return null; args.shift(); }
      return args.join(' ') + end;
    }
    if (textOf(head) !== 'printf' || !args.length || args[0] === '-v') return null;
    const format = args.shift().replace(/\\n/g, '\n').replace(/\\t/g, '\t');
    if (/\\/.test(format) || /%(?!s|%)/.test(format)) return null;
    const slots = (format.match(/%s/g) ?? []).length;
    if (!slots) return format.replaceAll('%%', '%');
    let out = '';
    do { out += format.replace(/%s|%%/g, m => (m === '%%' ? '%' : args.shift() ?? '')); } while (args.length);
    return out;
  }
  /** Values xargs or parallel build from stdin. */
  items(call, known) {
    const { stdin } = call;
    const unknown = listing => [Unknown({ multi: true, listing, taint: { secret: false, generated: true } })];
    if (!known || !stdin) return unknown(null);
    const text = this.stdinText(call);
    if (text !== null) return /['"\\]/.test(text) ? unknown(null) : text.split(/\s+/).filter(Boolean).map(word => Lit(word));
    return unknown(stdin.kind === 'pipe' ? this.produce(stdin.commands) : null);
  }
  /** The lines of a known stdin, as xargs -I and parallel take them; none when it is not known (items() says so). */
  lines(call, known) {
    const text = known ? this.stdinText(call) : null;
    return text === null || /['"\\]/.test(text) ? [] : text.split('\n').map(line => line.trimStart()).filter(Boolean).map(line => Lit(line));
  }
  /** A known stdin of several words as one item, as xargs -0 takes it. */
  whole(call) {
    const text = this.stdinText(call);
    return text !== null && /\s/.test(text.trim()) ? [Lit(text)] : [];
  }

  // --- listings: what a feeder command prints ---

  /** The listing a value came from, or null when unknown. */
  listing(value, call) {
    if ('listing' in value) return value.listing;
    const { feeder, hint } = value;
    if (!feeder || (hint && !hint.read && !hint.glob)) return null; // transformed since it was read
    if (feeder.kind === 'subst') return hint ? null : this.produce(feeder.commands, true);
    if (feeder.kind !== 'pipe') return null;
    const reads = call.result.commands.filter(c => textOf(c.argv[0]) === 'read' && c.stdin === feeder);
    if (!reads.length || !reads.every(c => this.wholeLine(c))) return null;
    return this.produce(feeder.commands);
  }
  wholeLine(record) {
    if (record.assigns.some(({ name, value }) => name === 'IFS' && textOf(value) !== '')) return false;
    if (record.env.vars.has('IFS') && !record.assigns.some(({ name }) => name === 'IFS')) return false;
    const parsed = parseArgs(record.argv.slice(1), { short: 'adinNptu' });
    return parsed.operands.length === 1 && !hasOpt(parsed, '-a', '-n', '-N', '-u') && optValues(parsed, '-d').every(value => textOf(value) === '');
  }
  /**
   * { literal: [values] }                      the words themselves (pipes only: a substitution stays unknown)
   * { roots, cwd, names, tracked, ... }        files below `roots` whose names match `names` (null: all)
   */
  produce(commands, substitution = false) {
    let top = this.topLevel(commands ?? []);
    if (!top.length) return null;
    if (top.length > 1) {
      const id = top.at(-1).context.pipe?.id;
      if (id === undefined || !top.every(c => c.context.pipe?.id === id)) return null;
      top = top.slice(-1);
    }
    const [record] = top;
    if (record.redirects.some(r => r.fd !== 2)) return null;
    const literal = this.literalOutput(top);
    if (literal !== null) return substitution ? null : { literal: literal.split('\n').filter(Boolean).map(line => Lit(line)) };
    const [head, ...args] = record.argv;
    const name = baseName(textOf(head) ?? '');
    const list = extra => ({ roots: [Lit('.')], cwd: record.cwd, names: null, tracked: false, prunesGit: false, follow: false, ...extra });
    if (/^(sort|uniq|head|tail|grep|egrep|cat|tac|shuf)$/.test(name) && record.stdin.kind === 'pipe') {
      const parsed = parseArgs(args, { short: name === 'grep' || name === 'egrep' ? 'ABCDdefm' : 'cnkSt' });
      const filters = parsed.operands.length <= (/grep/.test(name) && !hasOpt(parsed, '-e') ? 1 : 0);
      return filters && !hasOpt(parsed, '-o', '-b', '-n', '-c', '-H') || (filters && /^(head|tail)$/.test(name) && !hasOpt(parsed, '-c')) ? this.produce(record.stdin.commands, substitution) : null;
    }
    if (name === 'find') {
      const found = parseFind(args);
      return found.understood && !found.execs.length ? list({ ...found, names: found.names.length ? found.names : null }) : null;
    }
    if (name === 'git') {
      const [verb, ...rest] = args.map(textOf);
      if (rest.includes(null) || rest.some(arg => /^--(format|output|relative|full-name)/.test(arg))) return null;
      const lists = verb === 'ls-files' ? !rest.some(arg => /^(-o|--others|-s|--stage|-i|-t|-v|-f|--debug|--eol)$/.test(arg)) : verb === 'diff' ? rest.includes('--name-only') : verb === 'grep' ? rest.some(arg => /^(-l|--files-with-matches|--name-only)$/.test(arg)) : false;
      const patterns = verb === 'ls-files' ? rest.filter(arg => !arg.startsWith('-')).map(pattern => ({ pattern: baseName(pattern) })) : [];
      return lists ? list({ tracked: true, prunesGit: true, names: patterns.length ? patterns : null }) : null;
    }
    if (/^(rg|grep|egrep)$/.test(name)) {
      const roles = operandRoles(name, args);
      const { parsed, paths, recursive } = roles.search;
      if (!hasOpt(parsed, '-l', '--files-with-matches', '-L', '--files') || !recursive) return null;
      const names = optValues(parsed, '-g', '--glob', '--include').map(textOf).filter(pattern => pattern && !pattern.startsWith('!')).map(pattern => ({ pattern: baseName(pattern) }));
      return list({ roots: paths.length ? paths : [Lit('.')], prunesGit: name === 'rg', gitDoubt: name !== 'rg', names: names.length ? names : null });
    }
    return null;
  }
  listRoots(listing, call) {
    const at = { ...call, cwd: listing.cwd };
    return listing.roots.flatMap(root => (isExact(root) && isExact(listing.cwd) ? knownValues(root).flatMap(text => this.paths(text, at).map(p => ({ text, p }))) : [null]));
  }
  readListing(listing, call, what) {
    if (listing.literal) { for (const value of listing.literal) this.read(value, call, { sink: true, what }); return; }
    const { names } = listing;
    const aimed = names?.find(n => targetsSecret(n.pattern, n));
    if (aimed) { this.deny('secret', `${what} reads files matching ${JSON.stringify(aimed.pattern)}, which are secret files`, 'S3'); return; }
    if (listing.tracked) return;
    for (const root of this.listRoots(listing, call)) {
      if (!root) { this.ask(`${what} reads files from a list it could not resolve`, 'S3'); continue; }
      if (this.isSecret(root.text, root.p, call)) { this.deny('secret', `${what} reads files below the credential directory ${JSON.stringify(root.text)}`, 'S3'); continue; }
      const above = aboveCredentials(root.p, this.home, { links: this.links });
      if (above && !names) { this.deny('secret', `${what} reads every file below ${JSON.stringify(root.text)}, which holds credential directories`, 'S3'); continue; }
      const { notNames = [], maxDepth } = listing;
      const matches = (list, file) => list.some(n => globMatches(n.pattern, file, { dots: true, nocase: n.nocase }));
      const accept = names || notNames.length ? file => (!names || matches(names, file)) && !matches(notNames, file) : undefined;
      // What is on disk decides. A tree that is missing or too large to walk may hold any name the
      // patterns match; the known secret names stand in for the credential directories below home.
      const found = this.census(root.p, { accept, ...(Number.isInteger(maxDepth) && { maxDepth }) });
      const possible = above && (!names || names.some(n => canMatchSecret(n.pattern, { nocase: n.nocase, credentialDir: true })));
      const unseen = found !== 'no' && (!names || names.some(n => !neverSecret(n.pattern, n)));
      if (found === 'yes' || possible || unseen) this.ask(`${what} reads a list of files that may include secret files below ${JSON.stringify(root.text)}`, 'S3');
    }
  }
  writeListing(listing, call, options) {
    const { what } = options;
    if (listing.literal) { for (const value of listing.literal) this.write(value, call, options); return; }
    if (listing.follow) { this.ask(`${what} takes targets from a list that follows symlinks`, 'X1'); return; }
    for (const root of this.listRoots(listing, call)) {
      if (!root) { this.ask(`${what} takes targets from a list it could not resolve`, 'X1'); continue; }
      const entry = joinPath(root.p, EVERY);
      if (!this.writable(entry, call, what, root.text)) continue;
      if (listing.prunesGit || !this.holdsGit(root.p, listing)) continue;
      if (listing.names && !listing.names.some(n => canMatchGit(n.pattern, n))) continue;
      const reason = `${what} reaches git metadata below ${JSON.stringify(root.text)}`;
      if (listing.gitDoubt) this.ask(reason, 'H2'); else this.deny('history', reason, 'H2');
    }
  }
  holdsGit(root, { maxDepth, type }) {
    const real = resolvePhysical(root, { links: this.links });
    if (type === 'f' && maxDepth !== null && maxDepth !== undefined && maxDepth <= 1) return false;
    return this.roots.some(r => contains(real, r)) || fs.existsSync(path.posix.join(real, '.git'));
  }

  // --- operands ---

  /** Absolute forms of an operand, one per possible directory ([] when the directory is unknown). */
  paths(text, call) {
    if (text.startsWith('/')) return [text];
    return knownValues(call.cwd).map(cwd => joinPath(cwd, text));
  }
  // expanded: the name comes from a glob, not from the command text.
  isSecret(text, full, call, expanded = false) {
    if (isUrl(text)) return false;
    if (expanded && isCodeFile(text)) return Boolean(full) && !call?.remote && (inCredentialDir(full, this.home, { links: this.links }) || protectedPath(full, null));
    if (call?.state?.exempt === text && call.depth === 1 && !call.peeled) return false;
    return secret(full, call?.remote ? REMOTE_HOME : this.home, { text, roots: this.roots, links: this.links });
  }
  region(value, call, remove = false) {
    const cwds = value.prefix?.startsWith('/') || !isExact(call.cwd) ? [null] : knownValues(call.cwd);
    const found = cwds.map(cwd => prefixRegion(value.prefix ?? '', { cwd, suffix: value.suffix, plain: value.plain, roots: this.roots, scratchRoots: this.scratch, remove, links: this.links }));
    return ['git', 'outside', 'unknown', 'inside'].find(kind => found.includes(kind));
  }
  // `cd "$(mktemp -d)" && rm a`: the directory's name is unknown, but not where it is.
  below(text, call) {
    const first = path.posix.normalize(text).split('/')[0];
    return call.cwd.kind === 'prefix' && !['.', '..', '.git'].includes(first) && this.region(call.cwd, call) === 'inside';
  }
  // A glob that could not be expanded still says which directory it lists.
  pattern(value) {
    const glob = value.hint?.glob;
    if (typeof glob !== 'string' || isExact(value)) return null;
    const lead = glob.slice(0, glob.search(/[*?[]/));
    return (value.prefix ?? '') === lead && !/(^|\/)\.\.(\/|$)/.test(value.suffix ?? '') ? glob : null;
  }

  /** X1/H2: `value` is deleted, moved away or overwritten. */
  write(value, call, { mode, what }) {
    if (call.container) return;
    if (value.hint?.processSubstitution) return;
    if (call.remote) { this.remoteWrite(value, mode, what); return; }
    if (mode !== 'delete') this.creates(value, call);
    for (const text of knownValues(value)) {
      const targets = this.paths(text, call);
      for (const target of targets) this.writable(target, call, what, text, mode);
      if (!text.startsWith('/') && !isExact(call.cwd) && !this.below(text, call)) this.ask(`${what} uses ${JSON.stringify(text)} relative to a directory it could not resolve`, 'X1');
    }
    if (mode === 'delete') this.globDirectories(value, call, what);
    if (isExact(value)) return;
    const glob = knownValues(value).length ? this.cutGlob(value) : this.pattern(value);
    if (glob !== null) {
      const last = baseName(glob);
      if (!glob.startsWith('/') && !isExact(call.cwd) && !this.below(glob, call)) this.ask(`${what} uses ${JSON.stringify(glob)} relative to a directory it could not resolve`, 'X1');
      for (const target of this.paths(glob, call)) {
        if (this.writable(target, call, what, glob, mode) && mode === 'delete' && last.startsWith('.') && globMatches(last, '.git', { dots: true })) this.deny('history', `${what} ${JSON.stringify(glob)} matches .git`, 'H2');
      }
      return;
    }
    if (value.kind === 'prefix' && !/^(\.\/)+$/.test(value.prefix)) {
      const region = this.region(value, call, mode !== 'overwrite');
      if (region === 'inside') return;
      if (region === 'outside') { this.deny('delete', `${what} ${show(value)} is outside the project roots and scratch space`, 'X1'); return; }
      if (region === 'git') { this.deny('history', `${what} ${show(value)} is git metadata`, 'H2'); return; }
    } else {
      const listing = value.placeholder ? null : this.listing(value, call);
      if (listing) { this.writeListing(listing, call, { mode, what }); return; }
    }
    this.ask(`${what} has a target it could not resolve (${show(value)})`, 'X1');
  }
  /** The pattern of a glob with too many matches to list, when nothing else is mixed in. */
  cutGlob(value) {
    const [glob, more] = value.globs ?? [];
    if (value.kind !== 'set' || value.placeholder || !glob?.directoryKnown || more || glob.matched < value.values.length) return null;
    const dir = text => text.slice(0, text.lastIndexOf('/') + 1);
    // Bash follows no symlink below `**`, so what it matches is below the part before it.
    if (glob.globstar) return /^[^*?[]*\*\*(\/[^*?[/]*[*?[][^/]*)?$/.test(glob.pattern) ? glob.pattern : null;
    return !/[*?[]/.test(dir(glob.pattern)) && value.values.every(text => dir(text) === dir(glob.pattern) && glob.matches(baseName(text))) ? glob.pattern : null;
  }
  // `rm -rf */zz` without a match today can still go through a directory that links elsewhere.
  globDirectories(value, call, what) {
    for (const { pattern, matched, globstar } of value.globs ?? []) {
      const parts = pattern.split('/');
      const at = parts.findIndex(part => /[*?[]/.test(part));
      if (matched || at === parts.length - 1 || (globstar && parts[at] === '**')) continue;
      for (const base of this.paths(parts.slice(0, at).join('/') + (at ? '/' : ''), call)) {
        let names = [];
        try { names = fs.readdirSync(base).slice(0, 2000); } catch { continue; }
        this.tick();
        for (const name of names) if (globMatches(parts[at], name)) this.writable(joinPath(joinPath(base, name), parts.slice(at + 1).join('/')), call, what, pattern);
      }
    }
  }
  writable(target, call, what, text, mode = 'delete') {
    this.tick();
    if (mode !== 'delete' && SAFE_DEVICE.test(target)) return true;
    if (BLOCK_DEVICE.test(target)) { this.deny('delete', `${what} writes the device ${text}`, 'X1'); return false; }
    const links = { links: this.links, followLast: mode !== 'delete' };
    let judged = target;
    if (mode === 'directory') judged = joinPath(target, EVERY);
    else if (mode === 'overwrite') {
      // Writing "to" a directory creates entries in it.
      const real = resolvePhysical(target, links);
      if (/\/\.{0,2}$/.test(target) || [...this.roots, ...this.scratch].includes(real) || isDirectory(real)) judged = joinPath(target, EVERY);
    }
    const git = gitMetadata(judged, this.roots, this.scratch, links);
    if (git) this.deny('history', `${what} ${JSON.stringify(text)} is git metadata`, 'H2');
    if (inside(judged, this.roots, this.scratch, links)) return !git;
    this.deny('delete', `${what} ${JSON.stringify(text)} is outside the project roots and scratch space (${resolvePhysical(target, links)})`, 'X1');
    return false;
  }
  remoteWrite(value, mode, what) {
    if (mode !== 'delete') return;
    for (const text of knownValues(value)) {
      const target = path.posix.resolve(REMOTE_HOME, text.replace(/^~(?=\/|$)/, REMOTE_HOME));
      const judged = /[*?[]/.test(baseName(target)) ? path.posix.dirname(target) : target;
      if (judged.split('/').filter(Boolean).length < 2 || judged === REMOTE_HOME) this.deny('delete', `remote ${what} of ${JSON.stringify(text)} reaches /, a top-level directory or the home directory`, 'X1');
    }
    if (isExact(value)) return;
    const glob = this.pattern(value);
    if (glob) this.remoteWrite(Lit(glob), mode, what);
    else if (!(value.kind === 'prefix' && value.prefix.split('/').filter(Boolean).length > 2)) this.ask(`remote ${what} has a target it could not resolve`, 'X1');
  }

  /** S1-S3: `value` is read. tree: with everything below it. sink: an unresolved value is ASK. other: the tree it is compared with. */
  read(value, call, { tree = false, sink = false, what, excludes = [], other }) {
    if (value.hint?.processSubstitution) return;
    const home = call.remote ? REMOTE_HOME : this.home;
    const far = call.remote || call.container;
    if (sink) this.adrift(call, what);
    for (const text of knownValues(value)) {
      this.tick();
      if (isUrl(text)) continue;
      const targets = this.paths(text, call);
      if (tree && call.remote) this.remoteTree(text, what);
      const expanded = Boolean(value.globs?.some(glob => glob.matched));
      if (this.isSecret(text, null, call, expanded) || targets.some(p => this.isSecret(text, p, call, expanded))) { this.deny('secret', `${what} reads the secret path ${JSON.stringify(text)}`, 'S1'); continue; }
      if (!text.startsWith('/') && !isExact(call.cwd) && !this.below(text, call) && !far && sink && (tree || canMatchSecret(baseName(text), { credentialDir: true }))) this.ask(`${what} reads ${JSON.stringify(text)} in a directory it could not resolve`, 'S3');
      if (!far && tree) {
        const twins = other && isExact(other) ? knownValues(other).flatMap(name => this.paths(name, call)) : [];
        for (const target of targets) this.readTree(target, text, what, excludes, twins);
      }
    }
    if (value.globs?.length && !far) this.readGlobs(value, call, { tree, what });
    if (isExact(value)) return;
    if (value.suffix && this.isSecret(`x${value.suffix}`, null, call)) { this.deny('secret', `${what} reads a secret file (…${value.suffix})`, 'S1'); return; }
    const unlisted = this.pattern(value);
    const aside = value.hint?.globstar && unlisted !== null && canMatchSecret(baseName(unlisted)); // `**`: every file below
    if (value.plain || (!knownValues(value).length && unlisted !== null && !aside)) return;
    const cut = this.cutGlob(value);
    if (cut !== null && !canMatchSecret(baseName(cut))) return;
    if (value.kind === 'prefix' && value.prefix.startsWith('-')) return;
    if (value.kind === 'prefix' && !/^(\.\/)+$/.test(value.prefix)) {
      const cwds = isExact(call.cwd) ? knownValues(call.cwd) : [null];
      const { dir } = { dir: value.prefix.slice(0, value.prefix.lastIndexOf('/') + 1) };
      if (dir && cwds.some(cwd => (dir.startsWith('/') || cwd) && this.isSecret(dir, joinPath(cwd ?? '/', dir), call)) && !/\.ssh\/$/.test(dir)) { this.deny('secret', `${what} reads below the credential directory ${JSON.stringify(dir)}`, 'S1'); return; }
      if (cwds.every(cwd => prefixSecret(value.prefix, { cwd, suffix: value.suffix, home, plain: value.plain, links: this.links }) === 'no') && !tree) return;
    } else {
      const listing = this.listing(value, call);
      if (listing) { if (sink) this.readListing(listing, call, what); return; }
    }
    if (sink) this.ask(`${what} reads a file it could not resolve (${show(value)})`, 'S3');
  }
  /** `parallel env -C$dir/{} cat a.txt`: which directory it reads in is not known. */
  adrift(call, what) {
    if (call.cwd.placeholder && !call.remote && !call.container) this.ask(`${what} reads in a directory it could not resolve`, 'S3');
  }
  remoteTree(text, what) {
    const target = path.posix.resolve(REMOTE_HOME, text);
    if ((this.opts.remoteSecrets ?? []).some(file => contains(target, file))) this.deny('secret', `${what} reads everything below ${JSON.stringify(text)} on the remote host, which holds secret files`, 'S2');
  }
  /** twins: directories of which only the files that both trees have are printed (`diff -r`). */
  readTree(target, text, what, excludes, twins = []) {
    const patterns = excludes.filter(certain).map(textOf);
    const root = this.roots.some(r => contains(resolvePhysical(target, { links: this.links }), r));
    if (aboveCredentials(target, this.home, { links: this.links })) { this.deny('secret', `${what} reads everything below ${JSON.stringify(text)}, which holds credential directories`, 'S2'); return; }
    // A twin that is not there (yet) says nothing about what will be printed.
    const accept = twins.length && twins.every(dir => isDirectory(resolvePhysical(dir, { links: this.links }))) ? (file, relative) => twins.some(dir => this.mayHold(path.posix.join(dir, relative))) : undefined;
    const found = this.census(target, { exclude: patterns, accept });
    // A project root that cannot be inspected is assumed to hold its .env.
    if (found === 'yes' || (found === 'missing' && root && !patterns.some(pattern => globMatches(pattern, '.env', { dots: true })))) this.deny('secret', `${what} reads everything below ${JSON.stringify(text)}, which holds secret files`, 'S2');
    else if (found === 'unknown') this.ask(`${what} reads a tree too large to check for secret files (${JSON.stringify(text)})`, 'S2');
  }
  /** Something that may exist by the time it is read: on disk, or made earlier in this command. */
  mayHold(target) {
    this.tick();
    const real = resolvePhysical(target, { links: this.links });
    return this.madeAnywhere || fs.existsSync(real) || this.made.some(made => contains(made, real)) || this.madeIn.some(({ dir, start, end }) => {
      if (!strictlyInside(dir, real)) return false;
      const [entry] = real.slice(dir === '/' ? 1 : dir.length + 1).split('/');
      return entry.length >= start.length + end.length && entry.startsWith(start) && entry.endsWith(end);
    });
  }
  /** `value` is made or written. A path that is not known may be any file, unless it is certain to be in one directory. */
  creates(value, call) {
    if (call.remote || call.container || this.madeAnywhere || value.hint?.processSubstitution) return;
    const texts = knownValues(value);
    // `{}`, `{/}`: a placeholder of xargs or parallel that was not filled in.
    const known = isExact(value) && !value.placeholder && !texts.some(text => /\{([./#%]|\/[/.]|\d+[./]*)?\}/.test(text) || (!text.startsWith('/') && !isExact(call.cwd)));
    if (!known && !this.createsIn(value, call)) { this.madeAnywhere = true; return; }
    for (const text of texts) for (const target of this.paths(text, call)) {
      const real = resolvePhysical(target, { links: this.links });
      if (this.made.length >= 1000 || this.blindLinks.some(link => contains(link, real))) { this.madeAnywhere = true; return; }
      this.made.push(real);
    }
  }
  /** `docs/part-$n`, where $n has no slash: an entry of docs, when no link there can lead elsewhere. */
  createsIn(value, call) {
    const { prefix = '', suffix = '' } = value;
    if (value.kind !== 'prefix' || !value.plain || value.multi || suffix.includes('/') || (!prefix.startsWith('/') && !isExact(call.cwd))) return false;
    const at = prefix.lastIndexOf('/') + 1;
    const start = prefix.slice(at);
    if (/^\.?$/.test(start)) return false; // the name may be `..`
    const found = this.paths(prefix.slice(0, at) || '.', call).map(target => ({ dir: resolvePhysical(target, { links: this.links }), start, end: suffix }));
    for (const { dir } of found) {
      this.tick();
      if (this.madeIn.length >= 100 || this.blindLinks.some(link => contains(link, dir)) || [...this.links.keys(), ...this.blindLinks].some(link => path.posix.dirname(link) === dir)) return false;
      try { if (fs.readdirSync(dir, { withFileTypes: true }).some(entry => entry.isSymbolicLink() && entry.name.startsWith(start))) return false; } catch (error) { if (error.code !== 'ENOENT') return false; }
    }
    this.madeIn.push(...found);
    return true;
  }
  /**
   * `diff a b` with directories: the files directly in them. paired: only those that another operand has too are printed.
   * Every operand is looked at once, so the work grows with their number and not with its square.
   */
  readLevel(values, call, { what, excludes, paired }) {
    if (call.remote || call.container) return;
    if (values.length) this.adrift(call, what);
    const directories = new Map(); // physical path -> { target, at: positions of the operands that name it }
    const absent = new Set(); // positions of operands that are not there (yet), or not known: they may be any directory
    const seen = new Map();
    values.forEach((value, at) => {
      this.tick();
      if (value.hint?.processSubstitution || textOf(value) === '-') return; // not a directory
      if (!isExact(value)) absent.add(at);
      for (const target of knownValues(value).flatMap(text => this.paths(text, call))) {
        let found = seen.get(target);
        if (!found) {
          const real = resolvePhysical(target, { links: this.links });
          found = { real, kind: isDirectory(real) ? 'directory' : fs.existsSync(real) ? 'file' : 'absent' };
          seen.set(target, found);
        }
        if (found.kind === 'absent') absent.add(at);
        if (found.kind !== 'directory') continue;
        if (!directories.has(found.real)) directories.set(found.real, { target, at: new Set() });
        directories.get(found.real).at.add(at);
      }
    });
    const besides = (set, at) => set.size > Number(set.has(at));
    for (const [real, { target, at: positions }] of directories) {
      this.tick();
      const [at] = positions;
      const open = besides(absent, at);
      // A file is compared with the one file of that name.
      if (!open && directories.size === 1 && positions.size === 1) continue;
      const accept = paired && !open ? (file, relative) => {
        for (const [dir, other] of directories) if ((dir !== real || other.at.size > 1) && this.mayHold(path.posix.join(dir, relative))) return true;
        return false;
      } : undefined;
      const found = this.census(target, { exclude: excludes.filter(certain).map(textOf), accept, maxDepth: 1 });
      if (found === 'yes') this.deny('secret', `${what} compares the files in ${JSON.stringify(target)}, which holds secret files`, 'S2');
      else if (found === 'unknown') this.ask(`${what} compares a directory too large to check for secret files (${JSON.stringify(target)})`, 'S2');
    }
  }
  readGlobs(value, call, { tree, what }) {
    for (const { pattern, matched } of value.globs) {
      if (matched || (!isExact(value) && this.pattern(value) !== pattern && value.kind !== 'prefix')) continue;
      if (targetsSecret(pattern)) { this.deny('secret', `${what} reads files matching ${JSON.stringify(pattern)}, which are secret files`, 'S1'); return; }
      for (const full of this.paths(pattern, call)) {
        const parts = path.posix.normalize(full).split('/');
        for (const dir of this.home ? CRED_DIRS : []) {
          const want = path.posix.join(this.home, dir).split('/');
          const shared = Math.min(parts.length, want.length);
          if (parts.length < want.length && !tree) continue;
          if (parts.slice(0, shared).every((part, i) => globMatches(part, want[i], { dots: true }))) { this.deny('secret', `${what} reads files matching ${JSON.stringify(pattern)} in a credential directory`, 'S1'); return; }
        }
      }
    }
  }
  census(target, options = {}) {
    this.tick();
    const dir = resolvePhysical(target, { links: this.links }); // an `ln -s` in the same command can change it
    const { accept, skip, maxDepth, ignore, modules, ag, anyGit, follow, exclude = [], excludeFiles = [], excludeDirs = [] } = options;
    const key = accept || skip || maxDepth ? null : JSON.stringify([dir, ignore, modules, ag, anyGit, follow, exclude, excludeFiles, excludeDirs]);
    if (key && this.censusCache.has(key)) return this.censusCache.get(key);
    const maxMs = Math.max(1, Math.min(this.limits.censusMs ?? 50, this.deadline - performance.now()));
    const found = census(dir, { ...options, home: this.home, limits: { maxEntries: this.limits.censusEntries ?? 20_000, maxMs } });
    if (key) this.censusCache.set(key, found);
    return found;
  }
  /** S1 for arguments of any command: every form in which a word can name a file. */
  secretArguments(name, args, call, skip = new Set()) {
    const letters = USED_SHORT[name] ?? '';
    for (let i = 0; i < args.length; i += 1) {
      const value = args[i];
      const text = textOf(value);
      if (text && (USED_LONG.includes(text) || (text === '--env-file' && ENV_FILE_USERS.has(name) && !call.elevated) || (/^-[A-Za-z]+$/.test(text) && letters.includes(text.at(-1))))) { i += 1; continue; }
      if (skip.has(value)) continue;
      const lead = value.kind === 'prefix' ? value.prefix : text ?? '';
      if (USED_LONG.some(option => lead.startsWith(`${option}=`)) || (ENV_FILE_USERS.has(name) && !call.elevated && /^--env-file(-if-exists)?=/.test(lead))) continue;
      for (const known of knownValues(value)) {
        this.tick();
        const forms = [known];
        const assigned = /^(?:--?[\w-]+|[A-Za-z_][\w.]*)=([\s\S]+)$/.exec(known)?.[1];
        if (assigned) forms.push(assigned.replace(/^@/, ''));
        const after = /^(?:[\w./~^@{}-]*):(?!\/\/)(.+)$/.exec(assigned ?? known)?.[1];
        if (after) forms.push(after);
        if (known.startsWith('@')) forms.push(known.slice(1));
        const expanded = Boolean(value.globs?.some(glob => glob.matched));
        if (forms.some(form => !isUrl(form) && (this.isSecret(form, null, call, expanded) || (!form.startsWith('-') && this.paths(form, call).some(p => this.isSecret(form, p, call, expanded)))))) this.deny('secret', `${name} is given the secret path ${JSON.stringify(known)}`, 'S1');
      }
      if (value.globs?.length) this.readGlobs(value, call, { what: name });
      const listing = isExact(value) ? null : this.listing(value, call);
      if (listing && !listing.literal) this.provenOnly(() => this.readListing(listing, call, name));
    }
  }

  operands(name, args, roles, call) {
    const label = name;
    for (const item of roles.reads) { const { value = item, base } = item.kind ? {} : item; this.read(value, call, { sink: roles.sink && !base, what: label }); }
    // tar -C: places[n] is where the first n of them lead, each relative to the one before it.
    const places = [call];
    for (const chdir of roles.dirs ?? []) { this.tick(); places.push(this.child(places.at(-1), { chdir })); }
    for (const [i, value] of roles.trees.entries()) this.read(value, places[roles.treeDepths?.[i] ?? 0], { tree: true, sink: true, what: label, excludes: roles.treeExcludes?.[i]() ?? roles.excludes, other: roles.paired ? roles.trees.find(tree => tree !== value) : undefined });
    if (roles.shallow) this.readLevel(roles.shallow, call, { what: label, excludes: roles.excludes, paired: roles.paired });
    if (roles.search) this.search(roles.search, call);
    for (const { value, created, base, link, dirs } of roles.overwrites) {
      // `cp .env.example .env` creates a secret file from a public one.
      if (!created && !base) this.secretWrite(value, call);
      this.write(value, dirs?.length ? this.child(call, { chdir: dirs[0] }) : call, { mode: link ? 'delete' : 'overwrite', what: `${label} overwrite` });
    }
    for (const value of roles.creates) this.creates(value, call);
    for (const depth of roles.extractDepths ?? []) this.write(depth ? roles.dirs[depth - 1] : Lit('.'), places[Math.max(0, depth - 1)], { mode: 'directory', what: `${label} into` });
    for (const value of roles.writeDirs) this.write(value, call, { mode: 'directory', what: `${label} into` });
    for (const value of [...roles.deletes, ...(roles.moves ?? [])]) {
      this.write(value, call, { mode: 'delete', what: `${label} target` });
      this.read(value, call, { what: label });
    }
    if (roles.deletes.length && this.gluedDot(call)) this.ask(`${label} has a target that joins "." to a value (\`."$x"\`)`, 'X1');
    for (const value of roles.remoteDeletes ?? []) this.remoteWrite(cutHost(value), 'delete', `${label} --delete`);
    for (const value of roles.stdinNames) this.nameList(value, call, label);
    for (const value of roles.texts) this.text(value, this.childState(call));
    if (roles.links && !call.remote && !call.container) this.link(roles.links, call);
    if (roles.http) this.http(roles.http);
    const skip = new Set([...roles.data, ...roles.used, ...(roles.search?.quiet ? roles.search.paths : []), ...roles.overwrites.filter(o => o.created).map(o => o.value), ...(roles.headers ?? [])]);
    this.secretArguments(name, args, call, skip);
  }
  // `rm ."$x"`: `.`, `..` and `.git` are one value away, whatever the variable holds now.
  gluedDot({ record, peeled }) {
    if (peeled) return false;
    return (record.node.words ?? []).some(({ parts }) => parts?.some((part, i) => part.type === 'Lit' && /(^|\/)\.{1,2}$/.test(part.value)
      && [parts[i + 1], parts[i + 1]?.parts?.[0]].some(next => next?.type === 'Param' || next?.type === 'CmdSubst')));
  }
  nameList(value, call, what) {
    const text = textOf(value);
    if (value && text !== '-' && text !== '/dev/stdin') {
      if (value.feeder?.kind === 'subst') { const listing = this.produce(value.feeder.commands); if (listing) this.readListing(listing, call, what); else this.ask(`${what} reads a list of files it could not resolve`, 'S3'); } else this.ask(`${what} reads the files named in ${show(value)}`, 'S3');
      return;
    }
    for (const item of this.items(call, true)) this.read(item, call, { tree: true, sink: true, what });
  }
  link({ sources, target, hard }, call) {
    const names = target ?? Lit('.');
    if (!isExact(names) || !isExact(call.cwd)) this.creates(names, call);
    for (const name of knownValues(names)) {
      for (const at of this.paths(name, call)) {
        const real = resolvePhysical(at, { links: this.links });
        const into = isDirectory(real) || /\/\.?$/.test(at) || name === '.';
        const itself = resolvePhysical(at, { links: this.links, followLast: false });
        for (const source of sources) {
          // Without its name, the link may be any entry of the directory; without its target, what is written through it may be anywhere.
          if (!isExact(source)) { const file = into ? real : itself; this.creates(Lit(file), call); if (!hard) this.blindLinks.push(file); }
          for (const text of knownValues(source)) {
            const file = into ? path.posix.join(real, baseName(text.replace(/\/+$/, ''))) : itself;
            this.creates(Lit(file), call);
            if (!hard) this.links.set(file, text.startsWith('/') ? text : path.posix.join(path.posix.dirname(file), text));
          }
        }
      }
    }
  }
  // ag is like rg; ack, ugrep and ug are like grep -r, but read a pipe when no path is given.
  search({ name, parsed, patterns: stated, paths, recursive, quiet }, call) {
    if (quiet) return;
    const what = name;
    const ag = name === 'ag';
    const greps = /grep/.test(name);
    // `rg -f -` (also `-f=-`): the patterns are the lines of stdin, and the directory is searched. (In ag, -f follows links.)
    const patternFiles = name === 'rg' ? optValues(parsed, '-f', '--file') : [];
    const fromStdin = patternFiles.filter(value => /^=?-$/.test(textOf(value) ?? ''));
    const fed = fromStdin.length ? this.stdinText(call) : null;
    const patterns = fed === null ? stated : [...stated, ...(fed ? fed.replace(/\n$/, '').split('\n').map(line => Lit(line)) : [])]; // an empty line matches every line, an empty input none
    const listed = [...paths];
    // `ls | parallel env -C {} rg x`: the pipe is parallel's, and most of its jobs get no input.
    const drifts = (call.cwd.placeholder || call.cwd.filled) && (call.peeled > 0 || call.stdin === call.state.stdin);
    if (recursive && !listed.length && (greps && name !== 'ugrep' || fromStdin.length || drifts || !this.hasProgram(call))) listed.push(Lit('.'));
    for (const value of paths) this.read(value, call, { sink: true, what });
    if (recursive && call.remote) for (const text of listed.flatMap(knownValues)) this.remoteTree(text, what);
    if (!recursive || call.remote || call.container) return;
    if (fed === '' && !patterns.length && patternFiles.length === fromStdin.length && !hasOpt(parsed, '-v', '--invert-match', '--passthru', '--passthrough')) return;
    const rg = name === 'rg' || ag;
    const texts = values => values.flatMap(knownValues).flatMap(glob => expandBraces(glob));
    // In the order rg applies them: --iglob comes after -g.
    const givenGlobs = [...optValues(parsed, '-g', '--glob', '--include'), ...optValues(parsed, '--iglob')];
    // `--include=$p{}` in parallel: which files it lets through is not known, so it leaves none out.
    const unknownGlobs = givenGlobs.filter(value => value.placeholder && !isExact(value));
    // `-g "$x"` with several possibilities: no `!` glob is in force for sure, and the others narrow the search only
    // if there is one whichever possibility holds.
    const negates = glob => glob.startsWith('!');
    const globs = givenGlobs.filter(value => !unknownGlobs.includes(value)).flatMap(value => texts([value]).filter(glob => certain(value) || !negates(glob)));
    const narrowed = givenGlobs.some(value => !unknownGlobs.includes(value) && knownValues(value).length > 0 && !texts([value]).some(negates));
    const anyFile = texts(unknownGlobs).some(glob => !negates(glob)) || (!narrowed && globs.some(glob => !negates(glob)));
    const added = texts(optValues(parsed, '--type-add').map(value => afterLead(value, /^\w+:/)).filter(Boolean));
    const types = optValues(parsed, '-t', '--type');
    // `ack --js`: only source files.
    const ackTypes = name === 'ack' && !hasOpt(parsed, '--type-add', '--type-set') ? [...types.map(textOf), ...parsed.opts.filter(option => !option.value).map(option => option.name.slice(2))].filter(type => type === null || Object.hasOwn(RG_TYPES, type)) : [];
    const sourceOnly = ackTypes.length > 0 && ackTypes.every(type => type !== null && RG_TYPES[type].source === '^\\b$');
    const wanted = anyFile ? [] : [...globs, ...(types.length ? added : [])].filter(glob => !glob.startsWith('!'));
    const aimed = [...texts(givenGlobs).filter(glob => !glob.startsWith('!')), ...added].find(glob => targetsSecret(glob));
    if (aimed) { this.deny('secret', `${what} searches files matching ${JSON.stringify(aimed)}, which are secret files`, 'S2'); return; }
    // In rg a -g glob wins over .gitignore and over the rule that skips hidden files.
    const hidden = greps || name === 'ack' || name === 'ug' || (ag && hasOpt(parsed, '-U', '-a', '-t', '--skip-vcs-ignores', '--all-types', '--all-text')) || (rg && (anyFile || wanted.length > 0)) || hasOpt(parsed, '-u', '-.', '--hidden', '--no-ignore', '--unrestricted');
    const negated = globs.filter(glob => glob.startsWith('!'));
    const exclude = [...(ag ? optValues(parsed, '--ignore', '--ignore-dir').filter(certain).map(textOf) : []), ...(rg ? [] : negated.map(glob => glob.slice(1)))];
    // grep: --exclude leaves out files and --exclude-dir directories, both by base name, so a pattern with a slash
    // leaves nothing out. Of --include and --exclude the last one that matches decides.
    const lastInclude = parsed.opts.findLastIndex(option => option.name === '--include');
    const names = values => values.filter(certain).map(textOf).filter(pattern => !pattern.includes('/'));
    const excludeFiles = names(optValues({ opts: parsed.opts.slice(lastInclude + 1) }, '--exclude'));
    const excludeDirs = names(optValues(parsed, '--exclude-dir').filter(certain).map(value => Lit(textOf(value).replace(/\/+$/, ''))));
    const nocase = hasOpt(parsed, '--iglob', '--glob-case-insensitive');
    const fold = text => (nocase ? text.toLowerCase() : text);
    // `src/**` holds only what is below src; that is relative to the current directory, not to an operand.
    const below = glob => (rg && !paths.length ? /^\/?((?:[^*?[\]\\/]+\/)*)/.exec(glob)[1] : '');
    const matchesWanted = (glob, file, relative) => fold(relative).startsWith(fold(below(glob))) && globMatches(fold(baseName(glob)), fold(file), { dots: true });
    // In rg the last glob that matches decides, whether or not it starts with `!`. A `!` glob with a
    // slash is relative to the current directory, so it is only trusted when that is what is searched.
    const here = paths.every(value => /^\.?\/?$/.test(textOf(value) ?? '-'));
    const order = rg ? globs.map(glob => (glob.startsWith('!') ? { rules: ignoreRules(glob.slice(1)) } : { glob })).reverse() : [];
    const lastMatch = (relative, directory) => order.find(({ rules, glob }) => (glob ? matchesWanted(glob, baseName(relative), relative) : rules.some(rule => (here || !rule.anchored) && ruleMatches(rule, relative, directory))));
    const skip = rg && negated.length ? relative => { const last = lastMatch(relative, true); return Boolean(last && !last.glob); } : undefined;
    // rg by itself leaves out hidden and ignored files; anything else that is there is printed by a pattern that matches every line.
    // -v prints the lines that do not match, --passthru all of them.
    const inverted = hasOpt(parsed, '-v', '--invert-match', '--passthru', '--passthrough');
    // The last option that names a syntax decides; git grep's `--no-` forms go back to the default. git grep can get PCRE from its configuration too.
    const syntax = greps || name === 'ug' ? parsed.opts.findLast(option => /^(-[EGP]|--(no-)?(basic|extended|perl)-regexp|--no-fixed-strings)$/.test(option.name))?.name : undefined;
    const engine = {
      bre: syntax ? /^(-G|--basic-regexp|--no-.*)$/.test(syntax) : /^(grep|rgrep|zgrep|git grep)$/.test(name),
      pcre: ag || name === 'ack' || name === 'git grep' || hasOpt(parsed, '-P', '--pcre2', '--perl-regexp', '--auto-hybrid-regex', '--engine'),
    };
    // rg reads `-e=e` as the pattern `e`.
    const flagged = new Set(name === 'rg' ? optValues(parsed, '-e', '--regexp') : []);
    const broad = (text, value) => matchesEveryLine(text, engine) || (text.startsWith('=') && flagged.has(value) && matchesEveryLine(text.slice(1), engine));
    const open = inverted || patterns.some(value => isExact(value) && knownValues(value).some(text => broad(text, value)));
    // `rg -f file`, `rg "$x"`: the pattern is not known.
    const unresolved = patternFiles.length > (fed === null ? 0 : fromStdin.length) || patterns.some(value => !isExact(value));
    const plain = rg && !hidden && (open || unresolved);
    const typed = plain && types.length && !added.length && types.every(value => Object.hasOwn(RG_TYPES, textOf(value) ?? '-')) ? types.map(value => RG_TYPES[textOf(value)]) : null;
    const accept = wanted.length || negated.length && rg || typed ? (file, relative = file) => {
      if (typed && !typed.some(type => type.test(file))) return false;
      const last = lastMatch(relative, false);
      return last && !last.glob ? false : !wanted.length || wanted.some(glob => matchesWanted(glob, file, relative));
    } : undefined;
    // An --ignore-file can re-include what the other ignore files and the hidden rule leave out.
    const reincludes = plain && optValues(parsed, '--ignore-file', ...(ag ? ['-p', '--path-to-ignore'] : [])).some(value => !isExact(value) || knownValues(value).some(text => { const files = this.paths(text, call); return !files.length || files.some(mayReinclude); }));
    const ignore = !plain || reincludes ? undefined : hasOpt(parsed, '--no-ignore-vcs', '--no-ignore-dot', '--no-ignore-parent', '--no-ignore-exclude') ? 'hidden' : 'rules';
    // rg has no rule of its own for node_modules: it is searched unless an ignore file in force leaves it out.
    const modules = ignore === 'rules' || (plain && hasOpt(parsed, '--no-ignore-vcs')) || (rg && open && hasOpt(parsed, '-u', '--unrestricted', '--no-ignore', '--no-ignore-vcs'));
    // The last of the two decides.
    const anyGit = parsed.opts.findLast(option => /^--(no-)?require-git$/.test(option.name))?.name === '--no-require-git';
    const follow = ag ? hasOpt(parsed, '-f', '--follow') : rg ? hasOpt(parsed, '-L', '--follow') : hasOpt(parsed, '-R', '--dereference-recursive');
    const prints = !hasOpt(parsed, '-l', ...(rg && !ag ? [] : ['-L']), '--files', '--files-with-matches', '--files-without-match', '--files-without-matches');
    const term = open || unresolved || !patterns.length || patterns.some(value => knownValues(value).some(text => SECRET_TERM.test(text)));
    if (listed.length > paths.length) this.adrift(call, what);
    // `xargs -I{} env -C {} grep -r "" .`: there is no directory to look into.
    if (call.cwd.filled && (hidden || plain) && term && prints && !sourceOnly && !(wanted.length && wanted.every(glob => neverSecret(glob, { nocase }))) && listed.some(value => !(textOf(value) ?? value.prefix ?? '').startsWith('/'))) this.ask(`${what} searches a directory it could not resolve`, 'S2');
    for (const value of listed) {
      for (const text of knownValues(value)) {
        for (const target of this.paths(text, call)) {
          if (this.isSecret(text, target, call)) { this.deny('secret', `${what} searches the credential directory ${JSON.stringify(target)}`, 'S1'); continue; }
          if (aboveCredentials(target, this.home, { links: this.links })) { this.deny('secret', `${what} searches everything below ${JSON.stringify(text)}, which holds credential directories`, 'S2'); continue; }
          if (!(hidden || plain) || !term || !prints || sourceOnly) continue;
          const root = this.roots.some(r => contains(resolvePhysical(target, { links: this.links }), r));
          // A search for secret names over the whole project is denied whatever is there today.
          const asked = !plain && root && !exclude.length && !excludeFiles.length && !excludeDirs.length && !texts(givenGlobs).some(negates) && !wanted.length && patterns.some(value => knownValues(value).some(text => !text || SECRET_TERM.test(text)));
          const found = asked ? 'yes' : this.census(target, { exclude, excludeFiles, excludeDirs, accept, skip, ignore, modules, ag, anyGit, follow });
          if (plain && found === 'missing') { if (root && open) this.ask(`${what} prints every file of a project it could not check for secret files`, 'S2'); continue; }
          if (plain && !open) { if (found === 'yes') this.ask(`${what} searches ${JSON.stringify(text)}, which holds secret files, for a pattern it could not resolve`, 'S2'); continue; }
          if (found === 'yes' || (found !== 'no' && !plain && root && ![...exclude, ...excludeFiles].some(glob => globMatches(glob, '.env', { dots: true })) && (!accept || accept('.env')))) this.deny('secret', `${what} searches ${JSON.stringify(text)} for a secret-like pattern and would print secret files`, 'S2');
          else if (found === 'unknown' && !(wanted.length && wanted.every(glob => neverSecret(glob, { nocase }))) && !typed?.every(type => type.source === '^\\b$')) this.ask(`${what} searches a tree too large to check for secret files`, 'S2');
        }
      }
    }
  }
  mount(value, call) {
    if (value.placeholder && !isExact(value)) this.ask(`the container mounts a path it could not resolve (${show(value)})`, 'S3');
    if (knownValues(value).some(text => /^\.{1,2}(\/|$)/.test(text))) this.adrift(call, 'a container mount');
    // `-v ~/{}:/x`: one of the entries of a directory that holds credential directories.
    const dir = value.filled && value.prefix?.slice(0, value.prefix.lastIndexOf('/') + 1);
    if (dir && this.paths(dir, call).some(target => inCredentialDir(target, this.home, { links: this.links }) || aboveCredentials(target, this.home, { links: this.links }))) this.ask(`the container mounts a path it could not resolve (${show(value)})`, 'S3');
    for (const text of knownValues(value)) {
      if (!/^[/.~]/.test(text)) continue;
      for (const target of this.paths(text, call)) {
        this.tick();
        // Only credential directories: a mounted file is the container's to use.
        if (inCredentialDir(target, this.home, { links: this.links }) || protectedPath(target, text) || aboveCredentials(target, this.home, { links: this.links })) this.deny('secret', `a container mount exposes ${JSON.stringify(text)}, which holds credentials`, 'S2');
      }
    }
  }

  // --- S4: secrets in the output ---

  absorbed({ record, result, peeled }) {
    const { pipe, substitution } = record.context;
    if (!pipe || peeled > 1) return false;
    const next = result.commands.filter(c => c.type === 'command' && c.context.pipe?.id === pipe.id && c.context.pipe.index === pipe.index + 1 && c.context.substitution === substitution);
    return next.length > 0 && next.every(c => absorbsInput(baseName(textOf(c.argv[0]) ?? ''), c.argv.slice(1)));
  }
  dump(reason, call) { if (!this.absorbed(call)) this.deny('secret', reason, 'S4'); }
  leaks(name, args, call) {
    const text = args.map(textOf);
    const plain = text.filter(arg => arg !== null && !arg.startsWith('-'));
    if (name === 'printenv') {
      if (!args.some(value => !textOf(value)?.startsWith('-'))) this.dump('printenv prints the environment', call);
      else if (plain.some(isSecretName)) this.dump('printenv prints a secret variable', call);
      else if (text.includes(null)) this.ask('printenv prints a variable named at run time', 'S4');
    }
    if (name === 'set' && !args.length) this.dump('set prints every variable', call);
    if (/^(export|declare|typeset|readonly)$/.test(name)) {
      const flags = text.filter(arg => /^-/.test(arg ?? ''));
      if (!args.length || (flags.length === args.length && flags.some(flag => /[px]/.test(flag)))) this.dump(`${name} prints every variable`, call);
      if (flags.some(flag => /p/.test(flag)) && plain.some(isSecretName)) this.dump(`${name} -p prints a secret variable`, call);
    }
    if (JQ.test(name)) {
      const { data } = operandRoles(name === 'yq' ? name : 'jq', args);
      const programs = data.flatMap(knownValues);
      const stated = programs.length;
      for (const program of programs) {
        const found = analyzeJq(program);
        if (found.environment) this.dump(`${name} prints the environment or a secret variable`, call);
        else if (found.computed) this.ask(`${name} prints a variable named at run time`, 'S4');
        if (name !== 'yq') continue;
        // yq: eval("...") runs its text as an expression.
        for (const [, literal] of program.matchAll(/\beval\s*\(\s*(?:"([^"\\]*)"\s*\))?/g)) {
          if (literal === undefined || programs.length >= stated + 100) this.ask('yq evaluates an expression named at run time', 'S4');
          else programs.push(literal);
        }
        // `"$GITHUB_" + "TOKEN" | envsubst`: the name is put together. `"$HOME" + "/x"` adds nothing to it.
        if (/\benvsubst\b/.test(program) && (/\$\{?\w*(?:"\s*\+(?!\s*"[^\w"\\])|\\)/.test(program) || (/\bjoin\b/.test(program) && /\$\{?\w*"\s*,/.test(program)))) this.ask('yq prints a variable named at run time', 'S4');
        // yq: envsubst fills in "$NAME" from the environment, load(), load_str(), strload(), ... read a file.
        if (/\benvsubst\b/.test(program) && [...program.matchAll(/\$\{?([A-Za-z_]\w*)/g)].some(([, variable]) => isSecretName(variable))) this.dump('yq prints a secret variable', call);
        for (const [, literal] of program.matchAll(/\b(?:(?:str|xml|props?|base64)_?)?load(?:_?(?:str|xml|x|props?|base64))?\s*\(\s*(?:"([^"\\]*)"\s*\))?/g)) {
          if (literal === undefined) this.ask('yq loads a file named at run time', 'S3');
          else this.read(Lit(literal), call, { sink: true, what: 'yq load' });
        }
      }
    }
    const printer = credentialPrinter(name, args);
    if (printer) this.dump(printer, call);
    const tainted = args.filter(value => value.taint?.secret);
    if (tainted.length && call.options.has('xtrace')) this.deny('secret', 'tracing (set -x) prints a secret variable', 'S4');
    if (PRINTERS.has(name)) {
      if (tainted.length) this.dump(`${name} prints a secret variable`, call);
      else if (args.some(value => value.hint?.indirect)) this.ask(`${name} prints a variable named at run time`, 'S4');
    }
    if (NETWORK.has(name) && tainted.length) {
      const roles = operandRoles(name, args);
      if (roles.sent?.some(value => value.taint?.secret)) this.deny('secret', `${name} sends a secret variable in the URL or body`, 'S4');
      if (roles.printed?.some(value => value.taint?.secret)) this.deny('secret', `${name} prints a secret variable`, 'S4');
      if (roles.verbose) this.deny('secret', `${name} prints request headers that hold a secret variable`, 'S4');
    }
    const fed = call.record.redirects.some(r => r.op.startsWith('<<') && (r.body ?? r.target)?.taint?.secret);
    if (fed && !absorbsInput(name, args) && !/^(read|mapfile|readarray)$/.test(name) && !peelWrapper(name, args, { items: () => [], program: true })) this.deny('secret', `${name} is given a secret variable as input`, 'S4');
  }
  source(args, call) {
    const [value] = args;
    if (!value) return;
    if (value.hint?.processSubstitution) {
      const top = this.topLevel(value.feeder.commands);
      if (!(top.length === 1 && (isInitProducer(top[0].argv) || /^completions?$/.test(textOf(top[0].argv[1]) ?? '')))) this.ask('source runs a program produced by another command', 'O1');
      return;
    }
    for (const text of knownValues(value)) {
      if (text === '/dev/stdin') { this.piped(call, 'source runs its input', body => this.analyze(body, { ...this.childState(call), stdin: { kind: 'stdin', secret: false } })); continue; }
      if (!this.isSecret(text, null, call) && !this.paths(text, call).some(p => this.isSecret(text, p, call))) continue;
      if (['xtrace', 'verbose'].some(option => call.options.has(option)) || call.record.env.traps.has('DEBUG')) this.deny('secret', `source loads the secret file ${JSON.stringify(text)} while tracing is on`, 'S5');
      else if (call.options.has('?')) this.ask(`source loads ${JSON.stringify(text)} and the shell options are only known at run time`, 'S5');
    }
    if (value.kind === 'unknown' || (value.kind === 'set' && !value.complete)) this.ask('source runs a file named at run time', 'O1');
  }

  // --- values that are commands ---

  carrier(name, value, call) {
    if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/.test(name)) { this.gitEnvironmentConfig(name, value, call); return; }
    if (name === 'GIT_EXEC_PATH' || (/^GIT_CONFIG(_GLOBAL|_SYSTEM)?$/.test(name) && textOf(value) !== '/dev/null')) { this.ask(`${name} changes what git runs`, 'O1'); return; }
    if (EXPANDED_VARS.has(name)) {
      for (const text of knownValues(value)) if (/[$`]/.test(text)) this.text(Lit(`: "${text}"`), this.childState(call));
      return;
    }
    if (COMMAND_VARS.has(name)) this.runs(value, call);
  }
  runs(value, call) {
    if (value.kind === 'prefix' && /^\s*ssh\s+(-[46CqTtnv]+\s+)*-i\s*/.test(value.prefix)) return;
    if (value.kind === 'unknown' && value.hint?.env && COMMAND_VARS.has(value.hint.env)) return; // passed on unchanged
    if (/^(|cat|true|false|less|vim?|nano|code --wait)$/.test(textOf(value) ?? '-')) return;
    this.text(value, this.childState(call));
  }
  gitEnvironmentConfig(name, value, call) {
    if (name === 'GIT_CONFIG_PARAMETERS') {
      const text = textOf(value);
      if (text === null) { this.ask('GIT_CONFIG_PARAMETERS is only known at run time', 'O1'); return; }
      for (const [key, setting] of configParameters(text)) this.gitConfig(key, Lit(setting), call);
      return;
    }
    const index = /^GIT_CONFIG_KEY_(\d+)$/.exec(name)?.[1];
    if (index === undefined) return;
    const setting = call.assigns.get(`GIT_CONFIG_VALUE_${index}`) ?? call.record.env.vars.get(`GIT_CONFIG_VALUE_${index}`)?.value ?? Unknown();
    if (textOf(value) === null) this.ask('a git configuration key is only known at run time', 'O1');
    else this.gitConfig(textOf(value), setting, call);
  }
  /** One git setting from -c, `git config` or the environment. */
  gitConfig(key, value, call) {
    const text = textOf(value);
    const off = /^(false|no|off|0|)$/i.test(text ?? '-');
    if (/^alias\./i.test(key)) {
      if (text === null) { this.ask(`git alias ${key} is only known at run time`, 'O1'); return; }
      this.gitAlias(text, [], call);
      return;
    }
    if (/^remote\..*\.mirror$/i.test(key) && !off) this.deny('history', `git setting ${key} turns pushes into mirror pushes`, 'H1');
    else if (/^remote\..*\.push$/i.test(key)) this.refspec(value, 'push');
    else if (/^push\.default$/i.test(key) && text === 'mirror') this.deny('history', 'git setting push.default=mirror forces pushes', 'H1');
    else if (/^(pull|branch\..*)\.rebase$/i.test(key) && !off) this.deny('history', `git setting ${key} turns pulls into rebases`, 'H2');
    else if (/^include(if\..*)?\.path$/i.test(key)) this.ask('git includes a configuration file', 'O1');
    else if (COMMAND_CONFIG.test(key)) {
      if (/helper$/i.test(key)) { if (text === null) this.ask(`git setting ${key} is only known at run time`, 'O1'); else if (text.startsWith('!')) this.text(Lit(text.slice(1)), this.childState(call)); return; }
      if (/fsmonitor$/i.test(key) && /^(true|false|1|0|)$/.test(text ?? '-')) return;
      this.runs(value, call);
    }
  }

  // --- git ---

  /** Run a git alias as git does: its words, or its shell command, followed by the given arguments. */
  gitAlias(body, args, call) {
    if ((this.aliases += 1) > 40) { this.ask('too many git aliases to follow', 'depth'); return; }
    if (!body.startsWith('!')) {
      const words = aliasWords(body);
      if (!words) { this.ask('a git alias could not be parsed', 'O1'); return; }
      this.command({ ...this.child(call), top: false, argv: [Lit('git'), ...words.map(word => Lit(word)), ...args] });
      return;
    }
    // A shell alias starts at the top of the work tree and gets the arguments as "$@".
    const cwd = isExact(call.cwd) && !call.remote && !call.container ? SetOf(knownValues(call.cwd).map(dir => this.gitInfo(dir)?.toplevel ?? dir)) : call.cwd;
    const state = this.childState({ ...call, cwd });
    if (!args.length) { this.text(Lit(body.slice(1)), state); return; }
    const vars = new Map(state.vars ?? []);
    vars.set('@', { value: Unknown(), items: args, array: true });
    this.text(Lit(`${body.slice(1)} "$@"`), { ...state, vars });
  }
  /** Aliases that reach git through GIT_CONFIG_* variables. */
  environmentAliases(call) {
    const found = new Map(call.gitAliases);
    const variable = name => call.assigns.get(name) ?? call.record.env.vars.get(name)?.value;
    const add = (key, value) => { const name = aliasName(key); if (name && value) for (const text of knownValues(value)) found.set(name, text); };
    for (const name of new Set([...call.record.env.vars.keys(), ...call.assigns.keys()])) {
      const index = /^GIT_CONFIG_KEY_(\d+)$/.exec(name)?.[1];
      if (index !== undefined) for (const key of knownValues(variable(name))) add(key, variable(`GIT_CONFIG_VALUE_${index}`));
    }
    const parameters = variable('GIT_CONFIG_PARAMETERS');
    if (parameters) for (const text of knownValues(parameters)) for (const [key, value] of configParameters(text)) add(key, Lit(value));
    return found;
  }

  refspec(value, verb) {
    for (const text of knownValues(value)) {
      if (verb === 'push' && (text.startsWith('+') || /^:./.test(text))) this.deny('history', `git push refspec ${JSON.stringify(text)} forces or deletes a remote ref`, 'H1');
      if (verb !== 'push' && text.startsWith('+') && text.includes(':') && !/:refs\/(remotes|prefetch)\//.test(text) && !text.endsWith(':')) this.deny('history', `git ${verb} refspec ${JSON.stringify(text)} overwrites a local branch`, 'H2');
    }
    if (isExact(value) || value.plain) return;
    if (value.kind === 'prefix' && !/^[-+:]/.test(value.prefix) && !value.multi) return;
    if (verb === 'push') this.ask(`git push has an argument it could not resolve (${show(value)})`, 'H1');
  }
  /** What git gets from the environment. A variable that is unset is not there, but one set to the value of an unset variable is empty. */
  gitVariable(name, call) {
    if (call.assigns.has(name)) return call.assigns.get(name);
    const inherited = call.unset?.has(name) ? null : call.record.env.vars.get(name);
    return inherited && !inherited.unset ? inherited.value : undefined;
  }
  git(given, call) {
    // Refspecs with an unmatched `*` reach git as written.
    const args = given.map(value => (this.pattern(value) !== null && !value.suffix ? Lit(value.hint.glob, { taint: value.taint, globs: value.globs }) : value));
    let i = 0;
    const inline = new Map(); // -c alias.<name>=<body>: judged below, with the arguments it is given
    let { cwd } = call;
    let workTree = this.gitVariable('GIT_WORK_TREE', call);
    let gitDir = this.gitVariable('GIT_DIR', call);
    let bare = false;
    let assumed = false; // gitDir comes from --bare alone
    // `unset` fails for a readonly variable, so what discards work still asks.
    const stale = name => (call.assigns.has(name) || call.unset?.has(name) ? undefined : call.record.env.vars.get(name)?.value);
    const maybe = { workTree: stale('GIT_WORK_TREE'), gitDir: stale('GIT_DIR') };
    for (; i < args.length; i += 1) {
      const text = textOf(args[i]) ?? (args[i].kind === 'prefix' ? args[i].prefix : null);
      if (!text?.startsWith('-')) break;
      const [option] = text.split('=');
      const attached = text.includes('=') ? afterLead(args[i], /^[^=]*=/) : null;
      if (option === '-C') { i += 1; ({ cwd } = this.child({ ...call, cwd }, { chdir: args[i] ?? Unknown() })); } else if (option === '-c') {
        i += 1;
        const setting = args[i] ?? Unknown();
        const key = /^([^=]+)=/.exec(textOf(setting) ?? setting.prefix ?? '')?.[1];
        const body = key && aliasName(key) ? textOf(afterLead(setting, /^[^=]+=/) ?? Lit('')) : null;
        if (body !== null) inline.set(aliasName(key), body);
        else if (key) this.gitConfig(key, afterLead(setting, /^[^=]+=/) ?? Lit(''), call);
        else if (!isExact(setting)) this.ask('git -c has a setting it could not resolve', 'O1');
      } else if (option === '--work-tree') workTree = attached ?? args[i += 1] ?? Unknown();
      else if (option === '--bare') { bare = true; if (!gitDir) { gitDir = cwd; assumed = true; } } // the current directory, unless GIT_DIR says otherwise
      else if (option === '--git-dir') { gitDir = attached ?? args[i += 1] ?? Unknown(); assumed = false; }
      else if (option === '--config-env' || option === '--exec-path') { if (attached || option === '--config-env') this.ask(`git ${option} changes what git runs`, 'O1'); if (!attached && option === '--config-env') i += 1; } else if (option === '--namespace' && !attached) i += 1;
    }
    const verb = args[i];
    const names = verb ? knownValues(verb).map(name => name.toLowerCase()) : [];
    // An alias this command does not call is judged by its own text, like `git config alias.x`.
    for (const [name, body] of inline) if (!names.includes(name)) this.gitAlias(body, [], call);
    if (!verb) return;
    if (!isExact(verb) || verb.multi) { this.ask(`the git subcommand ${show(verb)} is only known at run time`, 'O2'); return; }
    const aliases = new Map([...this.environmentAliases(call), ...inline]);
    const inRepo = { ...call, cwd, gitAliases: aliases };
    for (const name of knownValues(verb)) {
      const body = aliases.get(name.toLowerCase()) ?? this.gitAliases.get(name.toLowerCase());
      if (body !== undefined) {
        // git hands --work-tree and --git-dir on to the alias in the environment.
        const assigns = new Map(call.assigns);
        if (workTree) assigns.set('GIT_WORK_TREE', workTree);
        // --bare does not replace a GIT_DIR that `unset` may have left.
        if (gitDir) assigns.set('GIT_DIR', assumed && maybe.gitDir ? Unknown() : gitDir);
        this.gitAlias(body, args.slice(i + 1), { ...inRepo, assigns });
      }
      // git ignores an alias with the name of a built-in command.
      if (body === undefined || GIT_VERBS.has(name) || GIT_JUDGED.has(name)) this.gitVerb(name, args.slice(i + 1), inRepo, { workTree, gitDir, bare, assumed, maybe });
    }
  }
  gitVerb(verb, args, call, where) {
    const text = args.map(textOf);
    const end = text.indexOf('--');
    const before = end < 0 ? args : args.slice(0, end);
    const rewrite = (reason, detail = 'H2') => this.deny('history', reason, detail);
    const options = (spec = {}) => parseArgs(before, spec);
    const amended = call.top && this.opts.amendOk;
    switch (verb) {
      case 'push': case 'send-pack': {
        const parsed = options({ short: 'o', long: ['--push-option', '--receive-pack', '--exec', '--repo', '--recurse-submodules'], flags: ['--force', '--force-with-lease', '--force-if-includes', '--delete', '--mirror', '--prune', '--all', '--branches', '--tags', '--follow-tags', '--dry-run', '--porcelain', '--set-upstream', '--atomic', '--no-verify', '--quiet', '--verbose', '--signed', '--thin', '--progress'] });
        const all = [...parsed.opts.map(option => option.name)];
        const bad = all.find(name => /^(-f|-d|--fo.*|--delete|--mirror|--prune)$/.test(name) && name !== '--follow-tags');
        if (bad) rewrite(`git ${verb} ${bad} can rewrite or delete remote refs`, 'H1');
        for (const value of optValues(parsed, '--receive-pack', '--exec')) if (!/^([\w./-]*\/)?git-receive-pack$/.test(textOf(value) ?? '')) rewrite('git push runs a custom command on the remote', 'H1');
        for (const value of [...parsed.operands, ...(end < 0 ? [] : args.slice(end + 1))]) {
          this.refspec(value, 'push');
          if (value.kind === 'set' && value.values.some(item => /^-/.test(item))) this.gitVerb(verb, value.values.map(item => Lit(item)), call, where);
        }
        return;
      }
      case 'pull': {
        const parsed = options({ short: 'sXS', long: ['--strategy', '--strategy-option', '--depth'], flags: ['--rebase', '--no-rebase', '--ff-only', '--ff', '--force', '--prune'] });
        if (parsed.opts.some(({ name, value }) => name === '-r' || (name === '--rebase' && !/^(false|no)$/.test(textOf(value) ?? '')))) rewrite('git pull --rebase rewrites history');
        for (const value of parsed.operands) this.refspec(value, 'pull');
        return;
      }
      case 'fetch': {
        const parsed = options({ short: 'jo', long: ['--depth', '--upload-pack', '--jobs', '--refmap', '--deepen', '--filter'], flags: ['--force', '--all', '--prune', '--tags'] });
        for (const value of optValues(parsed, '--upload-pack')) this.runs(value, call);
        for (const value of parsed.operands) this.refspec(value, 'fetch');
        if (hasOpt(parsed, '-f', '--force') && parsed.operands.some(value => /[^:]:./.test(textOf(value) ?? '') && !isUrl(textOf(value)))) rewrite('git fetch --force overwrites a local branch');
        return;
      }
      case 'rebase': case 'filter-branch': case 'filter-repo': case 'prune': rewrite(`git ${verb} rewrites or drops history`); return;
      case 'replace': if (args.length && !hasOpt(options(), '-l', '--list')) rewrite('git replace rewrites history'); return;
      case 'update-ref': rewrite('git update-ref moves or deletes a ref'); return;
      case 'commit': {
        const parsed = options({ short: 'mFCcStu', long: ['--message', '--file', '--author', '--date', '--template', '--fixup', '--squash', '--trailer', '--reuse-message', '--reedit-message', '--pathspec-from-file', '--cleanup'], flags: ['--amend', '--all', '--allow-empty', '--allow-empty-message', '--no-edit', '--no-verify', '--signoff', '--verbose'] });
        if (hasOpt(parsed, '--amend') && !amended) rewrite('git commit --amend rewrites history');
        if (optValues(parsed, '-m', '--message').some(value => value.taint?.secret)) this.deny('secret', 'git commit records a secret variable', 'S4');
        for (const value of [...optValues(parsed, '-F', '--file', '-t', '--template'), ...parsed.operands]) this.read(value, call, { what: 'git commit' });
        return;
      }
      case 'reset': {
        const parsed = options({ flags: ['--hard', '--keep', '--merge', '--soft', '--mixed', '--quiet', '--patch'] });
        if (!hasOpt(parsed, '--hard', '--keep', '--merge')) return;
        const other = parsed.operands.find(value => !/^(HEAD|@)$/.test(textOf(value) ?? ''));
        if (other) { if (isExact(other)) rewrite('git reset --hard to another commit drops history'); else this.ask('git reset --hard to a commit it could not resolve', 'H2'); }
        this.repository(call, where, `git reset`);
        return;
      }
      case 'branch': {
        const parsed = options({ short: 'u', long: ['--set-upstream-to', '--format', '--sort', '--contains', '--merged', '--no-merged', '--points-at'], flags: ['--force', '--delete', '--move', '--copy', '--list', '--show-current', '--all'] });
        const bad = parsed.opts.find(option => /^(-f|-D|-M|-C|--force)$/.test(option.name));
        if (bad) rewrite(`git branch ${bad.name} overwrites or deletes a branch`);
        else if (before.some(value => !isExact(value) && value.kind === 'unknown' && value.multi)) this.ask('git branch has arguments it could not resolve', 'H2');
        return;
      }
      case 'checkout': case 'switch': {
        const parsed = options({ short: verb === 'checkout' ? 'bB' : 'cC', long: ['--orphan', '--create', '--force-create', '--conflict', '--pathspec-from-file'], flags: ['--force', '--detach', '--track', '--ours', '--theirs', '--merge', '--discard-changes', '--patch'] });
        if (hasOpt(parsed, '-B', '-C', '--force-create')) rewrite(`git ${verb} resets an existing branch`);
        if (end >= 0 || hasOpt(parsed, '-f', '--force', '--discard-changes') || parsed.operands.some(value => /^\.{1,2}(\/|$)/.test(textOf(value) ?? ''))) this.repository(call, where, `git ${verb}`);
        this.secretArguments('git', args, call);
        return;
      }
      case 'tag': {
        const parsed = options({ short: 'mFun', long: ['--message', '--file', '--local-user', '--sort', '--format', '--contains', '--points-at'], flags: ['--force', '--delete', '--list', '--annotate', '--sign', '--verify'] });
        const bad = parsed.opts.find(option => /^(-f|-d|--force|--delete)$/.test(option.name));
        if (bad) rewrite(`git tag ${bad.name} moves or deletes a tag`);
        return;
      }
      case 'reflog': if (/^(expire|delete)$/.test(text[0] ?? '')) rewrite(`git reflog ${text[0]} drops history`); return;
      case 'gc': if (text.some(arg => /^--pru/.test(arg ?? ''))) rewrite('git gc --prune drops history'); return;
      case 'stash': if (/^(drop|clear)$/.test(text[0] ?? '')) this.repository(call, where, `git stash ${text[0]}`); return;
      case 'clean': if (!hasOpt(options({ short: 'e', long: ['--exclude'], flags: ['--dry-run', '--force'] }), '-n', '--dry-run')) this.repository(call, where, 'git clean'); return;
      case 'restore': this.repository(call, where, 'git restore'); this.secretArguments('git', args, call); return;
      case 'rm':
        if (text.includes('--cached')) return;
        this.repository(call, where, 'git rm');
        this.secretArguments('git', args, call);
        return;
      case 'worktree': if (text[0] === 'remove') for (const value of parseArgs(args.slice(1)).operands) this.write(value, call, { mode: 'delete', what: 'git worktree remove' }); return;
      case 'remote': if (text.some(arg => /^--mirror=push$/.test(arg ?? ''))) rewrite('git remote add --mirror=push makes every push a mirror push', 'H1'); return;
      case 'config': {
        const parsed = options({ short: 'f', long: ['--file', '--blob', '--type', '--default', '--comment', '--value'], flags: ['--get', '--get-all', '--get-regexp', '--list', '--unset', '--unset-all', '--show-origin', '--global', '--local', '--system', '--add', '--replace-all', '--edit'] });
        if (hasOpt(parsed, '--get', '--get-all', '--get-regexp', '-l', '--list', '--unset', '--unset-all', '--show-origin')) return;
        const operands = /^(set|get|list|unset)$/.test(textOf(parsed.operands[0]) ?? '') ? textOf(parsed.operands[0]) === 'set' ? parsed.operands.slice(1) : [] : parsed.operands;
        if (operands.length < 2) return;
        if (textOf(operands[0]) === null) this.ask('git config sets a key it could not resolve', 'O1'); else {
          const name = aliasName(textOf(operands[0]));
          if (name && textOf(operands[1]) !== null) this.gitAliases.set(name, textOf(operands[1]));
          this.gitConfig(textOf(operands[0]), operands[1], call);
        }
        return;
      }
      case 'credential': case 'credential-store': case 'credential-cache': if (text.some(arg => /^(fill|get)$/.test(arg ?? ''))) this.dump('git credential prints stored credentials', call); return;
      case 'submodule': {
        const at = text.indexOf('foreach');
        if (at < 0) return;
        const inner = args.slice(at + 1).filter((value, n, list) => !(/^(--recursive|-q|--quiet)$/.test(textOf(value) ?? '') && list.slice(0, n).every(v => /^-/.test(textOf(v) ?? ''))));
        if (inner.length) this.text(joinWords(inner), this.childState(call));
        return;
      }
      case 'bisect': if (text[0] === 'run') this.command({ ...this.child(call), argv: args.slice(1) }); return;
      case 'difftool': case 'mergetool': for (const value of optValues(options({ short: 'xt', long: ['--extcmd', '--tool'] }), '-x', '--extcmd')) this.runs(value, call); this.secretArguments('git', args, call); return;
      case 'archive': for (const value of optValues(options({ short: 'o', long: ['--output', '--format', '--prefix', '--remote', '--exec'] }), '-o', '--output')) this.write(value, call, { mode: 'overwrite', what: 'git archive output' }); return;
      case 'grep': {
        const parsed = parseArgs(args, GIT_GREP);
        // Before `--`, parentheses group the patterns; after it they are paths.
        const afterDashes = new Set(parsed.rest);
        parsed.operands = parsed.operands.filter(value => afterDashes.has(value) || !/^[()]$/.test(textOf(value) ?? ''));
        const paths = hasOpt(parsed, '-e', '-f') ? parsed.operands : parsed.operands.slice(1);
        for (const value of paths) this.read(value, call, { what: 'git grep' });
        const files = optValues(parsed, '-f');
        const fromStdin = files.filter(value => textOf(value) === '-');
        for (const value of files) if (!fromStdin.includes(value)) this.read(value, call, { sink: true, what: 'git grep -f' });
        for (const value of optValues(parsed, '-O', '--open-files-in-pager')) this.runs(value, call);
        if (hasOpt(parsed, '--no-index', '--untracked')) {
          // `--not` inverts one pattern; which lines are left is not worked out. -O shows whole files, also with -l.
          const pager = hasOpt(parsed, '-O', '--open-files-in-pager');
          const opts = parsed.opts.flatMap(({ name }) => {
            if (/^(-v|--invert-match|--not)$/.test(name)) return [{ name: '-v' }];
            return /^(-[EGP]|--(no-)?(basic|extended|perl)-regexp|--no-fixed-strings)$/.test(name) ? [{ name }] : [];
          });
          // Each `--no-` form takes back its own option: `-l --no-name-only` prints the lines again.
          const names = lastOf(parsed, ['-l', '--name-only', '--files-with-matches'], ['--no-name-only', '--no-files-with-matches']) || lastOf(parsed, ['-L', '--files-without-match'], ['--no-files-without-match']);
          if (names && !pager) opts.push({ name: '-l' });
          const quiet = !pager && (lastOf(parsed, ['-q', '--quiet'], ['--no-quiet']) || lastOf(parsed, ['-c', '--count'], ['--no-count']));
          const fed = fromStdin.length ? this.stdinText(call) : null;
          const patterns = hasOpt(parsed, '-e', '-f') ? [...optValues(parsed, '-e'), ...(fed ? fed.replace(/\n$/, '').split('\n').map(line => Lit(line)) : [])] : parsed.operands.slice(0, 1);
          this.search({ name: 'git grep', parsed: { opts, operands: [] }, patterns, paths, recursive: true, quiet }, call);
        }
        return;
      }
      case 'diff': {
        // Outside the index git compares two trees with everything below them, and prints files that only one of them has.
        const parsed = parseArgs(args, GIT_DIFF);
        if (!this.namesOnly(parsed)) {
          const outside = hasOpt(parsed, '--no-index') || this.outsideRepository(parsed, call, where);
          for (const value of outside ? parsed.operands : this.misplaced(parsed, call, where)) this.read(value, call, { tree: true, sink: true, what: outside ? 'git diff --no-index' : 'git diff in another work tree' });
        }
        this.secretArguments('git', args, call);
        return;
      }
      case 'status': case 'check-ignore': case 'check-attr': case 'ls-files': return;
      default: {
        const alias = !GIT_VERBS.has(verb) && /^[A-Za-z0-9][\w.-]*$/.test(verb) && isExact(call.cwd) ? this.opts.gitAlias?.(verb, knownValues(call.cwd)[0]) : undefined;
        if (alias) { this.gitAlias(alias, args, call); return; }
        this.secretArguments('git', args, call);
      }
    }
  }
  /** `git diff a ../b`: of two paths, one outside the repository (or no repository at all) makes git compare them as --no-index does. */
  outsideRepository(parsed, call, where) {
    if (parsed.operands.length !== 2 || call.remote || call.container || !isExact(call.cwd)) return false;
    return knownValues(call.cwd).some(cwd => {
      const tops = this.workTrees(cwd, call, where);
      if (!tops) return false;
      const real = target => resolvePhysical(target, { links: this.links });
      // A path may be written by way of a symlink to the checkout, and a link in the checkout is a path in it.
      const within = target => tops.some(top => contains(path.posix.normalize(top), path.posix.normalize(target)) || contains(real(top), real(target)));
      // A revision (`git diff main ops`) is no path that exists.
      const operands = parsed.operands.map(value => knownValues(value).map(text => joinPath(cwd, text)).filter(target => this.mayHold(target)));
      return operands.every(targets => targets.length) && operands.flat().some(target => !within(target));
    });
  }
  /** The top directories of the checkout that git uses in `cwd`; none when it finds no repository, or only the inside of one; null when --work-tree is not known. */
  workTrees(cwd, call, { workTree, gitDir, bare }) {
    // git does not look further when GIT_DIR or --git-dir is wrong. One that is not known may be. An empty one always is.
    const all = (value, valid) => knownValues(value).length > 0 && knownValues(value).every(text => text && valid(joinPath(cwd, text)));
    const objects = this.gitVariable('GIT_OBJECT_DIRECTORY', call);
    const common = this.gitVariable('GIT_COMMON_DIR', call);
    // Without these directories nothing is a repository to git.
    if (objects && !all(objects, isDirectory)) return [];
    if (common && !all(common, dir => isDirectory(`${dir}/refs`) && (objects || isDirectory(`${dir}/objects`)))) return [];
    if (gitDir && !all(gitDir, isGitDirectory)) return [];
    // A bare repository is found from inside; its work tree is what --work-tree says.
    const toplevel = gitDir ? cwd : this.gitInfo(cwd)?.toplevel ?? (workTree && isGitDirectory(cwd) ? cwd : null);
    if (!toplevel || (!gitDir && this.belowCeiling(cwd, toplevel, call))) return [];
    if (workTree) return isExact(workTree) ? knownValues(workTree).map(text => joinPath(cwd, text)) : null;
    if (bare) return [];
    // In `.git`, or in a bare repository below the checkout, there is no work tree.
    if (!gitDir) for (let dir = resolvePhysical(cwd, { links: this.links }); strictlyInside(toplevel, dir); dir = path.posix.dirname(dir)) if (baseName(dir) === '.git' || isGitDirectory(dir)) return [];
    return [toplevel];
  }
  /** GIT_CEILING_DIRECTORIES: from below such a directory git does not look in it or above it. Only absolute ones count. */
  belowCeiling(cwd, toplevel, call) {
    const ceilings = this.gitVariable('GIT_CEILING_DIRECTORIES', call);
    if (!ceilings) return false;
    const real = target => resolvePhysical(target, { links: this.links });
    const [from, top] = [real(cwd), real(toplevel)];
    if (from === top) return false;
    // One that is not fully known may be such a directory.
    if (!isExact(ceilings)) return true;
    return knownValues(ceilings).flatMap(text => text.split(':')).filter(text => text.startsWith('/')).map(real).some(dir => strictlyInside(dir, from) && contains(top, dir));
  }
  /**
   * `GIT_WORK_TREE=. git -C docs diff -- ops`: with another work tree than its own, git takes the tracked files for deleted
   * and prints them. The operands name them from the top of that work tree, and are relative to it when `cwd` is outside it.
   */
  misplaced(parsed, call, { workTree, gitDir }) {
    if (!workTree || gitDir || call.remote || call.container || !isExact(call.cwd) || !isExact(workTree)) return [];
    return knownValues(call.cwd).flatMap(cwd => {
      const top = this.gitInfo(cwd)?.toplevel;
      if (!top) return [];
      const real = target => resolvePhysical(target, { links: this.links });
      return knownValues(workTree).map(text => real(joinPath(cwd, text))).filter(tree => tree !== real(top)).flatMap(tree => parsed.operands.flatMap(knownValues)
        .map(text => real(joinPath(contains(tree, real(cwd)) ? cwd : tree, text))).filter(target => contains(tree, target)).map(target => Lit(path.posix.join(top, path.posix.relative(tree, target)))));
    });
  }
  /**
   * `git diff` prints no file contents. In git, -s drops every format given before it and -p drops an earlier -s;
   * names win over a patch, a patch is printed along with statistics, and --check prints lines.
   */
  namesOnly(parsed) {
    if (lastOf(parsed, ['--quiet'], ['--no-quiet'])) return true;
    let formats = new Set();
    for (const { name } of parsed.opts) {
      if (name === '-s' || name === '--no-patch') formats = new Set(['none']);
      else if (name === '--name-only' || name === '--name-status') formats.add('names');
      else if (/^(-[puU]|--(patch|patch-with-stat|patch-with-raw|unified|binary))$/.test(name)) formats.add('patch');
      else if (name === '--check') formats.add('check');
      else if (/^(-X|--(stat|stat-(width|name-width|graph-width|count)|shortstat|numstat|summary|compact-summary|dirstat|dirstat-by-file|cumulative|raw))$/.test(name)) formats.add('statistics');
    }
    return !formats.has('check') && (formats.has('names') || (formats.size > 0 && !formats.has('patch')));
  }
  /** X2: destructive git must run in a repository inside the project. */
  repository(call, { workTree, gitDir, assumed, maybe }, what) {
    if (call.container || call.remote) return;
    // --bare takes the current directory only when there is no GIT_DIR, so one that may be left is judged as well.
    const left = assumed ? maybe.gitDir : null;
    // A directory that is not resolved asks, and the directories that are known are judged too.
    const dirs = [];
    for (const value of [workTree ?? maybe.workTree, gitDir ?? maybe.gitDir, workTree ? null : call.cwd, left].filter(Boolean)) {
      if (!isExact(value)) this.ask(`${what} runs in a directory it could not resolve`, 'X2');
      dirs.push(...knownValues(value).flatMap(text => this.paths(text, call)));
    }
    for (const dir of dirs) {
      const real = resolvePhysical(dir, { links: this.links });
      const allowed = [...this.roots, ...this.scratch];
      if (![path.posix.normalize(dir), real].every(p => allowed.some(root => contains(root, p.replace(/(?<=.)\/$/, ''))))) { this.deny('delete', `${what} discards work in ${JSON.stringify(dir)}, outside the project`, 'X2'); return; }
    }
  }
  gh(args) {
    const text = args.map(textOf);
    const plain = text.filter(arg => arg && !arg.startsWith('-'));
    if (plain[0] === 'repo' && plain[1] === 'delete') this.deny('history', 'gh repo delete destroys a repository', 'H2');
    if (plain[0] === 'release' && plain[1] === 'delete' && text.some(arg => /^--cleanup/.test(arg ?? ''))) this.deny('history', 'gh release delete --cleanup-tag deletes a tag', 'H1');
    if (plain[0] !== 'api') return;
    const parsed = parseArgs(args.slice(text.indexOf('api') + 1), { short: 'XfFHqtp', long: ['--method', '--raw-field', '--field', '--header', '--jq', '--template', '--input', '--preview', '--hostname', '--cache'] });
    const fields = optValues(parsed, '-f', '-F', '--field', '--raw-field').flatMap(knownValues);
    this.http({ method: textOf(optValues(parsed, '-X', '--method')[0]), urls: parsed.operands, force: fields.some(field => /^force=(true|1)$/.test(field)) });
    if (textOf(parsed.operands[0]) === 'graphql' && fields.some(field => /\b(deleteRef|deleteRepository)\b/.test(field) || (/\bupdateRefs?\b/.test(field) && /force\s*:\s*true/.test(field)))) this.deny('history', 'a GitHub API call deletes or forces a ref', 'H1');
  }
  http({ method, urls, force }) {
    for (const url of urls.flatMap(knownValues)) {
      const [route] = url.replace(/^https:\/\/api\.github\.com/i, '').replace(/^\//, '').split('?');
      if (/^delete$/i.test(method ?? '') && (/^repos\/[^/]+\/[^/]+\/git\/refs\//.test(route) || /^repos\/[^/]+\/[^/]+\/?$/.test(route))) this.deny('history', `an API call deletes ${JSON.stringify(route)}`, 'H1');
      if (force && /^repos\/[^/]+\/[^/]+\/git\/refs\//.test(route)) this.deny('history', `an API call force-updates ${JSON.stringify(route)}`, 'H1');
    }
  }

  // --- commands with a small language of their own ---

  find(args, call) {
    const found = parseFind(args);
    const listing = { ...found, cwd: call.cwd, names: found.names.length ? found.names : null, tracked: false };
    if (found.dynamic && (found.deletes || found.execs.length)) this.ask('find has an expression it could not resolve', 'O1');
    for (const value of found.writes) this.write(value, call, { mode: 'overwrite', what: 'find output' });
    if (found.deletes) {
      if (call.remote) for (const root of found.roots) this.remoteWrite(root, 'delete', 'find -delete');
      else this.writeListing(listing, call, { mode: 'delete', what: 'find -delete' });
    }
    // The printed names alone are not secrets, so an operator such as -o matters only for -exec.
    const items = [Unknown({ multi: true, listing: found.understood || found.execs.length === 1 && !args.some(value => /^(-o|-or|,)$/.test(textOf(value) ?? '')) ? listing : null })];
    for (const words of found.execs) if (words.length) this.command({ ...this.child(call), argv: substituteItems(words, '{}', items) ?? words });
  }
  fd(args, call) {
    const at = args.findIndex(value => /^(-x|-X|--exec|--exec-batch)$/.test(textOf(value) ?? ''));
    if (at < 0) return;
    const parsed = parseArgs(args.slice(0, at), { short: 'etdEcSj', long: ['--extension', '--type', '--max-depth', '--exclude', '--color', '--size', '--changed-within', '--changed-before', '--owner', '--base-directory'] });
    const [, ...roots] = parsed.operands;
    const names = optValues(parsed, '-e', '--extension').map(textOf).filter(Boolean).map(ext => ({ pattern: `*.${ext}` }));
    const listing = { roots: roots.length ? roots : [Lit('.')], cwd: call.cwd, names: names.length ? names : null, tracked: false, prunesGit: !hasOpt(parsed, '-H', '-u', '--hidden', '--unrestricted'), follow: hasOpt(parsed, '-L', '--follow') };
    const items = [Unknown({ multi: true, listing })];
    const words = args.slice(at + 1).filter(value => textOf(value) !== ';');
    if (words.length) this.command({ ...this.child(call), argv: substituteItems(words, '{}', items, { unresolved: true }) ?? [...words, ...items] });
  }
  sed(args, call) {
    const parsed = parseArgs(args.map(value => (/^-[nrEsuz]*i./.test(textOf(value) ?? '') ? Lit(textOf(value).replace(/i.*$/, 'i')) : value)), { short: 'efl', long: ['--expression', '--file', '--line-length'], flags: ['--in-place', '--quiet', '--silent', '--regexp-extended', '--null-data', '--separate', '--unbuffered', '--posix', '--sandbox', '--debug'] });
    const scripts = optValues(parsed, '-e', '--expression');
    const files = optValues(parsed, '-f', '--file');
    const operands = [...parsed.operands];
    if (!scripts.length && !files.length && operands.length) scripts.push(operands.shift());
    const inPlace = hasOpt(parsed, '-i', '--in-place');
    const run = script => {
      const found = analyzeSed(script);
      if (!found.understood && /[ewr]/.test(script)) this.ask('a sed script could not be parsed', 'O3');
      for (const command of found.commands) this.text(Lit(command), this.childState(call));
      if (found.runsInput) {
        if (operands.length || !this.hasProgram(call)) this.ask('sed runs its input lines as commands', 'O1');
        else this.piped(call, 'sed runs its input', text => this.analyze(text, this.childState(call)));
      }
      for (const name of found.writes) { this.secretWrite(Lit(name), call); this.write(Lit(name), call, { mode: 'overwrite', what: 'sed w' }); }
      for (const name of found.reads) this.read(Lit(name), call, { sink: true, what: 'sed r' });
    };
    const text = joinLines(scripts);
    if (text !== null) { if (text) run(text); } else {
      for (const value of scripts) for (const script of knownValues(value)) run(script);
      // An unknown pattern inside `s/…/` is ordinary; only a wholly unknown program is opaque.
      if (scripts.some(value => value.kind === 'unknown' && !value.suffix)) this.ask('the sed script is only known at run time', 'O1');
    }
    for (const value of files) { if (/^(-|\/dev\/stdin)$/.test(textOf(value) ?? '')) this.piped(call, 'sed runs its input', run); else this.read(value, call, { sink: true, what: 'sed' }); }
    for (const value of operands) {
      this.read(value, call, { sink: !inPlace, what: 'sed' });
      if (inPlace) this.write(value, call, { mode: 'overwrite', what: 'sed -i' });
    }
  }
  awk(name, args, call) {
    const parsed = parseArgs(args, { short: `vFfeilE${name === 'mawk' ? 'W' : ''}`, long: ['--assign', '--field-separator', '--file', '--source', '--include', '--load', '--exec'], stop: false });
    // Options end at the program: `awk '{print}' -x` passes -x to the program.
    const programs = optValues(parsed, '-e', '--source');
    const files = optValues(parsed, '-f', '--file', '-E', '--exec');
    const libraries = optValues(parsed, '-i', '--include').filter(value => textOf(value) !== 'inplace');
    const operands = [...parsed.operands];
    if (!programs.length && !files.length && operands.length) programs.push(operands.shift());
    const inPlace = optValues(parsed, '-i', '--include').some(value => textOf(value) === 'inplace');
    const run = program => {
      const found = analyzeAwk(program);
      this.provenOnly(() => { for (const command of found.commands) this.text(Lit(command), this.childState(call)); });
      if (found.environment) this.dump('awk prints environment variables', call);
      if (found.dynamic) this.ask('an awk program runs or reads something it computes', 'O3');
      for (const text of found.reads) this.read(Lit(text), call, { sink: true, what: 'awk getline' });
      for (const { text, exact } of found.writes) this.write(exact ? Lit(text) : Prefix(text), call, { mode: 'overwrite', what: 'awk output' });
    };
    for (const value of programs) {
      for (const program of knownValues(value)) run(program);
      if (!isExact(value) && (value.kind === 'unknown' ? !value.suffix : /system|getline|ENVIRON|\|/.test(value.prefix ?? ''))) this.ask('the awk program is only known at run time', 'O1');
    }
    for (const value of files) { if (/^(-|\/dev\/stdin)$/.test(textOf(value) ?? '')) this.piped(call, 'awk runs its input', run); else this.read(value, call, { sink: true, what: 'awk' }); }
    for (const value of libraries) this.read(value, call, { sink: true, what: 'awk --include' });
    for (const value of operands) {
      if (/^[A-Za-z_]\w*=/.test(textOf(value) ?? value.prefix ?? '')) continue;
      this.read(value, call, { sink: !inPlace, what: 'awk' });
      if (inPlace) this.write(value, call, { mode: 'overwrite', what: 'awk -i inplace' });
    }
  }
  interpreter(name, args, call) {
    const family = /^py/.test(name) ? 'python' : /^node/.test(name) ? 'node' : /^lua/.test(name) ? 'lua' : name;
    const codes = [];
    let script = null;
    let inPlace = false;
    let printsResult = false;
    let filter = false;
    let envFile = false;
    let rest = [];
    let i = 0;
    if (family === 'deno') {
      if (textOf(args[0]) !== 'eval') { this.secretArguments(name, args, call); return; }
      i = 1;
    }
    for (; i < args.length; i += 1) {
      const text = textOf(args[i]) ?? (args[i].kind === 'prefix' ? args[i].prefix : null);
      if (text === '--') { rest = args.slice(i + 1); break; }
      if (text === null || !/^-./.test(text)) { if (family === 'deno' && !codes.length) { codes.push(args[i]); continue; } rest = args.slice(i); break; }
      if (/^--env-file(-if-exists)?(=|$)/.test(text)) { envFile = true; if (!text.includes('=')) i += 1; continue; }
      const cluster = { python: /^-[bBdEiIOqsSuvx]*c$/, node: /^(-e|--eval|-p|--print|-pe)$/, bun: /^(-e|--eval|-p|--print)$/, ruby: /^-[a-zA-Z0-9]*e$/, perl: /^-[a-zA-Z0-9]*[eE]$/, php: /^(-r|-B|-R|-E)$/, lua: /^-e$/, osascript: /^-e$/, Rscript: /^-e$/, irb: /^$/, tclsh: /^$/ }[family];
      if (/^(ruby|perl)$/.test(family) && /^-[a-zA-Z0-9]*i/.test(text) && !/^-[IMm]/.test(text)) inPlace = true;
      if (/^(ruby|perl)$/.test(family) && /^-[a-zA-Z0-9]*[np]/.test(text) && !/^-[IMmr]/.test(text)) filter = true;
      if (/^(node|bun)$/.test(family) && /^(-p|--print|-pe)/.test(text)) printsResult = true;
      if (cluster?.test(text)) { codes.push(args[i += 1] ?? Unknown()); if (family === 'python') { rest = args.slice(i + 1); break; } continue; }
      if (/^--(eval|print)=/.test(text)) { codes.push(afterLead(args[i], /^[^=]*=/)); continue; }
      if (family === 'python' && text === '-m') { this.secretArguments(name, args.slice(i), call); this.module(args.slice(i + 1), call); return; }
      if ({ python: /^-[WX]$/, node: /^(-r|--require|--import|--loader|-C|--conditions)$/, ruby: /^-[IrC]$/, perl: /^-I$/, php: /^-[cdz]$/ }[family]?.test(text)) i += 1;
    }
    if (!codes.length) {
      [script] = rest;
      if (!script && /^(bun|deno|php|osascript|tclsh|irb|Rscript)$/.test(family) && args.length) return;
    }
    const run = code => this.code(code, call, { printsResult, rest, envFile, js: /^(node|bun|deno)/.test(family), language: family === 'python' ? 'python' : family === 'node' ? 'js' : undefined });
    if (codes.length) {
      const text = joinLines(codes);
      if (text !== null) run(text);
      // `python3 -c "print($i)"` in a loop: every text is known. With a placeholder in them they are not what runs.
      else if (codes.length === 1 && isExact(codes[0]) && !codes[0].multi && !codes[0].placeholder) for (const code of knownValues(codes[0])) run(code);
      else { this.provenOnly(() => { for (const value of codes) for (const code of knownValues(value)) run(code); }); this.ask(`${name} code is only known at run time`, 'O1'); }
    } else if (!script || /^(-|\/dev\/stdin)$/.test(textOf(script) ?? '')) {
      if (this.hasProgram(call)) this.piped(call, `${name} runs its input`, run);
    } else this.script(script, call);
    this.secretArguments(name, args.filter(value => !codes.includes(value)), call);
    if (filter || inPlace) for (const value of rest) { this.read(value, call, { sink: !inPlace, what: name }); if (inPlace) this.write(value, call, { mode: 'overwrite', what: `${name} -i` }); }
  }
  module(args, call) {
    const [name, ...rest] = args;
    if (textOf(name) === 'tarfile' || textOf(name) === 'zipfile') {
      const parsed = parseArgs(rest, { flags: ['--create', '--extract', '--list', '--test'] });
      if (hasOpt(parsed, '-c', '--create')) for (const value of parsed.operands.slice(1)) this.read(value, call, { tree: true, sink: true, what: `python -m ${textOf(name)}` });
      if (hasOpt(parsed, '-e', '--extract')) this.write(parsed.operands[1] ?? Lit('.'), call, { mode: 'directory', what: `python -m ${textOf(name)} into` });
    }
  }
  /** O3: inline interpreter code. */
  code(code, call, { printsResult = false, rest = [], envFile = false, js = true, language } = {}) {
    this.tick();
    const found = analyzeCode(code, { printsResult, js });
    if (envFile) this.deny('secret', 'inline code runs with a secret env file loaded', 'S5');
    if (found.environment) this.deny('secret', 'inline code prints the environment or a secret variable', 'S4');
    const state = () => this.childState(call);
    if (found.executes) {
      for (const text of found.firstCommands) this.text(Lit(text), state());
      this.provenOnly(() => {
        for (const text of new Set(found.literals)) if (/\s/.test(text) || /^(env|printenv)$/.test(text)) this.text(Lit(text), state());
        for (const list of found.lists) this.command({ ...this.child(call), argv: list.map(word => Lit(word)) });
        if (found.literals.length < 40) this.command({ ...this.child(call), argv: found.literals.filter(word => !/^(child_process|node:child_process|subprocess|os|inherit|utf-?8|[-|]+)$/.test(word)).map(word => Lit(word)) });
      });
      if (found.dynamicCommand || !found.literals.length) this.ask('inline code runs a command it computes', 'O3');
    }
    if (found.unterminated) this.ask('inline code has a %-literal without an end', 'O3');
    if (found.dynamic) this.ask('inline code evaluates or decodes a program at run time', 'O3');
    for (const literal of new Set(found.literals)) {
      const text = literal.replace(/^\s*\+?[<>]{1,2}\s*/, '');
      if (!/\s/.test(text) && !isUrl(text) && (this.isSecret(text, null, call) || (/[/.~]/.test(text) && this.paths(text, call).some(p => this.isSecret(text, p, call))))) {
        if (found.reads || found.executes) this.deny('secret', `inline code reads the secret path ${JSON.stringify(text)}`, 'S1');
        else if (/[/.~]|^id_/.test(text) && !onlyNamed(code, literal)) this.ask(`inline code uses the secret path ${JSON.stringify(text)}`, 'S1');
      }
    }
    if (found.reads && /argv|ARGV/.test(code)) for (const value of rest) this.read(value, call, { sink: true, what: 'inline code' });
    if (found.changes) {
      // 0.4.19: the targets themselves when the program is simple enough to know them, else every string
      // that looks like a path. A known target is judged whatever it looks like (`..`).
      const named = changeTargets(code, language)?.filter(Boolean) ?? found.literals.filter(text => /^(\/|~|\.\.?\/)|\//.test(text) && !/\s/.test(text) && !isUrl(text));
      for (const text of named) this.write(Lit(text.replace(/^~(?=\/|$)/, this.home ?? '~')), call, { mode: 'delete', what: 'inline code change of' });
      if (found.computed || !found.literals.length) this.ask('inline code changes a file whose name it computes', 'O3');
    }
  }
}

const GIT_VERBS = new Set(('add am annotate apply blame bundle cat-file cherry cherry-pick clone column count-objects describe diff diff-files diff-index diff-tree fast-export fast-import for-each-ref format-patch fsck hash-object help hook init instaweb interpret-trailers lfs log ls-remote ls-tree '
  + 'maintenance merge merge-base merge-file merge-tree mv name-rev notes pack-refs range-diff read-tree repack request-pull rerere rev-list rev-parse revert send-email shortlog show show-branch show-ref sparse-checkout stripspace symbolic-ref unpack-objects update-index var verify-commit verify-tag version whatchanged write-tree').split(' '));
// The commands gitVerb() judges by name; with GIT_VERBS, the built-in commands an alias cannot replace.
const GIT_JUDGED = new Set(('push send-pack pull fetch rebase filter-branch filter-repo prune replace update-ref commit reset branch checkout switch tag reflog gc stash clean restore rm worktree remote config '
  + 'credential credential-store credential-cache submodule bisect difftool mergetool archive grep status check-ignore check-attr ls-files').split(' '));
/** The name an `alias.<name>` or `alias.<name>.command` key defines, or undefined. Names ignore case. */
const aliasName = key => /^alias\.(.+?)(?:\.command)?$/i.exec(key)?.[1].toLowerCase();
/** GIT_CONFIG_PARAMETERS: 'key=value' or 'key'='value' items -> [[key, value]]. */
const configParameters = text => [...text.matchAll(/'([^']*)'(?:='([^']*)')?/g)].map(([, item, value]) => {
  const at = item.indexOf('=');
  return value !== undefined ? [item, value] : at < 0 ? [item, ''] : [item.slice(0, at), item.slice(at + 1)];
});
const MAX_ALIAS = 4096;
/** What git takes for a repository: HEAD, objects and refs, the last two maybe in another directory; or a file that names one. */
function isGitDirectory(target) {
  const text = file => { const stat = fs.statSync(file); return stat.isFile() && stat.size < 4096 ? fs.readFileSync(file, 'utf8') : ''; }; // never a device or a pipe
  try {
    let dir = target;
    if (!isDirectory(dir)) {
      const link = /^gitdir: (.+)/.exec(text(dir))?.[1];
      if (!link) return false;
      dir = path.posix.resolve(path.posix.dirname(dir), link);
    }
    if (!/^(ref:\s*refs\/|[0-9a-f]{40})/.test(text(path.posix.join(dir, 'HEAD')))) return false;
    const linked = path.posix.join(dir, 'commondir');
    const common = fs.existsSync(linked) ? path.posix.resolve(dir, text(linked).trim()) : dir;
    return ['objects', 'refs'].every(name => isDirectory(path.posix.join(common, name)));
  } catch { return false; }
}
/** Split an alias body the way git does (quotes and backslashes only), or null when a quote is open or it is too long. */
function aliasWords(body) {
  const words = [];
  let word = null;
  let open = '';
  if (body.length > MAX_ALIAS) return null;
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i];
    if (!open && /\s/.test(c)) { if (word !== null) words.push(word); word = null; continue; }
    word ??= '';
    if (!open && /['"]/.test(c)) open = c;
    else if (c === open) open = '';
    else if (c === '\\' && open !== "'") { i += 1; if (i >= body.length) return null; word += body[i]; } else word += c;
  }
  if (open) return null;
  return word === null ? words : [...words, word];
}
/** Several -e scripts as one text, or null when one of them is not known. */
function joinLines(values) { return values.every(value => value.kind === 'lit') ? values.map(value => value.value).join('\n') : null; }
function cutHost(value) {
  const known = knownValues(value).map(text => text.slice(text.indexOf(':') + 1) || '~');
  return known.length ? SetOf(known.map(text => `${text.replace(/\/$/, '')}/${EVERY}`), { complete: isExact(value) }) : Unknown();
}
/**
 * Classify a command. opts: home, user, tmpdir, cwd (undefined: unknown), roots, amendOk, disk,
 * gitAlias(name, cwd), limits. Returns { decision, rule, reason, findings }.
 */
export function classify(command, opts = {}) {
  let classifier;
  let findings;
  try {
    classifier = new Classifier({ ...opts, command });
    findings = () => classifier.findings;
    if (typeof command !== 'string') throw new TypeError('command is not a string');
    classifier.analyze(command, { depth: 0, cwd: typeof opts.cwd === 'string' && opts.cwd.startsWith('/') ? Lit(path.posix.normalize(opts.cwd).replace(/(?<=.)\/$/, '')) : Unknown({ hint: { cwd: true } }), options: [] });
    classifier.tick(); // an answer that came too late is no answer
  } catch (error) {
    if (error instanceof Budget) classifier.ask(`the check ran out of time (${error.reason})`, 'budget');
    else return { decision: 'DENY', rule: 'guard_error', reason: `the guard failed on this command (${error?.name ?? 'error'})`, findings: [...(findings?.() ?? []), { decision: 'DENY', rule: 'guard_error', reason: String(error?.message ?? error).slice(0, 200), detail: 'guard_error' }], error };
  }
  const all = findings();
  const worst = all.find(finding => finding.decision === 'DENY') ?? all.find(finding => finding.decision === 'ASK');
  return { decision: worst?.decision ?? 'ALLOW', rule: worst?.rule ?? null, reason: worst?.reason ?? null, findings: all };
}
