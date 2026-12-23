// Hard-deny classifier, layer L3 (continued): programs given on the command line to sed, awk and
// general interpreters. Pure text analysis (rule O3). Each function reports what the program can
// do; judging the paths and commands it names is left to classify.mjs.

import { isSecretName } from './shell-values.mjs';

/**
 * sed script -> { commands: [text], runsInput, reads, writes, understood }.
 * commands: text run by `e` or `s///e`; runsInput: the pattern space itself is executed.
 */
export function analyzeSed(script) {
  const out = { commands: [], runsInput: false, reads: [], writes: [], understood: true };
  let i = 0;
  const fail = () => { out.understood = false; i = script.length; };
  // Read up to an unescaped delimiter. In a regex, a delimiter inside [...] does not count.
  const delimited = (end, regex) => {
    let text = '';
    let bracket = false;
    for (; i < script.length; i += 1) {
      const c = script[i];
      if (c === '\\') { text += script[i + 1] === end ? end : `\\${script[i + 1] ?? ''}`; i += 1; continue; }
      if (regex && bracket) {
        if (c === ']' && !/\[\^?$/.test(text)) bracket = false;
      } else if (regex && c === '[') bracket = true;
      else if (c === end) { i += 1; return text; }
      text += c;
    }
    fail();
    return text;
  };
  const line = () => { const end = script.indexOf('\n', i); const text = script.slice(i, end < 0 ? script.length : end).trim(); i = end < 0 ? script.length : end; return text; };
  while (i < script.length) {
    const c = script[i];
    if (/[\s;{}!,~+$\d]/.test(c)) { i += 1; continue; }
    if (c === '#') { line(); continue; }
    if (c === '/') { i += 1; delimited('/', true); while (/[IM]/.test(script[i] ?? '')) i += 1; continue; }
    if (c === '\\') { const end = script[i + 1]; i += 2; delimited(end, true); continue; }
    i += 1;
    if (c === 's' || c === 'y') {
      const end = script[i];
      if (!end || /[\s\\]/.test(end)) { fail(); break; }
      i += 1;
      delimited(end, c === 's');
      const replacement = delimited(end, false);
      const flags = c === 's' ? /^[gpiIeEmM\d]*/.exec(script.slice(i))[0] : '';
      i += flags.length;
      if (flags.includes('e')) { if (replacement.trim()) out.commands.push(replacement); out.runsInput = true; }
      if (c === 's' && script[i] === 'w') { i += 1; out.writes.push(line()); }
    } else if (c === 'e') { const text = line(); if (text) out.commands.push(text); else out.runsInput = true; } else if (c === 'r' || c === 'R') out.reads.push(line());
    else if (c === 'w' || c === 'W') out.writes.push(line());
    else if (/[aic]/.test(c)) { while (i < script.length) { const text = line(); i += 1; if (!text.endsWith('\\')) break; } } else if (/[btT:]/.test(c)) { while (i < script.length && !/[;\n}]/.test(script[i])) i += 1; } else if (!/[dDgGhHlnNpPqQxzF=v]/.test(c)) fail();
  }
  return out;
}

// Looks at the program as written: a quote inside a regular expression can hide code from the
// string and comment removal below. Only a regular expression used as a pattern is dropped, so that
// searching a file for the word ENVIRON stays possible.
function awkPrintsEnvironment(program) {
  let text = program.replace(/(^|[({,;!~&|\s])\/[^/"\n]*\/(?=\s*(?:[){;,&|]|$))/g, '$1 0 ')
    .replace(/\bENVIRON\s*\[\s*"([A-Za-z_]\w*)"\s*\]/g, (whole, name) => (isSecretName(name) ? whole : '0'));
  // Without a slash there is no regular expression, so every quote belongs to a string.
  if (!/\/|\bSYMTAB\b/.test(text)) text = text.replace(awkString, '0');
  if (!/\bENVIRON\b/.test(text)) return false;
  if (/\bprintf?\b/.test(text)) return true;
  // A pattern without an action prints the matching lines.
  let rest = text.replace(awkString, '0');
  for (let i = 0; /[{}]/.test(rest); i += 1) {
    const next = rest.replace(/\{[^{}]*\}/g, '\u0003');
    if (next === rest || i > 20) return true;
    rest = next;
  }
  return rest.split(/[;\n]/).some(rule => rule.slice(rule.lastIndexOf('\u0003') + 1).replace(/#.*/, '').trim());
}
const awkString = /"((?:[^"\\]|\\[\s\S])*)"/g;
const unescape = text => text.replace(/\\(["\\/])/g, '$1').replace(/\\n/g, '\n').replace(/\\t/g, '\t');
/**
 * awk program -> { commands, reads, writes, dynamic, environment }.
 * commands: every string when the program can run a command; dynamic: it runs, reads or writes
 * something it computes; environment: it uses ENVIRON and prints something.
 */
export function analyzeAwk(program) {
  const strings = [];
  // Strings (adjacent ones are concatenated) become @n@, regular expressions and comments go away.
  let code = program.replace(awkString, (_, text) => `\u0001${strings.push(unescape(text)) - 1}\u0002`)
    .replace(/(^|[({,;!~&|\s])\/(?:[^/\\\n]|\\.)+\/(?=\s*[){;,&|]|\s*$|\s*\{|\s*\n)/g, '$1 0 ').replace(/#[^\n]*/g, '');
  code = code.replace(/\u0001\d+\u0002(?:\s*\u0001\d+\u0002)+/g, run => `\u0001${strings.push([...run.matchAll(/\u0001(\d+)\u0002/g)].map(m => strings[m[1]]).join('')) - 1}\u0002`);
  const out = { commands: [], reads: [], writes: [], dynamic: false, environment: awkPrintsEnvironment(program) };
  const pipes = /(?<!\|)\|(?!\|)/.test(code);
  const runs = /\bsystem\s*\(|@\s*\w+\s*\(/.test(code) || pipes;
  if (runs) out.commands = strings;
  // The command must be one string: nothing computed may be joined to it.
  if (/\bsystem\s*\(\s*(?!\u0001\d+\u0002\s*\))/.test(code)) out.dynamic = true;
  if (/(?<!\|)\|&?\s*(?!getline|\|)(?!\s*\u0001\d+\u0002\s*(?:[;})\n]|$))/.test(code)) out.dynamic = true;
  if (/(?<!\u0002)\s*(?<!\|)\|&?\s*getline/.test(code.replace(/\u0002\s*\)*\s*\|/g, '\u0002|')) && !/\u0002\)*\s*\|&?\s*getline/.test(code)) out.dynamic = true;
  for (const [, list] of code.matchAll(/\bprintf?\b([^;}\n|]*)/g)) {
    const target = />>?\s*(.*)$/.exec(list.replace(/\([^()]*\)/g, ' '));
    if (!target || target[0].startsWith('>>')) continue;
    const text = /^\s*\u0001(\d+)\u0002\s*(.*)$/.exec(target[1]);
    out.writes.push(text ? { text: strings[text[1]], exact: !text[2].trim() } : { text: '', exact: false });
  }
  for (const [, target] of code.matchAll(/getline\b[^<;{}\n]*<\s*([^;)}\n]*)/g)) {
    const text = /^\s*\u0001(\d+)\u0002/.exec(target);
    if (text) out.reads.push(strings[text[1]]); else if (!/^\s*(ARGV|FILENAME)/.test(target)) out.dynamic = true;
  }
  return out;
}

// Where a string literal can start: a quote (with a Python prefix), %w[ or q(, or q/.
const LITERAL_START = /(?<![\w)\]])[rbfu]{0,2}(['"`])|(?:\bq[qw]?\s*|%[wWqQiI]?)([({[<])|\bq[qw]?([/|!#,~%^])/g;
const QUOTED = { "'": /[^'\\\n]*(?:\\.[^'\\\n]*)*/y, '"': /[^"\\\n]*(?:\\.[^"\\\n]*)*/y, '`': /[^`\\]*(?:\\.[^`\\]*)*/y };
/**
 * The string literals of a program: { found: [{ text, start, end }], unterminated }. Linear: a
 * literal without an end is looked for once, not again from every later start in the same text.
 * unterminated: a %-literal has no end, which no valid program has.
 */
function scanLiterals(code) {
  const found = [];
  const open = new Map(); // delimiter -> no literal that starts before this offset has an end
  const lastClose = Math.max(...[...')}]>'].map(c => code.lastIndexOf(c)));
  let unterminated = false;
  LITERAL_START.lastIndex = 0;
  for (let m = LITERAL_START.exec(code); m; m = LITERAL_START.exec(code)) {
    const from = LITERAL_START.lastIndex;
    const delimiter = m[1] ?? m[3];
    let end = -1;
    if (m[2]) {
      if (from <= lastClose) for (end = from; !')}]>'.includes(code[end]);) end += 1;
      else if (m[0].startsWith('%')) unterminated = true;
    } else if (from > (open.get(delimiter) ?? -1)) {
      if (m[1]) {
        const body = QUOTED[delimiter];
        body.lastIndex = from;
        body.exec(code);
        end = body.lastIndex;
        if (code[end] !== delimiter) { open.set(delimiter, end); end = -1; }
      } else {
        const line = code.indexOf('\n', from);
        const stop = line < 0 ? code.length : line;
        end = code.slice(from, stop).indexOf(delimiter);
        if (end < 0) open.set(delimiter, stop); else end += from;
      }
    }
    if (end < 0) { LITERAL_START.lastIndex = m.index + 1; continue; }
    found.push({ text: code.slice(from, end), start: m.index, end: end + 1 });
    LITERAL_START.lastIndex = end + 1;
  }
  return { found, unterminated };
}
const PRINTS = /\b(print|pprint|dumps?|console\.(log|error|info|dir|table)|puts|pp|p\s|say|warn|die|write|stringify|inspect|repr|str\(|items|keys|values|to_h|to_a|each|Dumper|log|echo|var_dump|print_r)\b/;
const EXECUTES = /\b(os\.(system|popen|exec\w*|spawn\w*)|subprocess|commands\.getoutput|pty\.spawn|child_process|execSync|execFileSync|execFile|spawnSync|spawn|system|IO\.popen|Open3|Kernel\.(exec|system|spawn)|shell_exec|passthru|proc_open|popen|os\.execute|Deno\.(run|Command)|Bun\.(spawn|\$)|do shell script)\b|%x[({[]|qx[({[/]|\$`/;
const CHANGES = /\b(shutil\.(rmtree|move|copy\w*)|rmtree|remove_tree|os\.(remove|unlink|rmdir|removedirs|rename|replace|truncate)|unlinkSync|unlink|rmSync|rmdirSync|rmdir|rimraf|rm_rf|rm_r|rm_f|FileUtils\.\w+|File\.(delete|unlink|write|rename|truncate)|Dir\.(delete|rmdir|unlink)|renameSync|rename|writeFileSync|writeFile|copyFileSync|cpSync|copyFile|write_text|write_bytes|truncate|file_put_contents|Deno\.(remove|writeTextFile|writeFile|rename))\b|open\s*\([^)]*,\s*(?:mode\s*=\s*)?['"][wx+]|\.rm\s*\(|\bfsp?\.(rm|rmdir|unlink)\b/;
// Perl's open and sysopen, with or without parentheses, and `open "file"` in Ruby.
const OPENS = /(?<![.\w$@%&])(?:sys)?open\s*(?:\(|["'*{]|\$\w|(?:my|our|local)\b|[A-Za-z_]\w*\s*,)|@ARGV\s*=|\b(?:push|unshift|splice)\s*\(?\s*@ARGV\b/;
// `open F, "cmd|"` and `open("|cmd")` run a command; so does the mode "-|" or "|-".
const PIPE_OPEN = /(?<![.\w$@%&])open\s*\(?(?:[^;'"()]{0,80},)?\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')/g;
const READS = /\bopen\s*\(|readFile|read_text|read_bytes|File\.(read|open|readlines|foreach)|IO\.read|slurp|file_get_contents|fopen|readfile\(|require\s*\(|createReadStream|Bun\.file|Deno\.(read|open)|io\.(open|lines)|dotenv|copy|load_dotenv|\bimport\s|\bFile\.(?:binread|new|for_fd)\b|\bIO\.(?:binread|readlines|foreach|new|sysopen)|\bPathname\b|\bIO::(?:File|All|Handle)\b|\b(?:file|highlight_file|show_source|php_strip_whitespace|parse_ini_file|simplexml_load_file|SplFileObject|fileinput\.input|linecache\.getlines?)\s*\(|\b(?:include|require)(?:_once)?\b\s*\(?\s*['"]|\b(?:do|load|from_file)\s*\(?\s*['"]/;
const DECODES = /b64decode|atob\s*\(|fromhex|unhexlify|a85decode|b32decode|decode_base64|base64_decode|Base64\.(strict_)?decode|['"]base64['"]|['"]hex['"]|codecs\.decode|\bpack\s*\(/;
const DYNAMIC = /\beval\s*\(|(?<![.\w])exec\s*\(|__import__|\bgetattr\s*\(|\bFunction\s*\(|\bimportlib\b|\bcompile\s*\(|instance_eval|class_eval/;
const NETWORK = /\b(urllib|requests|socket|http\.client|fetch\s*\(|https?\.(get|request)|Net::HTTP|LWP|axios)\b/;
const COMPUTED = /home\(\)|homedir|expanduser|getenv|environ|argv|\bARGV\b|os\.walk|\bglob\b|listdir|readdir|\$HOME|process\.env/;

/** String literals of a program, with adjacent and `+`-joined literals also joined. */
export function codeLiterals(code) {
  const found = scanLiterals(code).found.map(item => ({ ...item, text: item.text.replace(/\\(['"`\\/])/g, '$1') }));
  const out = found.map(item => item.text);
  for (let i = 0; i < found.length; i += 1) {
    let text = found[i].text;
    let j = i;
    while (found[j + 1] && /^\s*[+.]?\s*$/.test(code.slice(found[j].end, found[j + 1].start))) { j += 1; text += found[j].text; }
    if (j > i) { out.push(text); i = j; }
  }
  return out;
}

const PROCESS = String.raw`(?<![.\w$])(?:(?:globalThis|global|this|self)\s*(?:\?\.|\.)\s*)?(process|Bun|Deno)`;
/**
 * JavaScript with the other spellings of `process.env` rewritten to it: process["env"], optional
 * chaining, `const p = process`, `const { env: e } = process`, and `process` handed to something
 * that may print it. computed: a member of process whose name could not be determined.
 */
function plainProcess(code) {
  let text = code;
  let computed = false;
  if (!/process|Bun|Deno/.test(text)) return { text, computed };
  const key = expression => {
    const parts = expression.trim().split(/\s*\+\s*/).map(part => /^(['"`])((?:(?!\1)[^\\$]|\\x[\da-fA-F]{2}|\\u[\da-fA-F]{4})*)\1$/.exec(part)?.[2]);
    return parts.includes(undefined) ? null : parts.join('').replace(/\\[xu]([\da-fA-F]+)/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  };
  const member = new RegExp(`${PROCESS}\\s*(?:\\?\\.)?\\s*\\[([^\\]]{0,200})\\]`, 'g');
  const members = () => {
    text = text.replace(new RegExp(`${PROCESS}\\s*\\??\\.\\s*(?=[\\w$])`, 'g'), '$1.');
    text = text.replace(member, (whole, object, expression) => { const name = key(expression); if (name === null) computed = true; return name === null ? whole : `${object}.${name}`; });
    text = text.replace(/\b(process|Bun|Deno)\.env\s*\?\.\s*/g, '$1.env.').replace(/\b(process|Bun|Deno)\.env\.\[/g, '$1.env[');
  };
  // Every use of a local name as the thing it stands for (not `.name`, not the key in `{ name: x }`).
  const rename = (name, value) => {
    const escaped = name.replaceAll('$', '\\$');
    text = text.replace(new RegExp(`(?<![.\\w$])${escaped}(?![\\w$])(?!\\s*=(?!=))`, 'g'), (word, at) => (/[{,]\s*$/.test(text.slice(Math.max(0, at - 20), at)) && /^\s*:/.test(text.slice(at + word.length, at + word.length + 20)) ? word : value));
  };
  text = text.replace(/(?<![.\w$])(?:globalThis|global|this|self)\s*(?:\?\.)?\s*\[\s*(['"`])(process|Bun|Deno)\1\s*\]/g, '$2')
    .replace(/\(?\s*(?:await\s+import|(?<![.\w$])require)\s*\(\s*(['"`])(?:node:)?process\1\s*\)(\s*\))?/g, ' process ')
    .replace(/\bimport\s+(?:\*\s*as\s+)?([\w$]+|\{[^{}]*\})\s*from\s*(['"`])(?:node:)?process\2/g, (_, names) => `${names.replace(/([\w$]+)\s+as\s+/g, '$1:')}=process`);
  const names = [];
  // import("process").then(p => ...): p is process.
  text = text.replace(/(?<![.\w$])import\s*\(\s*(['"`])(?:node:)?process\1\s*\)(?:\s*\.then\s*\(\s*(?:async\s*)?\(?\s*([\w$]+)\s*\)?\s*=>)?/g, (_, quote, name) => {
    if (name) names.push([name, 'process']); else computed = true;
    return ' (0) ';
  });
  members();
  const end = String.raw`(?!\s*(?:\?\.|[.[(])|[\w$])`;
  text = text.replace(new RegExp(`\\{((?:[^{}]|\\{[^{}]*\\})*)\\}\\s*=\\s*${PROCESS}${end}`, 'g'), (whole, list, object) => {
    if (/(?:^|,)\s*(?:env|\[?\s*['"`]env['"`]\s*\]?)\s*:\s*\{/.test(list)) return `${object}.env;`;
    const quoted = list.replace(/\[([^\]]*)\]\s*:/g, (_, expression) => { const name = key(expression); if (name === null) computed = true; return `${name ?? '_'}:`; });
    for (const entry of quoted.split(',')) {
      const found = /^\s*(?:(\.{3})|(['"]?)env\2\s*(?::|(?=$|=|\s)))\s*([\w$]*)/.exec(entry);
      if (found) names.push([found[3] || 'env', found[1] ? object : `${object}.env`]);
      if (/^\s*(['"]?)report\1\s*(:|=|$)/.test(entry)) computed = true;
    }
    return ' ';
  });
  for (const [, name, object] of text.matchAll(new RegExp(`(?<![.\\w$])([\\w$]+)\\s*=\\s*${PROCESS}${end}`, 'g'))) if (!/^(process|Bun|Deno)$/.test(name)) names.push([name, object]);
  for (const [name, value] of names.slice(0, 20)) rename(name, value);
  members();
  text = text.replace(/\bprocess\.default\b/g, 'process')
    .replace(/\bprocess\.report\s*\.\s*getReport\s*\(\s*\)(\s*\.\s*environmentVariables\b)?/g, 'process.env');
  if (/\bprocess\.report\b/.test(text)) computed = true;
  // process.env[k] with a name that is not a literal, unless it is being set.
  if (/\b(?:process|Bun)\.env\s*\[(?!\s*(['"`])[^'"`$\\]*\1\s*\])(?![^\]]*\]\s*=(?!=))/.test(text) || /\bDeno\.env\s*(?:\[|\.\s*get\s*\(\s*(?!\s*['"]))/.test(text)) computed = true;
  // The whole object, as an argument: console.log(process), Object.values(process).
  text = text.replace(new RegExp(`([(,]\\s*)${PROCESS}(?=\\s*[,)])`, 'g'), '$1$2.env');
  // The object as the value of `node -p`, or put somewhere it is not followed to.
  const outside = text.replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g, '0')
    .replace(/\/\/[\w \t.,:!?-]*$|\/\*[\w\s.,:!?*-]*\*\//gm, ' ') // a comment that is only prose
    .replace(/\{(?![^{}]*(?:\benv\b|\breport\b|\.\.\.|\[|\b0\b))[^{}]*\}\s*=\s*process\b(?!\s*[.[(?|])/g, ' '); // const { argv } = p, once p is process
  const result = /(?:^|[;\n,])\s*(?:process|Bun)\s*;?\s*$/.test(outside);
  if (new RegExp(`(?<!\\btypeof\\s+)(?<!(?:^|[^.\\w$])[\\w$]+\\s*=\\s*)${PROCESS}(?![\\w$])(?=\\s*(?:[\\]};,)]|\\|\\||\\?\\?|$))`).test(outside)) computed = true;
  return { text, computed, result };
}

/**
 * Inline interpreter code -> capabilities and literals.
 * js: the code may be JavaScript. { literals, lists, executes, changes, reads, envDump, secretEnv, dynamic, computed, firstCommands, dynamicCommand }
 */
export function analyzeCode(code, options = {}) {
  const found = analyzeProgram(code, options);
  if (!options.js || !/\/\*|\/\//.test(code)) return found;
  // process/**/.env. Comments are dropped twice, minding strings and not, and the program is also
  // judged as written: a quote or a slash in a regular expression can mislead either way.
  for (const text of [code.replace(JS_COMMENT, (whole, comment) => (comment ? ' ' : whole)), code.replace(/\/\*[\s\S]*?\*\//g, ' ')]) {
    const other = analyzeProgram(text, options);
    found.environment ||= other.environment;
    found.dynamic ||= other.dynamic;
  }
  return found;
}
const JS_COMMENT = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`|(\/\*[\s\S]*?\*\/|\/\/[^\n]*)/g;
function analyzeProgram(code, { printsResult = false, js = true } = {}) {
  const literals = codeLiterals(code);
  const piped = [...code.matchAll(PIPE_OPEN)].map(m => (m[1] ?? m[2]).trim()).filter(text => /^\||\|$/.test(text));
  // JavaScript's /re/.exec(text) is not a process; bare exec/system are, in Perl, Ruby and PHP.
  const executes = piped.length > 0 || EXECUTES.test(code) || /(?<![.\w])(exec|system)\s*[( ]\s*['"]/.test(code) || (/`[^`]+`/.test(code) && !/\$\{|console|=>|\b(const|let|require)\b/.test(code));
  // ['git', 'push', '-f'] and spawn('git', ['push', '-f']) as one word list.
  const lists = [...code.matchAll(/(?:\(\s*(['"][^'"]*['"])\s*,\s*)?\[((?:\s*['"][^'"]*['"]\s*,?)+)\]/g)].map(m => codeLiterals(`${m[1] ?? ''},${m[2]}`)).filter(list => list.length);
  const firstCommands = piped.map(text => text.replace(/^\||\|$/g, '').trim()).filter(text => text && text !== '-');
  let dynamicCommand = false;
  for (const call of code.matchAll(/(?:\b(?:os\.system|os\.popen|os\.execute|subprocess\.\w+|execSync|execFileSync|execFile|spawnSync|spawn|shell_exec|passthru|proc_open|popen|IO\.popen|system)|(?:child_process['"]?\)?\.|(?<![.\w]))exec)\s*\(\s*/g)) {
    const rest = code.slice(call.index + call[0].length);
    const literal = /^[rbu]?(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|`((?:[^`\\$]|\\.)*)`)\s*([,)+.%]|$)/.exec(rest);
    if (literal) { if (/[+.%]/.test(literal[4])) dynamicCommand = true; else firstCommands.push((literal[1] ?? literal[2] ?? literal[3]).replace(/\\(['"`\\])/g, '$1')); } else if (!/^\[\s*['"]/.test(rest)) dynamicCommand = true;
  }
  // Passing the environment on to a child process is use, not output.
  const { text: plain, computed: computedEnv, result } = js ? plainProcess(code) : { text: code, computed: false };
  const shown = plain.replace(/\benv\s*[=:]\s*(\{\s*(\*\*|\.\.\.)\s*)?(dict\()?(os\.environ|process\.env)/g, 'env=x');
  const secretNames = text => [...text.matchAll(/environ(?:\.get)?\s*[[(]\s*['"](\w+)|getenv\s*\(\s*['"](\w+)|(?:process|Bun)\.env(?:\.(\w+)|\[\s*['"`](\w+))|ENV\s*(?:\[\s*['"]|\.fetch\(\s*['"])(\w+)|\$ENV\{\s*['"]?(\w+)|Deno\.env\.get\(\s*['"](\w+)/g)].map(m => m.slice(1).find(Boolean)).some(isSecretName);
  const whole = text => /os\.environ(?!\s*(\.get|\[|\.copy|\.setdefault|\.pop|\.update))|\bimport\s+environ\b|(process|Bun)\.env(?!\s*[.[\w])|\bENV\b(?!\s*[[.{])|\bENV\.(to_h|to_a|each|inspect|map|select|sort)|%ENV|\$_ENV|Deno\.env\.toObject|\bgetenv\s*\(\s*\)/.test(text);
  const bare = whole(shown);
  // An uncaught `throw process.env` prints it.
  const thrown = js ? (shown.match(/\bthrow\b[^;\n]*/g) ?? []).join('\n') : '';
  const prints = PRINTS.test(code) || printsResult;
  const changes = CHANGES.test(code);
  const reads = READS.test(code) || OPENS.test(code);
  const acts = executes || changes || reads || bare || NETWORK.test(code);
  return { literals, unterminated: scanLiterals(code).unterminated, lists, executes, changes, reads, prints, computed: COMPUTED.test(code), firstCommands, dynamicCommand,
    environment: (prints && (bare || secretNames(shown))) || (printsResult && Boolean(result)) || whole(thrown) || secretNames(thrown),
    dynamic: (computedEnv && (prints || Boolean(thrown))) || (DYNAMIC.test(code) && (acts || DECODES.test(code) || /(?<![.\w])(exec|eval)\s*\(\s*(?!['"])/.test(code))) || (DECODES.test(code) && (executes || changes)) };
}

// Calls and operators that use a file name without opening the file.
const NAMED_BEFORE = /(?:\b(?:existsSync|exists\??|file_exists|is_file|is_dir|isfile|isdir|basename|dirname|extname|endsWith|startsWith|end_with\?|start_with\?|endswith|startswith|includes|indexOf|include\?|File\.(?:file|exist|size|directory)\?|console\.(?:log|error|info|warn))\s*\(\s*|\b(?:print|puts|echo|say)\b\s*\(?\s*|[=!]==?\s*|\b(?:eq|ne|in)\s+|[\w)\]]\[\s*|-[efsd]\s+)$/;
/** Every use of this string in the program only names the file: a test, a comparison, a message. */
export function onlyNamed(code, text) {
  const uses = scanLiterals(code).found.filter(item => item.text.replace(/\\(['"`\\/])/g, '$1') === text);
  // `"key.pem" == x` and `print("a", "key.pem")` are left to the caller; so is a string with a method.
  return uses.length > 0 && uses.every(({ start, end }) => NAMED_BEFORE.test(code.slice(Math.max(0, start - 60), start)) && /^\s*(?:[)\],;}&|?:]|$|\n)/.test(code.slice(end)));
}

// One member, or no value at all, and then the end of the stage. What follows `|` sees only that member.
const JQ_END = String.raw`\s*(?:$|[)\]};]|\|(?!\s*\.\s*[\w"]|[=|])|(?:then|else|elif|end)\b)`;
const JQ_MEMBER = new RegExp(String.raw`^\s*\.\s*([A-Za-z_]\w*)\s*\??(?!\w)${JQ_END}`);
const JQ_NAMES = new RegExp(String.raw`^\s*(?:keys|keys_unsorted|length|has\s*\(\s*0\s*\))(?!\w)${JQ_END}`);
/**
 * jq program -> { environment, computed }: it uses `env` or `$ENV` whole or a secret member of it,
 * or a member whose name it computes.
 */
export function analyzeJq(program) {
  // The name is judged before strings go: env["HOME"], $ENV.HOME, env | .HOME. In a string only \(...) is code.
  const members = program.replace(/\[\s*"([A-Za-z_]\w*)"\s*\]/g, '.$1').replace(/\."([A-Za-z_]\w*)"/g, '.$1');
  const code = members.replace(/"((?:[^"\\]|\\[\s\S])*)"/g, (_, text) => (text.includes('\\(') ? ` (${text.slice(text.indexOf('\\(') + 2)}) ` : ' 0 ')).replace(/#[^\n]*/g, '')
    .replace(/\{[\w\s,]*\}/g, ' 0 '); // {env} is short for {env: .env}
  const out = { environment: false, computed: false };
  for (const { index, 0: word } of code.matchAll(/\$ENV\b|(?<![.$\w]|\bdef\s+|::)env\b(?!\s*:)/g)) {
    const rest = code.slice(index + word.length);
    // `env |` hands the whole environment to the rest of the stage: `.HOME, .TOKEN` reads two members.
    const piped = /^\s*\??\s*\|(?!=)/.exec(rest);
    if (piped) {
      const only = JQ_MEMBER.exec(rest.slice(piped[0].length));
      if (only ? isSecretName(only[1]) : !JQ_NAMES.test(rest.slice(piped[0].length))) out.environment = true;
      continue;
    }
    const name = /^\s*\??\.\s*([A-Za-z_]\w*)/.exec(rest)?.[1] ?? /^\s*\(\s*([A-Za-z_]\w*)\s*\)/.exec(rest)?.[1];
    if (name) out.environment ||= isSecretName(name);
    else if (/^\s*\[/.test(rest)) out.computed = true;
    else out.environment = true;
  }
  for (const [, name] of code.matchAll(/\bstrenv\s*\(\s*([A-Za-z_]\w*)/g)) out.environment ||= isSecretName(name);
  return out;
}
