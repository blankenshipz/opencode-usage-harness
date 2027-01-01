// Hard-deny classifier, layer L3 (continued): which files a short inline Python or Node program can
// change (0.4.19). Pure text analysis.
//
// Without this, every string with a slash in a program that changes files counts as a delete target,
// also a route ("/refinish") or an import ("../components/x") the program only searches for.
//
// This is a proof, not a guess. changeTargets() answers only when every call and every attribute in
// the program is on the lists below and every file change names its target with a plain literal.
// Anything else (an alias, a computed name, an unknown method, eval, a shell command) returns
// undefined, and the caller judges every string, as before. When adding to a list: a name may be
// there only if no object a listed program can reach does anything to a file under that name.

const words = text => new Set(text.split(/\s+/));
const LANGUAGES = {
  python: {
    modules: words('os sys re json pathlib shutil glob collections'),
    // module.name that may be called; `name` alone in `values` may be read.
    calls: words('os.path.exists os.path.isfile os.path.isdir os.path.join os.path.basename os.path.dirname os.path.splitext os.path.getsize os.path.relpath os.listdir os.walk os.getcwd '
      + 'sys.exit sys.stdin.read sys.stdin.readlines sys.stdout.write sys.stderr.write re.compile re.search re.match re.fullmatch re.findall re.finditer re.split re.sub re.subn re.escape '
      + 'json.load json.loads json.dump json.dumps glob.glob glob.iglob collections.Counter collections.defaultdict collections.OrderedDict'),
    values: words('sys.argv sys.stdin sys.stdout sys.stderr os.sep os.linesep re.I re.M re.S re.X re.IGNORECASE re.MULTILINE re.DOTALL re.VERBOSE'),
    // Number of leading arguments that name what changes.
    sinks: { 'os.remove': 1, 'os.unlink': 1, 'os.rmdir': 1, 'os.removedirs': 1, 'os.rename': 2, 'os.replace': 2, 'shutil.rmtree': 1, 'shutil.move': 2, 'shutil.copy': 2, 'shutil.copy2': 2, 'shutil.copyfile': 2, 'shutil.copytree': 2 },
    functions: words('print len sorted set frozenset list tuple dict str int float bool sum min max any all enumerate zip range repr reversed isinstance Exception SystemExit ValueError AssertionError'),
    methods: words('read readline readlines write writelines close read_text read_bytes exists is_file is_dir glob rglob iterdir relative_to as_posix with_suffix joinpath '
      + 'split rsplit splitlines strip lstrip rstrip lower upper title startswith endswith find rfind index rindex count join format encode decode isdigit isalpha zfill ljust rjust partition rpartition '
      + 'append extend insert pop get items keys values setdefault add update sort reverse intersection union difference search match fullmatch findall finditer sub subn group groups groupdict start end span most_common'),
    properties: words('name stem suffix parent parts'),
    keywords: words('if elif while for in not and or is return assert with print else lambda yield'),
    // Statements that bring in names, or bodies that could take over a listed name.
    forbidden: /\b(?:import|from|def|class|async|await|global|nonlocal|exec|eval|getattr|setattr|vars|globals|locals|compile|breakpoint)\b|__\w*|@/,
  },
  js: {
    modules: words('fs path'),
    calls: words('fs.readFileSync fs.existsSync fs.readdirSync fs.statSync path.join path.resolve path.basename path.dirname path.extname path.relative process.exit process.cwd process.stdout.write process.stderr.write '
      + 'console.log console.error console.warn console.info console.table JSON.parse JSON.stringify Object.keys Object.values Object.entries Object.fromEntries Array.from Array.isArray Math.max Math.min Math.round Math.floor Math.ceil'),
    values: words('process.argv process.exitCode path.sep'),
    sinks: { 'fs.writeFileSync': 1, 'fs.appendFileSync': 1, 'fs.rmSync': 1, 'fs.unlinkSync': 1, 'fs.rmdirSync': 1, 'fs.truncateSync': 1, 'fs.renameSync': 2, 'fs.copyFileSync': 2, 'fs.cpSync': 2 },
    functions: words('String Number Boolean parseInt parseFloat RegExp Set Map Error'),
    methods: words('includes indexOf lastIndexOf startsWith endsWith match matchAll test search split trim trimStart trimEnd slice substring toLowerCase toUpperCase padStart padEnd repeat concat join toString '
      + 'map filter forEach some every find findIndex flatMap flat reduce sort reverse push pop shift unshift splice keys values entries has get set add isFile isDirectory'),
    properties: words('length index size'),
    keywords: words('if for while switch return of in else case typeof'),
    forbidden: /\b(?:import|export|function|class|async|await|eval|with|extends|super|this|globalThis|global|window|self|arguments|constructor|prototype|Function|Reflect|Proxy|module|exports|set(?:Timeout|Interval|Immediate)|queueMicrotask|child_process)\b|__\w*|[@#]/,
  },
};
LANGUAGES.js.globals = words('fs process console JSON Object Array Math');
LANGUAGES.python.globals = new Set();

// A string literal in the masked program: \u0001<number>\u0002.
const STRING = '\u0001(\\d+)\u0002';
const MAX_CODE = 20_000;

/**
 * The program with every string literal replaced by a numbered mark and comments removed, or null
 * when a quote, slash or character leaves a doubt about where a string begins or ends.
 */
function mask(code, language) {
  const python = language === 'python';
  const strings = [];
  let out = '';
  for (let i = 0; i < code.length;) {
    const c = code[i];
    if (python ? c === '#' : code.startsWith('//', i)) { while (i < code.length && code[i] !== '\n') i += 1; continue; }
    if (!python && code.startsWith('/*', i)) { const end = code.indexOf('*/', i + 2); if (end < 0) return null; out += ' '; i = end + 2; continue; }
    if (!python && c === '/') {
      // A regular expression only where a value must begin; a division is not supported.
      if (!/(?:[(,=:[!&|?;]|=>)\s*$/.test(out)) return null;
      const regex = /\/(?:[^/\\[\n]|\\[^\n]|\[(?:[^\]\\\n]|\\[^\n])*\])+\/[a-z]*/y;
      regex.lastIndex = i;
      const found = regex.exec(code);
      if (!found) return null;
      out += ' 0 ';
      i += found[0].length;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      if (python && c === '`') return null;
      let prefix = '';
      if (python) {
        prefix = /(?<![A-Za-z0-9_])[A-Za-z]{1,2}$/.exec(out)?.[0].toLowerCase() ?? '';
        if (/[A-Za-z0-9_]$/.test(out) && !/^(?:r|b|u|f|rb|br|rf|fr)$/.test(prefix)) { if (!/\b(?:in|or|is|if|not|and|else|return|print|assert|elif)$/.test(out)) return null; prefix = ''; }
        out = out.slice(0, out.length - prefix.length);
      }
      const quote = python && code.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      let end = i + quote.length;
      while (end < code.length && !code.startsWith(quote, end)) {
        if (code[end] === '\n' && quote.length === 1 && c !== '`') return null;
        end += code[end] === '\\' ? 2 : 1;
      }
      if (end >= code.length) return null;
      const text = code.slice(i + quote.length, end);
      // Code inside a string: only plain names may be put into an f-string or a template.
      const formatted = python ? prefix.includes('f') : c === '`';
      if (formatted) {
        const rest = python ? text.replace(/\{\{|\}\}/g, '').replace(/\{[A-Za-z_]\w*(?:![rsa])?(?::[\w.<>^,%+-]*)?\}/g, '') : text.replace(/\$\{[A-Za-z_]\w*\}/g, '');
        if (python ? /[{}]/.test(rest) : /\$\{/.test(rest)) return null;
      }
      // A plain target has no escapes, no inserted values and nothing the shell would have filled in.
      strings.push({ text, plain: !text.includes('\\') && !/[$`{}\0-\x1f\x7f]/.test(text) && !prefix.includes('b') });
      out += `\u0001${strings.length - 1}\u0002`;
      i = end + quote.length;
      continue;
    }
    // Other alphabets can spell a listed or unlisted name; a backslash can join lines or spell one.
    if (!/[\t\n\x20-\x7e]/.test(c) || c === '\\' || (python && /[$?]/.test(c))) return null;
    out += c;
    i += 1;
  }
  return { text: out, strings };
}

/** The arguments of a call whose `(` is at `open`, split at top-level commas, or null. */
function callArguments(text, open) {
  const list = [''];
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const c = text[i];
    if ('([{'.includes(c)) { depth += 1; if (depth === 1) continue; }
    if (')]}'.includes(c)) { depth -= 1; if (!depth) return { list: list.map(item => item.trim()).filter(Boolean), end: i + 1 }; }
    if (c === ',' && depth === 1) list.push(''); else list[list.length - 1] += c;
  }
  return null;
}

/** Remove the import statements of known modules. Returns { text, imported }; an unknown one stays and is refused later. */
function withoutImports(masked, language, strings) {
  const { modules } = LANGUAGES[language];
  const imported = new Set();
  let { text } = masked;
  if (language === 'python') {
    text = text.replace(/(^|[\n;])[ \t]*import[ \t]+([\w, \t]+)(?=[\n;]|$)/g, (whole, lead, list) => {
      const names = list.split(',').map(name => name.trim());
      if (!names.every(name => modules.has(name))) return whole;
      for (const name of names) imported.add(name);
      return lead;
    }).replace(/(^|[\n;])[ \t]*from[ \t]+pathlib[ \t]+import[ \t]+Path[ \t]*(?=[\n;]|$)/g, '$1');
    if (imported.has('pathlib')) text = text.replace(/(?<![.\w])pathlib\.Path\b/g, 'Path');
  } else {
    const known = (name, n) => { const module = strings[n].text.replace(/^node:/, ''); if (name !== undefined && name !== module) return false; if (!modules.has(module)) return false; imported.add(module); return module; };
    text = text.replace(new RegExp(`(^|[\\n;])\\s*(?:(?:const|let|var)\\s+(\\w+)\\s*=\\s*require\\(\\s*${STRING}\\s*\\)|import\\s+(?:\\*\\s*as\\s+)?(\\w+)\\s+from\\s+${STRING})[ \\t]*(?=[\\n;]|$)`, 'g'),
      (whole, lead, a, m, b, n) => (known(a ?? b, m ?? n) ? lead : whole));
    text = text.replace(new RegExp(`(?<![.\\w$])require\\(\\s*${STRING}\\s*\\)`, 'g'), (whole, n) => known(undefined, n) || whole);
  }
  return { text, imported };
}

/**
 * The literal targets of every file change an inline program can make ([] when it makes none), or
 * undefined when that cannot be proven. language: 'python' or 'js'.
 */
export function changeTargets(code, language) {
  const spec = LANGUAGES[language];
  if (!spec || code.length > MAX_CODE || /[\u0001\u0002]/.test(code)) return undefined;
  const masked = mask(code, language);
  if (!masked) return undefined;
  const { strings } = masked;
  const { text, imported } = withoutImports(masked, language, strings);
  const names = new Set([...spec.globals, ...imported]);
  if (spec.forbidden.test(text)) return undefined;
  // A call of something that is not a name: a[b](), f()(), "x"(), a?.(), a tag before a template.
  if (/[\])}\u0002]\s*\(|\?\.|[\w$)\]]\s*\u0001/.test(text.replace(/(?<![.\w$])(?:in|not|and|or|is|if|elif|else|return|assert|print|case|of|yield)\s*(?=\u0001)/g, '; '))) return undefined;
  // Member names given as strings: x["constructor"].
  if (language === 'js' && /[\w$)\]\u0002]\s*\[\s*(?!\d+\s*\])/.test(text.replace(/\b(?:return|of|in|case)\s+\[/g, '; ['))) return undefined;
  // A listed name that is given another meaning.
  for (const [, name] of text.matchAll(/(?<![.\w$])([A-Za-z_]\w*)\s*(?::=|=(?![=>]))/g)) if (names.has(name) || spec.functions.has(name) || name === 'open' || name === 'Path') return undefined;

  const targets = [];
  // A variable with one plain literal as its only value, used only where that value cannot change.
  const constants = new Map();
  const constant = name => {
    if (constants.has(name)) return constants.get(name);
    constants.set(name, null);
    const value = language === 'python' ? `(?:${STRING}|Path\\(\\s*${STRING}\\s*\\))` : STRING;
    const assign = new RegExp(`(?:^|[\\n;])${language === 'python' ? '' : '\\s*(?:const\\s+|let\\s+|var\\s+)?'}${name}\\s*=\\s*${value}[ \\t]*(?=;|$|\\n${language === 'python' ? '' : '\\s*[A-Za-z]'})`, 'g');
    const found = [...text.matchAll(assign)];
    if (found.length !== 1) return null;
    const rest = text.slice(0, found[0].index) + ';' + text.slice(found[0].index + found[0][0].length);
    for (const use of rest.matchAll(new RegExp(`(?<![\\w$])${name}(?![\\w$])`, 'g'))) {
      const before = rest.slice(0, use.index);
      const after = rest.slice(use.index + name.length);
      const argument = /(?:(?<![.\w])(?:open|Path|print|len|str)|\b(?:os|shutil|fs|console|path)\.[\w.]+)\(\s*$/.test(before) && /^\s*[,)]/.test(after);
      if (!argument && !(/^\.\w+\(/.test(after) && !/[.]\s*$/.test(before))) return null;
    }
    const string = strings[found[0][1] ?? found[0][2]];
    constants.set(name, string.plain ? string.text : null);
    return constants.get(name);
  };
  const literal = expression => {
    const direct = new RegExp(`^${STRING}$`).exec(expression) ?? (language === 'python' ? new RegExp(`^Path\\(\\s*${STRING}\\s*\\)$`).exec(expression) : null);
    if (direct) return strings[direct[1]].plain ? strings[direct[1]].text : null;
    return /^[A-Za-z_]\w*$/.test(expression) ? constant(expression) : null;
  };
  const target = expression => { const found = literal(expression ?? ''); if (found === null) return false; targets.push(found); return true; };

  const REFERENCE = /(?<![\w$])(\.\s*)?([A-Za-z_$][\w$]*)((?:\.[A-Za-z_$][\w$]*)*)(\s*\()?/g;
  for (const found of text.matchAll(REFERENCE)) {
    const [whole, dot, first, chain, call] = found;
    const open = found.index + whole.length - 1;
    let path = `${first}${chain}`;
    let parts = path.split('.');
    if (!dot && names.has(first)) {
      // A module or global object, always as part of a listed name: `x = os`, `f(fs)` and `os.chmod` are not.
      if (call) {
        const count = spec.sinks[path];
        if (count) {
          const args = callArguments(text, open);
          if (!args || args.list.length < count || !args.list.slice(0, count).every(target)) return undefined;
          const more = args.list.slice(count);
          if (language === 'python' && !more.every(item => /^(?:ignore_errors|dirs_exist_ok)\s*=\s*(?:True|False)$/.test(item))) return undefined;
          continue;
        }
        if (spec.calls.has(path)) continue;
      } else if (spec.values.has(path)) continue;
      // process.argv.slice(...): a value, then methods.
      const value = [3, 2].map(n => parts.slice(0, n).join('.')).find(name => spec.values.has(name));
      if (!value) return undefined;
      parts = path.slice(value.length + 1).split('.').filter(Boolean);
    } else if (!dot) {
      parts = parts.slice(1);
      // Path.replace(a, b) is the method of a file, not of a string.
      if (parts.length && (first === 'open' || first === 'Path' || first === 'require' || spec.functions.has(first))) return undefined;
      if (!parts.length) {
        if (!call) { if (first === 'open' || first === 'Path' || first === 'require') return undefined; continue; }
        if (spec.keywords.has(first) || spec.functions.has(first)) continue;
        const args = callArguments(text, open);
        if (language !== 'python' || !args) return undefined;
        if (first === 'Path') { if (args.list.length !== 1) return undefined; continue; }
        if (first !== 'open' || !args.list.length || /^[*]|^\w+\s*=(?!=)/.test(args.list[0])) return undefined;
        const [file, ...more] = args.list;
        const mode = more.map(item => /^(?:mode\s*=\s*)?\u0001(\d+)\u0002$/.exec(item)).find(Boolean);
        if (!more.every((item, at) => (at === 0 && /^\u0001\d+\u0002$/.test(item)) || /^(?:mode|encoding|newline|errors)\s*=\s*(?:\u0001\d+\u0002|None)$/.test(item))) return undefined;
        if (mode && !/^[rbt]+$/.test(strings[mode[1]].text) && !target(file)) return undefined;
        continue;
      }
    }
    // What is left are attributes of values: all but the last are read, the last is called or read.
    if (!parts.length) { if (call) return undefined; continue; }
    const last = call ? parts.pop() : null;
    if (!parts.every(name => spec.properties.has(name))) return undefined;
    if (!call || spec.methods.has(last)) continue;
    const args = callArguments(text, open);
    if (!args) return undefined;
    // str.replace takes two arguments; Path.replace, which moves a file, takes one.
    if (last === 'replace' || (last === 'replaceAll' && language === 'js')) { if (args.list.length < 2 || args.list.some(item => /^\*|^\.\.\./.test(item))) return undefined; continue; }
    if (language !== 'python' || !['write_text', 'write_bytes', 'unlink', 'rmdir'].includes(last) || parts.length) return undefined;
    if (last === 'unlink' || last === 'rmdir') { if (!args.list.every(item => /^missing_ok\s*=\s*(?:True|False)$/.test(item))) return undefined; }
    // The receiver: Path("literal") or a variable that is one.
    const receiver = dot ? new RegExp(`Path\\(\\s*${STRING}\\s*\\)\\s*$`).exec(text.slice(0, found.index)) : null;
    if (!target(dot ? receiver?.[0].trim() : first)) return undefined;
  }
  return targets;
}
