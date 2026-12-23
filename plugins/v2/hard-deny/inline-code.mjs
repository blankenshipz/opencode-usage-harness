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

const awkString = /"((?:[^"\\]|\\[\s\S])*)"/g;
const unescape = text => text.replace(/\\(["\\/])/g, '$1').replace(/\\n/g, '\n').replace(/\\t/g, '\t');
/**
 * awk program -> { commands, reads, writes, dynamic }.
 * commands: every string when the program can run a command; dynamic: it runs, reads or writes
 * something it computes.
 */
export function analyzeAwk(program) {
  const strings = [];
  // Strings (adjacent ones are concatenated) become @n@, regular expressions and comments go away.
  let code = program.replace(awkString, (_, text) => `\u0001${strings.push(unescape(text)) - 1}\u0002`)
    .replace(/(^|[({,;!~&|\s])\/(?:[^/\\\n]|\\.)+\/(?=\s*[){;,&|]|\s*$|\s*\{|\s*\n)/g, '$1 0 ').replace(/#[^\n]*/g, '');
  code = code.replace(/\u0001\d+\u0002(?:\s*\u0001\d+\u0002)+/g, run => `\u0001${strings.push([...run.matchAll(/\u0001(\d+)\u0002/g)].map(m => strings[m[1]]).join('')) - 1}\u0002`);
  const out = { commands: [], reads: [], writes: [], dynamic: false };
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

const LITERAL = /(?<![\w)\]])(?:[rbfu]{0,2})(?:'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`)|\bq[qw]?[({[]([^)}\]]*)[)}\]]/g;
const PRINTS = /\b(print|pprint|dumps?|console\.(log|error|info|dir|table)|puts|pp|p\s|say|warn|die|write|stringify|inspect|repr|str\(|items|keys|values|to_h|to_a|each|Dumper|log|echo|var_dump|print_r)\b/;
const EXECUTES = /\b(os\.(system|popen|exec\w*|spawn\w*)|subprocess|commands\.getoutput|pty\.spawn|child_process|execSync|execFileSync|execFile|spawnSync|spawn|system|IO\.popen|Open3|Kernel\.(exec|system|spawn)|shell_exec|passthru|proc_open|popen|os\.execute|Deno\.(run|Command)|Bun\.(spawn|\$)|do shell script)\b|%x[({[]|qx[({[/]|\$`/;
const CHANGES = /\b(shutil\.(rmtree|move|copy\w*)|rmtree|remove_tree|os\.(remove|unlink|rmdir|removedirs|rename|replace|truncate)|unlinkSync|unlink|rmSync|rmdirSync|rmdir|rimraf|rm_rf|rm_r|rm_f|FileUtils\.\w+|File\.(delete|unlink|write|rename|truncate)|Dir\.(delete|rmdir|unlink)|renameSync|rename|writeFileSync|writeFile|copyFileSync|cpSync|copyFile|write_text|write_bytes|truncate|file_put_contents|Deno\.(remove|writeTextFile|writeFile|rename))\b|open\s*\([^)]*,\s*(?:mode\s*=\s*)?['"][wx+]|\.rm\s*\(|\bfsp?\.(rm|rmdir|unlink)\b/;
const READS = /\bopen\s*\(|readFile|read_text|read_bytes|File\.(read|open|readlines|foreach)|IO\.read|slurp|file_get_contents|fopen|readfile\(|require\s*\(|createReadStream|Bun\.file|Deno\.(read|open)|io\.(open|lines)|dotenv|copy|load_dotenv|\bimport\s/;
const DECODES = /b64decode|atob\s*\(|fromhex|unhexlify|a85decode|b32decode|decode_base64|base64_decode|Base64\.(strict_)?decode|['"]base64['"]|['"]hex['"]|codecs\.decode|\bpack\s*\(/;
const DYNAMIC = /\beval\s*\(|(?<![.\w])exec\s*\(|__import__|\bgetattr\s*\(|\bFunction\s*\(|\bimportlib\b|\bcompile\s*\(|instance_eval|class_eval/;
const NETWORK = /\b(urllib|requests|socket|http\.client|fetch\s*\(|https?\.(get|request)|Net::HTTP|LWP|axios)\b/;
const COMPUTED = /home\(\)|homedir|expanduser|getenv|environ|argv|\bARGV\b|os\.walk|\bglob\b|listdir|readdir|\$HOME|process\.env/;

/** String literals of a program, with adjacent and `+`-joined literals also joined. */
export function codeLiterals(code) {
  const found = [...code.matchAll(LITERAL)].map(m => ({ text: (m[1] ?? m[2] ?? m[3] ?? m[4]).replace(/\\(['"`\\/])/g, '$1'), start: m.index, end: m.index + m[0].length }));
  const out = found.map(item => item.text);
  for (let i = 0; i < found.length; i += 1) {
    let text = found[i].text;
    let j = i;
    while (found[j + 1] && /^\s*[+.]?\s*$/.test(code.slice(found[j].end, found[j + 1].start))) { j += 1; text += found[j].text; }
    if (j > i) { out.push(text); i = j; }
  }
  return out;
}

/**
 * Inline interpreter code -> capabilities and literals.
 * { literals, lists, executes, changes, reads, envDump, secretEnv, dynamic, computed, firstCommands, dynamicCommand }
 */
export function analyzeCode(code, { printsResult = false } = {}) {
  const literals = codeLiterals(code);
  // JavaScript's /re/.exec(text) is not a process; bare exec/system are, in Perl, Ruby and PHP.
  const executes = EXECUTES.test(code) || /(?<![.\w])(exec|system)\s*[( ]\s*['"]/.test(code) || (/`[^`]+`/.test(code) && !/\$\{|console|=>|\b(const|let|require)\b/.test(code));
  // ['git', 'push', '-f'] and spawn('git', ['push', '-f']) as one word list.
  const lists = [...code.matchAll(/(?:\(\s*(['"][^'"]*['"])\s*,\s*)?\[((?:\s*['"][^'"]*['"]\s*,?)+)\]/g)].map(m => codeLiterals(`${m[1] ?? ''},${m[2]}`)).filter(list => list.length);
  const firstCommands = [];
  let dynamicCommand = false;
  for (const call of code.matchAll(/(?:\b(?:os\.system|os\.popen|os\.execute|subprocess\.\w+|execSync|execFileSync|execFile|spawnSync|spawn|shell_exec|passthru|proc_open|popen|IO\.popen|system)|(?:child_process['"]?\)?\.|(?<![.\w]))exec)\s*\(\s*/g)) {
    const rest = code.slice(call.index + call[0].length);
    const literal = /^[rbu]?(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|`((?:[^`\\$]|\\.)*)`)\s*([,)+.%]|$)/.exec(rest);
    if (literal) { if (/[+.%]/.test(literal[4])) dynamicCommand = true; else firstCommands.push((literal[1] ?? literal[2] ?? literal[3]).replace(/\\(['"`\\])/g, '$1')); } else if (!/^\[\s*['"]/.test(rest)) dynamicCommand = true;
  }
  // Passing the environment on to a child process is use, not output.
  const shown = code.replace(/\benv\s*[=:]\s*(\{\s*(\*\*|\.\.\.)\s*)?(dict\()?(os\.environ|process\.env)/g, 'env=x');
  const names = [...shown.matchAll(/environ(?:\.get)?\s*[[(]\s*['"](\w+)|getenv\s*\(\s*['"](\w+)|(?:process|Bun)\.env(?:\.(\w+)|\[\s*['"](\w+))|ENV\s*(?:\[\s*['"]|\.fetch\(\s*['"])(\w+)|\$ENV\{\s*['"]?(\w+)|Deno\.env\.get\(\s*['"](\w+)/g)].map(m => m.slice(1).find(Boolean));
  const bare = /os\.environ(?!\s*(\.get|\[|\.copy|\.setdefault|\.pop|\.update))|\bimport\s+environ\b|(process|Bun)\.env(?!\s*[.[\w])|\bENV\b(?!\s*[[.{])|\bENV\.(to_h|to_a|each|inspect|map|select|sort)|%ENV|\$_ENV|Deno\.env\.toObject|\bgetenv\s*\(\s*\)/.test(shown);
  const prints = PRINTS.test(code) || printsResult;
  const changes = CHANGES.test(code);
  const reads = READS.test(code);
  const acts = executes || changes || reads || bare || NETWORK.test(code);
  return { literals, lists, executes, changes, reads, prints, computed: COMPUTED.test(code), firstCommands, dynamicCommand,
    environment: prints && (bare || names.some(isSecretName)),
    dynamic: (DYNAMIC.test(code) && (acts || DECODES.test(code) || /(?<![.\w])(exec|eval)\s*\(\s*(?!['"])/.test(code))) || (DECODES.test(code) && (executes || changes)) };
}
