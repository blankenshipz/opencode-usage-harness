// Hard-deny classifier, layers L0 (input limits) and L1 (bash-subset parser).
//
// parseShell() turns a raw command into an AST whose words are lists of typed parts, so later
// layers never re-derive quoting or nesting from text. Two properties matter more than coverage:
//   - it never throws, and
//   - it never mis-parses silently. Anything outside the supported subset, and anything bash
//     itself would reject, becomes an explicit `Opaque` node that keeps the source text.
// Pure: no I/O, no dependencies.
//
// Result: { ok, ast, opaque: [{ reason, text }], reason, violation }
//   ok        true when the whole command was understood (no Opaque node anywhere)
//   reason    first opaque reason, or null
//   violation the L0 reason when the input was refused before parsing, else null
//
// Commands
//   List       { items: [{ node, op }] }            op: ';' | '&' | '\n' | ''
//   AndOr      { items: [node], ops: ['&&' | '||'] }
//   Pipeline   { commands, ops: ['|' | '|&'], negated, timed }
//   Simple     { assigns: [Assign], words: [Word], redirects: [Redirect] }
//   Subshell | Group  { body: List, redirects }
//   If         { clauses: [{ cond, body }], otherwise: List | null, redirects }
//   For        { name, words: [Word] | null, body, redirects }     null means "$@"
//   Select     same shape as For
//   ArithFor   { init, cond, step: Arith, body, redirects }
//   While      { until, cond, body, redirects }
//   Case       { word, items: [{ patterns: [Word], body: List, term }], redirects }
//   Function   { name, body }
//   Coproc     { name, command }
//   Cond       { items: [Word | CondOp{ op }], redirects }         [[ ... ]]
//   ArithCommand { arith: Arith, redirects }                       (( ... ))
//   Opaque     { reason, text }
// Pieces
//   Assign     { name, index: Word | null, append, value: Word | null, array: [Word | Assign] | null }
//   Redirect   { op, fd: number | '{var}' | null, dup, target: Word, heredoc: Heredoc | null }
//   Heredoc    { delimiter, quoted, stripTabs, terminated, body: Word }
//   Word       { parts, raw, assign? }   assign is set on `declare x=...` style arguments
// Word parts
//   Lit { value, escaped, bareDollar? }  SingleQuoted { value }  AnsiC { value }
//   DoubleQuoted { parts }  LocaleQuoted { parts }
//   Param { name, braced, length, indirect, prefixNames, index, op, arg, anchor, arg2 }
//   CmdSubst { body: List, backtick }  ProcSubst { direction, body: List }
//   Arith { parts, text }  Glob { kind: 'star'|'question'|'bracket'|'open', value }
//   Brace { items: [[part]] | null, range: { from, to, step, width, chars } | null }
//   Tilde { user }  Opaque { reason, text }

export const LIMITS = Object.freeze({
  maxBytes: 64 * 1024, // raw command size
  maxSteps: 400_000,   // parser work units; also bounds backtracking
  maxDepth: 64,        // structural nesting of any kind
  maxSubstDepth: 16,   // nested command/process substitutions
  maxMs: 200,          // wall-clock backstop
});

const RESERVED = new Set(['if', 'then', 'elif', 'else', 'fi', 'for', 'select', 'while', 'until', 'do', 'done',
  'case', 'esac', 'function', 'time', 'coproc', '{', '}', '!', '[[']);
const STRAY_RESERVED = new Set(['then', 'elif', 'else', 'fi', 'do', 'done', 'esac', '}']);
const DECLARATION = new Set(['declare', 'typeset', 'local', 'export', 'readonly']);
const COMPOUND_START = new Set(['{', 'if', 'for', 'select', 'while', 'until', 'case', '[[']);
const META = new Set([' ', '\t', '\n', ';', '&', '|', '<', '>', '(', ')']);
const isBlank = c => c === ' ' || c === '\t';

class ParseFail {
  constructor(reason, fatal = false) { this.reason = reason; this.fatal = fatal; }
}

// L0. Returns { reason } when the command must not be parsed, else null.
export function checkLimits(command, limits = LIMITS) {
  if (typeof command !== 'string') return { reason: 'not-a-string' };
  if (command.length > limits.maxBytes || Buffer.byteLength(command) > limits.maxBytes) return { reason: 'too-large' };
  if (command.includes('\0')) return { reason: 'nul-byte' };
  if (/[\x01-\x08\x0b-\x1f\x7f]/.test(command)) return { reason: 'control-character' };
  if (!command.isWellFormed()) return { reason: 'malformed-unicode' };
  return null;
}

// Decode the body of $'...' as bash does. The C-string result ends at the first NUL.
export function decodeAnsiC(body) {
  const bytes = [];
  const simple = { a: 7, b: 8, e: 27, E: 27, f: 12, n: 10, r: 13, t: 9, v: 11, '\\': 92, "'": 39, '"': 34, '?': 63 };
  const text = value => { for (const b of Buffer.from(value)) bytes.push(b); };
  let i = 0;
  const digits = (pattern, max) => {
    let out = '';
    while (out.length < max && i < body.length && pattern.test(body[i])) out += body[i++];
    return out;
  };
  while (i < body.length) {
    if (body[i] !== '\\' || i + 1 >= body.length) {
      const point = String.fromCodePoint(body.codePointAt(i));
      text(point);
      i += point.length;
      continue;
    }
    const c = body[i + 1];
    i += 2;
    if (Object.hasOwn(simple, c)) bytes.push(simple[c]);
    else if (/[0-7]/.test(c)) { i -= 1; bytes.push(parseInt(digits(/[0-7]/, 3), 8) & 255); }
    else if (c === 'x') {
      const wrapped = body[i] === '{';
      if (wrapped) i += 1;
      const hex = digits(/[0-9a-f]/i, wrapped ? Infinity : 2);
      if (!hex && !wrapped) { text('\\x'); continue; }
      if (wrapped && body[i] === '}') i += 1;
      bytes.push(hex ? parseInt(hex.slice(-2), 16) : 0); // \x{ without digits is NUL
    } else if (c === 'u' || c === 'U') {
      const hex = digits(/[0-9a-f]/i, c === 'u' ? 4 : 8);
      if (!hex) { text(`\\${c}`); continue; }
      const code = parseInt(hex, 16);
      text(code <= 0x10ffff ? String.fromCodePoint(code) : '\ufffd');
    } else if (c === 'c' && i < body.length) {
      if (body[i] === '\\' && body[i + 1] === '\\') i += 1;
      const target = String.fromCodePoint(body.codePointAt(i));
      i += target.length;
      const [first, ...rest] = Buffer.from(target); // case does not matter under & 31
      bytes.push(target === '?' ? 127 : first & 31, ...rest);
    } else { text('\\'); i -= 1; }
  }
  const nul = bytes.indexOf(0);
  return Buffer.from(nul < 0 ? bytes : bytes.slice(0, nul)).toString('utf8');
}

function pushLit(parts, value, escaped = false) {
  const last = parts.at(-1);
  if (last?.type === 'Lit' && last.escaped === escaped && !last.bareDollar) last.value += value;
  else parts.push({ type: 'Lit', value, escaped });
}
const opaquePart = (reason, text) => ({ type: 'Opaque', reason, text });

class Parser {
  constructor(src, shared) {
    this.src = src;
    this.i = 0;
    this.shared = shared;
    this.pending = [];        // heredocs waiting for the next newline
    this.outerPending = 0;    // heredocs waiting outside the current substitution
    this.heredocAt = -1;      // first heredoc operator inside the current substitution
    this.semicolonAt = -1;    // last `;` separator consumed
    this.notBrace = new Set(); // positions of `{` known not to start a brace expansion
  }

  fail(reason, fatal = false) { throw new ParseFail(reason, fatal); }
  tick() {
    const s = this.shared;
    s.steps += 1;
    if (s.steps > s.limits.maxSteps) this.fail('parse-budget', true);
    if ((s.steps & 1023) === 0 && performance.now() > s.deadline) this.fail('parse-time', true);
  }
  nested(run) {
    const s = this.shared;
    if (++s.depth > s.limits.maxDepth) { s.depth -= 1; this.fail('nesting-depth', true); }
    try { return run(); } finally { s.depth -= 1; }
  }
  at(text) { return this.src.startsWith(text, this.i); }
  match(sticky) {
    sticky.lastIndex = this.i;
    return sticky.exec(this.src);
  }

  // --- blanks, newlines, comments, heredoc bodies ---

  skipBlanks() {
    for (;;) {
      this.tick();
      if (isBlank(this.src[this.i])) this.i += 1;
      else if (this.at('\\\n')) this.i += 2;
      else break;
    }
    if (this.src[this.i] === '#') {
      const end = this.src.indexOf('\n', this.i);
      this.i = end < 0 ? this.src.length : end;
    }
  }
  skipNewlines() {
    for (;;) {
      this.skipBlanks();
      if (this.src[this.i] !== '\n') return;
      this.newline();
    }
  }
  newline() {
    if (this.outerPending) this.fail('heredoc-across-substitution');
    this.i += 1;
    const pending = this.pending;
    this.pending = [];
    for (const heredoc of pending) this.heredocBody(heredoc);
  }
  heredocBody(heredoc) {
    const lines = [];
    heredoc.terminated = false;
    while (this.i < this.src.length) {
      this.tick();
      let line = '';
      for (;;) {
        const end = this.src.indexOf('\n', this.i);
        line += this.src.slice(this.i, end < 0 ? undefined : end);
        this.i = end < 0 ? this.src.length : end + 1;
        // An unquoted body joins continuation lines before the delimiter is looked for.
        if (heredoc.quoted || end < 0 || /\\*$/.exec(line)[0].length % 2 === 0) break;
        line = line.slice(0, -1);
      }
      if (heredoc.stripTabs) line = line.replace(/^\t+/, '');
      if (line === heredoc.delimiter) { heredoc.terminated = true; break; }
      lines.push(line);
    }
    const text = lines.map(line => `${line}\n`).join('');
    heredoc.body = { type: 'Word', raw: text, parts: this.heredocParts(text, heredoc.quoted) };
  }
  heredocParts(text, quoted) {
    if (quoted) return text ? [{ type: 'SingleQuoted', value: text }] : [];
    const sub = new Parser(text, this.shared);
    try {
      return [{ type: 'DoubleQuoted', parts: this.nested(() => sub.readParts({ dq: true, heredoc: true, end: '' })) }];
    } catch (error) {
      if (!(error instanceof ParseFail) || error.fatal) throw error;
      return [opaquePart(error.reason, text)];
    }
  }

  // --- lists and pipelines ---

  // Top level of a command, backtick or heredoc-free string: one bad command makes the rest of the
  // text opaque but keeps the commands before it, which bash may already have run.
  program() {
    const items = [];
    while (this.i < this.src.length) {
      const start = this.i;
      try {
        this.skipNewlines();
        if (this.i >= this.src.length) break;
        const node = this.andOr();
        items.push({ node, op: this.separator() });
      } catch (error) {
        if (!(error instanceof ParseFail) || (error.fatal && this.shared.root !== this)) throw error;
        items.push({ node: { type: 'Opaque', reason: error.reason, text: this.src.slice(start) }, op: '' });
        break;
      }
    }
    for (const heredoc of this.pending) heredoc.body ??= { type: 'Word', raw: '', parts: [] };
    return { type: 'List', items };
  }
  separator() {
    this.skipBlanks();
    const c = this.src[this.i];
    if (c === undefined) return '';
    if (c === '\n') return '\n';
    if (c === ';' && !';&'.includes(this.src[this.i + 1] || ' ')) { this.i += 1; return ';'; }
    if (c === '&') { this.i += 1; return '&'; }
    return this.fail('unexpected-token');
  }
  // List inside a construct; stops before `)`, a case terminator, or one of the stop words.
  list(stop, allowEmpty = false) {
    const items = [];
    for (;;) {
      this.skipNewlines();
      const c = this.src[this.i];
      if (c === undefined || c === ')' || this.at(';;') || this.at(';&')) break;
      if (stop && stop.includes(this.reserved())) break;
      const node = this.andOr();
      this.skipBlanks();
      const next = this.src[this.i];
      if (next === '\n') { items.push({ node, op: '\n' }); continue; }
      if (next === '&' || (next === ';' && !this.at(';;') && !this.at(';&'))) {
        if (next === ';') this.semicolonAt = this.i;
        this.i += 1;
        items.push({ node, op: next });
        continue;
      }
      items.push({ node, op: '' });
      break;
    }
    if (!items.length && !allowEmpty) this.fail('empty-list');
    return { type: 'List', items };
  }
  expect(word) {
    if (this.reserved() !== word) this.fail(`expected-${word}`);
    this.i = this.reservedEnd;
  }
  andOr() {
    const items = [this.pipeline()];
    const ops = [];
    for (;;) {
      this.skipBlanks();
      if (!this.at('&&') && !this.at('||')) break;
      ops.push(this.src.slice(this.i, this.i + 2));
      this.i += 2;
      this.skipNewlines();
      items.push(this.pipeline());
    }
    return ops.length ? { type: 'AndOr', items, ops } : items[0];
  }
  pipeline() {
    let negated = false, timed = false;
    for (;;) {
      this.skipBlanks();
      const word = this.reserved();
      if (word === '!') { negated = !negated; this.i = this.reservedEnd; continue; }
      if (word === 'time') {
        const option = /time[ \t]+-(\S*)/y;
        const found = this.match(option);
        if (found && found[1] !== 'p' && found[1] !== '-') break; // /usr/bin/time -v ...
        timed = true;
        this.i = this.reservedEnd;
        const flag = this.match(/[ \t]+(?:-p(?=[\s;&|]|$)(?:[ \t]+--(?=[\s;&|]|$))?|--(?=[\s;&|]|$))/y);
        if (flag) this.i += flag[0].length;
        continue;
      }
      break;
    }
    const commands = [], ops = [];
    if ((timed || negated) && (this.i >= this.src.length || '\n;)&'.includes(this.src[this.i]))) {
      commands.push({ type: 'Simple', assigns: [], words: [], redirects: [] });
    } else {
      for (;;) {
        commands.push(this.command());
        this.skipBlanks();
        if (this.src[this.i] !== '|' || this.at('||')) break;
        const op = this.at('|&') ? '|&' : '|';
        ops.push(op);
        this.i += op.length;
        this.skipNewlines();
        this.skipBlanks();
        if (this.reserved() === '!') this.fail('syntax'); // bash: `!` only starts a pipeline
      }
    }
    if (commands.length === 1 && !negated && !timed) return commands[0];
    return { type: 'Pipeline', commands, ops, negated, timed };
  }

  // --- commands ---

  // The reserved word at the cursor, or null. Sets reservedEnd.
  reserved() {
    const found = this.match(/[a-z]+|[{}!]|\[\[/y);
    if (!found) return null;
    const end = this.i + found[0].length;
    const next = this.src[end];
    if (next === '\\' && this.src[end + 1] === '\n') {
      const after = this.src[end + 2];
      if (after !== undefined && !META.has(after)
        && [...RESERVED].some(word => word !== found[0] && word.startsWith(found[0] + after))) this.fail('continuation-in-keyword');
      if (after !== undefined && !META.has(after)) return null;
    } else if (next !== undefined && !META.has(next)) return null;
    if (!RESERVED.has(found[0])) return null;
    this.reservedEnd = end;
    return found[0];
  }
  command() {
    this.tick();
    const word = this.reserved();
    if ((word && STRAY_RESERVED.has(word)) || this.match(/(?:in|\]\])(?=[\s;&|<>()]|$)/y)) this.fail('unexpected-reserved-word');
    if (word === 'function') return this.nested(() => this.functionKeyword());
    if (word === 'coproc') return this.nested(() => this.coproc());
    return this.compound() ?? this.simple();
  }
  compound() {
    const word = this.reserved();
    if (this.src[this.i] !== '(' && !COMPOUND_START.has(word)) return null;
    return this.nested(() => {
      const node = this.src[this.i] === '(' ? this.paren() : this.compoundBody(word);
      node.redirects = [];
      for (;;) {
        this.skipBlanks();
        const redirect = this.redirect();
        if (!redirect) return node;
        node.redirects.push(redirect);
      }
    });
  }
  paren() {
    if (this.at('((')) {
      const arith = this.tryArith(2);
      if (arith) return { type: 'ArithCommand', arith };
    }
    this.i += 1;
    const body = this.list(null);
    if (this.src[this.i] !== ')') this.fail('unterminated-subshell');
    this.i += 1;
    return { type: 'Subshell', body };
  }
  compoundBody(word) {
    this.i = this.reservedEnd;
    if (word === '{') {
      const body = this.list(['}']);
      this.expect('}');
      return { type: 'Group', body };
    }
    if (word === 'if') {
      const clauses = [];
      let otherwise = null;
      for (;;) {
        const cond = this.list(['then']);
        this.expect('then');
        clauses.push({ cond, body: this.list(['elif', 'else', 'fi']) });
        const next = this.reserved();
        if (next === 'elif') { this.i = this.reservedEnd; continue; }
        if (next === 'else') { this.i = this.reservedEnd; otherwise = this.list(['fi']); }
        this.expect('fi');
        return { type: 'If', clauses, otherwise };
      }
    }
    if (word === 'while' || word === 'until') {
      const cond = this.list(['do']);
      return { type: 'While', until: word === 'until', cond, body: this.doGroup() };
    }
    if (word === 'case') return this.caseCommand();
    if (word === '[[') return this.condCommand();
    return this.forCommand(word);
  }
  doGroup() {
    this.expect('do');
    const body = this.list(['done']);
    this.expect('done');
    return body;
  }
  loopBody() {
    if (this.reserved() === '{') {
      this.i = this.reservedEnd;
      const body = this.list(['}']);
      this.expect('}');
      return body;
    }
    return this.doGroup();
  }
  forCommand(word) {
    this.skipBlanks();
    if (word === 'for' && this.at('((')) {
      this.i += 2;
      const pieces = [];
      for (;;) {
        pieces.push(this.arithUntil(';)'));
        if (this.src[this.i] === ';') { this.i += 1; continue; }
        break;
      }
      if (!this.at('))') || pieces.length !== 3) this.fail('arithmetic-for');
      this.i += 2;
      this.skipBlanks();
      if (this.src[this.i] === ';') this.i += 1;
      this.skipNewlines();
      return { type: 'ArithFor', init: pieces[0], cond: pieces[1], step: pieces[2], body: this.loopBody() };
    }
    const name = this.match(/[A-Za-z_]\w*(?=[\s;]|$)/y)?.[0];
    if (!name) this.fail('for-name');
    this.i += name.length;
    this.skipBlanks();
    let words = null;
    let separated = false;
    if (this.src[this.i] === ';') { this.i += 1; separated = true; }
    this.skipNewlines();
    if (!separated && this.match(/in(?=[\s;&|<>()]|$)/y)) {
      this.i += 2;
      words = [];
      for (;;) {
        this.skipBlanks();
        const c = this.src[this.i];
        if (c === ';' || c === '\n') break;
        if (c === undefined) this.fail('for-list');
        words.push(this.word({ brace: true, glob: true, tilde: true }));
      }
      if (this.src[this.i] === ';') { this.semicolonAt = this.i; this.i += 1; }
      this.skipNewlines();
    }
    return { type: word === 'for' ? 'For' : 'Select', name, words, body: this.loopBody() };
  }
  caseCommand() {
    this.skipBlanks();
    const word = this.word({ tilde: true });
    this.skipNewlines();
    if (!this.match(/in(?=\s)/y)) this.fail('case-in');
    this.i += 2;
    const items = [];
    for (;;) {
      this.skipNewlines();
      if (this.reserved() === 'esac') break;
      if (this.src[this.i] === '(') { this.i += 1; this.skipBlanks(); }
      const patterns = [];
      for (;;) {
        this.skipBlanks();
        patterns.push(this.word({ glob: true, tilde: true }));
        this.skipBlanks();
        if (this.src[this.i] !== '|') break;
        this.i += 1;
      }
      if (this.src[this.i] !== ')') this.fail('case-pattern');
      this.i += 1;
      const body = this.list(['esac'], true);
      const term = [';;&', ';;', ';&'].find(op => this.at(op)) ?? '';
      if (term) this.semicolonAt = this.i;
      this.i += term.length;
      items.push({ patterns, body, term });
      if (!term) break;
    }
    this.expect('esac');
    return { type: 'Case', word, items };
  }
  condCommand() {
    const items = [];
    let pattern = false;
    for (;;) {
      this.skipBlanks();
      const c = this.src[this.i];
      if (c === undefined) this.fail('unterminated-condition');
      if (c === '\n') {
        if (this.pending.length || this.outerPending) this.fail('heredoc-in-condition');
        this.i += 1;
        continue;
      }
      if (!pattern) {
        const op = ['&&', '||', '(', ')', '<', '>'].find(text => this.at(text));
        if (op && !this.at('<(') && !this.at('>(')) {
          this.i += op.length;
          items.push({ type: 'CondOp', op });
          continue;
        }
      }
      const word = this.word({ glob: true, tilde: true, pattern });
      if (!pattern && word.raw === ']]') return { type: 'Cond', items };
      pattern = !pattern && ['=~', '==', '=', '!='].includes(word.raw);
      items.push(pattern ? { type: 'CondOp', op: word.raw } : word);
    }
  }
  functionKeyword() {
    this.i = this.reservedEnd;
    this.skipBlanks();
    const name = this.match(/[^\s;&|<>()$`"'\\{}*?[\]~#=]+/y)?.[0];
    if (!name) this.fail('function-name');
    this.i += name.length;
    this.skipBlanks();
    const parens = this.match(/\([ \t]*\)/y);
    if (parens) this.i += parens[0].length;
    return this.functionBody(name);
  }
  functionBody(name) {
    this.skipNewlines();
    const body = this.compound();
    if (!body) this.fail('function-body');
    return { type: 'Function', name, body };
  }
  coproc() {
    this.i = this.reservedEnd;
    this.skipBlanks();
    const start = this.i;
    const name = this.match(/[A-Za-z_]\w*(?=[ \t])/y)?.[0];
    if (name && !this.reserved()) {
      this.i += name.length;
      this.skipBlanks();
      const command = this.compound();
      if (command) return { type: 'Coproc', name, command };
      this.i = start;
    }
    return { type: 'Coproc', name: 'COPROC', command: this.command() };
  }

  simple() {
    const node = { type: 'Simple', assigns: [], words: [], redirects: [] };
    let declares = false;
    for (;;) {
      this.skipBlanks();
      const redirect = this.redirect();
      if (redirect) { node.redirects.push(redirect); continue; }
      const c = this.src[this.i];
      if (c === undefined || (META.has(c) && !this.at('<(') && !this.at('>('))) {
        if (c === '(' && node.words.length === 1 && !node.assigns.length && !node.redirects.length) {
          const name = node.words[0].raw;
          const parens = this.match(/\([ \t]*\)/y);
          if (!parens || !/^[^\s;&|<>()$`"'\\{}*?[\]~#=]+$/.test(name)) this.fail('unexpected-parenthesis');
          this.i += parens[0].length;
          return this.nested(() => this.functionBody(name));
        }
        if (c === '(') this.fail('unexpected-parenthesis');
        break;
      }
      if (!node.words.length) {
        const assign = this.assignment();
        if (assign) { node.assigns.push(assign); continue; }
      } else if (declares) {
        const start = this.i;
        const assign = this.assignment();
        if (assign) {
          const raw = this.src.slice(start, this.i);
          if (assign.array || assign.index) {
            node.words.push({ type: 'Word', raw, assign, parts: [opaquePart('compound-assignment', raw)] });
            continue;
          }
          this.i = start;
          const word = this.word({ brace: true, glob: true, tilde: true });
          // `declare x={a,b}` is brace-expanded into two arguments, so it is not one assignment.
          if (!word.parts.some(part => part.type === 'Brace')) word.assign = assign;
          node.words.push(word);
          continue;
        }
      }
      const word = this.word({ brace: true, glob: true, tilde: true });
      if (DECLARATION.has(staticText(word))) declares = true;
      node.words.push(word);
    }
    if (!node.words.length && !node.assigns.length && !node.redirects.length) this.fail('empty-command');
    return node;
  }
  // `name=`, `name+=` or `name[subscript]=` at the cursor; null (cursor unmoved) when not one.
  assignment() {
    const start = this.i;
    const name = this.match(/[A-Za-z_]\w*/y)?.[0];
    if (!name) return null;
    this.i += name.length;
    let index = null;
    if (this.src[this.i] === '[') {
      this.i += 1;
      index = this.partsWord({ end: ']', subscript: true });
      if (this.src[this.i] !== ']') { this.i = start; return null; }
      this.i += 1;
    }
    const operator = this.match(/\+?=/y)?.[0];
    if (!operator) {
      if (this.match(/\\\n(?:\\\n|\w)*(?:\[|\+?=)/y)) this.fail('continuation-in-assignment');
      this.i = start;
      return null;
    }
    this.i += operator.length;
    const assign = { type: 'Assign', name, index, append: operator === '+=', value: null, array: null };
    if (this.src[this.i] === '(' && !index) assign.array = this.nested(() => this.arrayLiteral());
    else assign.value = this.word({ tilde: 'assign', empty: true, glob: true });
    return assign;
  }
  arrayLiteral() {
    this.i += 1;
    const items = [];
    for (;;) {
      this.skipBlanks();
      const c = this.src[this.i];
      if (c === '\n') {
        if (this.pending.length || this.outerPending) this.fail('heredoc-in-array');
        this.i += 1;
        continue;
      }
      if (c === ')') { this.i += 1; return items; }
      if (c === '[') {
        const start = this.i;
        this.i += 1;
        const index = this.partsWord({ end: ']', subscript: true });
        const operator = this.match(/\]\+?=/y)?.[0];
        if (operator) {
          this.i += operator.length;
          items.push({ type: 'Assign', name: null, index, append: operator.length === 3, array: null,
            value: this.word({ tilde: 'assign', empty: true, glob: true }) });
          continue;
        }
        this.i = start;
      }
      items.push(this.word({ brace: true, glob: true, tilde: true }));
    }
  }

  redirect() {
    const start = this.i;
    let fd = null;
    const prefix = this.match(/(?:\d+|\{[A-Za-z_]\w*\})(?=[<>])(?![<>]\()/y);
    if (prefix) {
      fd = prefix[0][0] === '{' ? prefix[0] : Number(prefix[0]);
      this.i += prefix[0].length;
    }
    const op = this.match(/<<<|<<-|<<|<&|<>|<(?!\()|>>|>\||>&|>(?!\()|&>>|&>/y)?.[0];
    if (!op || (fd !== null && op[0] === '&')) { this.i = start; return null; }
    this.i += op.length;
    if (this.at('\\\n') && '<>&|'.includes(this.src[this.i + 2] || ' ')) this.fail('continuation-in-operator');
    this.skipBlanks();
    const target = this.word({ brace: op !== '<<<', glob: true, tilde: true });
    const node = { type: 'Redirect', op, fd, dup: false, target, heredoc: null };
    if (op === '<&' || op === '>&') node.dup = /^(\d+-?|-)$/.test(staticText(target) ?? '');
    if (op === '<<' || op === '<<-') {
      const delimiter = staticText(target, { globs: true });
      if (delimiter === null || delimiter.includes('\n')) this.fail('heredoc-delimiter');
      node.heredoc = { type: 'Heredoc', delimiter, stripTabs: op === '<<-', terminated: false, body: null,
        quoted: target.parts.some(part => !['Glob'].includes(part.type) && !(part.type === 'Lit' && !part.escaped)) };
      this.pending.push(node.heredoc);
      if (this.heredocAt < 0) this.heredocAt = start;
    }
    return node;
  }

  // --- words ---

  word(options) {
    const start = this.i;
    const parts = this.readParts({ ...options, word: true });
    if (this.i === start && !options.empty) this.fail('expected-word');
    return { type: 'Word', raw: this.src.slice(start, this.i), parts };
  }
  partsWord(options) {
    const start = this.i;
    const parts = this.nested(() => this.readParts(options));
    return { type: 'Word', raw: this.src.slice(start, this.i), parts };
  }

  // One word grammar for every context. Stops (without consuming) at a terminator:
  //   word       unquoted shell metacharacters end it
  //   end        characters that end it
  //   dq         double-quote rules; heredoc: the same but `"` is ordinary
  //   arg        inside ${...}; quotes: single quotes quote there even under dq
  //   arith      balanced parentheses; subscript: balanced brackets
  //   brace, glob, tilde   enable those unquoted expansions; tilde 'assign' also after `:`
  //   pattern    right side of a [[ ]] match: parentheses and `|` are ordinary
  readParts(o) {
    const parts = [];
    const { src } = this;
    const start = this.i;
    const unquoted = !o.dq && !o.arith && !o.subscript;
    let depth = 0;
    let assignLike = o.tilde === 'assign';
    let tildeAt = o.tilde && unquoted ? start : -1;
    if (o.tilde === true && o.word && !o.item) {
      const lead = this.match(/[A-Za-z_]\w*=/y);
      if (lead) { assignLike = true; tildeAt = start + lead[0].length; if (src[start] === '~') tildeAt = start; }
    }
    for (;;) {
      this.tick();
      const c = src[this.i];
      if (c === undefined) {
        if (!o.word && !o.heredoc) this.fail('unterminated');
        break;
      }
      if (c === '\\') {
        const next = src[this.i + 1];
        if (next === '\n') { if (tildeAt === this.i) tildeAt += 2; this.i += 2; continue; }
        if (next === undefined) { pushLit(parts, '\\', true); this.i += 1; continue; }
        const special = o.heredoc && !o.arg ? '$`\\' : o.arg ? '$`"\\}' : '$`"\\';
        if (!(o.dq || o.arith || o.subscript) || o.quotes || special.includes(next)) {
          const point = String.fromCodePoint(src.codePointAt(this.i + 1));
          pushLit(parts, point, true);
          this.i += 1 + point.length;
        } else { pushLit(parts, '\\', true); this.i += 1; }
        continue;
      }
      if (o.word && META.has(c)) {
        if ((c === '<' || c === '>') && src[this.i + 1] === '(') { parts.push(this.procSubst()); continue; }
        if (!o.pattern) break;
        if (c === '(') depth += 1;
        else if (c === ')') { if (!depth) break; depth -= 1; }
        else if (c !== '|' && !depth) break;
        if (c === '\n') this.fail('newline-in-pattern');
        pushLit(parts, c);
        this.i += 1;
        continue;
      }
      if (o.arith || o.subscript) {
        const [open, close] = o.arith ? '()' : '[]';
        if (c === "'") this.fail('quote-in-arithmetic');
        if (c === '\n' && (this.pending.length || this.outerPending)) this.fail('heredoc-in-arithmetic');
        if (c === open) depth += 1;
        if (c === close && depth) { depth -= 1; pushLit(parts, c); this.i += 1; continue; }
      }
      // Inside ${...} bash pairs the parentheses of <( and >(, even in double quotes.
      if (o.arg && (c === '<' || c === '>') && src[this.i + 1] === '(') this.fail('process-substitution-in-expansion');
      if (o.end?.includes(c) && !depth) break;
      if (c === "'" && (!o.dq || o.quotes)) { parts.push(this.singleQuoted()); continue; }
      if (c === '"' && (!o.dq || o.arg)) { this.i += 1; parts.push(this.doubleQuoted('DoubleQuoted')); continue; }
      if (c === '`') { parts.push(this.backtick(o.dq && !o.heredoc)); continue; }
      if (c === '$') { this.dollar(parts, o); continue; }
      if (unquoted) {
        if (c === '~' && parts.length && parts.every(part => part.type === 'Brace')) {
          parts.push(opaquePart('tilde-after-brace', '~')); // {,x}~ is ~ in one of the results
          this.i += 1;
          continue;
        }
        if (c === '~' && this.i === tildeAt && this.tilde(parts, o, assignLike)) continue;
        if (assignLike && c === ':') tildeAt = this.i + 1;
        if (o.glob && (c === '*' || c === '?')) {
          parts.push({ type: 'Glob', kind: c === '*' ? 'star' : 'question', value: c });
          this.i += 1;
          continue;
        }
        if (o.glob && c === '[') {
          const simple = this.match(/\[[!^]?\]?(?:\[:\w+:\]|[^\]\s'"\\$`;&|<>(){}[/,])+\]/y);
          parts.push(simple ? { type: 'Glob', kind: 'bracket', value: simple[0] } : { type: 'Glob', kind: 'open', value: '[' });
          this.i += simple ? simple[0].length : 1;
          continue;
        }
        if (o.brace && c === '{') { this.brace(parts, o, parts.length === 0); continue; }
      }
      const run = this.match(o.end?.includes('/') ? /[A-Za-z0-9_.-]+/y : /[A-Za-z0-9_./-]+/y)?.[0] ?? String.fromCodePoint(src.codePointAt(this.i));
      pushLit(parts, run);
      this.i += run.length;
    }
    // Bash expands the tilde of name=~/{a,b} for no argument, or only for some.
    if (o.word && o.brace && assignLike && parts.some(p => p.type === 'Brace') && parts.some(p => p.type === 'Tilde')) {
      parts.push(opaquePart('tilde-with-brace', src.slice(start, this.i)));
    }
    return unquoted ? this.finishParts(parts) : parts;
  }
  finishParts(parts) {
    const out = [];
    parts.forEach((part, index) => {
      // `[` with no later unquoted `]` is an ordinary character (as in the `[` command).
      if (part.type === 'Glob' && part.kind === 'open'
        && !parts.slice(index + 1).some(later => (later.type === 'Lit' && !later.escaped && later.value.includes(']'))
          || (later.type === 'Glob' && later.value.includes(']')) || later.type === 'Brace' || later.type === 'Param' || later.type === 'CmdSubst')) {
        pushLit(out, '[');
        return;
      }
      if (part.type === 'Lit' && !part.bareDollar) { pushLit(out, part.value, part.escaped); return; }
      out.push(part);
      // Brace expansion is textual and runs first: $x{a,b} means $xa $xb.
      const next = parts[index + 1];
      if (part.type === 'Param' && !part.braced && /^[A-Za-z_]/.test(part.name) && next?.type === 'Brace'
        && !next.items?.every(item => item[0] && !(item[0].type === 'Lit' && !item[0].escaped && /^\w/.test(item[0].value)) && item[0].type !== 'Brace')) {
        out.push(opaquePart('variable-before-brace', `$${part.name}{`));
      }
    });
    return out;
  }

  tilde(parts, o, assignLike) {
    const found = this.match(assignLike ? /~([\w.+-]*)(?=[/:\s;&|<>()},]|$)/y : /~([\w.+-]*)(?=[/\s;&|<>()},]|$)/y);
    const next = src => src[this.i + (found?.[0].length ?? 0)];
    if (found && (next(this.src) !== '}' && next(this.src) !== ',' || o.end?.includes(next(this.src)))) {
      parts.push({ type: 'Tilde', user: found[1] });
      this.i += found[0].length;
      return true;
    }
    if (this.match(/~[\w.+-]*\{/y)) {
      parts.push(opaquePart('tilde-before-brace', '~'));
      this.i += 1;
      return true;
    }
    return false;
  }
  brace(parts, o, atStart) {
    const start = this.i;
    const literal = () => { this.notBrace.add(start); this.i = start + 1; pushLit(parts, '{'); };
    if (this.notBrace.has(start)) return literal();
    this.i += 1;
    const items = [];
    for (;;) {
      const item = this.nested(() => this.readParts({ ...o, item: true, end: ',}', tilde: atStart }));
      const c = this.src[this.i];
      if (c !== ',' && c !== '}') return literal();
      if (this.bareDollarEnd === this.i) this.fail('dollar-before-brace-end'); // {$,x}HOME
      items.push(item);
      this.i += 1;
      if (c === '}') break;
    }
    const next = this.src[this.i];
    if (items.length === 1) {
      const raw = this.src.slice(start + 1, this.i - 1);
      const numeric = /^([+-]?\d+)\.\.([+-]?\d+)(?:\.\.([+-]?\d+))?$/.exec(raw);
      const letters = /^([A-Za-z])\.\.([A-Za-z])(?:\.\.([+-]?\d+))?$/.exec(raw);
      if (numeric) {
        const width = [numeric[1], numeric[2]].some(text => /^[+-]?0\d/.test(text)) ? Math.max(numeric[1].length, numeric[2].length) : 0;
        parts.push({ type: 'Brace', items: null, range: { from: Number(numeric[1]), to: Number(numeric[2]), step: Number(numeric[3] ?? 1), width, chars: false } });
      } else if (letters) {
        const [from, to] = [letters[1].charCodeAt(0), letters[2].charCodeAt(0)];
        if ((from < 91) !== (to < 91)) parts.push(opaquePart('mixed-case-range', this.src.slice(start, this.i)));
        else parts.push({ type: 'Brace', items: null, range: { from, to, step: Number(letters[3] ?? 1), width: 0, chars: true } });
      } else literal();
      return undefined;
    }
    parts.push({ type: 'Brace', items, range: null });
    const joins = next !== undefined && !META.has(next) && !(o.end ?? '').includes(next);
    for (const item of items) {
      const last = item.at(-1);
      if (!last || !joins) continue;
      if ((last.type === 'Tilde' && next !== '/') || (last.type === 'Param' && !last.braced && /^[A-Za-z_]/.test(last.name) && /[\w{]/.test(next))) {
        parts.push(opaquePart('text-joins-across-brace', this.src.slice(start, this.i + 1)));
        break;
      }
    }
    return undefined;
  }

  quotedNewline(start) {
    if ((this.pending.length || this.outerPending) && this.src.slice(start, this.i).includes('\n')) this.fail('heredoc-across-quote');
  }
  singleQuoted() {
    const start = this.i;
    const end = this.src.indexOf("'", start + 1);
    if (end < 0) this.fail('unterminated-quote');
    this.i = end + 1;
    this.quotedNewline(start);
    return { type: 'SingleQuoted', value: this.src.slice(start + 1, end) };
  }
  doubleQuoted(type) {
    const start = this.i;
    const parts = this.nested(() => this.readParts({ dq: true, end: '"' }));
    this.i += 1;
    this.quotedNewline(start);
    return { type, parts };
  }
  ansiC() {
    const start = this.i;
    let end = start + 2;
    while (end < this.src.length && this.src[end] !== "'") end += this.src[end] === '\\' ? 2 : 1;
    if (end >= this.src.length) this.fail('unterminated-quote');
    this.i = end + 1;
    this.quotedNewline(start);
    return { type: 'AnsiC', value: decodeAnsiC(this.src.slice(start + 2, end)) };
  }
  backtick(inDoubleQuotes) {
    let end = this.i + 1;
    while (end < this.src.length && this.src[end] !== '`') end += this.src[end] === '\\' ? 2 : 1;
    if (end >= this.src.length) this.fail('unterminated-backtick');
    const raw = this.src.slice(this.i + 1, end);
    const start = this.i;
    this.i = end + 1;
    this.quotedNewline(start);
    const text = raw.replace(inDoubleQuotes ? /\\([$`\\"])/g : /\\([$`\\])/g, '$1');
    return { type: 'CmdSubst', backtick: true, body: this.substitution(() => new Parser(text, this.shared).program()) };
  }
  substitution(run) {
    const s = this.shared;
    if (s.substDepth + 1 > s.limits.maxSubstDepth) this.fail('substitution-depth', true);
    s.substDepth += 1;
    try { return this.nested(run); } finally { s.substDepth -= 1; }
  }
  parenBody() {
    const outer = this.pending;
    const outerCount = this.outerPending;
    const outerHeredoc = this.heredocAt;
    this.pending = [];
    this.outerPending = outerCount + outer.length;
    this.heredocAt = -1;
    try {
      const body = this.substitution(() => this.list(null, true));
      if (this.src[this.i] !== ')') this.fail('unterminated-substitution');
      if (this.pending.length) this.fail('heredoc-across-substitution');
      // bash 5.2 drops the first `;` after a heredoc inside $(...): `rm a; b` there runs `rm a b`.
      if (this.heredocAt >= 0 && this.semicolonAt > this.heredocAt) this.fail('separator-after-heredoc-in-substitution');
      this.i += 1;
      return body;
    } finally {
      if (outerHeredoc >= 0) this.heredocAt = outerHeredoc;
      this.pending = outer;
      this.outerPending = outerCount;
    }
  }
  procSubst() {
    const direction = this.src[this.i];
    this.i += 2;
    return { type: 'ProcSubst', direction, body: this.parenBody() };
  }

  // `((`-style arithmetic at the cursor, or null (cursor unmoved): bash falls back to a nested
  // subshell when the matching `)` is not followed by another one.
  tryArith(skip) {
    const start = this.i;
    const pending = this.pending;
    try {
      this.i += skip;
      const arith = this.arithUntil(')');
      if (this.at('))')) { this.i += 2; return arith; }
    } catch (error) {
      if (!(error instanceof ParseFail) || error.fatal) throw error;
    }
    this.pending = pending;
    this.i = start;
    return null;
  }
  arithUntil(end) {
    const start = this.i;
    const parts = this.nested(() => this.readParts({ arith: true, end }));
    return { type: 'Arith', parts, text: this.src.slice(start, this.i) };
  }

  dollar(parts, o) {
    const { src } = this;
    const next = src[this.i + 1];
    if (next === '(') {
      if (src[this.i + 2] === '(') {
        const arith = this.tryArith(3);
        if (arith) { parts.push(arith); return; }
      }
      this.i += 2;
      parts.push({ type: 'CmdSubst', backtick: false, body: this.parenBody() });
      return;
    }
    if (next === '[') {
      const start = this.i;
      this.i += 2;
      const inner = this.nested(() => this.readParts({ subscript: true, end: ']' }));
      this.i += 1;
      parts.push({ type: 'Arith', parts: inner, text: src.slice(start + 2, this.i - 1) });
      return;
    }
    if (next === '{') { parts.push(this.nested(() => this.bracedParam(o))); return; }
    const quotesOpen = !o.dq || o.arg;
    if (quotesOpen && (next === "'" || next === '"')) {
      if (o.dq || o.arith || o.subscript) this.fail('dollar-quote-in-expansion');
      if (next === "'") parts.push(this.ansiC());
      else { this.i += 2; parts.push(this.doubleQuoted('LocaleQuoted')); }
      return;
    }
    if (next === '\\' && src[this.i + 2] === '\n') this.fail('continuation-after-dollar');
    this.i += 1;
    const name = this.match(/[A-Za-z_]\w*|[0-9@*#?$!-]/y)?.[0];
    if (!name) { parts.push({ type: 'Lit', value: '$', escaped: false, bareDollar: !o.dq }); this.bareDollarEnd = this.i; return; }
    this.i += name.length;
    if (/^[A-Za-z_]/.test(name) && this.at('\\\n') && /\w/.test(src[this.i + 2] ?? '')) this.fail('continuation-in-name');
    parts.push(param({ name }));
  }
  bracedParam(o) {
    this.i += 2;
    const { src } = this;
    if (/[\s|]/.test(src[this.i] ?? '')) this.fail('function-substitution');
    const node = param({ braced: true });
    const lengthForm = this.match(/#(?=(?:[A-Za-z_]\w*|\d+|[@*#?$!-])(?:\}|\[))/y);
    if (lengthForm) { node.length = true; this.i += 1; }
    else if (this.match(/!(?=[A-Za-z_0-9@*#?])/y)) { node.indirect = true; this.i += 1; }
    node.name = this.match(/[A-Za-z_]\w*|\d+|[@*#?$!-]/y)?.[0];
    if (!node.name) this.fail('bad-substitution');
    this.i += node.name.length;
    if (src[this.i] === '[') {
      this.i += 1;
      const whole = this.match(/[@*](?=\])/y);
      if (whole) { node.index = whole[0]; this.i += 1; }
      else node.index = this.partsWord({ subscript: true, end: ']' });
      this.i += 1;
    }
    if (node.indirect && this.match(/[@*]\}/y)) { node.prefixNames = true; this.i += 2; return node; }
    if (src[this.i] === '}') { this.i += 1; return node; }
    if (node.length) this.fail('bad-substitution');
    node.op = this.match(/:?[-=?+]|##?|%%?|\/\/?|\^\^?|,,?|@|:/y)?.[0] ?? null;
    if (!node.op) this.fail('bad-substitution');
    this.i += node.op.length;
    if (node.op === '@') {
      node.arg = this.match(/[A-Za-z]/y)?.[0] ?? this.fail('bad-substitution');
      this.i += 1;
    } else if (node.op === ':') {
      node.arg = this.arithUntil(':}');
      if (node.arg.text.includes('?')) this.fail('ternary-in-substring');
      if (src[this.i] === ':') { this.i += 1; node.arg2 = this.arithUntil('}'); }
    } else {
      const inQuotes = Boolean(o.dq);
      const trims = /^[#%^,]/.test(node.op);
      const replaces = node.op[0] === '/';
      if (replaces) {
        const anchor = this.match(/[#%]/y)?.[0];
        if (anchor && node.op === '/') { node.anchor = anchor; this.i += 1; }
      }
      const context = { arg: true, dq: inQuotes, glob: true, quotes: inQuotes && (trims || replaces),
        tilde: !inQuotes };
      node.arg = this.partsWord({ ...context, end: replaces ? '/}' : '}' });
      // Quote handling of "${x/'a'/b}" differs between bash versions.
      if (replaces && inQuotes && node.arg.raw.includes("'")) this.fail('quote-in-quoted-pattern');
      if (replaces && src[this.i] === '/') {
        this.i += 1;
        node.arg2 = this.partsWord({ ...context, quotes: false, end: '}' });
        if (inQuotes && node.arg2.raw.includes("'")) this.fail('quote-in-quoted-pattern');
      }
    }
    if (src[this.i] !== '}') this.fail('bad-substitution');
    this.i += 1;
    return node;
  }
}

function param(fields) {
  return { type: 'Param', name: null, braced: false, length: false, indirect: false, prefixNames: false,
    index: null, op: null, arg: null, anchor: null, arg2: null, ...fields };
}

const opaqueList = (reason, text) => ({ type: 'List', items: [{ node: { type: 'Opaque', reason, text }, op: '' }] });

// Commands whose meaning does not depend on bash-only syntax or expansion rules.
function isPortable(ast) {
  let portable = true;
  const plain = new Set(['List', 'AndOr', 'Pipeline', 'Simple', 'Word', 'Lit', 'SingleQuoted', 'DoubleQuoted', 'Redirect']);
  walk(ast, node => { if (!plain.has(node.type) || node.op === '<<<' || node.op === '|&' || node.op?.startsWith?.('&>')) portable = false; });
  return portable;
}

/** Parse a raw shell command. Never throws. opts: { limits, shell } */
export function parseShell(command, opts = {}) {
  const limits = { ...LIMITS, ...opts.limits };
  const result = (ast, violation = null) => {
    const opaque = collectOpaque(ast);
    return { ok: opaque.length === 0, ast, opaque, reason: opaque[0]?.reason ?? null, violation };
  };
  const refused = checkLimits(command, limits);
  if (refused) return result(opaqueList(refused.reason, typeof command === 'string' ? command : ''), refused.reason);
  const shared = { limits, steps: 0, depth: 0, substDepth: 0, deadline: performance.now() + limits.maxMs, root: null };
  let ast;
  try {
    const parser = new Parser(command, shared);
    shared.root = parser;
    ast = parser.program();
  } catch (error) {
    ast = opaqueList(error instanceof ParseFail ? error.reason : 'internal-error', command);
  }
  const shell = String(opts.shell ?? 'bash').split('/').at(-1);
  if (shell !== 'bash' && !isPortable(ast)) ast.items.push({ node: { type: 'Opaque', reason: 'shell-dialect', text: command }, op: '' });
  return result(ast);
}

// --- AST helpers ---

/** Visit every typed node, including those inside substitutions. Return false to skip children. */
export function walk(node, visit) {
  if (Array.isArray(node)) { for (const item of node) walk(item, visit); return; }
  if (!node || typeof node !== 'object') return;
  if (node.type && visit(node) === false) return;
  for (const key in node) {
    const value = node[key];
    if (value && typeof value === 'object') walk(value, visit);
  }
}

export function collectOpaque(ast) {
  const found = [];
  // A compound-assignment argument is fully described by word.assign; its placeholder part only
  // stops callers from reading the word as empty text.
  walk(ast, node => { if (node.type === 'Opaque' && node.reason !== 'compound-assignment') found.push(node); });
  return found;
}

/** Every Simple command in source order, nested substitutions included. */
export function collectSimpleCommands(ast) {
  const found = [];
  walk(ast, node => { if (node.type === 'Simple') found.push(node); });
  return found;
}

/**
 * The text of a word after quote removal, or null when it depends on any expansion.
 * With { globs: true } unquoted glob characters are returned as text.
 */
export function staticText(word, { globs = false } = {}) {
  let out = '';
  for (const part of word?.parts ?? []) {
    if (part.type === 'Lit' || part.type === 'SingleQuoted' || part.type === 'AnsiC') out += part.value;
    else if (part.type === 'DoubleQuoted' || part.type === 'LocaleQuoted') {
      const inner = staticText(part);
      if (inner === null) return null;
      out += inner;
    } else if (globs && part.type === 'Glob') out += part.value;
    else return null;
  }
  return out;
}

export const isStaticWord = word => staticText(word) !== null;
