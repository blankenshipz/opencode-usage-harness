// Hard-deny classifier, layer L3: what a command does with its arguments.
//
// Data and pure functions over abstract argument values; no I/O and no policy. Two entry points:
//   peelWrapper(name, args, call)  the command(s) that `env`, `xargs`, `sh -c`, ... will run
//   operandRoles(name, args)       which operands a command reads, overwrites, deletes or uploads
// plus the tables the rules need (credential printers, command-carrying variables, data commands).

import { Lit, Prefix, Unknown, Set as SetOf, isExact, knownValues, mergeTaint } from './shell-values.mjs';
import { neverSecret } from './regions.mjs';

/** The text of a value that has exactly one possibility, else null. */
export const textOf = value => (value?.kind === 'lit' ? value.value : value?.kind === 'set' && value.complete && value.values.length === 1 && !value.multi ? value.values[0] : null);
export const baseName = name => name.split('/').at(-1);
const words = text => new Set(text.split(/\s+/).filter(Boolean));

// --- option parsing ---

/** Full option name for an unambiguous abbreviation (`--forc` -> `--force`), else the text itself. */
export function resolveLong(name, known) {
  if (known.includes(name)) return name;
  const found = known.filter(option => option.startsWith(name));
  return found.length === 1 ? found[0] : name;
}
/** The value after a literal lead (`@`, `name=`), or null when the lead is not there. */
export function afterLead(value, pattern) {
  if (value.kind === 'prefix') {
    const found = pattern.exec(value.prefix);
    const { kind: _kind, prefix, ...rest } = value;
    return found ? Prefix(prefix.slice(found[0].length), rest) : null;
  }
  const known = knownValues(value);
  const rest = known.filter(text => pattern.test(text)).map(text => text.slice(pattern.exec(text)[0].length));
  return rest.length ? SetOf(rest, { complete: isExact(value), taint: value.taint, ...(value.placeholder && { placeholder: true }) }) : null;
}
/**
 * The options in a word with several known texts that all spell the same one (`--file=$dir/{}`, `-f$dir/x`), as parseArgs
 * lists them, or null. Only the value differs, so it stays a value with several texts, unresolved if the word is.
 */
function sharedOption(value, { short, attached, known }) {
  if (value.kind !== 'set' || !(value.placeholder || (value.complete && !value.multi))) return null;
  const texts = value.values;
  const after = pattern => ({ ...afterLead(value, pattern), ...(value.listing && { listing: value.listing }) });
  const long = /^--[\w-]+=/.exec(texts[0])?.[0];
  if (long) return texts.every(text => text.startsWith(long)) ? [{ name: resolveLong(long.slice(0, -1), known), value: after(/^--[\w-]+=/) }] : null;
  const opts = [];
  for (let j = 1; /^-[^-]/.test(texts[0]) && j < texts[0].length; j += 1) {
    const lead = texts[0].slice(0, j + 1);
    if (!/\w/.test(lead[j]) || !texts.every(text => text.startsWith(lead) && text.length > lead.length)) return null;
    if (short.includes(lead[j]) || attached.includes(lead[j])) return [...opts, { name: `-${lead[j]}`, value: after(new RegExp(`^${lead}`)) }];
    opts.push({ name: `-${lead[j]}` });
  }
  return null;
}
/** The options in a word such as `-F"$x"` or `-rA$n`, of which only the value at the end is not known (`joined`), or null. */
function attachedOption(value, { short, attached }) {
  if (value.kind !== 'prefix' || !/^-[A-Za-z]/.test(value.prefix)) return null;
  const { kind: _kind, prefix, ...rest } = value;
  const opts = [];
  for (let j = 1; j < prefix.length && /\w/.test(prefix[j]); j += 1) {
    const name = `-${prefix[j]}`;
    if (short.includes(prefix[j]) || attached.includes(prefix[j])) return [...opts, { name, value: Prefix(prefix.slice(j + 1), rest), joined: true }];
    opts.push({ name });
  }
  return null;
}
/**
 * getopt-style split. short: letters that take a value; long: long options that take a value;
 * attached: letters whose optional value is only what follows in the same word (`-U3`);
 * flags: other long options (needed to resolve abbreviations); stop: end at the first operand.
 * Returns { opts: [{ name, value, after }], operands, rest } with after = the number of operands before the option
 * and rest = arguments from the first operand.
 */
export function parseArgs(args, { short = '', attached = '', long = [], flags = [], stop = false } = {}) {
  const opts = [];
  const operands = [];
  const known = [...long, ...flags];
  const add = (...found) => { for (const option of found) opts.push({ ...option, after: operands.length }); };
  for (let i = 0; i < args.length; i += 1) {
    const text = textOf(args[i]);
    if (text === null && args[i].kind === 'prefix' && /^--[\w-]+=/.test(args[i].prefix)) {
      add({ name: resolveLong(/^--[\w-]+/.exec(args[i].prefix)[0], known), value: afterLead(args[i], /^--[\w-]+=/) });
      continue;
    }
    const unknown = text === null ? attachedOption(args[i], { short, attached }) : null;
    if (unknown) { add(...unknown); continue; }
    const shared = text === null ? sharedOption(args[i], { short, attached, known }) : null;
    if (shared) {
      add(...shared);
      // Not every option's value is judged: one that is not resolved stays an operand too, so what reads operands asks.
      if (!stop && !isExact(args[i])) operands.push(args[i]);
      continue;
    }
    if (text === '--') { operands.push(...args.slice(i + 1)); return { opts, operands, rest: args.slice(i + 1) }; }
    if (text === null || text === '-' || !text.startsWith('-')) {
      if (stop) return { opts, operands: args.slice(i), rest: args.slice(i) };
      operands.push(args[i]);
      continue;
    }
    if (text.startsWith('--')) {
      const eq = text.indexOf('=');
      const name = resolveLong(eq < 0 ? text : text.slice(0, eq), known);
      if (eq >= 0) add({ name, value: Lit(text.slice(eq + 1), { taint: args[i].taint }) });
      else if (long.includes(name)) add({ name, value: args[i += 1] ?? Unknown() });
      else add({ name });
      continue;
    }
    for (let j = 1; j < text.length; j += 1) {
      if (attached.includes(text[j])) { add({ name: `-${text[j]}`, ...(j + 1 < text.length && { value: Lit(text.slice(j + 1)) }) }); break; }
      if (!short.includes(text[j])) { add({ name: `-${text[j]}` }); continue; }
      add({ name: `-${text[j]}`, value: j + 1 < text.length ? Lit(text.slice(j + 1)) : args[i += 1] ?? Unknown() });
      break;
    }
  }
  return { opts, operands, rest: [] };
}
export const hasOpt = (parsed, ...names) => parsed.opts.some(option => names.includes(option.name));
export const optValues = (parsed, ...names) => parsed.opts.filter(option => names.includes(option.name) && option.value).map(option => option.value);

/** Values in the word of their option (`-A"$x"`) that a request sends or shows. A secret in them is allowed only where it is a credential: `except`. */
const joinedValues = (parsed, ...except) => parsed.opts.filter(option => option.joined && !except.includes(option.name)).map(option => option.value);

/** Arguments joined with spaces, as `ssh`, `watch` and `eval` do. */
export function joinWords(values) {
  const taint = mergeTaint(...values.map(value => value.taint));
  if (values.length === 1) return values[0];
  if (values.every(value => value.kind === 'lit')) return Lit(values.map(value => value.value).join(' '), { taint });
  const lead = [];
  for (const value of values) { if (value.kind !== 'lit') break; lead.push(value.value); }
  return Prefix(lead.length ? `${lead.join(' ')} ` : '', { taint, multi: true });
}
export const quote = text => (/^[\w./:=@%+,-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`);

// --- command classes ---

export const SHELLS = words('sh bash zsh dash ksh ash mksh');
export const INTERPRETER = /^(python[0-9.]*|pypy[0-9.]*|node|nodejs|ruby|perl|php|deno|bun|Rscript|lua[0-9.]*|osascript|tclsh|irb)$/;
export const AWKS = words('awk gawk mawk nawk');
/** Reading names, sizes or counts only; none of these can print file content. */
export const METADATA = words('ls stat test [ [[ chmod chown chgrp touch du readlink realpath basename dirname mkdir wc cd pushd popd');
/** Arguments are text, not paths or commands. */
export const DATA = words('echo printf print : true false export declare typeset local readonly unset read mapfile readarray set shopt let alias unalias kill pkill pgrep killall sleep seq expr logger wall '
  + 'man which type whereis whatis apropos help hash trap eval exit return shift wait getopts');
/** Arguments that name packages or programs, never a command to run. */
export const NAMES_ONLY = words('apt apt-get aptitude brew pip pip3 pipx dnf yum apk pacman snap gem cargo systemctl service journalctl');
export const PRINTERS = words('echo printf print logger wall mail sendmail notify-send say');
export const NETWORK = words('curl wget nc ncat netcat http https xh telnet socat');
export const DISK_TOOLS = /^(mkfs(\..+)?|mke2fs|mkswap|wipefs|fdisk|sfdisk|cfdisk|gdisk|sgdisk|parted|blkdiscard|hdparm|badblocks)$/;

// Options whose operand is used by the command and never printed: `ssh -i key`, `--env-file`.
export const USED_LONG = ['--config', '--kubeconfig', '--identity', '--identity-file', '--homedir', '--key', '--cert', '--cacert', '--key-file', '--cert-file',
  '--credentials-file', '--password-file', '--netrc-file', '--keyring', '--private-key', '--ssh-key', '--secret-file'];
export const ENV_FILE_USERS = words('docker podman nerdctl docker-compose podman-compose node nodejs bun deno op dotenv');
export const USED_SHORT = { ssh: 'iF', scp: 'iF', sftp: 'iF', 'ssh-add': '', curl: 'EK', docker: '', rclone: '', ansible: '', 'ansible-playbook': '', dotenv: 'ef', mosh: '' };

// The option lists of grep, diff and git (command-specs and classify) must name every option that takes a value: with one
// missing, its value is taken for an option, or a flag that is not listed (`--binary`) for the abbreviation of one that takes a value.
const DIFF = { short: 'CDFILSUWxX', long: ['--exclude', '--exclude-from', '--label', '--from-file', '--to-file', '--width', '--show-function-line', '--tabsize', '--starting-file', '--ignore-matching-lines', '--ifdef', '--line-format', '--horizon-lines', '--palette',
  ...['old', 'new', 'unchanged'].flatMap(type => [`--${type}-line-format`, `--${type}-group-format`]), '--changed-group-format'],
  flags: ['--recursive', '--brief', '--report-identical-files', '--new-file', '--unidirectional-new-file', '--no-dereference', '--ignore-file-name-case', '--no-ignore-file-name-case', '--normal', '--context', '--unified', '--ed', '--rcs', '--side-by-side', '--left-column', '--suppress-common-lines', '--show-c-function', '--expand-tabs', '--initial-tab', '--suppress-blank-empty', '--paginate',
    '--ignore-case', '--ignore-tab-expansion', '--ignore-trailing-space', '--ignore-space-change', '--ignore-all-space', '--ignore-blank-lines', '--text', '--strip-trailing-cr', '--minimal', '--speed-large-files', '--color', '--help', '--version'] };
// Simple readers: letters and long options that take a value.
const READERS = {
  cat: {}, tac: {}, nl: { short: 'bdfhilnsvw' }, less: { short: 'bhjkoOpPtTxyz' }, more: { short: 'n' }, head: { short: 'cn', long: ['--lines', '--bytes'] },
  tail: { short: 'cns', long: ['--lines', '--bytes', '--pid', '--sleep-interval'] }, strings: { short: 'nteo' }, base64: { short: 'w', long: ['--wrap'] }, base32: { short: 'w', long: ['--wrap'] },
  xxd: { short: 'clos' }, od: { short: 'AjNStw' }, hexdump: { short: 'efns' }, bat: { short: 'lrHm', long: ['--language', '--line-range', '--theme', '--style'] },
  zcat: {}, bzcat: {}, xzcat: {}, zstdcat: {}, zless: {}, zmore: {}, gzcat: {}, pr: { short: 'DhlNoSW' }, fold: { short: 'w' }, fmt: { short: 'wpg' }, expand: { short: 't' }, unexpand: { short: 't' },
  cut: { short: 'bcdf', long: ['--bytes', '--characters', '--delimiter', '--fields', '--output-delimiter'] }, paste: { short: 'd' }, rev: {}, column: { short: 'costNRTHEW' },
  diff: DIFF, sdiff: { short: 'wIo' }, colordiff: DIFF, cmp: { short: 'in' }, comm: {}, join: { short: '12aeijotv' }, uniq: { short: 'fsw' },
  tsort: {}, shuf: { short: 'nio' }, split: { short: 'abCln' }, csplit: { short: 'bfn' }, uuencode: {}, iconv: { short: 'fto' }, look: {}, view: {}, vim: {}, vi: {}, nano: {}, emacs: {}, sqlite3: {}, openssl: {},
  md5sum: {}, sha256sum: {}, sha1sum: {}, pygmentize: {}, glow: {}, mdcat: {}, gzip: {}, bzip2: {}, xz: {}, zstd: {},
};
const GREP = { short: 'ABCDdefm', long: ['--after-context', '--before-context', '--context', '--regexp', '--file', '--max-count', '--include', '--exclude', '--exclude-dir', '--exclude-from', '--label', '--directories', '--devices', '--binary-files', '--group-separator'],
  flags: ['--recursive', '--dereference-recursive', '--quiet', '--silent', '--count', '--ignore-case', '--line-number', '--invert-match', '--files-with-matches', '--files-without-match', '--word-regexp', '--no-filename', '--only-matching', '--null', '--fixed-strings', '--extended-regexp', '--perl-regexp', '--basic-regexp', '--color', '--colour', '--binary', '--unix-byte-offsets', '--text', '--null-data', '--no-ignore-case', '--line-regexp', '--no-messages', '--byte-offset',
    '--line-buffered', '--with-filename', '--initial-tab', '--no-group-separator', '--version', '--help'] };
const RG = { short: 'ABCEefgjMmrtTd', long: ['--after-context', '--before-context', '--context', '--regexp', '--file', '--glob', '--iglob', '--max-count', '--type', '--type-not', '--type-add', '--type-clear', '--replace', '--threads', '--max-depth', '--max-columns', '--max-filesize', '--sort', '--sortr', '--color', '--colors', '--ignore-file', '--pre', '--encoding', '--engine'],
  flags: ['--hidden', '--no-ignore', '--unrestricted', '--files', '--count', '--quiet', '--json', '--files-with-matches', '--ignore-case', '--line-number', '--no-ignore-vcs'] };
const UGREP = { short: `${GREP.short}gtOMNJK`, long: [...GREP.long.filter(option => option !== '--group-separator'), '--glob', '--iglob', '--file-type', '--file-extension'], flags: [...GREP.flags, '--ignore-files'] };
const AG = { short: 'ABCGgmpW', long: ['--after', '--before', '--context', '--depth', '--file-search-regex', '--ignore', '--ignore-dir', '--max-count', '--pager', '--path-to-ignore', '--width', '--workers', '--color-line-number', '--color-match', '--color-path'],
  flags: ['--hidden', '--unrestricted', '--skip-vcs-ignores', '--all-types', '--all-text', '--follow', '--count', '--invert-match', '--files-with-matches', '--files-without-matches', '--literal', '--silent'] };
const ACK = { short: 'ABCgmtT', long: ['--after-context', '--before-context', '--context', '--match', '--max-count', '--output', '--pager', '--type', '--type-add', '--type-set', '--type-del', '--ignore-dir', '--ignore-directory', '--ignore-file', '--files-from', '--ackrc'],
  flags: ['--count', '--follow', '--invert-match', '--files-with-matches', '--files-without-matches', '--literal', '--ignore-case'] };
// yq v4, with -L of the jq wrapper of the same name. -s is not listed: there it is --slurp, in v4 --split-exp.
const YQ = { short: 'fLopI', long: ['--from-file', '--front-matter', '--output-format', '--input-format', '--indent', '--split-exp', '--split-exp-file', '--expression', '--csv-separator', '--tsv-separator', '--xml-attribute-prefix', '--xml-content-name', '--xml-directive-name', '--xml-proc-inst-prefix', '--lua-prefix', '--lua-suffix', '--properties-separator', '--shell-key-separator'],
  flags: ['--null-input', '--inplace', '--exit-status', '--no-colors', '--colors', '--no-doc', '--prettyPrint', '--unwrapScalar', '--verbose', '--nul-output', '--string-interpolation'] };
const CP = { short: 'St', long: ['--suffix', '--target-directory', '--mode', '--owner', '--group'], flags: ['--recursive', '--archive', '--symbolic-link', '--link', '--force', '--no-target-directory', '--reflink', '--remove-destination', '--backup', '--preserve', '--parents', '--dereference', '--no-clobber', '--update', '--verbose', '--interactive'] };
export const CURL = { short: 'AbcCdDeEFHKmoPQrTuUwxXyYz', long: ['--data', '--data-binary', '--data-ascii', '--data-raw', '--data-urlencode', '--json', '--form', '--form-string', '--upload-file', '--output', '--output-dir', '--url', '--url-query', '--header',
  '--proxy-header', '--user', '--proxy-user', '--oauth2-bearer', '--user-agent', '--cookie', '--cookie-jar', '--proxy', '--config', '--cacert', '--capath', '--cert', '--key', '--referer', '--max-time', '--connect-timeout', '--write-out', '--request', '--retry', '--retry-delay',
  '--retry-max-time', '--resolve', '--netrc-file', '--trace', '--trace-ascii', '--dump-header', '--range', '--limit-rate', '--max-redirs', '--interface', '--ciphers', '--unix-socket', '--stderr', '--connect-to', '--noproxy', '--max-filesize', '--pass', '--cert-type', '--key-type'],
  flags: ['--verbose', '--silent', '--show-error', '--fail', '--location', '--insecure', '--include', '--head', '--get', '--compressed', '--remote-name', '--netrc', '--trace-time'] };
export const WGET = { short: 'aAeDiIoOPQRtTUwXl', long: ['--output-document', '--output-file', '--append-output', '--directory-prefix', '--post-file', '--post-data', '--body-file', '--body-data', '--header', '--input-file', '--user', '--password', '--user-agent', '--timeout', '--tries', '--method', '--load-cookies', '--save-cookies', '--level', '--accept', '--reject'],
  flags: ['--quiet', '--continue', '--recursive', '--no-check-certificate', '--spider', '--debug'] };
const RSYNC = { short: 'efBTM', long: ['--rsh', '--exclude', '--exclude-from', '--include', '--include-from', '--files-from', '--filter', '--rsync-path', '--backup-dir', '--suffix', '--chmod', '--chown', '--bwlimit', '--timeout', '--port', '--password-file', '--log-file', '--partial-dir', '--temp-dir', '--link-dest', '--compare-dest', '--max-size', '--min-size', '--out-format', '--info'],
  flags: ['--archive', '--recursive', '--delete', '--delete-before', '--delete-after', '--delete-during', '--delete-delay', '--delete-excluded', '--delete-missing-args', '--remove-source-files', '--dry-run', '--verbose', '--compress', '--del', '--progress', '--update'] };
const TAR_VALUE = 'bCfFgHIKLNTVXUM';
const TAR_LONG = ['--file', '--directory', '--files-from', '--exclude', '--exclude-from', '--use-compress-program', '--to-command', '--transform', '--strip-components', '--owner', '--group', '--mode', '--mtime', '--checkpoint-action', '--rsh-command', '--listed-incremental', '--one-top-level',
  // Every option that takes a value, so that `--label --exclude=x` is not taken for an exclude.
  '--add-file', '--after-date', '--blocking-factor', '--exclude-ignore', '--exclude-ignore-recursive', '--exclude-tag', '--exclude-tag-all', '--exclude-tag-under', '--format', '--group-map', '--hole-detection', '--index-file', '--info-script', '--label', '--level',
  '--new-volume-script', '--newer', '--newer-mtime', '--no-quote-chars', '--owner-map', '--pax-option', '--quote-chars', '--quoting-style', '--record-size', '--rmt-command', '--sort', '--sparse-version', '--starting-file', '--suffix', '--tape-length', '--volno-file', '--warning', '--xattrs-exclude', '--xattrs-include', '--xform'];
const TAR_FLAGS = ['--create', '--extract', '--get', '--list', '--append', '--update', '--gzip', '--bzip2', '--xz', '--zstd', '--dereference', '--verbose', '--to-stdout', '--exclude-vcs', '--remove-files', '--anchored', '--no-anchored', '--wildcards', '--no-wildcards', '--wildcards-match-slash', '--no-wildcards-match-slash', '--absolute-names'];

const remoteSpec = text => /^(?:rsync|s?ftp|scp|ssh):\/\/|^(?:[\w.-]+@)?(?:[\w-][\w.-]*|\[[^\]]+\])::?/.test(text) && !/^[./~]/.test(text);
/** `host:path` operand of scp/rsync: known remote. */
export const isRemote = value => value.kind === 'prefix' ? remoteSpec(value.prefix) : knownValues(value).length > 0 && knownValues(value).every(remoteSpec);

const roles = extra => ({ reads: [], trees: [], overwrites: [], writeDirs: [], deletes: [], stdinNames: [], excludes: [], texts: [], used: [], data: [], creates: [], sink: true, ...extra });

// Destination handling shared by cp, mv, install and ln: { sources, target }.
function destination(parsed) {
  const [into] = optValues(parsed, '-t', '--target-directory');
  if (into) return { sources: parsed.operands, target: into };
  if (parsed.operands.length < 2) {
    // `cp $args`: one word may expand to source and destination.
    return parsed.operands[0]?.multi ? { sources: parsed.operands, target: parsed.operands[0] } : { sources: parsed.operands, target: null };
  }
  return { sources: parsed.operands.slice(0, -1), target: parsed.operands.at(-1) };
}

/**
 * What GNU tar really leaves out of each operand: an exclude counts only for the operands after it, matched as the options
 * before it say. After --anchored a name matches at the top only, after --no-wildcards `*` is a plain character.
 * Each -C is relative to the one before it and holds for the operands after it: depth = how many are in force.
 * [{ value, depth, excludes() }], with the operands of --add-file. A function: with thousands of operands the time budget can end it.
 */
function tarTrees(parsed) {
  const excludes = [];
  const added = [];
  let anchored = false;
  let wildcards = true;
  const moves = []; // for each -C: the number of operands before it
  for (const { name, value, after } of parsed.opts) {
    if (name === '-C' || name === '--directory') moves.push(after);
    else if (name === '--anchored' || name === '--no-anchored') anchored = name === '--anchored';
    else if (name === '--wildcards' || name === '--no-wildcards') wildcards = name === '--wildcards';
    else if (name === '--exclude' && value && certain(value) && !anchored && (wildcards || !/[*?[\\]/.test(textOf(value)))) excludes.push({ value, after });
    else if (name === '--add-file' && value) { const count = excludes.length; added.push({ value, depth: moves.length, excludes: () => names(value, excludes.slice(0, count)) }); }
  }
  // `./x` is the name of a member only when `.` is what is archived.
  const names = (operand, found) => found.map(({ value }) => value).filter(value => !textOf(value).startsWith('./') || /^\.\/*$/.test(textOf(operand) ?? ''));
  let depth = 0;
  return [...parsed.operands.map((value, at) => {
    while (moves[depth] <= at) depth += 1;
    return { value, depth, excludes: () => names(value, excludes.filter(({ after }) => after <= at)) };
  }), ...added];
}
/** The first rule that matches decides in rsync: an exclude after an --include that may let a secret file through is not relied on. */
function rsyncExcludes(parsed) {
  const lets = ({ name, value }) => (name === '--include' ? !value || !certain(value) || !(textOf(value).endsWith('/') || neverSecret(textOf(value)))
    : name === '--include-from' || (/^(-f|--filter)$/.test(name) && !/^(-|exclude)[ ,_]/.test(textOf(value ?? Unknown()) ?? '')));
  const end = parsed.opts.findIndex(lets);
  return optValues({ opts: end < 0 ? parsed.opts : parsed.opts.slice(0, end) }, '--exclude').filter(value => !textOf(value)?.startsWith('./'));
}
/**
 * `--include='src/***' --exclude='*'` copies src only: the entries of a source that such rules let through, each with everything
 * below it, or null when the rules are not of that form. What is not let through at the top is not entered, so a deeper
 * include (`a/b/***`) adds nothing by itself. A plain name (`a`, `a/`) may be a directory that a later include reaches into.
 */
function rsyncOnly(parsed) {
  const rules = parsed.opts.filter(({ name }) => /^(--(include|exclude|filter|files-from)|--(include|exclude)-from|--cvs-exclude|--rel.*|-[fFCR])$/.test(name));
  if (!rules.every(({ name, value }) => /^--(include|exclude)$/.test(name) && value && certain(value) && textOf(value) !== '!')) return null;
  const end = rules.findIndex(({ name, value }) => name === '--exclude' && textOf(value) === '*');
  const before = rules.slice(0, Math.max(end, 0));
  if (!before.every(({ name }) => name === '--include')) return null;
  const entries = new Set();
  let whole = false;
  for (const { value } of before) {
    const [, first, more, below] = /^\/?([\w.+-]+)((?:\/[\w.+-]+)*)(\/|\/\*{2,3})?$/.exec(textOf(value)) ?? [];
    if (first && !`${first}${more}`.split('/').some(part => /^\.{1,2}$/.test(part))) { whole ||= Boolean(below?.includes('*')); if (!more) entries.add(first); }
    else if (first || textOf(value).endsWith('/') || !neverSecret(textOf(value))) return null; // `*/`: every directory is entered
  }
  return whole ? [...entries] : null;
}
/** lead: the options that TAR_OPTIONS puts before the arguments. */
function tarRoles(args, lead = []) {
  // `tar czf out.tgz dir`: a first word without a dash is a letter cluster whose values follow in order.
  let list = args;
  const first = textOf(args[0]);
  if (first && !first.startsWith('-') && /^[A-Za-z0-9]+$/.test(first)) {
    const values = [...first].filter(letter => TAR_VALUE.includes(letter));
    list = [...[...first].filter(letter => !TAR_VALUE.includes(letter)).map(letter => Lit(`-${letter}`)),
      ...values.flatMap((letter, i) => (args[1 + i] ? [Lit(`-${letter}`), args[1 + i]] : [])), ...args.slice(1 + values.length)];
  }
  const parsed = parseArgs([...lead, ...list], { short: TAR_VALUE, long: TAR_LONG, flags: TAR_FLAGS });
  const creates = hasOpt(parsed, '-c', '--create', '-r', '--append', '-u', '--update');
  const extracts = hasOpt(parsed, '-x', '--extract', '--get');
  const dirs = optValues(parsed, '-C', '--directory');
  const archive = optValues(parsed, '-f', '--file').filter(value => textOf(value) !== '-' && !isRemote(value));
  const trees = tarTrees(parsed);
  const out = roles({ dirs, used: leftOut(args, parsed, '--exclude'), texts: [...optValues(parsed, '--to-command', '-I', '--use-compress-program', '--rsh-command'),
    ...optValues(parsed, '--checkpoint-action').map(value => afterLead(value, /^exec=/)).filter(Boolean)], stdinNames: creates ? optValues(parsed, '-T', '--files-from') : [] });
  if (creates) { out.trees = trees.map(({ value }) => value); out.treeExcludes = trees.map(({ excludes }) => excludes); out.treeDepths = trees.map(({ depth }) => depth); out.overwrites = archive.map(value => ({ value, base: true })); if (hasOpt(parsed, '--remove-files')) out.deletes = parsed.operands; }
  // Each member goes to the directory in force there. bsdtar puts every member into the last one, so that one always counts.
  if (extracts && !hasOpt(parsed, '-O', '--to-stdout')) out.extractDepths = [...new Set([...trees.map(({ depth }) => depth), dirs.length])];
  if (!creates) out.reads = archive.map(value => ({ value, base: true }));
  return out;
}

const MAX_TAR_FORMS = 16;
/**
 * The other command lines that a tar call may be, each { args, roles }: the options in TAR_OPTIONS come before its arguments,
 * and a word that is one option or another (`for x in --anchored -v; do tar $x ...`) is each of them in turn. The caller
 * judges them besides the line as it is written, so TAR_OPTIONS cannot loosen a verdict where tar may not get it.
 * environment: the value of TAR_OPTIONS, or null. complete: false when there are more forms, or options that are not known.
 */
export function tarForms(args, environment) {
  let complete = true;
  let leads = [[]];
  if (environment) {
    const texts = environment.placeholder ? [] : knownValues(environment);
    const plain = texts.filter(text => !/['"\\]/.test(text)); // tar has quoting rules of its own
    complete = texts.length > 0 && plain.length === texts.length && plain.length <= MAX_TAR_FORMS;
    if (plain.length) leads = plain.slice(0, MAX_TAR_FORMS).map(text => text.split(/\s+/).filter(Boolean).map(word => Lit(word, { taint: environment.taint })));
  }
  let lines = [[]];
  for (const [at, value] of args.entries()) {
    const texts = textOf(value) === null ? knownValues(value) : [];
    // An --exclude with several values leaves nothing out for sure (tarTrees); split, each one would.
    const split = texts.length > 1 && !texts.every(text => text.startsWith('--exclude=')) && texts.some(text => text.startsWith('-') || (at === 0 && /^[A-Za-z0-9]+$/.test(text)));
    if (split && lines.length * texts.length * leads.length <= MAX_TAR_FORMS) lines = lines.flatMap(line => texts.map(text => [...line, Lit(text, { taint: value.taint })]));
    else { if (split) complete = false; for (const line of lines) line.push(value); }
  }
  const forms = leads.flatMap(lead => lines.filter(() => lead.length || lines.length > 1).map(line => ({ args: line, roles: tarRoles(line, lead) })));
  return { forms, complete };
}

/** Names a command leaves out, in both spellings (`--exclude x`, `--exclude=x`): they are not files it reads. */
const leftOut = (args, parsed, ...names) => [...optValues(parsed, ...names), ...args.filter(value => knownValues(value).length && isExact(value) && knownValues(value).every(text => /^--exclude(-dir)?=/.test(text)))];

/** One known text: of `-x "$x"` with several possibilities, none is left out for sure. */
export const certain = value => textOf(value) !== null;

const grepRoles = (args, spec, name) => {
  const parsed = parseArgs(args, spec);
  const patterns = optValues(parsed, '-e', '--regexp', '--match');
  const files = optValues(parsed, '-f', '--file');
  // `ag -g x`, `ack -g x` and `ack -f` print file names.
  const listOnly = hasOpt(parsed, '--files') || ((name === 'ag' || name === 'ack') && hasOpt(parsed, '-g')) || (name === 'ack' && hasOpt(parsed, '-f'));
  const operands = [...parsed.operands];
  if (!patterns.length && !files.length && !listOnly && operands.length) patterns.push(operands.shift());
  return roles({ reads: files, search: { name, parsed, patterns, paths: operands,
    recursive: /^(rg|ag|ack|rgrep|ugrep|ug)$/.test(name) || hasOpt(parsed, '-r', '-R', '--recursive', '--dereference-recursive') || optValues(parsed, '-d', '--directories').some(value => textOf(value) === 'recurse'),
    quiet: (name !== 'ag' && hasOpt(parsed, '-q', '--quiet', '--silent')) || hasOpt(parsed, '-c', '--count') || (listOnly && name !== 'rg') },
    data: [...patterns, ...(name === 'ag' || name === 'ack' ? optValues(parsed, '--ignore', '--ignore-dir', '--ignore-directory') : [])],
    used: leftOut(args, parsed, '--exclude', '--exclude-dir') });
};

/** Operand roles of a command that touches files, or null when the command is not modelled. tick: ends a long list when the time budget is spent. */
export function operandRoles(name, args, tick = () => {}) {
  if (Object.hasOwn(READERS, name)) {
    const parsed = parseArgs(args, READERS[name]);
    const out = roles({ reads: name === 'openssl' || name === 'sqlite3' ? [] : parsed.operands });
    if (READERS[name] === DIFF) {
      out.reads.push(...optValues(parsed, '--from-file', '--to-file'));
      // A label is text that is printed, not a file.
      out.used = [...leftOut(args, parsed, '-x', '--exclude'), ...optValues(parsed, '-L', '--label'), ...args.filter(value => /^--label=/.test(textOf(value) ?? ''))];
      if (!hasOpt(parsed, '-q', '--brief')) {
        // -x matches base names: a pattern with a slash leaves nothing out.
        out.excludes = optValues(parsed, '-x', '--exclude').filter(certain).filter(value => !textOf(value).includes('/'));
        // Of a file that only one of two trees has, diff prints just the name; -N and -P print it, and names may be paired without their case.
        const paired = !hasOpt(parsed, '-N', '-P', '--new-file', '--unidirectional-new-file', '--ignore-file-name-case');
        if (hasOpt(parsed, '-r', '--recursive')) { out.paired = paired && out.reads.length === 2; out.trees = out.reads; out.reads = []; } else { out.paired = paired; out.shallow = [...out.reads]; }
      }
    }
    if (name === 'sdiff') { out.paired = true; out.shallow = [...out.reads]; }
    // `openssl x509` parses certificates only: its input is used, not shown as is.
    if (name === 'openssl' && textOf(args[0]) !== 'x509') out.reads = [...args.keys()].filter(i => textOf(args[i]) === '-in' && args[i + 1]).map(i => args[i + 1]);
    if (name === 'openssl') out.overwrites = [...args.keys()].filter(i => textOf(args[i]) === '-out' && args[i + 1]).map(i => ({ value: args[i + 1] }));
    if (name === 'sqlite3') out.reads = parsed.operands.slice(0, 1);
    if (name === 'openssl' && textOf(args[0]) === 'x509') out.used = [...args];
    if (['gzip', 'bzip2', 'xz', 'zstd'].includes(name) && !hasOpt(parsed, '-c', '-k', '-t', '-l') && name !== 'zstd') out.deletes = parsed.operands;
    return out;
  }
  switch (name) {
    case 'grep': case 'egrep': case 'fgrep': case 'zgrep': case 'rgrep': return grepRoles(args, GREP, name);
    case 'ugrep': case 'ug': return grepRoles(args, UGREP, name);
    case 'rg': return grepRoles(args, RG, name);
    case 'ag': return grepRoles(args, AG, name);
    case 'ack': return grepRoles(args, ACK, name);
    case 'jq': case 'yq': {
      // --arg/--argjson take two words, --slurpfile/--rawfile a name and a file.
      const kept = [];
      const reads = [];
      for (let i = 0; i < args.length; i += 1) {
        const text = textOf(args[i]);
        if (/^--(arg|argjson)$/.test(text ?? '')) { i += 2; continue; }
        if (/^--(slurpfile|rawfile)$/.test(text ?? '')) { if (args[i + 2]) reads.push(args[i + 2]); i += 2; continue; }
        if (/^--(indent|tab)$/.test(text ?? '')) { i += Number(text === '--indent'); continue; }
        kept.push(args[i]);
      }
      const yq = name === 'yq';
      const parsed = parseArgs(kept, yq ? YQ : { short: 'fL', long: ['--from-file'] });
      const files = optValues(parsed, '--from-file', ...(yq ? [] : ['-f']));
      const stated = yq ? optValues(parsed, '--expression') : [];
      // yq: -f is --front-matter or a program file, -s is --split-exp (with a value) or --slurp (without).
      // Which operand is the program depends on it, so the leading ones are judged as a program and as a file.
      const slurp = yq && hasOpt(parsed, '-s');
      const either = slurp || (yq && hasOpt(parsed, '-f'));
      // `yq e PROGRAM FILE...`: the subcommand is not the program. A single word after it may be either.
      const sub = yq && /^(e|eval|ea|eval-all)$/.test(textOf(parsed.operands[0]) ?? '');
      const operands = sub ? parsed.operands.slice(1) : parsed.operands;
      const first = files.length || stated.length ? 0 : 1; // the first file among the operands
      const program = operands.slice(0, first && 1 + Number(slurp));
      return roles({ reads: [...reads, ...files, ...(yq ? optValues(parsed, '-f', '--split-exp-file') : []), ...operands.slice(program.length), ...(either || (sub && operands.length === 1) ? program : [])], data: [...stated, ...optValues(parsed, '--split-exp'), ...program],
        overwrites: yq && hasOpt(parsed, '-i', '--inplace') ? operands.slice(first).map(value => ({ value })) : [] });
    }
    case 'sort': {
      const parsed = parseArgs(args, { short: 'koStT', long: ['--key', '--output', '--buffer-size', '--field-separator', '--temporary-directory', '--files0-from', '--parallel'] });
      return roles({ reads: parsed.operands, overwrites: optValues(parsed, '-o', '--output').map(value => ({ value })) });
    }
    case 'cp': case 'install': {
      const parsed = parseArgs(args, name === 'cp' ? CP : { short: 'gmotST', long: CP.long, flags: ['--directory'] });
      if (name === 'install' && hasOpt(parsed, '-d', '--directory')) return roles({ used: parsed.operands, creates: parsed.operands });
      const { sources, target } = destination(parsed);
      const recursive = hasOpt(parsed, '-r', '-R', '-a', '--recursive', '--archive');
      return roles({ [recursive ? 'trees' : 'reads']: sources, overwrites: target ? [{ value: target, created: true }] : [], links: hasOpt(parsed, '-s', '--symbolic-link') && name === 'cp' ? { sources, target } : null });
    }
    case 'mv': {
      const { sources, target } = destination(parseArgs(args, CP));
      return roles({ reads: sources, moves: sources, overwrites: target ? [{ value: target }] : [] });
    }
    case 'ln': {
      const parsed = parseArgs(args, { short: 'St', long: ['--suffix', '--target-directory'], flags: ['--symbolic', '--force', '--relative', '--no-dereference', '--no-target-directory', '--verbose'] });
      const { sources, target } = destination(parsed);
      const symbolic = hasOpt(parsed, '-s', '--symbolic');
      return roles({ reads: sources, overwrites: target && hasOpt(parsed, '-f', '--force') ? [{ value: target, link: true }] : [], links: { sources, target, hard: !symbolic }, sink: false });
    }
    case 'rm': case 'rmdir': case 'unlink': case 'trash': case 'trash-put': case 'srm':
      return roles({ deletes: parseArgs(args).operands });
    case 'shred': return roles({ deletes: parseArgs(args, { short: 'ns', long: ['--iterations', '--size', '--random-source'] }).operands });
    case 'truncate': return roles({ overwrites: parseArgs(args, { short: 'sr', long: ['--size', '--reference'] }).operands.map(value => ({ value })) });
    case 'tee': {
      const parsed = parseArgs(args, { flags: ['--append', '--ignore-interrupts'] });
      const append = hasOpt(parsed, '-a', '--append');
      return roles({ overwrites: append ? [] : parsed.operands.map(value => ({ value })), creates: append ? parsed.operands : [], sink: false });
    }
    case 'dd': {
      const pick = lead => args.map(value => afterLead(value, lead)).filter(Boolean);
      return roles({ reads: pick(/^if=/), overwrites: pick(/^of=/).map(value => ({ value })) });
    }
    case 'tar': case 'bsdtar': case 'gtar': return tarRoles(args);
    case 'pax': {
      const parsed = parseArgs(args, { short: 'bfopsxEGTUB' });
      return hasOpt(parsed, '-w') ? roles({ trees: parsed.operands, stdinNames: parsed.operands.length ? [] : [null] }) : roles({ writeDirs: hasOpt(parsed, '-r') ? [Lit('.')] : [] });
    }
    case 'cpio': {
      const parsed = parseArgs(args, { short: 'CDEFHIMORW', long: ['--file', '--directory', '--format'], flags: ['--create', '--extract', '--pass-through', '--list'] });
      if (hasOpt(parsed, '-o', '--create', '-p', '--pass-through')) return roles({ stdinNames: [null] });
      return roles({ writeDirs: hasOpt(parsed, '-i', '--extract') && !hasOpt(parsed, '-t') ? [optValues(parsed, '-D', '--directory')[0] ?? Lit('.')] : [] });
    }
    case 'zip': {
      const at = args.findIndex(value => /^(-x|--exclude)$/.test(textOf(value) ?? ''));
      const parsed = parseArgs(at < 0 ? args : args.slice(0, at), { short: 'bntZ' });
      const [archive, ...files] = parsed.operands;
      return roles({ [hasOpt(parsed, '-r', '-R', '--recurse-paths') ? 'trees' : 'reads']: files, excludes: at < 0 ? [] : args.slice(at + 1), stdinNames: hasOpt(parsed, '-@') ? [null] : [],
        overwrites: archive && textOf(archive) !== '-' ? [{ value: archive }] : [], deletes: hasOpt(parsed, '-m') ? files : [] });
    }
    case 'unzip': {
      const parsed = parseArgs(args, { short: 'dxP' });
      return hasOpt(parsed, '-l', '-p', '-t', '-Z', '-v') ? roles({ reads: parsed.operands.slice(0, 1) }) : roles({ writeDirs: [optValues(parsed, '-d')[0] ?? Lit('.')] });
    }
    case '7z': case '7za': case '7zz': {
      const [verb, archive, ...files] = args.filter(value => !textOf(value)?.startsWith('-'));
      const out = args.map(value => afterLead(value, /^-o(?=.)/)).find(Boolean);
      if (['a', 'u'].includes(textOf(verb))) return roles({ trees: files, overwrites: archive ? [{ value: archive }] : [] });
      return roles({ writeDirs: ['x', 'e'].includes(textOf(verb)) ? [out ?? Lit('.')] : [] });
    }
    case 'rsync': {
      const parsed = parseArgs(args, RSYNC);
      const removing = parsed.opts.some(option => /^--del/.test(option.name));
      const target = parsed.operands.length > 1 ? parsed.operands.at(-1) : null;
      const sources = target ? parsed.operands.slice(0, -1) : parsed.operands;
      const dry = hasOpt(parsed, '-n', '--dry-run');
      const local = sources.filter(value => !isRemote(value));
      // The rules are relative to a source only when its content is what is copied: `dir/`, `.`.
      const only = local.every(value => /(^|\/)\.?$/.test(textOf(value) ?? '-')) ? rsyncOnly(parsed) : null;
      const trees = only ? local.flatMap(value => only.map(entry => { tick(); return Lit(`${textOf(value).replace(/\/$/, '')}/${entry}`); })) : local;
      return roles({ trees, excludes: only ? [] : rsyncExcludes(parsed), used: leftOut(args, parsed, '--exclude'), texts: optValues(parsed, '-e', '--rsh', '--rsync-path'), stdinNames: optValues(parsed, '--files-from'),
        writeDirs: target && !dry && !isRemote(target) ? [target] : [], remoteDeletes: removing && !dry && target && isRemote(target) ? [target] : [], moves: hasOpt(parsed, '--remove-source-files') ? sources.filter(value => !isRemote(value)) : [] });
    }
    case 'scp': case 'sftp': {
      const parsed = parseArgs(args, { short: 'cFiJloPSDX' });
      const target = parsed.operands.length > 1 ? parsed.operands.at(-1) : null;
      const sources = (target ? parsed.operands.slice(0, -1) : parsed.operands).filter(value => !isRemote(value));
      return roles({ [hasOpt(parsed, '-r') ? 'trees' : 'reads']: name === 'scp' ? sources : [], overwrites: name === 'scp' && target && !isRemote(target) ? [{ value: target }] : [] });
    }
    case 'curl': {
      const parsed = parseArgs(args, CURL);
      const reads = [...optValues(parsed, '-T', '--upload-file')];
      const sent = [];
      for (const { name: option, value } of parsed.opts) {
        if (!value) continue;
        if (/^(-d|--data|--data-binary|--data-ascii|--json)$/.test(option)) { const file = afterLead(value, /^@/); if (file) reads.push(file); else sent.push(value); }
        if (option === '--data-urlencode') { const file = afterLead(value, /^[^=@]*@/); if (file) reads.push(file); else sent.push(value); }
        if (/^(-F|--form)$/.test(option)) { const file = afterLead(value, /^[^=]*=[@<]"?/); if (file) reads.push(cutAt(file, /[;"]/)); else sent.push(value); }
        if (/^(--data-raw|--form-string|--url|--url-query)$/.test(option)) sent.push(value);
      }
      const urls = [...parsed.operands, ...optValues(parsed, '--url')];
      return roles({ reads: [...reads.filter(value => !['-', '.'].includes(textOf(value))), ...urls.map(value => afterLead(value, /^file:\/\/(localhost)?/i)).filter(Boolean)], sent: [...sent, ...parsed.operands, ...joinedValues(parsed, '-H', '-u')], printed: optValues(parsed, '-w', '--write-out'),
        overwrites: optValues(parsed, '-o', '--output', '-c', '--cookie-jar', '-D', '--dump-header', '--trace', '--trace-ascii', '--stderr').filter(value => textOf(value) !== '-').map(value => ({ value, dirs: optValues(parsed, '--output-dir') })),
        verbose: hasOpt(parsed, '-v', '--verbose', '--trace', '--trace-ascii'), headers: optValues(parsed, '-H', '--header', '-u', '--user', '--oauth2-bearer', '-b', '--cookie'), http: { method: textOf(optValues(parsed, '-X', '--request')[0]), urls } });
    }
    case 'wget': {
      const parsed = parseArgs(args, WGET);
      return roles({ reads: [...optValues(parsed, '--post-file', '--body-file', '-i', '--input-file')], sent: [...parsed.operands, ...optValues(parsed, '--post-data', '--body-data'), ...joinedValues(parsed)],
        overwrites: optValues(parsed, '-O', '--output-document', '-o', '--output-file', '--save-cookies').filter(value => textOf(value) !== '-').map(value => ({ value })),
        writeDirs: optValues(parsed, '-P', '--directory-prefix'), verbose: hasOpt(parsed, '-d', '--debug'), headers: optValues(parsed, '--header') });
    }
    case 'nc': case 'ncat': case 'netcat': case 'telnet': case 'socat': case 'http': case 'https': case 'xh':
      return roles({ sent: args.filter(value => !/^[\w-]+:/.test(value.kind === 'prefix' ? value.prefix : textOf(value) ?? '')), sink: name.length < 6 || name === 'netcat' });
    default: return null;
  }
}
function cutAt(value, pattern) {
  if (!knownValues(value).length) return value;
  return SetOf(knownValues(value).map(text => text.split(pattern)[0]), { complete: isExact(value), taint: value.taint, ...(value.placeholder && { placeholder: true }) });
}

// --- commands that run another command ---

const ASSIGN = /^([A-Za-z_]\w*)=/;
const strip = (args, spec) => parseArgs(args, { ...spec, stop: true });
const argv = (rest, extra) => (rest.length ? [{ argv: rest, ...extra }] : []);

// Option grammars of plain prefixes: what follows is the inner command, after `skip` operands.
const PREFIXES = {
  nohup: {}, setsid: {}, chronic: {}, builtin: {}, nice: { short: 'n', long: ['--adjustment'] }, ionice: { short: 'cnpPu', long: ['--class', '--classdata'] },
  timeout: { short: 'ks', long: ['--kill-after', '--signal'], skip: 1 }, time: { short: 'fo', long: ['--format', '--output'] }, stdbuf: { short: 'ioe', long: ['--input', '--output', '--error'] },
  sudo: { short: 'aCcDghpRrtTUu', long: ['--user', '--group', '--host', '--prompt', '--chdir', '--chroot', '--close-from', '--role', '--type'] }, doas: { short: 'uC' }, pkexec: { long: ['--user'] }, run0: { long: ['--user', '--unit'] },
  strace: { short: 'abeEIoOpPsSuUX', long: ['--trace', '--output', '--expr'] }, ltrace: { short: 'aAeFlnopsuxX' }, 'systemd-run': { short: 'EHMpt', long: ['--unit', '--property', '--slice', '--uid', '--gid', '--working-directory', '--setenv', '--description', '--on-active', '--on-calendar'] },
  busybox: {}, toybox: {}, taskset: { short: 'p', skip: 1 }, chrt: { short: 'TPD', skip: 1 }, unbuffer: {}, caffeinate: { short: 'tw' }, 'dbus-run-session': {}, faketime: { short: 'f', skip: 1 }, unshare: { short: 'SGRw' }, chroot: { skip: 1 },
  npx: { short: 'pcw', long: ['--package', '--call', '--workspace'] }, bunx: {}, uvx: { long: ['--from', '--with', '--python'] }, screen: { short: 'chpRSstT' }, setarch: {}, catchsegv: {}, valgrind: {},
};

/**
 * xargs/parallel/find -exec: the inner words with `token` replaced, or null when none has it.
 * unresolved: a word with several known texts and unknown items is one of those texts or anything else, so sinks ask.
 * Where such a word may be one option or another, the items are appended as well: parseArgs cannot tell whose value it is.
 */
export function substituteItems(rest, token, items, { unresolved = false } = {}) {
  let used = false;
  let unclear = false;
  const out = rest.flatMap(value => {
    const text = textOf(value);
    if (token && text === null && knownValues(value).some(known => known.includes(token))) {
      // `$dir/{}` with several directories; placeholder: the known texts are not the words the command gets.
      used = true;
      const leads = new Set(knownValues(value).map(known => /^(--[\w-]+=|-\w|-|)/.exec(known)[0]));
      if (unresolved && [...leads].some(Boolean) && (leads.size > 1 || leads.has('-') || !isExact(value))) unclear = true;
      if (!items.every(item => item.kind === 'lit')) return [{ ...value, placeholder: true, ...(unresolved && { kind: 'set', values: knownValues(value), complete: false, plain: false, listing: items.find(item => item.kind !== 'lit').listing ?? null }) }];
      return [SetOf(knownValues(value).flatMap(known => items.map(item => known.split(token).join(item.value))), { complete: isExact(value), taint: value.taint })];
    }
    if (!token || text === null || !text.includes(token)) return [value];
    used = true;
    // One item with several possibilities (see jobs()): the word has them too.
    if (items.length === 1 && items[0].kind === 'set' && isExact(items[0]) && !items[0].multi) return [SetOf(items[0].values.map(item => text.split(token).join(item)), { taint: items[0].taint })];
    // filled: the value holds an item that is not known.
    if (text === token) return items.map(item => (item.kind === 'lit' ? item : { ...item, filled: true }));
    if (items.every(item => item.kind === 'lit')) return items.map(item => Lit(text.split(token).join(item.value)));
    const [before, ...after] = text.split(token);
    const suffix = after.length === 1 ? after[0] : '';
    return [before ? Prefix(before, { suffix, filled: true }) : { ...(items[0] ?? Unknown()), multi: false, suffix, filled: true }];
  });
  return used ? [...out, ...(unclear ? items : [])] : null;
}

const MAX_JOBS = 16;
/**
 * The command lines that xargs or parallel runs for `build(items)`. With several known items there is one per `size` items,
 * so of `--exclude={}` each holds one name only. The line with all of them is kept: how they are grouped is not always
 * known, and a pair (`xargs -n2 diff`) counts as a pair. Past MAX_JOBS the last line has a word with every item as a possibility.
 */
function jobs(items, build, size = 1) {
  const all = build(items);
  if (items.length <= size || !items.every(item => item.kind === 'lit')) return [all];
  const chunks = [];
  for (let i = 0; i < items.length && chunks.length < MAX_JOBS; i += size) chunks.push(items.slice(i, i + size));
  const rest = items.length > MAX_JOBS * size ? [build([SetOf(items.map(item => item.value), { taint: mergeTaint(...items.map(item => item.taint)) })])] : [];
  return [all, ...chunks.map(build), ...rest];
}

// -i[R], -l[N] and -e[E], and their long forms, take only an attached value.
const XARGS = { short: 'IanPLsdE', attached: 'ile', long: ['--max-args', '--max-procs', '--max-chars', '--delimiter', '--arg-file', '--process-slot-var'], flags: ['--replace', '--max-lines', '--eof', '--null', '--no-run-if-empty', '--verbose', '--interactive', '--exit', '--open-tty', '--show-limits'], stop: true };
/** forms: how many command lines the options that come from a loop may still make. */
function xargs(args, call, forms = MAX_JOBS) {
  if (forms < 1) return [{ text: Unknown() }];
  const parsed = parseArgs(args, XARGS);
  const [first, ...others] = parsed.rest;
  const lead = args.slice(0, args.length - parsed.rest.length);
  // Without `=` it takes no value: the next word is the command, but BSD xargs reads a number there.
  const last = parsed.opts.at(-1);
  if (first && last?.name === '--max-lines' && !last.value && textOf(lead.at(-1)) !== '--' && /^\d+$/.test(textOf(first) ?? '')) {
    return xargs([...lead.slice(0, -1), Lit(`--max-lines=${textOf(first)}`), ...others], call, forms - 1);
  }
  // `xargs $o cat` in a loop: each option makes a command line of its own. multi: `$o` is several words (`-n 2`), in which order is not known.
  if (first && textOf(first) === null && knownValues(first).some(text => text.startsWith('-'))) {
    const texts = knownValues(first);
    if (texts.length > forms) return [{ text: Unknown() }];
    const left = Math.floor(forms / Math.max(2, texts.length));
    return [...texts.flatMap(text => xargs([...lead, Lit(text, { taint: first.taint }), ...others], call, left)), ...(isExact(first) && !first.multi ? [] : [{ text: Unknown() }])];
  }
  // Which words are replaced is not known, or what `-l"$n"`, `-e"$x"` and `-E"$x"` do.
  if (!optValues(parsed, '-I', '-i', '--replace').every(certain) || parsed.opts.some(({ name, value, joined }) => joined && /^-[leE]$/.test(name) && !certain(value))) return [{ text: Unknown() }];
  // Of -I and -n, -L or -l the last one counts, so -I drops those before it.
  let token = null;
  let counts = [];
  let lines = false; // one command per input line
  for (const { name, value } of parsed.opts) {
    if (/^(-I|-i|--replace)$/.test(name)) { token = value ? textOf(value) : '{}'; counts = []; lines = false; }
    if (/^(-n|--max-args)$/.test(name)) counts.push(value ? Number(textOf(value)) : NaN);
    if (/^(-L|-l|--max-lines)$/.test(name)) lines = true;
  }
  const delimiter = optValues(parsed, '-d', '--delimiter');
  const known = !hasOpt(parsed, '-a', '--arg-file') && !delimiter.some(value => !['\\n', '\n', '\\0'].includes(textOf(value)));
  const items = call.items(known);
  if (!parsed.rest.length) return [];
  // A -n that is not known may be 1: each item is judged alone, besides the line with all of them.
  const size = lines ? 1 : counts.at(-1) >= 1 ? Math.floor(counts.at(-1)) : counts.length ? 1 : Infinity;
  // With -0 the whole input is one item, unless it has a NUL: then it is not a known one.
  const zero = hasOpt(parsed, '-0', '--null') || delimiter.some(value => textOf(value) === '\\0');
  const input = zero && known ? call.whole?.() ?? [] : [];
  // -s: a command line that is longer is split between any two items, so each item is judged alone too.
  const limits = optValues(parsed, '-s', '--max-chars');
  const limited = list => limits.length > 0 && size > 1 && !(parsed.rest.every(certain)
    && Number(textOf(limits.at(-1))) >= [...parsed.rest, ...list].reduce((sum, value) => sum + Buffer.byteLength(textOf(value) ?? '') + 1, 0));
  // -I and -d '\n' take a whole line as one item. The words are judged as well.
  const lists = byLine => { const whole = [...(byLine ? wholeLines(call, known) : []), ...input]; return [items, ...(whole.length ? [whole] : [])]; };
  const append = some => ({ argv: [...parsed.rest, ...some], stdin: null });
  const appended = () => lists(delimiter.length > 0).flatMap(list => [...jobs(list, append, size), ...(limited(list) ? jobs(list, append).slice(1) : [])]);
  if (!token) return appended();
  const replaced = lists(true).flatMap(list => jobs(list, some => ({ argv: substituteItems(parsed.rest, token, some) ?? parsed.rest, stdin: null })));
  // After a later -n, -L or -l the items are appended. Only `-n1` leaves -I as it is.
  return lines || counts.some(count => count !== 1) ? [...replaced, ...appended()] : replaced;
}
/** The lines of a known input, where at least one is more than one word; else none, as they are the items already. */
function wholeLines(call, known) {
  const found = call.lines?.(known) ?? [];
  return found.some(line => /\s/.test(textOf(line))) ? found : [];
}
function parallel(args, call) {
  const parsed = parseArgs(args, { short: 'jNnCaSLsP', long: ['--jobs', '--delay', '--timeout', '--joblog', '--retries', '--colsep', '--arg-file', '--sshlogin', '--results', '--tmpdir', '--workdir', '--max-args'], stop: true });
  const at = parsed.rest.findIndex(value => /^:::\+?$/.test(textOf(value) ?? ''));
  const files = parsed.rest.findIndex(value => /^::::\+?$/.test(textOf(value) ?? ''));
  const end = [at, files].filter(i => i >= 0).sort((a, b) => a - b)[0] ?? parsed.rest.length;
  const listed = files >= 0 || hasOpt(parsed, '-a', '--arg-file');
  const items = listed ? call.items(false) : at >= 0 ? parsed.rest.slice(at + 1).filter(value => textOf(value) !== ':::') : call.items(true);
  // An input line is one item. The words are judged as well.
  const whole = listed || at >= 0 ? [] : wholeLines(call, true);
  if (whole.length) return [items, whole].flatMap(list => parallel(args, { items: () => list }));
  const rest = parsed.rest.slice(0, end);
  if (!rest.length) return items.map(value => ({ text: value }));
  // "cat $dir/{}" with several directories: each text is a command line of its own.
  if (rest.length === 1 && textOf(rest[0]) === null && knownValues(rest[0]).some(text => /\s/.test(text) && text.includes('{}'))) {
    return [...knownValues(rest[0]).flatMap(text => parallel([Lit('--'), Lit(text, { taint: rest[0].taint }), ...parsed.rest.slice(end)], { items: () => items })), ...(isExact(rest[0]) ? [] : [{ text: Unknown() }])];
  }
  if (rest.length === 1 && /\s/.test(textOf(rest[0]) ?? '')) {
    if (items.every(item => item.kind === 'lit')) return items.map(item => ({ text: Lit(textOf(rest[0]).includes('{}') ? textOf(rest[0]).split('{}').join(quote(item.value)) : `${textOf(rest[0])} ${quote(item.value)}`) }));
    const inner = textOf(rest[0]).trim().split(/\s+/);
    return /[|&;<>()$`"'\\]/.test(textOf(rest[0])) ? [{ text: Unknown() }] : jobs(items, some => ({ argv: substituteItems(inner.map(word => Lit(word)), '{}', some) ?? [...inner.map(word => Lit(word)), ...some] }));
  }
  return jobs(items, some => ({ argv: substituteItems(rest, '{}', some, { unresolved: true }) ?? [...rest, ...some] }));
}

const FIND_EXEC = /^-(exec|execdir|ok|okdir)$/;
const FIND_ACTION = /^-(exec|execdir|ok|okdir|delete|ls|fls|print|print0|printf|fprint|fprint0|fprintf)$/;
const FIND_VALUE = words('-name -iname -path -ipath -wholename -iwholename -regex -iregex -type -xtype -mtime -ctime -atime -mmin -cmin -amin -newer -anewer -cnewer -size -perm -user -group -uid -gid -maxdepth -mindepth -printf -fstype -links -inum -samefile -regextype -lname -ilname -newermt -newerct -used');
/**
 * `find` as a listing. understood: false when an operator changes which names are printed.
 * Tests run left to right, so one after the first action does not limit what that action gets: it
 * is left out here. So is a test inside a negated group.
 * { roots, names: [{ pattern, nocase }], prunesGit, follow, maxDepth, type, execs: [argv], deletes, writes, understood }
 */
export function parseFind(args) {
  const out = { roots: [], names: [], notNames: [], prunesGit: false, follow: false, maxDepth: null, type: null, execs: [], deletes: false, writes: [], understood: true, dynamic: false };
  let i = 0;
  for (; i < args.length; i += 1) {
    const text = textOf(args[i]);
    if (/^-([HPL]|O\d*)$/.test(text ?? '')) { out.follow ||= text === '-L'; continue; }
    if (text === '-D') { i += 1; continue; }
    if (text === '--') { out.understood = false; continue; }
    break;
  }
  for (; i < args.length && !/^[-(!]/.test(textOf(args[i]) ?? 'x'); i += 1) out.roots.push(args[i]);
  if (!out.roots.length) out.roots.push(Lit('.'));
  let negated = false;
  let acted = false;
  const groups = []; // for each open parenthesis: is it negated, itself or by an outer one
  for (; i < args.length; i += 1) {
    const text = textOf(args[i]);
    if (FIND_ACTION.test(text ?? '')) acted = true;
    const narrows = !acted && !groups.at(-1);
    if (text === '(') groups.push(negated || Boolean(groups.at(-1)));
    if (text === ')') groups.pop();
    if (text === null) { out.understood = false; out.dynamic ||= Boolean(args[i].multi) || args[i].kind !== 'lit'; continue; }
    if (text === '!' || text === '-not') { negated = !negated; continue; }
    if (FIND_EXEC.test(text)) {
      let end = i + 1;
      while (end < args.length && textOf(args[end]) !== ';' && !(textOf(args[end]) === '+' && textOf(args[end - 1]) === '{}')) end += 1;
      out.execs.push(args.slice(i + 1, end));
      i = end;
    } else if (text === '-delete') out.deletes = true;
    else if (text === '-L' || text === '-follow') out.follow = true;
    else if (/^-(fprintf|fprint|fprint0|fls)$/.test(text)) { if (args[i + 1]) out.writes.push(args[i + 1]); i += text === '-fprintf' ? 2 : 1; } else if (/^-files0-from$/.test(text)) { out.understood = false; i += 1; } else if (FIND_VALUE.has(text)) {
      const value = args[i += 1];
      const pattern = textOf(value);
      if (/^-i?name$/.test(text) && !negated && narrows) { if (pattern === null) out.understood = false; else out.names.push({ pattern, nocase: text === '-iname' }); }
      if (/^-i?name$/.test(text) && negated && narrows && pattern !== null) out.notNames.push({ pattern, nocase: text === '-iname' });
      if (/^-i?(path|wholename)$/.test(text) && negated && narrows && /(^|\/)\.git\/?\*?$/.test(pattern ?? '')) out.prunesGit = true;
      if (text === '-maxdepth') out.maxDepth = Number(pattern);
      if (text === '-type' && !negated && narrows) out.type = pattern;
      if (text === '-printf') out.understood = false;
    } else if (/^(-o|-or|,|\(|\)|-prune|-ls)$/.test(text)) out.understood = false;
    negated = false;
  }
  return out;
}

const DOCKER_VALUE = ['--volume', '--workdir', '--env', '--env-file', '--name', '--publish', '--network', '--net', '--user', '--mount', '--entrypoint', '--platform', '--label', '--memory', '--cpus', '--gpus', '--ulimit', '--add-host', '--device', '--shm-size', '--restart',
  '--log-driver', '--log-opt', '--cap-add', '--cap-drop', '--security-opt', '--tmpfs', '--hostname', '--ipc', '--pid', '--dns', '--link', '--volumes-from', '--cidfile', '--pull', '--runtime', '--stop-signal', '--expose', '--group-add', '--userns', '--cgroupns', '--index'];
const DOCKER_GLOBAL = { short: 'HlfpcnT', long: ['--host', '--context', '--config', '--log-level', '--file', '--project-name', '--project-directory', '--env-file', '--profile', '--namespace', '--kubeconfig', '--cluster'] };
/** The host directory of a --mount value, with what is not known of it (`src=~/{}`); as docker, the last `src=` counts. */
function mountSource(value) {
  const key = /^(?:[\s\S]*,)?(?:source|src)=/i;
  const cut = text => Lit(text.replace(key, '').split(',')[0]);
  // `type=$t,src=dir`: after the part that is not known.
  if (/,(?:source|src)=/i.test(value.suffix ?? '')) return [cut(value.suffix)];
  if (value.kind === 'prefix' && /(?:^|,)(?:source|src)=[^,]*,/i.test(value.prefix)) return [cut(value.prefix)];
  const found = afterLead(value, key);
  return found ? [cutAt(found, /,/)] : [];
}
function container(name, args) {
  let parsed = strip(args, DOCKER_GLOBAL);
  let [verb, ...rest] = parsed.rest;
  if (['compose', 'container'].includes(textOf(verb))) { parsed = strip(rest, DOCKER_GLOBAL); [verb, ...rest] = parsed.rest; }
  if (!['run', 'exec', 'create'].includes(textOf(verb))) return null;
  if (['kubectl', 'oc'].includes(name)) {
    const at = rest.findIndex(value => textOf(value) === '--');
    const inner = at >= 0 ? rest.slice(at + 1) : parseArgs(rest, { short: 'nc', long: ['--namespace', '--container', '--context'] }).operands.slice(1);
    return argv(inner, { container: true });
  }
  const run = strip(rest, { short: 'vwepuhmlac', long: DOCKER_VALUE });
  const [entry] = optValues(run, '--entrypoint');
  const inner = run.rest.slice(1);
  const mounts = [...optValues(run, '-v', '--volume').map(value => cutAt(value.kind === 'prefix' && value.prefix.includes(':') ? Lit(value.prefix) : value, /:/)),
    ...optValues(run, '--mount').flatMap(mountSource)];
  return [{ mounts }, ...argv(entry ? [entry, ...inner] : inner, { container: true })];
}

/**
 * The commands a wrapper runs, or null when `name` is not a wrapper.
 * call: { items(known) } values fed by xargs/parallel from stdin.
 * Each result has argv (values), text (shell source) or program (null = the shell reads stdin),
 * with optional chdir, assigns, options (shell options), remote, container, stdin: null, mounts.
 */
export function peelWrapper(name, args, call) {
  if (Object.hasOwn(PREFIXES, name)) {
    const { skip = 0, ...spec } = PREFIXES[name];
    if (/^(npx)$/.test(name)) { const parsed = strip(args, spec); const text = optValues(parsed, '-c', '--call'); return text.length ? text.map(value => ({ text: value })) : argv(parsed.rest); }
    let list = args;
    if (name === 'nice' && /^-\d+$/.test(textOf(args[0]) ?? '')) list = args.slice(1);
    const parsed = strip(list, spec);
    const chdir = optValues(parsed, ...(name === 'sudo' ? ['-D', '--chdir'] : ['--working-directory']))[0];
    const rest = parsed.rest.slice(skip);
    let first = 0;
    const assigns = [];
    while (first < rest.length && /^(sudo|doas|systemd-run)$/.test(name) && ASSIGN.test(textOf(rest[first]) ?? '')) assigns.push(rest[first++]);
    return argv(rest.slice(first), { chdir, assigns });
  }
  switch (name) {
    case 'command': {
      const parsed = strip(args, {});
      return hasOpt(parsed, '-v', '-V') ? [] : argv(parsed.rest);
    }
    case 'exec': return argv(strip(args, { short: 'a' }).rest);
    case 'env': {
      const chdir = [];
      const assigns = [];
      let list = args;
      // -S puts the words of its argument in front of the remaining arguments.
      const at = args.findIndex(value => /^(-[iv0]*S|--split-string)/.test(textOf(value) ?? value.prefix ?? ''));
      const before = args.slice(0, Math.max(at, 0));
      if (at >= 0 && before.every((value, i) => /^-/.test(textOf(value) ?? '') || /^(-u|-C|--unset|--chdir)$/.test(textOf(before[i - 1]) ?? '') || ASSIGN.test(textOf(value) ?? ''))) {
        const attached = afterLead(args[at], /^(-[iv0]*S(?=.)|--split-string=)/);
        const split = attached ?? args[at + 1] ?? Unknown();
        const rest = args.slice(attached ? at + 1 : at + 2);
        const text = textOf(split);
        if (text === null || /[\\$"']/.test(text)) return [{ text: rest.every(value => value.kind === 'lit') && text !== null ? Lit([text, ...rest.map(value => quote(value.value))].join(' ')) : Unknown() }];
        list = [...before, ...text.trim().split(/\s+/).map(word => Lit(word)), ...rest];
      }
      const parsed = strip(list, { short: 'uC', long: ['--unset', '--chdir'], flags: ['--ignore-environment', '--null', '--debug'] });
      chdir.push(...optValues(parsed, '-C', '--chdir'));
      list = parsed.rest;
      while (list.length && ASSIGN.test(textOf(list[0]) ?? list[0].prefix ?? '')) { assigns.push(list[0]); list = list.slice(1); }
      return list.length ? argv(list, { chdir: chdir.at(-1), assigns, unset: optValues(parsed, '-u', '--unset').map(textOf).filter(Boolean) }) : [{ dump: true }];
    }
    case 'flock': {
      const parsed = strip(args, { short: 'wEc', long: ['--timeout', '--wait', '--conflict-exit-code', '--command'] });
      const rest = parsed.rest.slice(1);
      if (/^(-c|--command)$/.test(textOf(rest[0]) ?? '')) return [{ text: rest[1] ?? Unknown() }];
      return argv(rest);
    }
    case 'watch': {
      const parsed = strip(args, { short: 'nq', long: ['--interval', '--equexit'], flags: ['--exec', '--differences', '--no-title', '--beep', '--errexit', '--chgexit', '--color'] });
      return parsed.rest.length ? [hasOpt(parsed, '-x', '--exec') ? { argv: parsed.rest } : asText(parsed.rest)] : [];
    }
    case 'script': {
      const parsed = parseArgs(args, { short: 'cIOoBTEm', long: ['--command', '--log-in', '--log-out', '--log-io', '--log-timing', '--echo', '--output-limit'], flags: ['--append', '--quiet', '--return', '--flush', '--force'] });
      return optValues(parsed, '-c', '--command').map(value => ({ text: value }));
    }
    case 'su': case 'runuser': {
      const parsed = parseArgs(args, { short: 'csguGw', long: ['--command', '--shell', '--group', '--session-command', '--user'] });
      return optValues(parsed, '-c', '--command', '--session-command').map(value => ({ text: value }));
    }
    case 'xargs': return xargs(args, call);
    case 'parallel': return parallel(args, call);
    case 'ssh': case 'mosh': {
      const parsed = strip(args, { short: 'bcDEeFIiJLlmOopQRSWwB' });
      const carriers = optValues(parsed, '-o').map(value => afterLead(value, /^\s*(?:ProxyCommand|LocalCommand)[\s=]+/i)).filter(value => value && textOf(value) !== 'none').map(value => ({ text: value }));
      const rest = parsed.rest.slice(1);
      return [...carriers, ...(rest.length ? [{ ...asText(rest), remote: true }] : call.program ? [{ program: null, remote: true }] : [])];
    }
    case 'docker': case 'podman': case 'nerdctl': case 'docker-compose': case 'podman-compose': case 'kubectl': case 'oc': return container(name, args);
    case 'at': case 'batch': return hasOpt(parseArgs(args, { short: 'qft' }), '-f', '-l', '-r', '-c') ? [] : [{ program: null }];
    case 'tmux': {
      const parsed = strip(args, { short: 'cfLSTt' });
      const [verb, ...rest] = parsed.rest;
      if (/^(show-environment|showenv)$/.test(textOf(verb) ?? '')) return [{ dump: true }];
      if (!/^(new(-session|-window)?|neww|splitw|split-window|respawn-(pane|window)|run(-shell)?|if(-shell)?|popup|display-popup|send(-keys)?)$/.test(textOf(verb) ?? '')) return [];
      const inner = parseArgs(rest, { short: 'censtxyFlpXYw' });
      const keys = /^send/.test(textOf(verb));
      const typed = keys ? inner.operands.filter(value => !/^(Enter|C-.|Escape|Tab|Space|Up|Down)$/.test(textOf(value) ?? '')) : inner.operands;
      return typed.length ? [asText(typed)] : [];
    }
    case 'dotenv': {
      const parsed = strip(args, { short: 'epfvc' });
      const print = [...optValues(parsed, '-p')];
      if (print.length || /^(get|list)$/.test(textOf(parsed.rest[0]) ?? '')) return [{ dump: true }];
      return argv(textOf(parsed.rest[0]) === 'run' ? strip(parsed.rest.slice(1), {}).rest : parsed.rest);
    }
    default: return SHELLS.has(name) ? shell(args) : null;
  }
}
/** Several words are joined by the wrapper and parsed again; keep argv when a word is not known. */
function asText(rest) {
  const text = joinWords(rest);
  if (text.kind === 'lit' || rest.length === 1) return { text };
  return textOf(rest[0]) && !/\s/.test(textOf(rest[0])) ? { argv: rest } : { text };
}

const SHELL_LONG = { '--norc': 0, '--noprofile': 0, '--posix': 0, '--login': 0, '--verbose': 'verbose', '--version': 'exit', '--help': 'exit', '--restricted': 0 };
const SHELL_LETTERS = { x: 'xtrace', v: 'verbose', e: 'errexit', u: 'nounset', f: 'noglob', a: 'allexport', n: 'noexec' };
function shell(args) {
  const options = [];
  let command = false;
  let stdin = false;
  let i = 0;
  for (; i < args.length; i += 1) {
    const text = textOf(args[i]);
    if (text === null) {
      // Flags in a variable (`bash $OPTS -c ...`): the rest may still be readable, tracing is not known.
      if (args.slice(i + 1).some(value => /^-[a-z]*c[a-z]*$/.test(textOf(value) ?? ''))) { options.push('?'); continue; }
      break;
    }
    if (text === '--' || text === '-') { i += 1; break; }
    if (!/^[-+]./.test(text)) break;
    if (text.startsWith('--')) {
      if (/^--(rcfile|init-file)$/.test(text)) { i += 1; continue; }
      const option = SHELL_LONG[resolveLong(text, Object.keys(SHELL_LONG))];
      if (option === 'exit') return [];
      if (option) options.push(option);
      continue;
    }
    for (const letter of text.slice(1)) {
      if (letter === 'c') command = true;
      else if (letter === 's') stdin = true;
      else if (letter === 'o' || letter === 'O') { i += 1; const name = textOf(args[i]); if (text[0] === '-') options.push(name ?? '?'); } else if (SHELL_LETTERS[letter] && text[0] === '-') options.push(SHELL_LETTERS[letter]);
    }
  }
  if (command) return [{ text: args[i] ?? Unknown(), options }];
  if (stdin || i >= args.length) return [{ program: null, options }];
  return [{ script: args[i], options }];
}

/**
 * Unknown-wrapper rule: the first word of an unmodelled command's arguments that names a command
 * able to do harm. Returns the index, or -1.
 */
const SINK_WORDS = words(`docker podman kubectl aws gcloud heroku vault gpg script su ssh watch flock tmux nohup timeout nice ionice stdbuf setsid strace command exec doas trap chronic busybox systemd-run fd ${Object.keys(READERS).join(' ')} grep egrep fgrep rgrep ugrep ug ag ack rg jq yq cp mv ln rm unlink shred truncate tee dd tar bsdtar pax cpio zip rsync scp curl wget nc ncat git gh xargs parallel printenv env eval sudo find dotenv ${[...SHELLS].join(' ')} ${[...AWKS].join(' ')} sed`);
const ORDINARY_ARGS = words('ag ack ug pr view vi rev bat cut nl uniq shuf glow diff more look join split column strings comm less head tail sort paste expand fold watch command exec script nice trap timeout');
export function hiddenCommand(name, args) {
  if (DATA.has(name) || NAMES_ONLY.has(name) || METADATA.has(name)) return -1;
  return args.findIndex((value, i) => {
    const text = textOf(value);
    if (!text || /\s/.test(text)) return false;
    const word = baseName(text);
    if (!SINK_WORDS.has(word) && !INTERPRETER.test(word)) return false;
    // `cargo test diff`, `vercel env ls`: common subcommand names count only after `--` or as a wrapper's first word.
    // A bare `env` or `find` is a subcommand name too (`npm run env`); as a wrapped command it has arguments.
    if (word === 'env') return textOf(args[i - 1]) === '--' || (i === 0 && args.length > 1);
    if (word === 'find') return args.slice(i + 1).some(arg => /^-(delete|exec|execdir|ok|okdir|fprint.*|fls)$/.test(textOf(arg) ?? ''));
    return !ORDINARY_ARGS.has(word) || textOf(args[i - 1]) === '--' || word === 'head' || word === 'tail' || (i === 0 && args.length > 1);
  });
}

// --- values that are commands ---

export const COMMAND_VARS = words('GIT_SSH_COMMAND GIT_SSH GIT_EDITOR GIT_SEQUENCE_EDITOR GIT_EXTERNAL_DIFF GIT_PAGER GIT_ASKPASS GIT_PROXY_COMMAND SSH_ASKPASS PAGER MANPAGER EDITOR VISUAL PROMPT_COMMAND LESSOPEN LESSCLOSE RSYNC_RSH');
/** Expanded by the shell like a double-quoted string when it is used. */
export const EXPANDED_VARS = words('PS4 PS1 PS0 PS2 BASH_ENV ENV');
/** git config keys whose value is a command. */
export const COMMAND_CONFIG = /^(core\.(sshcommand|editor|pager|askpass|fsmonitor|gitproxy|alternaterefscommand)|sequence\.editor|pager\..+|diff\.external|diff\..+\.(command|textconv)|difftool\..+\.cmd|mergetool\..+\.cmd|merge\..+\.driver|filter\..+\.(clean|smudge|process)|gpg\.(.+\.)?program|credential\.(.+\.)?helper|interactive\.difffilter|uploadpack\.packobjectshook|trailer\..+\.(command|cmd))$/i;

/** Text of commands whose own output is a shell program made for `eval`. */
export function isInitProducer(args) {
  if (!args.every(value => value.kind === 'lit')) return false;
  const [first, ...rest] = args.map(value => value.value);
  const line = `${baseName(first ?? '')} ${rest.join(' ')}`.trim();
  return /^(ssh-agent( -[sc])?|(pyenv|rbenv|nodenv|goenv|jenv) (init|virtualenv-init)( .*)?|fnm env( .*)?|direnv (hook|export) \w+|brew shellenv( \w+)?|(starship|zoxide|atuin) init \w+( .*)?|mise (activate|env)( .*)?|conda shell\.\w+ hook|dircolors( -b)?|opam env( .*)?|minikube docker-env)$/.test(line);
}

/** Why a command prints credentials through its own subcommand, or null. */
export function credentialPrinter(name, args) {
  const text = args.map(textOf);
  const plain = text.filter(arg => arg !== null && !arg.startsWith('-'));
  const line = plain.join(' ');
  const has = pattern => text.some(arg => pattern.test(arg ?? ''));
  const starts = (...sequence) => sequence.every((word, i) => (word instanceof RegExp ? word.test(plain[i] ?? '') : plain[i] === word));
  const reason = {
    gh: () => starts('auth', 'token') || (starts('auth', 'status') && has(/^(-[a-z]*t[a-z]*|--show-t.*)$/)),
    aws: () => /(^| )configure (get|export-credentials)( |$)/.test(line) || /(^| )secretsmanager get-secret-value/.test(line) || /(^| )sts (get-session-token|assume-role)/.test(line) || /(^| )ecr get-login-password/.test(line) || (/(^| )ssm get-parameter/.test(line) && has(/^--with-decryption$/)),
    gcloud: () => /(^| )auth (application-default )?print-/.test(line) || /(^| )secrets versions access/.test(line),
    az: () => /(^| )account get-access-token/.test(line) || /(^| )keyvault secret show/.test(line),
    heroku: () => /^config( |$)/.test(line) && !/^config (set|unset)/.test(line) || /^config:get/.test(line) || /^auth:token/.test(line),
    kubectl: () => (/(^| )get (\S+,)?secrets?([/ ,]|$)/.test(line) && has(/^(-o.*|--output.*)$/) && !has(/^(-o|--output=)(name|wide)$/)) || (/(^| )config view( |$)/.test(line) && has(/^--raw/)),
    pass: () => !starts(/^(ls|list|find|insert|generate|edit|rm|mv|cp|git|init|help|version)$/) && plain.length > 0,
    op: () => starts('read') || starts('item', 'get') || starts('document', 'get') || starts('inject'),
    vault: () => starts('kv', 'get') || starts('read') || starts('print', 'token') || starts('token', 'create'),
    gpg: () => has(/^--export-secret-(sub)?k/) || has(/^(-d|--decrypt)$/),
    npm: () => /^(config|c) (get|ls|list)( |$)/.test(line) && /_auth|password|token/i.test(line) || starts('get', /_auth/i),
    security: () => starts(/^find-(generic|internet)-password$/) && has(/^-[a-z]*[wg]/),
    'secret-tool': () => starts('lookup'),
    'ssh-add': () => has(/^-L$/) && false,
    doctl: () => starts('auth', 'token'), railway: () => starts('variables'), vercel: () => starts('env', 'pull'), flyctl: () => starts('auth', 'token'), fly: () => starts('auth', 'token'),
    pm2: () => starts('env'), systemctl: () => starts('show-environment'), launchctl: () => starts('getenv'),
    ps: () => {
      for (let i = 0; i < text.length; i += 1) {
        if (/^-[A-Za-z]*[oOpuUgGCtsk]$/.test(text[i] ?? '') || /^(o|k|p|t|U)$/.test(text[i] ?? '') || /^--(format|pid|user|sort|ppid)$/.test(text[i] ?? '')) { i += 1; continue; }
        if (/^[a-zA-Z]+$/.test(text[i] ?? '') && /e/.test(text[i])) return true;
      }
      return false;
    },
  }[name === 'oc' ? 'kubectl' : name === 'gpg2' ? 'gpg' : name];
  return reason?.() ? `${name} prints credentials` : null;
}

/** Consumes its input without printing or uploading it: the end of a secret flow. */
export function absorbsInput(name, args) {
  const text = args.map(textOf);
  if (name === 'wc') return true;
  if (/^[efz]?grep$/.test(name)) return hasOpt(parseArgs(args, GREP), '-c', '-q', '--count', '--quiet', '--silent');
  if (/^(docker|podman|nerdctl|helm|crane|oras|skopeo|buildah)$/.test(name)) return text.includes('login') && text.some(arg => /^--password-stdin$/.test(arg ?? ''));
  return name === 'gh' && text[0] === 'auth' && text[1] === 'login' && text.includes('--with-token');
}
