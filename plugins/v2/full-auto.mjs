// Per-project "full-auto" permission profile.
//
// configure.py persists `full_auto_projects` ([{directory, data_dirs}]) in
// <state>/config/configure-choices.json. For sessions whose location lies inside one of those
// directories, the shell guard (shell-guard.mjs) downgrades native asks to allow:
//   - shell: only for calls the guard inspected in execute.before (session + tool-call id) and
//     found free of the still-dangerous forms below (fail closed: no inspection, no downgrade);
//   - external_directory / read / edit: when every resource resolves inside the project or a
//     configured data dir.
// Still asking under full-auto (fullAutoShellCheck): force/delete/mirror pushes and branch or tag
// deletes, history rewrites (rebase, commit --amend unless every amend in the command is a top-level
// git commit in a repo inside the project whose branch is not main/master and whose HEAD is on no
// remote-tracking branch, filter-branch/filter-repo, reset --hard,
// reflog expire/delete, gc --prune, git prune, update-ref -d), deletes (rm/rmdir/unlink, find
// -delete/-exec rm, rsync --delete/--remove-source-files) whose targets are not strictly inside the
// project or a data dir (or are the project root or .git), disk writes (dd, mkfs*, shred, wipefs,
// partitioners, /dev block devices), secret-looking paths (except the value of docker's
// --env-file), truncating redirects outside the project, and the same inside sh/bash -c, eval, heredocs fed to a shell, and ssh remote commands
// (remote deletes of /, top-level dirs or the remote home). Deny rules are never touched.
// Standing exemption (0.3.2, operator: "always allow read-only access to /opt/wncscanner-docker/.env and
// the wncscanner-stack service"): see garageEnvReads / garageUnitDanger below. Changes to the
// wncscanner-stack unit (systemctl restart/stop/edit/..., writes to its unit file) always ask.

import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { managedConfigRoot, stateRoot } from './paths.mjs';
import { scanShell, gitPushDanger, isSecretPath, secretWords, secretLiterals, wildcardMatch, parseGitInvocation, isGitWord, cdTarget, literalPath, nonFileWords, isPublicMaterialPath } from './shell-guard.mjs';
import { CREDENTIAL_DIRS, credentialDirOf, credentialFileIsPublic } from './credential-dirs.mjs';
export { CREDENTIAL_DIRS, credentialDirOf, credentialFileIsPublic };

// Must match configure.py SECRET_SHELL_ASK (tests/v2-full-auto.test.mjs checks). These native
// wildcards match the whole command string (`*.key*` also hits `d.keys()`); the shell guard drops
// an ask that only they raised when its argument-aware check finds no secret path.
export { SECRET_SHELL_PATTERNS } from './shell-guard.mjs';
export const PATH_ACTIONS = new Set(['external_directory', 'read', 'edit']);

const contains = (root, target) => target === root || target.startsWith(root.endsWith('/') ? root : root + '/');
const strictlyInside = (root, target) => target !== root && contains(root, target);

// Resolves symlinks in the longest existing prefix of an absolute path.
export function realish(target, { realpath = fs.realpathSync } = {}) {
  let head = target;
  const tail = [];
  for (;;) {
    try { return path.join(realpath(head), ...tail); } catch {}
    const parent = path.dirname(head);
    if (parent === head) return target;
    tail.unshift(path.basename(head));
    head = parent;
  }
}

function normalizeProject(entry) {
  const raw = typeof entry === 'string' ? { directory: entry } : entry;
  if (!raw || typeof raw.directory !== 'string' || !path.isAbsolute(raw.directory)) return undefined;
  const directory = realish(path.resolve(raw.directory));
  if (directory === '/') return undefined;
  const dataDirs = (Array.isArray(raw.data_dirs) ? raw.data_dirs : [])
    .filter(dir => typeof dir === 'string' && path.isAbsolute(dir)).map(dir => realish(path.resolve(dir))).filter(dir => dir !== '/');
  // no_push_deploy (0.3.3): pushes and deploys always ask in this project (yrdsale Phase 1 rule).
  // 0.4.0: no_push_deploy is parsed for back-compat but is a no-op (auto-approve; pushes and deploys allowed).
  return { directory, roots: [directory, ...dataDirs] };
}

// 0.3.4 (r36): protected locations. Read tools and read-only shell must ask for them even under
// full-auto: browser profile data (Chrome/Chromium user-data dirs and their Cookies, Login Data,
// Web Data, Local State files), the agents' logged-in browser profiles, browser-probe profile
// copies, and the harness install itself (bridge config, gateway, claude-config, xdg, state).
// Exceptions that stay readable: <state>/check-receipts/** (sessions read their own test receipts),
// the harness code <install>/harness/** (sessions run harness/releases/<v>/src/check_receipt.py)
// and OpenCode's shell-output files <xdg data>/opencode/shell/** (a session's own command output).
export const PROTECTED_DIRS = ['/home/box/work/agent-profiles', '/home/box/work/ocharness'];
export const READABLE_DIRS = ['/home/box/work/ocharness/state/check-receipts', '/home/box/work/ocharness/harness', '/home/box/work/ocharness/xdg/data/opencode/shell'];
// 0.4.0 (4.2): the `read` tool may open one OpenCode tool-output file (tool_*); no list/glob/grep there.
export const TOOL_OUTPUT_DIR = '/home/box/work/ocharness/xdg/data/opencode/tool-output';
export function toolOutputFileRead(action, target) {
  if (action !== 'read' || typeof target !== 'string' || !path.isAbsolute(target)) return false;
  const resolved = path.resolve(target);
  return path.dirname(resolved) === TOOL_OUTPUT_DIR && /^tool_[A-Za-z0-9._-]+$/.test(path.basename(resolved));
}
// Directories under which any component named like *profile* is a browser profile copy.
export const PROFILE_PARENTS = ['/workspace/browser-probe'];
const BROWSER_DATA_FILE = /^(Cookies|Extension Cookies|Safe Browsing Cookies|Login Data|Login Data For Account|Web Data|Local State)(-journal|-wal|-shm)?$/;
const PROFILE_DIR = /^(Default|Profile \d+|Guest Profile|System Profile)$/;
const CHROME_ANCESTOR = /chrom|user[-_ ]?data|browser[-_ ]?profile|agent[-_ ]?profile/i;

// Harness roots from the environment: the state dir (and its parent install when it is named
// `state`, as in <install>/state), OCH and CLAUDE_CONFIG_DIR, plus HARNESS_PROTECTED_DIRS (colon list).
export function protectedRoots({ env = process.env, state = stateRoot, home = os.homedir() } = {}) {
  const roots = new Set(PROTECTED_DIRS), readable = new Set(READABLE_DIRS);
  const add = dir => { if (typeof dir === 'string' && path.isAbsolute(dir)) { const r = path.resolve(dir); if (r !== '/' && r !== path.resolve(home)) roots.add(r); } };
  if (state && path.isAbsolute(state)) {
    add(state); readable.add(path.join(path.resolve(state), 'check-receipts'));
    if (path.basename(state) === 'state') add(path.dirname(path.resolve(state)));
  }
  add(env.OCH); add(env.CLAUDE_CONFIG_DIR);
  if (env.OCH && path.isAbsolute(env.OCH)) readable.add(path.join(path.resolve(env.OCH), 'harness'));
  if (env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME)) readable.add(path.join(path.resolve(env.XDG_DATA_HOME), 'opencode', 'shell'));
  for (const dir of String(env.HARNESS_PROTECTED_DIRS ?? '').split(':').filter(Boolean)) add(dir);
  return { roots: [...roots], readable: [...readable] };
}

// Reason an absolute path is a protected location (undefined: not protected). Lexical, plus an
// existence check for a Chrome `Local State` file in each ancestor (a user-data dir).
export function protectedLocation(target, { exists = fs.existsSync, roots = protectedRoots() } = {}) {
  if (typeof target !== 'string' || !path.isAbsolute(target)) return undefined;
  const resolved = path.resolve(target);
  const parts = resolved.split('/').filter(Boolean);
  for (let k = 0; k < parts.length; k++) {
    const part = parts[k];
    if (BROWSER_DATA_FILE.test(part)) return `browser profile data ${JSON.stringify(part)}`;
    if (PROFILE_DIR.test(part) && parts.slice(0, k).some(p => CHROME_ANCESTOR.test(p))) return 'browser profile directory';
  }
  for (const parent of PROFILE_PARENTS) {
    if (strictlyInside(parent, resolved) && resolved.slice(parent.length + 1).split('/').some(part => /profile/i.test(part))) return 'browser profile copy';
  }
  for (let k = parts.length; k >= 1; k--) {
    const dir = '/' + parts.slice(0, k).join('/');
    try { if (exists(path.join(dir, 'Local State'))) return 'browser user-data directory'; } catch {}
  }
  if (roots.readable.some(dir => contains(dir, resolved))) return undefined;
  const root = roots.roots.find(dir => contains(dir, resolved));
  return root ? `harness/agent-profile location ${root}` : undefined;
}

// Search tools (grep, codesearch) on a directory that contains a protected root read it too.
export function containsProtected(target, { roots = protectedRoots() } = {}) {
  if (typeof target !== 'string' || !path.isAbsolute(target)) return false;
  const resolved = path.resolve(target);
  return [...roots.roots, ...PROFILE_PARENTS].some(root => strictlyInside(resolved, root));
}

// Path-like words and redirect targets of one local segment that name a protected location.
// Relative words are resolved against every possible cwd; unknown variables are skipped.
function segmentProtectedReasons(segment, words, ctx, text) {
  const reasons = [];
  const skip = nonFileWords(segment.words);
  const candidates = [];
  words.forEach((word, k) => { if (!skip.has(k)) candidates.push(word.replace(/^(--?[\w-]+|[A-Za-z_][A-Za-z0-9_]*)=/, '')); });
  for (const redirect of segment.redirects) if (redirect.file && redirect.target) candidates.push(redirect.target);
  const roots = protectedRoots();
  const check = target => protectedLocation(target, { roots });
  for (const raw of candidates) {
    if (!raw || raw.startsWith('-') && !raw.includes('/')) continue;
    let word = raw.replace(/^(\$\{HOME\}|\$HOME)(?=\/|$)/, '~');
    if (word === '~' || word.startsWith('~/')) word = ctx.home ? path.join(ctx.home, word.slice(2)) : '';
    if (!word || word.includes('$') || /^~/.test(word)) continue;
    const targets = path.isAbsolute(word) ? [word] : [...(ctx.cwds ?? [])].map(cwd => path.resolve(cwd, word));
    for (const target of targets) {
      const why = check(target) ?? check(realish(target));
      if (why) { reasons.push(`${text}: names protected path ${JSON.stringify(raw.slice(0, 120))} (${why})`); break; }
    }
  }
  if (segment.hasCommand !== false && ctx.cwds) for (const cwd of ctx.cwds) {
    const why = check(cwd);
    if (why) { reasons.push(`${text}: runs inside protected directory ${JSON.stringify(cwd)} (${why})`); break; }
  }
  return reasons;
}

let cache = { key: undefined, projects: [] };
// Reads full_auto_projects from configure-choices.json; cached by mtime/size so edits hot-reload.
export function loadFullAutoProjects({ choicesPath = path.join(managedConfigRoot, 'configure-choices.json'), stat = fs.statSync, readFile = fs.readFileSync } = {}) {
  let key;
  try { const info = stat(choicesPath); key = `${choicesPath}:${info.mtimeMs}:${info.size}`; } catch { return []; }
  if (cache.key === key) return cache.projects;
  let projects = [];
  try {
    const list = JSON.parse(readFile(choicesPath, 'utf8'))?.full_auto_projects;
    projects = (Array.isArray(list) ? list : []).map(normalizeProject).filter(Boolean);
  } catch { projects = []; }
  cache = { key, projects };
  return projects;
}

// 0.4.0: any project directory not listed gets the same auto-approve + hard-deny policy.
// r40 M5: the fallback root must be a real project directory, never a broad parent. The path is
// resolved and realpath'd first (so `/.`, `//` and symlinked aliases are judged by their target).
// Allowed: strictly under $HOME with at least 3 components, or strictly under /workspace or /tmp;
// never a directory that equals or contains $HOME, $HOME/work or /workspace.
const FALLBACK_REFUSED = ['/', '/home', '/workspace', '/opt', '/etc', '/usr', '/var', '/tmp', '/root', '/srv', '/mnt', '/media'];
export function defaultFullAutoProject(directory, { home = os.homedir(), realpath = fs.realpathSync } = {}) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) return undefined;
  const real = p => realish(path.resolve(p), { realpath });
  const resolved = real(directory);
  const homeReal = typeof home === 'string' && path.isAbsolute(home) ? real(home) : undefined;
  const depth = resolved.split('/').filter(Boolean).length;
  const refused = new Set([...FALLBACK_REFUSED, ...FALLBACK_REFUSED.map(real)]);
  if (refused.has(resolved)) return undefined;
  const parents = ['/workspace', real('/workspace')];
  if (homeReal) parents.push(homeReal, path.join(homeReal, 'work'), path.resolve(home), path.join(path.resolve(home), 'work'));
  if (parents.some(parent => contains(resolved, parent))) return undefined; // equals or contains a known parent
  const under = root => strictlyInside(root, resolved);
  const allowed = (homeReal && under(homeReal) && depth >= 3) || under('/workspace') || under(real('/workspace')) || under('/tmp') || under(real('/tmp'));
  if (!allowed) return undefined;
  return { directory: resolved, roots: [resolved], implicit: true };
}
export function fullAutoProjectFor(directory, projects = loadFullAutoProjects()) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) return undefined;
  const resolved = realish(path.resolve(directory));
  return projects.find(project => contains(project.directory, resolved) || contains(project.directory, path.resolve(directory)));
}

// external_directory / read / edit: relative resources are location-internal; absolute ones
// (external_directory uses "<dir>/*") must lie inside the project or a data dir.
export function pathResourcesInside(resources, project, locationDirectory) {
  if (!Array.isArray(resources) || !resources.length) return false;
  return resources.every(resource => {
    if (typeof resource !== 'string' || !resource) return false;
    let target = resource.replace(/\/\*$/, '').replace(/\/\*\*$/, '');
    if (/[*?[\]{}]/.test(target)) return false;
    if (!path.isAbsolute(target)) {
      if (!locationDirectory) return false;
      target = path.resolve(locationDirectory, target);
    }
    const lexical = path.resolve(target), real = realish(lexical);
    return project.roots.some(root => contains(root, lexical) && contains(root, real));
  });
}

// Indexes of the words that are the value of docker's env-file option (`--env-file x` or
// `--env-file=x`) of a docker / docker-compose command. Docker loads that file into the
// containers' environment; deploys pass `.env` that way, so it is not a secret read.
// The docker word must be in command position: first word of the line or after a shell
// separator (`&&`, `||`, `|`, `;`, `&`, or a word ending in one), after leading VAR=value
// assignments and simple wrappers (sudo/env/timeout/nice/nohup/command/exec/time with their
// dash options and numeric arguments), the remote command of `ssh [opts] host`, or a
// `sh|bash -c` body. `cat docker
// --env-file .env`, `cp -- docker --env-file x.key …` and `sudo -u u docker …` do not qualify.
// A separator or `--` ends the exemption. Native resources are split on whitespace only.
const DOCKER_COMMAND = /^(?:.*\/)?(docker|docker-compose)$/;
const WRAPPER_COMMAND = /^(?:.*\/)?(sudo|env|timeout|nice|nohup|command|exec|time)$/;
const SSH_ARG_FLAGS = new Set(['-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w', '-B']);
export function dockerEnvFileValues(words) {
  const values = new Set();
  let state = 'command', docker = false;
  for (let k = 0; k < words.length; k++) {
    const raw = words[k];
    if (/^(&&|\|\|?|;|&)$/.test(raw)) { state = 'command'; docker = false; continue; }
    const word = raw.replace(/^["'(]+/, '');
    const ends = /[;&|]$/.test(raw);
    if (state === 'shell') {
      if (word === '-c') state = 'command'; // the -c body starts a command
      else if (!word.startsWith('-')) { state = 'args'; docker = false; } // a script file
    } else if (state === 'ssh') {
      if (SSH_ARG_FLAGS.has(word)) k++;
      else if (!word.startsWith('-')) state = 'command'; // the host; its remote command follows
    } else if (state === 'command' || state === 'wrapper') {
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) && state === 'command') { /* assignment */ }
      else if (state === 'wrapper' && (word.startsWith('-') || /^\d+(\.\d+)?[smhd]?$/.test(word))) { /* wrapper option */ }
      else if (WRAPPER_COMMAND.test(word)) state = 'wrapper';
      else if (/^(?:.*\/)?ssh$/.test(word)) state = 'ssh';
      else if (SHELL_WORD.test(word)) state = 'shell';
      else { docker = DOCKER_COMMAND.test(word); state = 'args'; }
    } else if (docker) {
      if (word === '--') docker = false;
      else if (word === '--env-file' && k + 1 < words.length) { values.add(++k); if (/[;&|]$/.test(words[k])) { state = 'command'; docker = false; } continue; }
      else if (word.startsWith('--env-file=')) values.add(k);
    }
    if (ends) { state = 'command'; docker = false; }
  }
  return values;
}

// Secret-path reasons for one scanned segment: file arguments (docker --env-file values excepted),
// redirect targets, and quoted literals in heredoc/herestring bodies (python - <<EOF open('.env')).
// The docker --env-file exemption is part of the full-auto profile only (envFiles:false elsewhere).
function segmentSecretReasons(segment, text, { envFiles = true, skip, writeOk } = {}) {
  const reasons = [];
  const skipped = envFiles ? dockerEnvFileValues(segment.words) : new Set();
  for (const k of skip ?? []) skipped.add(k);
  const secret = secretWords(segment.words, skipped)[0];
  if (secret !== undefined) reasons.push(`${text}: names secret-looking path ${JSON.stringify(secret)}`);
  for (const redirect of segment.redirects) {
    // 0.4.6 (M4): writing (> / >>) a secret-named file inside the project reads nothing.
    if (redirect.file && isSecretPath(redirect.target) && !(writeOk && /^(\d*>|>>|\d*>>|>\||&>|&>>)$/.test(redirect.op) && writeOk(redirect.target))) reasons.push(`${text}: redirect to secret-looking path ${JSON.stringify(redirect.target)}`);
    const literal = (redirect.heredoc || redirect.herestring) ? secretLiterals(redirect.body)[0] : undefined;
    if (literal !== undefined) reasons.push(`${text}: input names secret-looking path ${JSON.stringify(literal)}`);
  }
  return reasons;
}

// Reasons a command reads, copies or writes a secret path, including sh -c/eval/heredoc-to-shell
// and ssh remote commands (empty: none). Bare words in patterns, filters and code do not count.
export function shellSecretReasons(command, { depth = 0, envFiles = true } = {}) {
  if (typeof command !== 'string') return ['command is not a string'];
  if (depth > 4) return ['commands nested too deeply to inspect'];
  const reasons = [], nested = [];
  for (const segment of scanShell(command).segments) {
    reasons.push(...segmentSecretReasons(segment, JSON.stringify(segment.text.slice(0, 160)), { envFiles }));
    nestedCommands(segment, nested, { remote: false });
  }
  for (const inner of nested) reasons.push(...shellSecretReasons(inner.command, { depth: depth + 1, envFiles }).map(why => `nested ${why}`));
  return [...new Set(reasons)];
}

// The operator's standing rule (0.3.2): under full-auto only, `ssh garage-server` (or user@garage-server,
// with only the plain options below) may read exactly /opt/wncscanner-docker/.env with cat, less,
// grep, stat or readlink. Everything else about the command is still checked: other secret paths,
// redirects, writes, deletes, pushes. The exempted read must be a plain segment of the ssh remote
// command itself (no sudo/wrappers, no nested sh -c, no command or process substitution anywhere
// in the remote command, no file redirects except to /dev/null) whose output goes to the caller or
// through a pipe of read-only text filters only.
export const GARAGE_HOST = 'garage-server';
export const GARAGE_ENV_FILE = '/opt/wncscanner-docker/.env';
const GARAGE_SSH_OPTIONS = new Set(['batchmode', 'connecttimeout', 'serveraliveinterval', 'serveralivecountmax', 'connectionattempts', 'loglevel']);
const GARAGE_SSH_FLAGS = new Set('46CnqTtvx'.split(''));
const GARAGE_READERS = new Set(['cat', 'less', 'grep', 'stat', 'readlink']);
const GARAGE_PIPE_FILTERS = new Set(['cat', 'less', 'grep', 'cut', 'head', 'tail', 'wc']);
const isGarageHost = host => typeof host === 'string' && (host === GARAGE_HOST || /^[A-Za-z0-9._-]+@garage-server$/.test(host));

// Parses `ssh [opts] host [command...]` (args: the words after ssh). plain: every option is one
// of the harmless ones above (`-o HostName=x`, `-F cfg`, `-J jump`, `-p` ... are not).
function sshInvocation(args) {
  const localCommands = [];
  let i = 0, plain = true;
  for (; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') { i++; break; }
    if (!arg.startsWith('-')) break;
    for (let j = 1; j < arg.length; j++) {
      if (!SSH_ARG_OPTIONS.has(arg[j])) { if (!GARAGE_SSH_FLAGS.has(arg[j])) plain = false; continue; }
      const value = arg.slice(j + 1) || args[++i] || '';
      if (arg[j] === 'o' && /^(proxycommand|localcommand|permitlocalcommand|knownhostscommand)/i.test(value)) localCommands.push(value);
      if (!(arg[j] === 'o' && GARAGE_SSH_OPTIONS.has(value.split(/[=\s]/)[0].toLowerCase())) && arg[j] !== 'l') plain = false;
      break;
    }
  }
  return { host: args[i], hostIndex: i, remote: args.slice(i + 1), localCommands, plain };
}

// `ssh [opts] host <remote words>` as the segment's command word: indexes of the remote words,
// which are re-checked as the remote command.
function sshRemoteWords(words) {
  if (!/(^|\/)ssh$/.test(words[0] ?? '')) return undefined;
  const inv = sshInvocation(words.slice(1));
  const skip = new Set();
  for (let k = inv.hostIndex + 2; k < words.length; k++) skip.add(k);
  return skip;
}

const quietRedirects = segment => segment.redirects.every(redirect => !redirect.heredoc && !redirect.herestring
  && (!redirect.file || (redirect.target === '/dev/null' && redirect.op !== '<')));

// Shell grammar that can carry a redirect or pipe in another segment ({ ... } > f, while ...; done | x).
const SHELL_KEYWORD = /^(\{|\}|!|do|done|then|fi|else|elif|if|while|until|for|select|case|esac|function|coproc|\[\[|\]\])$|\(\)$/;
// The command as a whole is simple enough to judge the exemption: one line, no command or process
// substitution, no shell keywords/grouping, and no file redirect anywhere (`exec > f; ...`)
// except to /dev/null.
const garageSimple = (command, segments) => !/[\r\n]/.test(command) && !/\$\(|`|<\(|>\(/.test(command)
  && segments.every(segment => !segment.sub && !SHELL_KEYWORD.test(segment.words[0] ?? '') && quietRedirects(segment));
// less is a reader/filter only without options or +commands (--log=, -o, +!cmd).
const plainLess = words => words[0] !== 'less' || words.slice(1).every(word => !word.startsWith('-') && !word.startsWith('+'));
// Segment n's output reaches the caller's terminal only: any pipe after it runs read-only text
// filters only (redirects are checked for the whole command by garageSimple).
function outputStaysQuiet(segments, n) {
  for (let m = n + 1; m < segments.length && ['|', '|&'].includes(segments[m].prevSep); m++) {
    const next = segments[m];
    if (!GARAGE_PIPE_FILTERS.has(next.words[0]) || !plainLess(next.words)) return false;
  }
  return true;
}

// Local side: segment n is `ssh [plain opts] garage-server ...` whose output stays on the terminal
// (not redirected to a file, not piped into anything but text filters, not inside a substitution).
function garageSshSegment(command, segments, n) {
  const words = segments[n].words;
  if (!garageSimple(command, segments) || !/(^|\/)ssh$/.test(words[0] ?? '')) return false;
  const inv = sshInvocation(words.slice(1));
  return inv.plain && isGarageHost(inv.host) && outputStaysQuiet(segments, n);
}

// Word indexes (per segment) of the exempted .env read in a garage-server remote command.
export function garageEnvReads(command, segments = scanShell(command).segments) {
  const skips = new Map();
  if (!garageSimple(command, segments)) return skips;
  segments.forEach((segment, n) => {
    const { words } = segment;
    if (!GARAGE_READERS.has(words[0]) || !plainLess(words) || !outputStaysQuiet(segments, n)) return;
    const indexes = new Set();
    words.forEach((word, k) => { if (k > 0 && word === GARAGE_ENV_FILE) indexes.add(k); });
    if (indexes.size) skips.set(n, indexes);
  });
  return skips;
}

// The wncscanner-stack unit may be read (systemctl cat/status/show/is-*, or a read of its unit
// file), never changed without asking, on any host: systemctl/service verbs other than the read
// ones (also for globs/braces naming wncscanner), redirects into the unit file or drop-in, and
// any other command naming the unit file.
const GARAGE_UNIT_WORD = word => /^wncscanner-stack(\.service|@|$)/.test(word) || (/wncscanner/.test(word) && /[*?[{]/.test(word));
const GARAGE_UNIT_FILE = /(^|\/)wncscanner-stack(@[^/]*)?\.service(\.d)?(\/|$)/;
const UNIT_READ_VERBS = new Set(['cat', 'status', 'show', 'is-active', 'is-enabled', 'is-failed', 'list-units', 'list-unit-files', 'list-dependencies']);
const UNIT_CHANGE_VERBS = new Set(['start', 'stop', 'restart', 'reload', 'try-restart', 'reload-or-restart', 'try-reload-or-restart', 'condrestart',
  'force-reload', 'enable', 'disable', 'reenable', 'preset', 'mask', 'unmask', 'link', 'revert', 'edit', 'kill', 'clean', 'freeze', 'thaw',
  'set-property', 'isolate', 'daemon-reload', 'daemon-reexec', 'add-wants', 'add-requires', 'bind', 'mount-image', 'reset-failed']);
// systemctl options whose value is a separate word (`-n 50`, `-o cat`, `-p show`).
const SYSTEMCTL_VALUE_SHORT = /^-[a-zA-Z]*[tpPsnoHM]$/;
const SYSTEMCTL_VALUE_LONG = new Set(['--type', '--property', '--signal', '--lines', '--output', '--host', '--machine', '--kill-whom', '--kill-value',
  '--state', '--job-mode', '--root', '--image', '--what', '--timestamp', '--check-inhibitors', '--when', '--preset-mode', '--boot-loader-menu', '--boot-loader-entry', '--reboot-argument', '--drop-in', '--message']);
const UNIT_FILE_READERS = new Set(['cat', 'less', 'grep', 'stat', 'readlink', 'ls', 'head', 'tail', 'wc', 'sha256sum', 'md5sum', 'journalctl']);
function systemctlVerb(args) {
  for (let k = 0; k < args.length; k++) {
    const arg = args[k];
    if (arg === '--') return args[k + 1];
    if (SYSTEMCTL_VALUE_SHORT.test(arg) || SYSTEMCTL_VALUE_LONG.has(arg)) { k++; continue; }
    if (!arg.startsWith('-')) return arg;
  }
  return undefined;
}
// skip: word indexes checked elsewhere (an ssh segment's remote words).
export function garageUnitDanger(segment, skip = sshRemoteWords(segment.words) ?? new Set()) {
  const { words, redirects } = segment;
  for (const redirect of redirects) {
    if (redirect.file && redirect.op !== '<' && GARAGE_UNIT_FILE.test(redirect.target ?? '')) return `redirect ${redirect.op} writes the wncscanner-stack unit`;
  }
  const s = words.findIndex(word => /(^|\/)(systemctl|service)$/.test(word));
  if (s >= 0 && !skip.has(s)) {
    const args = words.slice(s + 1);
    if (args.some(word => GARAGE_UNIT_WORD(word) || GARAGE_UNIT_FILE.test(word))) {
      if (/service$/.test(words[s]) && !/(^|\/)systemctl$/.test(words[s])) {
        const verb = args.find(word => !word.startsWith('-') && !GARAGE_UNIT_WORD(word) && !GARAGE_UNIT_FILE.test(word));
        if (verb !== 'status') return `service ${verb} changes the wncscanner-stack service`;
      } else {
        const verb = systemctlVerb(args);
        if (!UNIT_READ_VERBS.has(verb) || args.some(word => UNIT_CHANGE_VERBS.has(word)))
          return `systemctl ${verb} changes the wncscanner-stack service`;
        // A read only when systemctl is the command (behind sudo/simple wrappers at most), so
        // `cp u .../wncscanner-stack.service systemctl status x` still gets the file check below.
        if (words.slice(0, s).every(word => WRAPPER_COMMAND.test(word) || word.startsWith('-') || /^\d+(\.\d+)?[smhd]?$/.test(word))) return undefined;
      }
    }
  }
  if (words.some((word, k) => !skip.has(k) && GARAGE_UNIT_FILE.test(word)) && !UNIT_FILE_READERS.has(words[0]))
    return `${words[0]} on the wncscanner-stack unit file is not a read`;
  return undefined;
}

// 0.3.3: privilege escalation and system service changes always ask under full-auto (local or over
// ssh). systemctl/service reads (status, cat, show, is-*, list-*) stay allowed.
const SUDO_WORD = /^(?:.*\/)?(sudo|doas|su|pkexec|run0)$/;
export function serviceDanger(words) {
  for (let k = 0; k < words.length; k++) {
    const word = words[k];
    if (SUDO_WORD.test(word) && (k === 0 || /^(?:.*\/)?(env|timeout|nice|nohup|command|exec|time|xargs)$/.test(words[k - 1]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[k - 1])))
      return `${word} runs commands as another user`;
    if (/(^|\/)systemctl$/.test(word)) {
      const args = words.slice(k + 1);
      const verb = systemctlVerb(args);
      if (verb !== undefined && (!UNIT_READ_VERBS.has(verb) || args.some(arg => UNIT_CHANGE_VERBS.has(arg)))) return `systemctl ${verb} changes a system service`;
    }
    if (/(^|\/)service$/.test(word) && k === 0 && words.length >= 3) {
      const verb = words.slice(k + 1).filter(arg => !arg.startsWith('-'))[1];
      if (verb && verb !== 'status') return `service ${verb} changes a system service`;
    }
  }
  return undefined;
}

// 0.3.3: projects with no_push_deploy (yrdsale Phase 1: never push or deploy) ask for every push,
// publish or deploy command. Lexical: a deploy run from a script file is not seen.
const DEPLOY_TOOLS = /^(?:.*\/)?(railway|fly|flyctl|vercel|netlify|heroku|eas|firebase|wrangler|serverless|sls|cdk|terraform|pulumi|kubectl|helm|ansible-playbook|twine|gcloud|aws|az|doctl)$/;
const DEPLOY_SUBS = new Set(['up', 'deploy', 'redeploy', 'publish', 'release', 'submit', 'update', 'apply', 'build', 'push', 'promote', 'upload', 'install', 'upgrade', 'rollout', 'create', 'sync']);
export function pushDeployDanger(words) {
  for (let k = 0; k < words.length; k++) {
    const word = words[k];
    if (isGitWord(word) && git(words, k).sub === 'push') return 'git push (pushes are off for this project)';
    if (/(^|\/)gh$/.test(word)) {
      const [group, sub] = words.slice(k + 1).filter(arg => !arg.startsWith('-'));
      if ((group === 'pr' && ['create', 'merge'].includes(sub)) || (group === 'release' && sub === 'create') || (group === 'repo' && ['sync', 'create'].includes(sub)) || (group === 'workflow' && sub === 'run'))
        return `gh ${group} ${sub} publishes (pushes are off for this project)`;
    }
    if (/(^|\/)(docker|podman)$/.test(word) && words[k + 1] === 'push') return `${word} push publishes an image`;
    if (/(^|\/)(npm|pnpm|yarn)$/.test(word) && words[k + 1] === 'publish') return `${word} publish`;
    if (DEPLOY_TOOLS.test(word)) {
      const sub = words.slice(k + 1).find(arg => !arg.startsWith('-'));
      if (/(^|\/)vercel$/.test(word) || (sub && DEPLOY_SUBS.has(sub))) return `${word} ${sub ?? ''} deploys (deploys are off for this project)`.replace('  ', ' ');
    }
    if (/(^|\/)(scp|rsync)$/.test(word) && words.slice(k + 1).some(arg => /^[^/.~\-][^/\s]*:/.test(arg))) return `${word} to a remote host (deploys are off for this project)`;
  }
  return undefined;
}

// 0.3.3: literal shell variables. `B=/abs/dir; ... > $B/x` and `for L in a b; do ... $L ...` are
// expanded before path checks. Values with $, backticks, globs or quotes stay unknown.
const LITERAL_VALUE = /^[A-Za-z0-9_./@%+=:,~-]*$/;
export function literalVariables(segments, { pwd, toplevel, home } = {}) {
  const vars = new Map();
  for (const [i, segment] of segments.entries()) {
    if (segment.sub) continue;
    const words = segment.words[0] === 'export' ? segment.words.slice(1) : segment.words;
    // 0.4.9 (N1): `f=\`cmd\`` scans as `f=` followed by the substitution: the value is its output, not empty.
    const backtick = segments[i + 1]?.sub && segments[i + 1]?.prevSep === '`';
    if (words.length && words.every(word => /^[A-Za-z_][A-Za-z0-9_]*=/.test(word))) {
      for (const word of words) {
        const name = word.slice(0, word.indexOf('=')), value = word.slice(name.length + 1);
        if (backtick && value === '' && word === words.at(-1)) { vars.set(name, null); continue; }
        // 0.4.6 (M4): X=$(pwd) / X=$(git rev-parse --show-toplevel) with a known single cwd.
        if (pwd && /^(\$\(pwd\)|\$PWD|\$\{PWD\}|`pwd`)$/.test(value)) vars.set(name, [pwd]);
        else if (pwd && value === '$(git rev-parse --show-toplevel)' && toplevel?.(pwd)) vars.set(name, [toplevel(pwd)]);
        // 0.4.8 (H3): `K=~/.kube` tilde-expands in an assignment.
        else if (home && /^~(\/|$)/.test(value) && LITERAL_VALUE.test(value)) vars.set(name, [home + value.slice(1)]);
        else vars.set(name, LITERAL_VALUE.test(value) && !value.startsWith('~') ? [value] : null);
      }
    } else if (words[0] === 'for' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(words[1] ?? '') && words[2] === 'in') {
      const values = words.slice(3);
      // 0.4.6 (M4): a literal word list or file-name globs without `/` (`for f in *.tmp`).
      vars.set(words[1], values.length && values.every(value => /^[A-Za-z0-9_.@%+=:,*?[\]-]*$/.test(value) && !value.includes('/') && value !== '..' && value !== '.' && value !== '') ? values : null);
    } else if (words[0] === 'read' || words[0] === 'select') {
      for (const word of words.slice(1)) if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(word)) vars.set(word, null);
    }
  }
  return vars;
}
// Every expansion of target (array), or undefined when a variable is unknown.
export function expandVariables(target, vars) {
  if (typeof target !== 'string' || !/\$/.test(target)) return [target];
  let results = [''];
  const re = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)|\$/g;
  let last = 0, match;
  while ((match = re.exec(target))) {
    const literal = target.slice(last, match.index);
    const name = match[1] ?? match[2];
    const values = name ? vars.get(name) : undefined;
    if (!values) return undefined;
    results = results.flatMap(prefix => values.map(value => prefix + literal + value));
    last = re.lastIndex;
  }
  return results.map(prefix => prefix + target.slice(last));
}
// A write target whose unknown variables all sit after a literal directory that lies strictly inside
// the project (`.review/run-$TS/out.txt`, `$D/x` with D a project path) is judged by that directory.
function literalWritePrefix(target) {
  const index = target.indexOf('$');
  if (index < 0) return target;
  const head = target.slice(0, index);
  const slash = head.lastIndexOf('/');
  if (slash <= 0) return undefined;
  const dir = head.slice(0, slash);
  return dir.split('/').includes('..') && !/^(\.\.\/)+[^.]/.test(dir + '/') ? undefined : `${dir}/__write_entry__`;
}

const DISK_COMMANDS = /^(dd|mkfs(\..+)?|mke2fs|mkswap|shred|wipefs|fdisk|sfdisk|cfdisk|gdisk|sgdisk|parted|blkdiscard|hdparm|badblocks)$/;
const BLOCK_DEVICE = /^\/dev\/(sd|hd|vd|xvd|nvme|mmcblk|md|dm-|loop|disk|mapper\/|nbd|sr)/;
const SAFE_WRITE_TARGET = /^\/(dev\/(null|stdout|stderr|tty|fd\/\d+)|tmp\/|proc\/self\/fd\/)/;
const SHELL_WORD = /(^|\/)(sh|bash|zsh|dash|ksh|ash)$/;
// `docker rm`, `docker compose rm`, `git rm`, ... remove containers, volumes or index entries, not files.
const RM_HOSTS = new Set(['docker', 'podman', 'compose', 'docker-compose', 'podman-compose', 'container', 'image', 'volume', 'network',
  'kubectl', 'helm', 'buildx', 'builder', 'context', 'plugin', 'service', 'stack', 'npm', 'pnpm', 'yarn', 'cargo', 'systemctl', 'nerdctl', 'gh']);
const SSH_ARG_OPTIONS = new Set('BbcDEeFIiJLlmOopQRSWw'.split(''));
const REMOTE_HOME = '/home/~remote-home';
const isGlob = component => /[*?[\]]/.test(component);

const git = (words, k) => parseGitInvocation(words.slice(k + 1));
// 0.4.7 (H2, H3): index of the command word: skips VAR=value assignments and wrappers that run their
// argument (sudo, env, timeout DURATION, stdbuf -o0, setsid, nice -n N, ionice, command, builtin, exec,
// busybox/toybox applets) with their options and option values. words.length when there is none.
const WRAPPER_VALUE_OPTIONS = { sudo: /^-[ugCDhpTrU]$|^--(user|group|chdir|host|prompt|role|type|close-from)$/, doas: /^-[uC]$/, env: /^(-u|--unset|-C|--chdir)$/,
  time: /^-[fo]$/, nice: /^(-n|--adjustment)$/, nohup: null, command: null, builtin: null, exec: /^-a$/, timeout: /^(-s|--signal|-k|--kill-after)$/,
  stdbuf: /^-[ioe]$/, setsid: null, ionice: /^-[cnpP]$/, busybox: null, toybox: null, chrt: null, taskset: null, unbuffer: null, catchsegv: null, nocache: null, eatmydata: null };
export function commandWordIndex(words) {
  let i = 0;
  for (let guard = 0; guard < 16; guard++) {
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i++;
    const w = (words[i] ?? '').split('/').at(-1);
    if (!Object.hasOwn(WRAPPER_VALUE_OPTIONS, w) || i >= words.length - 1) return i;
    if (w === 'command' && /^-[vV]/.test(words[i + 1] ?? '')) return i;
    const valueOption = WRAPPER_VALUE_OPTIONS[w];
    i++;
    while (i < words.length && words[i].startsWith('-') && words[i] !== '-') {
      if (words[i] === '--') { i++; break; }
      if (valueOption?.test(words[i])) i++;
      i++;
    }
    if (w === 'env' || w === 'sudo') while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i++;
    if (w === 'timeout' && /^\d/.test(words[i] ?? '')) i++;
    if ((w === 'chrt' || w === 'taskset') && /^[\dxa-fA-F,.-]+$/.test(words[i] ?? '')) i++;
  }
  return i;
}
// 0.4.7 (H3): shell keywords before a command (`{ trap ...`, `then eval ...`, `! cmd`, `do cat "$f"`, `while read f`)
// are dropped, so every check sees the command word at its position.
const LEAD_KEYWORDS = new Set(['{', '!', 'then', 'do', 'else', 'elif', 'if', 'while', 'until', 'time']);
export function stripLeadingKeywords(segment) {
  const w = segment.words;
  let k = 0;
  for (;;) {
    if (k < w.length - 1 && LEAD_KEYWORDS.has(w[k])) { k++; if (w[k - 1] === 'time' && w[k] === '-p') k++; continue; }
    // 0.4.8 (M1): `function NAME {` and `coproc [NAME] ...` precede the command they run.
    if (w[k] === 'function' && k + 2 < w.length) { k += 2; continue; }
    if (w[k] === 'coproc' && k + 1 < w.length) { k++; if (w[k + 1] === '{' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(w[k])) k++; continue; }
    break;
  }
  return k ? { ...segment, words: w.slice(k) } : segment;
}

// 0.4.6 (M4): `git rebase --abort|--continue|--skip|--quit` only steers a rebase already in progress.
const rebaseControlOnly = args => args.length === 1 && /^--(abort|continue|skip|quit)$/.test(args[0]);

// amendOk: skip `commit --amend` (the guard verified every amend in the command is on an unpushed
// feature-branch HEAD; see checkFullAutoAmends in shell-guard.mjs).
function gitHistoryDanger(words, { amendOk = false } = {}) {
  for (let k = 0; k < words.length; k++) {
    if (!isGitWord(words[k])) continue;
    const { sub, rest } = git(words, k);
    const args = []; for (const arg of rest) { if (arg === '--') break; args.push(arg); }
    const long = (arg, name, min = 3) => arg.startsWith('--') && arg.length >= min && name.startsWith(arg.slice(2).split('=')[0]);
    if (sub === 'rebase' && rebaseControlOnly(args)) continue;
    if (['rebase', 'filter-branch', 'filter-repo', 'prune', 'replace'].includes(sub)) return `git ${sub} rewrites history`;
    if (sub === 'commit' && !amendOk && args.some(arg => /^--am/.test(arg))) return 'git commit --amend rewrites history';
    if (sub === 'reset' && args.some(arg => long(arg, 'hard'))) return 'git reset --hard discards history and work';
    if (sub === 'reflog' && ['expire', 'delete'].includes(args[0])) return `git reflog ${args[0]} drops history`;
    if (sub === 'gc' && args.some(arg => /^--prune/.test(arg))) return 'git gc --prune drops unreachable history';
    if (sub === 'update-ref' && args.some(arg => arg === '-d' || long(arg, 'delete', 4))) return 'git update-ref -d deletes a ref';
    if (sub === 'tag' && args.some(arg => /^-[a-zA-Z]*d/.test(arg) || long(arg, 'delete', 4))) return 'git tag -d deletes a tag';
    if (sub === 'push' && args.some(arg => long(arg, 'force', 3) || long(arg, 'delete', 4) || long(arg, 'mirror', 4))) return 'git push rewrites or deletes remote refs';
  }
  return undefined;
}

// Classifies one delete target. ctx: { cwds (Set|undefined), roots, home, remote }.
function deleteTargetDanger(target, ctx) {
  if (typeof target === 'string' && !ctx.remote) {
    const home = ctx.home, cwd = ctx.cwds?.size === 1 ? [...ctx.cwds][0] : undefined;
    let t = target.replace(/^\$\{?TMPDIR\}?(?=\/|$)/, process.env.TMPDIR || '/tmp');
    if (home) t = t.replace(/^\$\{?HOME\}?(?=\/|$)/, home);
    if (cwd) t = t.replace(/^\$\{?PWD\}?(?=\/|$)/, cwd).replace(/^\$\(pwd\)(?=\/|$)/, cwd);
    if (cwd && /^\$\(git rev-parse --show-toplevel\)(?=\/|$)/.test(t)) { const top = gitToplevel(cwd); if (top) t = t.replace(/^\$\(git rev-parse --show-toplevel\)/, top); }
    for (const v of ctx.mktempVars ?? []) t = t.replace(new RegExp(`^\\$\\{?${v}\\}?(?=/|$)`), '/tmp/__mktemp__');
    if (t !== target) return deleteTargetDanger(t, ctx);
    // 0.4.10 (Medium): a loop variable is judged by every value it takes (`for f in *.md; do sed -i ... "$f"`).
    if (ctx.resolveTarget && /\$/.test(target)) {
      const forms = ctx.resolveTarget(target);
      if (forms) { const c = { ...ctx, resolveTarget: undefined }; for (const one of forms) { const why = deleteTargetDanger(one, c); if (why) return why; } return undefined; }
    }
    if (/\{[^{}]*[,.][^{}]*\}/.test(target) && !/[$`]/.test(target)) { const all = braceExpand(target); if (all.length > 1) { for (const one of all) { const why = deleteTargetDanger(one, ctx); if (why) return why; } return undefined; } }
  }
  if (!target || /[$`{}]/.test(target) || /^~[^/]/.test(target)) return `delete target ${JSON.stringify(target)} is not a literal path`;
  const home = ctx.remote ? REMOTE_HOME : ctx.home;
  const expanded = target === '~' || target.startsWith('~/') ? (home ? path.join(home, target.slice(2)) : undefined) : target;
  if (!expanded) return `delete target ${JSON.stringify(target)} has no known home`;
  const resolve = (cwd, t) => ctx.remote ? path.resolve(cwd, t) : physicalResolve(cwd, t);
  const candidates = path.isAbsolute(expanded) ? [resolve('/', expanded)] : ctx.cwds ? [...ctx.cwds].map(cwd => resolve(cwd, expanded)) : undefined;
  if (!candidates) return `delete target ${JSON.stringify(target)} is relative to an unknown directory`;
  for (const candidate of candidates) {
    // A glob in the last component deletes the parent's contents: judge the parent.
    // r40c: a glob directly under a scratch root (rm -f /tmp/*.log) only removes scratch files.
    if (!ctx.remote && isGlob(path.basename(candidate)) && !path.basename(candidate).startsWith('.') && ctx.roots.includes(path.dirname(candidate))) continue;
    const effective = isGlob(path.basename(candidate)) ? path.dirname(candidate) : candidate;
    if (isGlob(effective) && !ctx.remote && globStaysInside(candidate, ctx)) continue;
    if (isGlob(effective)) return `delete target ${JSON.stringify(target)} globs over directories`;
    if (ctx.remote) {
      const depth = effective.split('/').filter(Boolean).length;
      if (depth < 2 || effective === REMOTE_HOME) return `remote delete of ${JSON.stringify(target)} reaches /, a top-level directory or the home directory`;
      continue;
    }
    const real = realish(effective);
    const inside = ctx.roots.some(root => strictlyInside(root, effective) && strictlyInside(root, real));
    if (!inside) return `delete target ${JSON.stringify(target)} resolves outside the project (${real})`;
    if (ctx.roots.some(root => contains(path.join(root, '.git'), effective) || contains(path.join(root, '.git'), real)))
      return `delete target ${JSON.stringify(target)} is git metadata`;
  }
  return undefined;
}

// 0.4.6 (M4): `rm -rf **/__pycache__`: the glob components come after a literal prefix inside the roots,
// none starts with `.` (no dotglob: they cannot reach .git or climb with ..).
// 0.4.7 (M1): the directory globs are expanded on disk; every directory they match must resolve (realpath)
// strictly inside a root and outside .git, so a symlink `l -> /home/box` makes `rm -rf */zz` a deny.
function globStaysInside(candidate, ctx) {
  const parts = candidate.split('/');
  const first = parts.findIndex(isGlob);
  if (first < 0) return false;
  const prefix = parts.slice(0, first).join('/') || '/';
  if (parts.slice(first).some(part => part.startsWith('.') || part === '')) return false;
  const real = realish(prefix);
  if (!ctx.roots.some(root => contains(root, prefix) && contains(root, real))) return false;
  let dirs = [prefix];
  for (let i = first; i < parts.length - 1; i++) {
    const part = parts[i], next = [];
    for (const dir of dirs) {
      if (!isGlob(part)) { next.push(path.join(dir, part)); continue; }
      let names = [];
      try { names = fs.readdirSync(dir); } catch { continue; }
      for (const name of names) if (componentMatch(part, name)) next.push(path.join(dir, name));
      if (next.length > 5000) return false;
    }
    dirs = next;
    for (const dir of dirs) {
      const r = realish(dir);
      if (!ctx.roots.some(root => strictlyInside(root, dir) && strictlyInside(root, r) && !contains(path.join(root, '.git'), r))) return false;
    }
  }
  return true;
}
// Current branch name of the repository at cwd (sync; undefined when detached, not a repo or on error).
function gitCurrentBranch(cwd) {
  try { const ref = execFileSync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd, encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }).trim(); return ref.startsWith('refs/heads/') ? ref.slice(11) : undefined; } catch { return undefined; }
}
const TOPLEVELS = new Map();
function gitToplevel(cwd) {
  if (TOPLEVELS.has(cwd)) return TOPLEVELS.get(cwd);
  let top;
  try { top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined; } catch { top = undefined; }
  TOPLEVELS.set(cwd, top);
  return top;
}

function rmDanger(words, ctx) {
  const reasons = [];
  const hasFind = words.some(word => /(^|\/)find$/.test(word));
  for (let k = 0; k < words.length; k++) {
    if (!/(^|\/)(rm|rmdir|unlink)$/.test(words[k])) continue;
    if (k > 0 && RM_HOSTS.has(words[k - 1])) continue;
    if (k > 0 && isGitWord(words[k - 1])) { // git rm: index + work tree of the current repository
      const parsed = git(words, k - 1);
      if (parsed.chdirs.length || parsed.unsafe) reasons.push('git rm in another repository');
    }
    if (words.slice(0, k).some(word => /(^|\/)(xargs|parallel)$/.test(word)) && !ctx.xargsFedInside) { reasons.push(`${words[k]} gets its targets from input`); continue; }
    let positional = false;
    for (const arg of words.slice(k + 1)) {
      if (!positional && arg === '--') { positional = true; continue; }
      if (!positional && arg.startsWith('-') && arg !== '-') { if (/^--no-preserve-root/.test(arg)) reasons.push('rm --no-preserve-root'); continue; }
      if ((arg === '{}' && hasFind) || arg === ';' || arg === '+') continue;
      const why = deleteTargetDanger(arg, ctx);
      if (why) reasons.push(why);
    }
  }
  return reasons;
}

function findDanger(words, ctx) {
  const reasons = [];
  for (let k = 0; k < words.length; k++) {
    if (!/(^|\/)find$/.test(words[k])) continue;
    const rest = words.slice(k + 1);
    const deletes = rest.includes('-delete') || rest.some((word, i) => /^-(exec|execdir|ok|okdir)$/.test(word) && /(^|\/)(rm|rmdir|unlink|shred)$/.test(rest[i + 1] ?? ''));
    if (!deletes) continue;
    const roots = [];
    for (const word of rest) { if (/^[-(!]/.test(word) || word === '(') break; roots.push(word); }
    for (const root of roots.length ? roots : ['.']) {
      // find roots are deleted below, never the root itself: judge as root/x.
      const why = deleteTargetDanger(root === '/' ? '/' : path.join(root, '__find_entry__'), ctx);
      if (why) reasons.push(why.replace('/__find_entry__', '').replace('__find_entry__', ''));
    }
  }
  return reasons;
}

function rsyncDanger(words, ctx, nested) {
  const reasons = [];
  for (let k = 0; k < words.length; k++) {
    if (!/(^|\/)rsync$/.test(words[k])) continue;
    const rest = words.slice(k + 1), positional = [];
    let deletes = false, removesSource = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (/^--(del|delete)/.test(arg)) deletes = true;
      else if (/^--remove-source-files/.test(arg)) removesSource = true;
      else if (arg === '-e' || arg === '--rsh') { nested.push({ command: rest[++i] ?? '', remote: false }); }
      else if (/^--rsh=/.test(arg)) nested.push({ command: arg.slice(6), remote: false });
      else if (/^-[^-]/.test(arg) && arg.includes('e') && /^-[a-zA-Z]*e$/.test(arg)) nested.push({ command: rest[++i] ?? '', remote: false });
      else if (!arg.startsWith('-')) positional.push(arg);
    }
    const check = (spec, deleting) => {
      const remote = /^[^/.~][^/]*:/.test(spec);
      const target = remote ? spec.slice(spec.indexOf(':') + 1) || '~' : spec;
      const why = deleteTargetDanger(deleting ? path.join(target || '.', '__rsync_entry__') : target, { ...ctx, remote: remote || ctx.remote });
      if (why) reasons.push(`rsync ${deletes ? '--delete' : '--remove-source-files'}: ${why.replace('/__rsync_entry__', '')}`);
    };
    if (deletes && positional.length) check(positional.at(-1), true);
    if (removesSource) for (const source of positional.slice(0, -1)) check(source, false);
  }
  return reasons;
}

// Index of a builtin's word: after VAR=value assignments and `command` / `builtin` (keywords are stripped already).
// 0.4.8 (M1): `command -p` options are skipped too.
const builtinIndex = words => { let i = 0; while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i++; while (i < words.length - 1 && /^(command|builtin)$/.test(words[i])) { i++; while (i < words.length - 1 && /^(-p+|--)$/.test(words[i])) i++; } return i; };
// 0.4.7 (H4): xtrace / verbose / a DEBUG trap print every line a sourced .env runs.
const TRACE_RE = /\bset\s+[-+][a-zA-Z]*[xv]|-o\s*(xtrace|verbose)\b|\b(xtrace|BASH_COMMAND|BASH_XTRACEFD)\b|\btrap\b[^;&|\n]*\bDEBUG\b|\b(ba|z|da|k)?sh\s+(-[a-zA-Z]+\s+|-o\s+\w+\s+)*-[a-zA-Z]*[xv]/;
// 0.4.8 (H4): trace options parsed by words: `set` with any -x/-v cluster in any argument or -o xtrace|verbose,
// `shopt -so verbose`, and shell invocations with -x/-v clusters, -o xtrace|verbose or --verbose among their options.
// 0.4.9 (M3): a SHELLOPTS= assignment (exported to the shell it starts), and a non-literal option to `set` or to a
// shell (`set -$X`, `set $OPTS`, `bash $OPTS -c ...`) can turn on xtrace/verbose.
export function commandTraces(segments) {
  const traceName = v => /^(xtrace|verbose)$/.test(v ?? '');
  for (const seg of segments) {
    const w = seg.words, c = commandWordIndex(w), base = (w[c] ?? '').split('/').at(-1), args = w.slice(c + 1);
    if (w.some(x => /^SHELLOPTS=/.test(x))) return true;
    if (base === 'set') {
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (isDynamic(a)) return true;
        if (/^-[a-zA-Z]*[xv]/.test(a) && !a.startsWith('--')) return true;
        if (/^-[a-zA-Z]*o$/.test(a) && traceName(args[i + 1])) return true;
      }
    } else if (base === 'shopt') {
      if (args.some(a => /^-[a-zA-Z]*o/.test(a)) && args.some(a => /^-[a-zA-Z]*s/.test(a)) && args.some(traceName)) return true;
    } else if (SHELL_WORD.test(base)) {
      let sawC = false;
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (isDynamic(a) && !sawC) return true;
        if (a === '--' || a === '-' || !/^[-+]/.test(a)) break;
        if (/^--(verbose|debugger)$/.test(a)) return true;
        if (/^--(rcfile|init-file)$/.test(a)) { i++; continue; }
        if (a.startsWith('--')) continue;
        if (/^[-+]O$/.test(a)) { i++; continue; }
        if (/^-[a-zA-Z]*[xv]/.test(a)) return true;
        if (/^-[a-zA-Z]*o$/.test(a) && traceName(args[i + 1])) return true;
        if (/^[-+][a-zA-Z]*o$/.test(a)) { i++; continue; }
        if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(a)) sawC = true; // -c: the command string is the first operand
      }
    }
  }
  return false;
}
// Collects command strings that run elsewhere: sh/bash -c, eval, heredocs/here-strings fed to a
// shell or ssh, ssh remote commands. Returns reasons for inputs the guard cannot see.
// garageOk: segment is a local ssh to garage-server whose output stays quiet (garageSshSegment).
function nestedCommands(segment, nested, ctx, { garageOk = false } = {}) {
  const { words, redirects } = segment;
  const reasons = [];
  const input = redirects.find(redirect => redirect.heredoc || redirect.herestring);
  for (let k = 0; k < words.length; k++) {
    const word = words[k];
    if (SHELL_WORD.test(word)) {
      const args = words.slice(k + 1);
      const c = args.findIndex(arg => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg));
      if (c >= 0) { const body = args.slice(c + 1).find(arg => !arg.startsWith('-')); nested.push({ command: body ?? '', remote: ctx.remote }); continue; }
      const script = args.find(arg => !arg.startsWith('-') && !arg.startsWith('+'));
      if (input) nested.push({ command: input.body ?? '', remote: ctx.remote });
      else if (!script && segment.prevSep === '|') reasons.push(`${word} runs commands piped from another command`);
    } else if (/(^|\/)script$/.test(word) && k === commandWordIndex(words)) {
      // 0.4.8 (H3): `script -qc CMD FILE` runs CMD in a shell.
      const args = words.slice(k + 1);
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '--') break;
        if (a !== '--command' && !a.includes('=') && longAbbrev(a, 'command', 1)) { nested.push({ command: args[i + 1] ?? '', remote: ctx.remote }); i++; continue; } // 0.4.9 (M2): --comm
        if (/^--c[a-z]*=/.test(a) && longAbbrev(a, 'command', 1)) { nested.push({ command: a.slice(a.indexOf('=') + 1), remote: ctx.remote }); continue; }
        if (a === '--command') { nested.push({ command: args[i + 1] ?? '', remote: ctx.remote }); i++; continue; }
        if (/^--command=/.test(a)) { nested.push({ command: a.slice(10), remote: ctx.remote }); continue; }
        if (/^--(log-in|log-out|log-io|log-timing|timing|echo|logging-format|output-limit)$/.test(a)) { i++; continue; }
        if (/^-[^-]/.test(a)) {
          for (let j = 1; j < a.length; j++) {
            if (a[j] === 'c') { const v = a.slice(j + 1) || args[++i]; nested.push({ command: v ?? '', remote: ctx.remote }); break; }
            if ('IOBTEm'.includes(a[j])) { if (j === a.length - 1) i++; break; }
          }
        }
      }
      break;
    } else if (word === 'eval' && k === builtinIndex(words)) {
      nested.push({ command: words.slice(k + 1).join(' '), remote: ctx.remote, sameShell: true });
    } else if (word === 'trap' && k === builtinIndex(words)) {
      // 0.4.6 (H2a): a trap body runs later in this shell, like eval. 0.4.7 (H3): also after assignments,
      // command/builtin and shell keywords; the body keeps the outer literal and mktemp variables (M4).
      const args = words.slice(k + 1);
      let a = 0; while (a < args.length && /^-/.test(args[a]) && args[a] !== '-') { if (args[a] === '--') { a++; break; } a++; }
      if (args[a] !== undefined && args[a] !== '-' && args.length - a >= 2) nested.push({ command: args[a], remote: ctx.remote, sameShell: true });
      break;
    } else if (/(^|\/)ssh$/.test(word)) {
      const inv = sshInvocation(words.slice(k + 1));
      for (const value of inv.localCommands) reasons.push(`ssh -o ${value} runs a local command`);
      // garage: the garage-server read exemption applies to this remote command (ssh from the
      // local machine as the segment's command word, plain options only).
      const garage = garageOk && !ctx.remote && k === 0;
      if (inv.remote.length) nested.push({ command: inv.remote.join(' '), remote: true, garage });
      else if (input) nested.push({ command: input.body ?? '', remote: true, garage });
      break;
    }
  }
  return reasons;
}

// 0.4.8 (H3): cd / pushd words with $HOME, ${HOME}, ~user and literal variables expanded (undefined: stays dynamic).
function cdWords(words, home, vars) {
  return words.map((w, k) => {
    if (k === 0) return w;
    let v = home ? w.replace(/^\$\{HOME\}|^\$HOME(?![A-Za-z0-9_])/, home) : w;
    const user = /^~([A-Za-z0-9._-]+)(\/|$)/.exec(v);
    if (user && home) v = (user[1] === path.basename(home) ? home : path.join(path.dirname(home), user[1])) + v.slice(1 + user[1].length);
    if (/\$/.test(v) && vars) { const e = expandVariables(v, vars); if (e?.length === 1) v = e[0]; }
    return v;
  });
}
const cdLike = words => words[0] === 'cd' || (words[0] === 'pushd' && !/^[-+]/.test(words[1] ?? ''));
// 0.4.9 (M2): `builtin cd`, `command cd` and `VAR=x cd` are cd; with `CDPATH=dir cd rel` the target is dir/rel.
function cdView(words) {
  const i = builtinIndex(words);
  if (!i || !/^(cd|pushd)$/.test(words[i] ?? '')) return words;
  const w = words.slice(i);
  const cdpath = words.slice(0, i).map(x => /^CDPATH=(.*)$/s.exec(x)).find(Boolean);
  if (cdpath && w[1] && !/^([/~$]|\.\.?(\/|$))/.test(w[1])) return [w[0], (cdpath[1].split(':')[0] || '.').replace(/\/$/, '') + '/' + w[1]];
  return w;
}
// 0.3.3: per-segment working directories. After a top-level `cd T`, the segments joined to it by
// `&&` (and the subshells opened by `&& (`) run only if the cd succeeded, so they run in T alone; a
// `;`, newline, `||` or `&` at the top level ends that, and later segments get the union (as before).
function segmentCwdList(segments, base, home, roots = [], vars) {
  const union = segmentCwds(segments, base, home, vars);
  const list = [];
  let exact, moved = false, exactKeep = false;
  for (const segment of segments) {
    const sep = segment.prevSep === '(' && segment.outer !== undefined ? segment.outer : segment.prevSep;
    const top = !segment.sub || segment.prevSep === '(';
    // 0.4.0 (4.1): a literal existing cd target inside the project roots stays exact across `;` and newlines.
    const keep = exactKeep && [';', '\n'].includes(sep);
    if (exact && top && !keep && ['', ';', '\n', '||', '&', '|', '|&', ')'].includes(sep) && !(sep === '' && segment.sub)) exact = undefined;
    list.push(exact ?? union);
    const view = cdView(segment.words);
    const words = cdLike(view) ? cdWords(view, home, vars) : view;
    if (!segment.sub && cdLike(words) && words.length <= 2 && union) {
      const from = exact ?? (!moved && base ? new Set([base]) : undefined);
      moved = true;
      const target = from && from.size === 1 ? cdTarget([...from][0], words, home) : undefined;
      exact = target ? new Set([realish(target)]) : undefined;
      exactKeep = Boolean(target && roots.some(root => contains(root, target)) && /^[A-Za-z0-9_./@%+=:,~-]+$/.test(words[1] ?? '') && (() => { try { fs.accessSync(target, fs.constants.X_OK); return fs.statSync(target).isDirectory(); } catch { return false; } })()); // M6: only a cd that will succeed (existing, enterable directory) stays exact
    } else if (words.some(word => ['cd', 'pushd', 'popd', 'chdir'].includes(word))) { exact = undefined; exactKeep = false; moved = true; }
  }
  return list;
}

function segmentCwds(segments, base, home, vars) {
  let cwds = base ? new Set([base]) : undefined;
  for (const segment of segments) {
    const view = cdView(segment.words);
    const words = cdLike(view) ? cdWords(view, home, vars) : view;
    for (let k = 0; k < words.length; k++) {
      const word = words[k];
      if (['popd', 'chdir'].includes(word) || (['cd', 'pushd'].includes(word) && (k > 0 || !cdLike(words)))) return undefined;
      if (word !== 'cd' && word !== 'pushd') continue;
      if (!cwds) return undefined;
      const next = new Set(cwds);
      for (const cwd of cwds) { const target = cdTarget(cwd, words, home); if (!target) return undefined; next.add(realish(target)); }
      cwds = next;
    }
  }
  return cwds;
}

// ---- 0.4.0 hard-deny classification on parsed words (never on reason text) ----
// A redirect onto an existing directory fails; it truncates nothing.
const isDirectory = target => { try { return path.isAbsolute(target) && fs.statSync(target).isDirectory(); } catch { return false; } };
const resetHeadOnly = words => {
  const k = words.findIndex(isGitWord); if (k < 0) return false;
  const { sub, rest } = git(words, k);
  return sub === 'reset' && rest.every(arg => /^(-q|--quiet|--hard|HEAD|@)$/.test(arg));
};
const READERS = /(^|\/)(cat|tac|less|more|head|tail|grep|egrep|fgrep|rg|strings|base64|xxd|od|hexdump|nl|sed|awk|jq|bat|source|\.|cp|scp|nc|openssl)$/;
const CRED_PATH = /(^|\/)(\.netrc|\.npmrc|\.pypirc|\.pgpass|\.git-credentials|hosts\.yml|\.docker\/config\.json|\.kube\/config|\.[A-Za-z0-9_]*_history|\.vault-token|\.envrc|\.dev\.vars|[^/]*\.tfvars|kubeconfig|\.histfile|shadow|gshadow|[^/]*\.p12|[^/]*\.pfx|service-account[^/]*\.json|[^/]*\.tfstate(\.backup)?|token[^/]*\.txt|environ|\.htpasswd|wp-config\.php|[^/]*[-_]key\.json|rclone\.conf|\.my\.cnf|accessTokens\.json|msal_token_cache[^/]*|[^/]*\.keyring|logins\.json|key[34]\.db|\.m2\/settings\.xml|\.gradle\/gradle\.properties|\.claude\.json|\.credentials\.json)$/;
const SECRET_GLOB = /(^|\/)[.\[]?[\[\]?*]*\.?\[?e[\]?*]|(^|\/)\.[^/]*[*?[]/;
const isDynamic = word => /[$`]/.test(word);
// 0.4.6 (M4): the current branch name as a push refspec (never starts with + or :).
const CURRENT_BRANCH_SUBST = /^\$\((git branch --show-current|git rev-parse --abbrev-ref HEAD|git symbolic-ref --short HEAD)\)$/;
// The next segment only counts or tests matches (`printenv | grep -c X`, `| wc -l`): nothing is printed.
const quietPipe = (segments, n) => { const next = segments[n + 1]; return next?.prevSep === '|' && (/^(wc)$/.test(next.words[0]) && next.words.some(w => /^-[a-zA-Z]*[clmw]/.test(w)) || (/^grep$/.test(next.words[0]) && next.words.some(w => /^-[a-zA-Z]*[cq]/.test(w)))) && !segments[n + 2]?.prevSep?.startsWith('|'); };
// ---- 0.4.0 (r40c): second-review hard-deny additions ----
// Environment variable names that hold secrets (GH_PAT, OPENAI_API_KEY, DATABASE_URL); TOKEN_COUNT, KEYBOARD, total_tokens are not.
const SECRET_TOKEN = /^(KEY|APIKEY|TOKEN|SECRET|SECRETS|PASSWORD|PASSWD|PASS|PAT|CREDENTIAL|CREDENTIALS|DSN|WEBHOOK|COOKIE|PRIVATE|PASSPHRASE|BEARER)$/;
const NOT_SECRET_NEXT = /^(COUNT|COUNTS|LIMIT|LIMITS|LEN|LENGTH|USAGE|BUDGET|SIZE|MAX|MIN|TYPE|NAME|ID|FILE|PATH|DIR|URL_BASE)$/;
export function secretVarName(name) {
  const up = String(name).toUpperCase();
  if (/(^|_)(DATABASE|DB|REDIS|MONGO[A-Z]*|POSTGRES[A-Z]*|PG|AMQP|SENTRY|MYSQL)_(URL|URI|DSN)$/.test(up)) return true;
  if (/^[A-Z0-9]*(APIKEY|TOKEN|SECRET|PASSWORD)$/.test(up)) return true;
  const toks = up.split('_').filter(Boolean);
  if (toks.length === 1 && /^(KEY|PASS|PAT|COOKIE|PRIVATE|DSN|BEARER|CREDENTIAL)$/.test(toks[0])) return false;
  return toks.some((t, i) => SECRET_TOKEN.test(t) && !NOT_SECRET_NEXT.test(toks[i + 1] ?? ''));
}
// Names expanded in a word: [{ name, indirect }]. `${!X}` / `${!X*}` are indirect (undeterminable).
const expansions = word => [...String(word).matchAll(/\$(?:\{(!?)([A-Za-z_][A-Za-z0-9_]*)|([A-Za-z_][A-Za-z0-9_]*))/g)].map(m => ({ name: m[2] ?? m[3], indirect: m[1] === '!' }));
const secretExpansion = (word, aliases = new Set()) => expansions(String(word).replace(/\$\{[A-Za-z_][A-Za-z0-9_]*:?\+[^}]*\}/g, '')).some(e => e.indirect || secretVarName(e.name) || aliases.has(e.name));
// Brace expansion (bash order), capped.
export function braceExpand(word, limit = 64) {
  const m = /^(.*?)\{([^{}]*)\}(.*)$/s.exec(word);
  if (!m) return [word];
  let items;
  const range = /^(-?\d+|[A-Za-z])\.\.(-?\d+|[A-Za-z])$/.exec(m[2]);
  if (m[2].includes(',')) items = m[2].split(',');
  else if (range) { const num = /\d/.test(range[1]); const a = num ? +range[1] : range[1].charCodeAt(0), b = num ? +range[2] : range[2].charCodeAt(0); items = []; for (let i = a; a <= b ? i <= b : i >= b; i += a <= b ? 1 : -1) { items.push(num ? String(i) : String.fromCharCode(i)); if (items.length > limit) break; } }
  else return [word];
  const out = [];
  for (const item of items) for (const rest of braceExpand(m[1] + item + m[3], limit)) { out.push(rest); if (out.length > limit) return out; }
  return out;
}
// Names a glob could match that are secrets (dotglob off: a pattern not starting with `.` misses dotfiles).
const SECRET_CANDIDATES = ['.env', '.env.local', '.env.production', '.netrc', '.npmrc', '.pgpass', '.git-credentials', '.bash_history', 'id_rsa', 'id_ed25519', 'server.key', 'cert.pem', 'credentials', 'credentials.json', 'secrets.yaml', 'secret.txt', 'prod.env', 'auth.json', 'service-account.json', 'terraform.tfstate', 'environ', 'token.txt', 'privkey.pem', '.credentials.json', 'hosts.yml'];
export function globCanMatchSecret(pattern) {
  if (/[$`]/.test(pattern)) return true;
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '[') { const j = pattern.indexOf(']', i + 2); if (j < 0) { re += '\\['; continue; } re += '[' + pattern.slice(i + 1, j).replace(/^!/, '^').replace(/\\/g, '\\\\') + ']'; i = j; }
    else re += c.replace(/[.+^${}()|\\]/g, '\\$&');
  }
  let rx; try { rx = new RegExp('^' + re + '$'); } catch { return true; }
  return SECRET_CANDIDATES.some(name => (!name.startsWith('.') || pattern.startsWith('.') || pattern.startsWith('[')) && rx.test(name));
}
const secretFile = word => braceExpand(word).some(w => isSecretPath(w) || CRED_PATH.test(w) || /(^|\/)proc\/[^/]+\/environ$/.test(w) || (/[*?[]/.test(w.split('/').at(-1)) && globCanMatchSecret(w.split('/').at(-1))));
const TMP_ROOTS = ['/tmp', '/var/tmp', '/dev/shm'];
const PRINT_CALL = /\b(print_r|var_dump|var_export|json_encode|echo|print|pprint|dumps?|console\.(log|error|info|dir)|puts|pp|p\s|say|warn|die|write|stringify|inspect|repr|str\(|items|keys|values|to_h|to_a|each|Dumper|log)\b/;
const SHELL_OUT = /\b(os\.(system|popen|exec\w*|spawn\w*)|subprocess|commands\.getoutput|pty\.spawn|child_process|execSync|execFileSync|execFile|spawnSync|spawn|exec|system|IO\.popen|Open3|Kernel\.(exec|system|spawn)|shell_exec|passthru|proc_open|popen|Deno\.(run|Command)|Bun\.(spawn|\$))\b|`|%x[({[]|qx[({[/]|\$`/;
const FILE_CHANGE = /\b(shutil\.(rmtree|move|copy\w*)|rmtree|remove_tree|os\.(remove|unlink|rmdir|removedirs|rename|replace|truncate)|unlinkSync|unlink|rmSync|rmdirSync|rmdir|rimraf|rm_rf|rm_r|rm_f|FileUtils\.\w+|File\.(delete|unlink|write|rename|truncate)|Dir\.(delete|rmdir|unlink)|renameSync|rename|writeFileSync|writeFile|appendFileSync|copyFileSync|cpSync|copyFile|write_text|write_bytes|truncate|Deno\.(remove|writeTextFile|writeFile|rename))\b|open\s*\([^)]*,\s*['"][wax+]|\.rm\s*\(|\bfsp?\.(rm|rmdir|unlink)\b/;
const stringLiterals = code => [...code.matchAll(/'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`|q[qw]?\(([^)]*)\)/g)].map(m => m[1] ?? m[2] ?? m[3] ?? m[4]);
const INTERPRETER = /(^|\/)(python[0-9.]*|pypy[0-9.]*|node|nodejs|ruby|perl|php|deno|bun|Rscript|lua|osascript|tclsh|irb)$/;
// Inline program text of an interpreter invocation, or undefined when it runs a script file.
function interpreterCode(head, args, segment) {
  const base = head.split('/').at(-1);
  const input = segment.redirects.find(r => r.heredoc || r.herestring);
  const flag = /^python|^pypy/.test(base) ? /^-[a-zA-Z]*c$/ : /^php/.test(base) ? /^-r$/ : /^(deno)$/.test(base) ? /^eval$/ : /^-[a-zA-Z]*[eEp]$|^--(eval|print)$/;
  const i = args.findIndex(a => flag.test(a) || (/^--(eval|print)=/.test(a)));
  if (i >= 0) return /=/.test(args[i]) && args[i].startsWith('--') ? args[i].slice(args[i].indexOf('=') + 1) : (args[i + 1] ?? '');
  const positional = args.filter(a => !a.startsWith('-'));
  if ((positional.length === 0 || positional[0] === '-') && input) return input.body ?? '';
  if ((positional.length === 0 || positional[0] === '-') && segment.prevSep === '|') return null; // program piped in: undeterminable
  return undefined;
}
// Physical resolution: `..` after a symlinked directory goes to the link target's parent, as the kernel does.
function physicalResolve(base, rel) {
  let cur = path.isAbsolute(rel) ? '/' : base;
  for (const part of rel.split('/')) {
    if (!part || part === '.') continue;
    cur = part === '..' ? path.dirname(realish(cur)) : path.join(cur, part);
  }
  return cur;
}
function writeTargetDanger(target, ctx, what) {
  if (SAFE_WRITE_TARGET.test(target) || target === '-') return undefined;
  const why = deleteTargetDanger(target, ctx);
  return why && !/is git metadata/.test(why) ? `${what}: ${why.replace('delete target', 'write target')}` : undefined;
}
// Files a command overwrites in place: cp/mv/install/ln -f destinations, tee (not -a), sed -i / perl -i files, dd of=.
function overwriteTargets(head, args) {
  const base = head.split('/').at(-1);
  const pos = []; let endOpts = false, targetDir;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!endOpts && a === '--') { endOpts = true; continue; }
    if (!endOpts && /^-t$|^--target-directory$/.test(a) && /^(cp|mv|install|ln)$/.test(base)) { targetDir = args[++i]; continue; }
    if (!endOpts && /^--target-directory=/.test(a)) { targetDir = a.split('=').slice(1).join('='); continue; }
    if (!endOpts && /^(-S|--suffix|-m|--mode|-o|--owner|-g|--group)$/.test(a) && /^(cp|mv|install|ln)$/.test(base)) { i++; continue; }
    if (!endOpts && a.startsWith('-') && a !== '-') continue;
    pos.push(a);
  }
  const intoDir = (dir, sources) => { let isDir = false; try { isDir = fs.statSync(dir).isDirectory(); } catch {} return isDir || dir.endsWith('/') ? sources.map(s => path.join(dir, path.basename(s))) : [dir]; };
  if (/^(cp|mv|install)$/.test(base) || (base === 'ln' && args.some(a => /^-[a-zA-Z]*f|^--force$/.test(a)))) {
    if (targetDir !== undefined) return pos.map(s => path.join(targetDir, path.basename(s)));
    if (pos.length < 2) return [];
    return intoDir(pos.at(-1), pos.slice(0, -1));
  }
  if (base === 'tee') return args.some(a => /^-[a-zA-Z]*a|^--append$/.test(a)) ? [] : pos;
  if (base === 'sed' && args.some(a => /^-[a-zA-Z]*i|^--in-place/.test(a))) {
    const hasScript = args.some(a => /^(-e|-f|--expression|--file)/.test(a));
    const files = []; let skip = false;
    for (let i = 0; i < args.length; i++) { const a = args[i]; if (skip) { skip = false; continue; } if (/^(-e|-f|--expression|--file|-l)$/.test(a)) { skip = true; continue; } if (a.startsWith('-')) continue; files.push(a); }
    return hasScript ? files : files.slice(1);
  }
  if (base === 'perl' && args.some(a => /^-[a-zA-Z]*i/.test(a))) {
    const files = []; let skip = false;
    for (const a of args) { if (skip) { skip = false; continue; } if (/^-[a-zA-Z]*[eE]$/.test(a)) { skip = true; continue; } if (a.startsWith('-')) continue; files.push(a); }
    return args.some(a => /^-[a-zA-Z]*[eE]$/.test(a)) ? files : files.slice(1);
  }
  if (base === 'dd') return args.filter(a => a.startsWith('of=')).map(a => a.slice(3));
  // 0.4.6 (M5): output options of downloaders and filters.
  const valueOf = (re, i) => { const a = args[i]; const m = re.exec(a); if (!m) return undefined; return m[2] !== undefined && m[2] !== '' ? m[2] : args[i + 1]; };
  const outs = [];
  const scan = (re, dir = false) => { for (let i = 0; i < args.length; i++) { const v = valueOf(re, i); if (v !== undefined) outs.push(dir ? path.join(v, '__download__') : v); } };
  if (base === 'curl') {
    scan(/^(-o|--output)(?:=(.*))?$/); scan(/^(-o)(.+)$/);
    const dirIndex = args.findIndex(a => /^--output-dir(=|$)/.test(a));
    const dir = dirIndex >= 0 ? (args[dirIndex].includes('=') ? args[dirIndex].split('=').slice(1).join('=') : args[dirIndex + 1]) : '.';
    if (args.some(a => /^(-[a-zA-Z]*O[a-zA-Z]*|--remote-name(-all)?)$/.test(a))) outs.push(path.join(dir ?? '.', '__download__'));
  } else if (base === 'wget') {
    scan(/^(-O|--output-document)(?:=(.*))?$/); scan(/^(-O)(.+)$/);
    scan(/^(-P|--directory-prefix)(?:=(.*))?$/, true);
    if (!args.some(a => /^(-O|--output-document|--spider)/.test(a))) outs.push('__download__');
  } else if (base === 'sort') scan(/^(-o|--output)(?:=(.*))?$/);
  else if (base === 'gpg' || base === 'gpg2') scan(/^(-o|--output)(?:=(.*))?$/);
  else if (base === 'openssl') scan(/^(-out)()$/);
  else if (base === 'patch') { scan(/^(-o|--output)(?:=(.*))?$/); const p = pos.find(a => a !== '-'); if (p) outs.push(p); }
  return outs.filter(t => t && t !== '-');
}
const GIT_BUILTINS = new Set('add am annotate apply archive bisect blame branch bundle cat-file check-attr check-ignore check-mailmap check-ref-format checkout checkout-index cherry cherry-pick citool clean clone column commit commit-graph commit-tree config count-objects credential describe diff diff-files diff-index diff-tree difftool fast-export fast-import fetch fetch-pack filter-branch fmt-merge-msg for-each-ref for-each-repo format-patch fsck gc get-tar-commit-id grep gui hash-object help hook index-pack init instaweb interpret-trailers log ls-files ls-remote ls-tree mailinfo mailsplit maintenance merge merge-base merge-file merge-index merge-tree mergetool mktag mktree multi-pack-index mv name-rev notes pack-objects pack-refs patch-id prune prune-packed pull push range-diff read-tree rebase reflog remote repack replace request-pull rerere reset restore rev-list rev-parse revert rm send-email send-pack shortlog show show-branch show-index show-ref sparse-checkout stash status stripspace submodule switch symbolic-ref tag unpack-file unpack-objects update-index update-ref update-server-info var verify-commit verify-pack verify-tag version whatchanged worktree write-tree lfs filter-repo'.split(' '));
const GIT_CONFIG_DANGER = /^(alias\.|remote\..*\.(push|mirror)$|push\.default$|pull\.rebase$|branch\..*\.rebase$|include\.path$|includeif\.)/i;
function gitAlias(sub, cwd) {
  if (!cwd || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(sub)) return undefined;
  try { return execFileSync('git', ['config', '--get', `alias.${sub}`], { cwd, encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined; } catch { return undefined; }
}
const insideRoots = (target, ctx) => { if (!target || /[$`{}*?]/.test(target)) return false; const t = target === '~' || target.startsWith('~/') ? path.join(ctx.home ?? '/nonexistent', target.slice(2)) : target; const abs = path.isAbsolute(t) ? t : ctx.cwds?.size === 1 ? path.resolve([...ctx.cwds][0], t) : undefined; if (!abs) return false; const real = realish(abs); return ctx.roots.some(r => contains(r, abs) && contains(r, real)); };

// ---- 0.4.6 (H1) / 0.4.7 (H1, H2) credential directories ----
// 0.4.7: the rule is inverted. Any command except the metadata/use list below is denied when a word
// (also an --opt=value / key=value value, an @file or file:// reference, an input redirect, or a path
// literal in inline interpreter code) can name something inside a credential directory. Recursive
// readers and archivers are also denied on an ancestor of one. Globs are matched component by
// component (brackets, braces, ~user, literal variables); an operand that stays dynamic is denied when
// it or its variable's definition points at a home or credential directory.
const CRED_READERS = /^(cat|tac|less|more|head|tail|grep|egrep|fgrep|zgrep|rg|ag|ack|strings|base64|base32|xxd|od|hexdump|nl|sed|awk|gawk|jq|yq|bat|source|\.|cp|scp|sftp|nc|openssl|tar|zip|7z|7za|rsync|rclone|gzip|bzip2|xz|zstd|cpio|vim|vi|view|nano|emacs|diff|cmp|sort|uniq|cut|paste|tr|gpg|install|dd|tee)$/;
// Commands that only test, list, change modes of, hash or use a credential file (ssh -i) without printing it.
// 0.4.8 (H1): export / declare / typeset / local / readonly are assignments (`export KUBECONFIG=~/.kube/config`).
const CRED_META = /^(export|declare|typeset|local|readonly|ls|stat|test|\[|\[\[|du|chmod|chown|chgrp|mkdir|touch|cd|pushd|popd|dirs|realpath|readlink|basename|dirname|file|echo|printf|ssh|ssh-add|ssh-keygen|ssh-copy-id|ssh-keyscan|rm|rmdir|unlink|shred|which|true|:|wc|md5sum|sha1sum|sha256sum|sha512sum|b2sum|tree|find|fd|fdfind)$/;
// Options whose value is a credential file the command uses (kubectl --kubeconfig, scp -i); exempt unless the command is a reader.
const CRED_USE_OPTION = /^(-i|-F|--kubeconfig|--config|--identity-file|--key|--keyfile|--key-file|--cert|--cacert|--credentials-file|--ssh-key|--private-key)$/;
// Commands that read a list of file names from stdin (find ... | xargs cat, | while read f, | tar cT -, | cpio -o).
const LIST_CONSUMERS = /^(xargs|parallel|read|mapfile|readarray|tar|bsdtar|cpio|zip|pax|afio|rsync|7z|7za|sh|bash|zsh|dash|ksh|ash|source|\.|python[0-9.]*|perl|ruby|node|php)$/;
const CRED_HINT = /(^|[\s='"(:@])~|\$\{?(HOME|USER|LOGNAME)\b|(^|[\s='"(:@])\/(home|root)(\/|\b)|(^|\/)\.(ssh|aws|docker|kube|claude|gnupg|password-store|azure|mozilla)(\/|\b|$)|\.config\/(gh|gcloud|google-chrome|chromium|rclone)|\.local\/share\/keyrings/;
const CRED_BASENAMES = new Set(CREDENTIAL_DIRS.map(d => d.split('/')[0]).filter(d => d !== '.config' && d !== '.local'));
const NOT_PUBLIC_CANDIDATES = ['id_rsa', 'id_ed25519', 'id_ecdsa', 'credentials', 'hosts.yml', 'config.json', 'access_tokens.db', 'credentials.db', 'pubring.kbx', 'private-keys-v1.d', '.credentials.json', 'x'];
// Long option `arg` abbreviates one of names (at least min characters after --).
const longAbbrev = (arg, names, min = 3) => { if (!arg.startsWith('--')) return false; const n = arg.slice(2).split('=')[0]; return n.length >= min && [].concat(names).some(x => x.startsWith(n)); };
// One path component glob (*, ?, [...], [!...], backslash escapes) against a name; dotglob off unless the pattern starts with `.` or `[`.
const componentRegexCache = new Map();
function componentMatch(pattern, name, dotglob = false) {
  if (!/[*?[\\]/.test(pattern)) return pattern === name;
  if (name.startsWith('.') && !dotglob && !/^[.[]/.test(pattern)) return false;
  let rx = componentRegexCache.get(pattern);
  if (!rx) {
    let re = '';
    for (let i = 0; i < pattern.length; i++) {
      const c = pattern[i];
      if (c === '*') re += '.*';
      else if (c === '?') re += '.';
      else if (c === '\\' && i + 1 < pattern.length) re += pattern[++i].replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
      else if (c === '[') {
        let j = i + 1; if (pattern[j] === '!' || pattern[j] === '^') j++; if (pattern[j] === ']') j++;
        while (j < pattern.length && pattern[j] !== ']') j++;
        if (j >= pattern.length) { re += '\\['; continue; }
        let body = pattern.slice(i + 1, j); const neg = /^[!^]/.test(body); if (neg) body = body.slice(1);
        re += '[' + (neg ? '^' : '') + body.replace(/\\/g, '\\\\').replace(/^\]/, '\\]').replace(/\[(?!:)/g, '\\[') + ']'; i = j;
      } else re += c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    }
    try { rx = new RegExp('^' + re + '$', 's'); } catch { rx = /^.*$/s; }
    componentRegexCache.set(pattern, rx);
  }
  return rx.test(name);
}
// How an absolute path or glob relates to the credential directories: { inside } (names a non-public
// file or the directory itself), { ancestor } (strict ancestor of one), else {}.
function credentialRelation(target, home, { dotglob = false } = {}) {
  if (!home || typeof target !== 'string' || !target.startsWith('/')) return {};
  const parts = path.posix.normalize(target).split('/').filter(Boolean);
  let ancestor;
  for (const d of CREDENTIAL_DIRS) {
    const dir = path.join(home, d), dparts = dir.split('/').filter(Boolean);
    const n = Math.min(parts.length, dparts.length);
    let match = true;
    for (let i = 0; i < n && match; i++) match = componentMatch(parts[i], dparts[i], dotglob);
    if (!match) continue;
    if (parts.length < dparts.length) { ancestor ??= dir; continue; }
    const rest = parts.slice(dparts.length);
    if (!rest.some(p => /[*?[\\]/.test(p))) { if (!credentialFileIsPublic(path.join(dir, ...rest), dir)) return { inside: dir }; continue; }
    if (rest.length > 1) return { inside: dir };
    if (NOT_PUBLIC_CANDIDATES.some(c => componentMatch(rest[0], c, dotglob) && !credentialFileIsPublic(path.join(dir, c), dir))) return { inside: dir };
  }
  return ancestor ? { ancestor } : {};
}
// Words a single argument can stand for, after stripping --opt= / key= / @ / < / file:// (all kept as candidates).
function argumentForms(word) {
  const forms = new Set([word]);
  const eq = word.indexOf('=');
  if (eq > 0 && /^(--?[\w.-]+|[\w.-]+)=/.test(word)) forms.add(word.slice(eq + 1));
  for (const f of [...forms]) { const s = f.replace(/^[@<]+/, ''); forms.add(s); if (/^file:\/\//i.test(s)) forms.add(s.replace(/^file:\/\/(localhost)?/i, '')); }
  // 0.4.8 (H3): `-v ~/.kube:/k`, `a:b` path lists: every part that looks like a path.
  for (const f of [...forms]) if (f.includes(':') && !/^[a-z][a-z0-9+.-]*:\/\//i.test(f)) for (const part of f.split(':')) if (/^([/~]|\$)/.test(part)) forms.add(part);
  // 0.4.9 (M2): `--mount type=bind,source=/home/u/.kube,target=/k`.
  for (const f of [...forms]) if (f.includes(',')) for (const part of f.split(',')) { const m = /^(?:source|src)=(.+)$/.exec(part); if (m) forms.add(m[1]); }
  forms.delete('');
  return [...forms];
}
// Expansions of one word into absolute paths or globs. dynamic: a variable or substitution stays unknown;
// unknownCwd: relative with no known working directory.
function expandWord(word, ctx, vars) {
  const home = ctx.home;
  const out = { targets: [], dynamic: false, unknownCwd: false };
  const cwd = ctx.cwds?.size === 1 ? [...ctx.cwds][0] : undefined;
  let forms = [String(word)];
  if (home) forms = forms.map(f => f.replace(/\$\{HOME\}|\$HOME\b/g, home));
  if (cwd) forms = forms.map(f => f.replace(/\$\{PWD\}|\$PWD\b/g, cwd));
  forms = forms.flatMap(f => (/\$/.test(f) && vars ? expandVariables(f, vars) ?? [f] : [f]));
  forms = forms.flatMap(f => (/\{/.test(f) && !/[$`]/.test(f) ? braceExpand(f) : [f]));
  for (let f of forms) {
    if (/[$`]/.test(f)) { out.dynamic = true; continue; }
    if (/^~[A-Za-z0-9._-]*(\/|$)/.test(f)) { if (!home) continue; f = home + f.replace(/^~[A-Za-z0-9._-]*/, ''); }
    if (f.startsWith('/')) out.targets.push(path.posix.normalize(f));
    else if (ctx.cwds?.size) for (const c of ctx.cwds) out.targets.push(path.posix.normalize(path.posix.join(c, f)));
    else out.unknownCwd = true;
  }
  return out;
}
// 0.4.8 (H1): a dynamic word reaches a credential directory only when its literal prefix (text before the first
// `$` or backtick, with $HOME, $PWD, ~, ~user and known variables expanded) can still lead into one: `~/$x`,
// `/home/$USER/...`, `~/.s$x` reach; `/home/box/proj/$name` has diverged. A word that starts dynamic is judged
// by its variable's definitions in the command (recursively), the text of a substitution, and credential names
// in the literal remainder (`$D/.ssh`).
const CRED_NAME_HINT = /(^|\/)\.(ssh|aws|docker|kube|claude|gnupg|password-store|azure|mozilla)(\/|$)|(^|\/)\.config\/(gh|gcloud|google-chrome|chromium|rclone)(\/|$)|(^|\/)\.local\/share\/keyrings(\/|$)/;
function partialExpand(word, vars) {
  let forms = [word];
  const names = [...new Set([...String(word).matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g)].map(m => m[1] ?? m[2]))];
  for (const name of names) {
    const values = vars?.get(name);
    if (!values) continue;
    const re = new RegExp(`\\$\\{${name}\\}|\\$${name}(?![A-Za-z0-9_])`, 'g');
    forms = forms.flatMap(f => values.map(v => f.replace(re, () => v))).slice(0, 64);
  }
  return forms;
}
function prefixReachesCredential(prefix, home) {
  const slash = prefix.lastIndexOf('/');
  const partial = prefix.slice(slash + 1);
  if (partial === '.' || partial === '..') return true;
  const dir = path.posix.normalize(prefix.slice(0, slash + 1) || '/');
  const abs = (dir.endsWith('/') ? dir : dir + '/') + partial;
  return CREDENTIAL_DIRS.some(d => { const cd = path.join(home, d); return (cd + '/').startsWith(abs) || abs.startsWith(cd + '/') || abs === cd; });
}
function dynamicReachesCredential(word, ctx, vars, depth = 0) {
  const home = ctx.home;
  if (!home || depth > 3) return CRED_HINT.test(word);
  const cwds = ctx.cwds?.size ? [...ctx.cwds] : [];
  for (let f of partialExpand(String(word), vars)) {
    f = f.replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, home);
    if (cwds.length === 1) f = f.replace(/\$\{PWD\}|\$PWD(?![A-Za-z0-9_])/g, cwds[0]);
    if (/^~[A-Za-z0-9._-]*(\/|$)/.test(f)) f = home + f.replace(/^~[A-Za-z0-9._-]*/, '');
    const at = f.search(/[$`]/);
    if (at < 0) { // fully literal after expansion: judge the path itself
      const targets = f.startsWith('/') ? [f] : cwds.map(c => path.posix.join(c, f));
      if (targets.some(t => credentialRelation(path.posix.normalize(t), home, { dotglob: /^[.[]/.test(t.split('/').at(-1)) }).inside)) return true;
      if (!targets.length && CRED_NAME_HINT.test(f)) return true;
      continue;
    }
    const prefix = f.slice(0, at), rest = f.slice(at);
    if (CRED_NAME_HINT.test(rest.replace(/\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|\$\([^)]*\)|`[^`]*`/g, 'x'))) return true;
    const climbs = /(^|\/)\.\.(\/|$)/.test(rest);
    if (prefix) {
      if (/[*?[]/.test(prefix)) { if (CRED_HINT.test(prefix)) return true; continue; }
      const bases = prefix.startsWith('/') ? [prefix] : cwds.map(c => `${c}/${prefix}`);
      if (!bases.length) { if (CRED_NAME_HINT.test(prefix)) return true; continue; }
      if (bases.some(b => prefixReachesCredential(b, home) || (climbs && (b.startsWith(home + '/') || (home + '/').startsWith(b))))) return true;
      continue;
    }
    // Starts dynamic: a substitution's text, or the definitions of the leading variable.
    const sub = /^\$\(([\s\S]*)\)|^`([^`]*)`/.exec(rest);
    if (sub) { if (CRED_HINT.test(sub[1] ?? sub[2] ?? '')) return true; continue; }
    const lead = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/.exec(rest);
    if (!lead) { if (CRED_HINT.test(rest)) return true; continue; }
    const name = lead[1], tail = rest.slice(lead[0].length);
    if (/^(USER|LOGNAME)$/.test(name)) continue;
    const defs = [...String(ctx.command ?? '').matchAll(new RegExp(`(?:^|[\\s;&|(])(?:export\\s+|local\\s+|declare\\s+|readonly\\s+)?${name}=("[^"]*"|'[^']*'|[^\\s;&|)]*)|\\bfor\\s+${name}\\s+in\\s+([^;\\n]*)`, 'g'))];
    for (const d of defs) {
      const values = d[1] !== undefined ? [d[1].replace(/^(["'])([\s\S]*)\1$/, '$2')] : d[2].trim().split(/\s+/).map(v => v.replace(/^(["'])([\s\S]*)\1$/, '$2'));
      if (values.some(v => v !== '' && dynamicReachesCredential(v + tail, ctx, vars, depth + 1))) return true;
    }
  }
  return false;
}
// 0.4.7 (H1): tar's mode comes from the first argument (bundled old-style letters) or dash options only.
export function tarMode(args) {
  const first = args[0] ?? '';
  if (first && !first.startsWith('-')) return /[cxtrudA]/.exec(first)?.[0];
  for (const a of args) {
    if (a === '--') break;
    if (a.startsWith('--')) {
      const n = a.slice(2).split('=')[0];
      if (n.length < 2) continue;
      for (const [name, mode] of [['create', 'c'], ['extract', 'x'], ['get', 'x'], ['list', 't'], ['append', 'r'], ['update', 'u'], ['diff', 'd'], ['compare', 'd'], ['catenate', 'A'], ['concatenate', 'A']]) if (name.startsWith(n) && n.length >= 3) return mode;
      continue;
    }
    if (/^-[^-]/.test(a)) for (const ch of a.slice(1)) { if ('cxtrudA'.includes(ch)) return ch; if ('fCTXbKNgLVH'.includes(ch)) break; }
  }
  return undefined;
}
const tarReads = args => !['x', 't', 'd'].includes(tarMode(args));
function fdExecCommands(args) {
  const runs = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    let run;
    if (/^(-x|-X|--exec|--exec-batch)$/.test(a)) run = [];
    else if (/^--exec(-batch)?=/.test(a)) run = [a.slice(a.indexOf('=') + 1)];
    else continue;
    let j = i + 1;
    while (j < args.length && args[j] !== ';') run.push(args[j++]);
    runs.push(run); i = j;
  }
  return runs;
}
const execCommands = args => args.flatMap((a, i) => /^-(exec|execdir|ok|okdir)$/.test(a) ? [args[i + 1] ?? ''] : []);
function recursiveRead(base, args, words) {
  if (/^(grep|egrep|fgrep|zgrep)$/.test(base)) return args.some(a => (/^-[a-zA-Z]*[rR]/.test(a) && !a.startsWith('--')) || longAbbrev(a, ['recursive', 'dereference-recursive']) || (/^(-d|--directories)(=?recurse)?$/.test(a) && words.includes('recurse')) || (longAbbrev(a, 'directories') && /=recurse$/.test(a)));
  if (/^(rg|ag|ack|rsync|rclone|7z|7za|cpio|afio)$/.test(base)) return true;
  if (base === 'cp' || base === 'scp') return args.some(a => (/^-[a-zA-Z]*[rRa]/.test(a) && !a.startsWith('--')) || longAbbrev(a, ['recursive', 'archive']));
  if (base === 'zip') return args.some(a => (/^-[a-zA-Z]*[rR]/.test(a) && !a.startsWith('--')) || longAbbrev(a, ['recurse-paths', 'recurse-patterns'], 4));
  if (base === 'tar' || base === 'bsdtar') return tarReads(args);
  if (base === 'pax') return args.some(a => /^-[a-zA-Z]*w/.test(a));
  if (base === 'find') return execCommands(args).some(x => !CRED_META.test(x.split('/').at(-1)));
  // 0.4.8 (H3): fd -x / -X / --exec / --exec-batch runs a command on every match.
  if (base === 'fd' || base === 'fdfind') return fdExecCommands(args).some(run => !CRED_META.test((run[commandWordIndex(run)] ?? '').split('/').at(-1)));
  if (base === 'git') { const { sub, rest } = parseGitInvocation(args); return /^(grep|diff)$/.test(sub ?? '') && rest.includes('--no-index'); }
  if (INTERPRETER.test(base)) return args.some((a, i) => (a === '-m' && /^(tarfile|zipfile|shutil|http\.server)$/.test(args[i + 1] ?? '')) || /^-m(tarfile|zipfile|shutil|http\.server)$/.test(a));
  return false;
}
// Absolute paths a word can name (home expanded, relative words against every cwd); [] when undeterminable.
function wordTargets(word, ctx) {
  const { targets } = expandWord(word, ctx);
  return targets.filter(t => !/[*?[]/.test(t)).map(t => path.resolve(t));
}
// Reason one target names a credential directory for a reader (recursive: reads everything below it).
function credentialTargetDanger(target, ctx, recursive, { dotglob = false } = {}) {
  if (!ctx.home) return undefined;
  for (const t of /[*?[]/.test(target) ? [target] : [target, realish(target)]) {
    const rel = credentialRelation(t, ctx.home, { dotglob });
    if (rel.inside) return /[*?[]/.test(t) ? `glob ${target} can match inside credential directory ${rel.inside}` : `names credential directory ${rel.inside}`;
    if (recursive && rel.ancestor) return `recursive read of ${t} covers credential directory ${rel.ancestor}`;
  }
  return undefined;
}
// Inline program text of an interpreter: path-like literals in it.
function codePaths(code) {
  const lits = stringLiterals(code);
  const bare = [...code.matchAll(/(?<![\w.$])(?:~[\w.-]*|\$\{?HOME\}?)?\/[\w.@%+,~*?[\]-]+(?:\/[\w.@%+,~*?[\]-]*)*/g)].map(m => m[0]);
  return [...lits, ...bare].filter(l => /^(~|\/|\$\{?HOME)/.test(l) && !/\s/.test(l));
}
// Credential-directory names a segment can reach: { inside, ancestor, reason } for its operands, regardless of command.
function segmentCredentialNames(segment, ctx, vars) {
  const words = segment.words, c = commandWordIndex(words);
  const dotglob = /dotglob|globdots/.test(ctx.command ?? '');
  const res = { inside: false, ancestor: false };
  for (let k = c + 1; k < words.length; k++) for (const form of argumentForms(words[k])) for (const t of expandWord(form, ctx, vars).targets) {
    const rel = credentialRelation(t, ctx.home, { dotglob });
    if (rel.inside) res.inside = true; else if (rel.ancestor) res.ancestor = true;
  }
  return res;
}
// 0.4.8 (H2): positional words of grep/rg/ag/ack after skipping option values; patternGiven: -e/-f/--regexp/--file.
const SEARCH_SHORT_VALUES = { grep: 'efmABCdD', rg: 'efgtTmABCjMErd', ag: 'ABCGgmp', ack: 'ABCm' };
const SEARCH_LONG_VALUES = /^(regexp|file|max-count|after-context|before-context|context|directories|devices|include|exclude|exclude-dir|exclude-from|label|binary-files|glob|iglob|type|type-not|type-add|type-clear|threads|max-columns|encoding|replace|max-depth|max-filesize|pre|pre-glob|ignore-file|sort|sortr|colors|color|context-separator|field-match-separator|path-separator|dfa-size-limit|regex-size-limit|engine|ignore|ignore-dir|path-to-ignore|depth|file-search-regex)$/;
function searchPositionals(base, args) {
  const shortValues = SEARCH_SHORT_VALUES[/grep$/.test(base) ? 'grep' : base] ?? '';
  const positionals = []; let patternGiven = false, filesMode = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { positionals.push(...args.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      const name = a.slice(2).split('=')[0];
      if (/^(regexp|file)$/.test(name)) patternGiven = true;
      if (base === 'rg' && /^files$/.test(name)) filesMode = true;
      if (!a.includes('=') && SEARCH_LONG_VALUES.test(name) && !(name === 'color' && base !== 'rg')) i++;
      continue;
    }
    if (a.startsWith('-') && a !== '-') {
      for (let j = 1; j < a.length; j++) {
        if (!shortValues.includes(a[j])) continue;
        if ('ef'.includes(a[j]) && base !== 'ag') patternGiven = true;
        if (j === a.length - 1) i++;
        break;
      }
      continue;
    }
    positionals.push(a);
  }
  return { positionals, patternGiven, filesMode };
}
function credentialDirReasons(segment, segments, n, ctx, vars, cmd, base, args) {
  const out = [];
  if (!ctx.home || ctx.remote) return out;
  const words = segment.words;
  const dotglob = /dotglob|globdots/.test(ctx.command ?? '');
  const deny = why => out.push(['secret', why]);
  // 0.4.8 (H3): `env -C DIR` / `env --chdir=DIR` runs the command in DIR.
  for (let k = 0; k < Math.max(cmd, 0); k++) {
    if (words[k].split('/').at(-1) !== 'env') continue;
    for (let i = k + 1; i < cmd; i++) {
      const a = words[i];
      const dir = /^(-C|--chdir)$/.test(a) ? words[i + 1] : /^--chdir=/.test(a) ? a.slice(8) : /^-C./.test(a) ? a.slice(2) : undefined;
      if (dir === undefined) continue;
      const d = cdWords(['cd', dir], ctx.home, vars)[1];
      const t = isDynamic(d) ? undefined : expandWord(d, ctx, vars).targets;
      if (isDynamic(d) && dynamicReachesCredential(d, ctx, vars)) { deny(`env --chdir ${JSON.stringify(d.slice(0, 80))} can enter a credential directory`); return out; }
      ctx = { ...ctx, cwds: t?.length ? new Set(t) : undefined };
    }
  }
  // 0.4.8 (H3): symlinks created earlier in the command (`ln -s /home/box h && tar c -h h/.kube`) are followed.
  const links = [];
  for (const sg of segments.slice(0, n)) {
    const lw = sg.words, lc = commandWordIndex(lw), lb = (lw[lc] ?? '').split('/').at(-1);
    if (!((lb === 'ln' || lb === 'cp') && lw.slice(lc + 1).some(a => /^-[a-zA-Z]*s|^--symbolic/.test(a)))) continue;
    const pos = lw.slice(lc + 1).filter(a => !a.startsWith('-'));
    if (!pos.length) continue;
    const target = expandWord(pos[0], ctx, vars).targets[0];
    let link = pos.length > 1 ? pos.at(-1) : path.basename(pos[0]);
    const linkAbs = expandWord(link, ctx, vars).targets;
    for (let l of linkAbs) {
      let isDir = link.endsWith('/'); try { isDir ||= fs.statSync(l).isDirectory(); } catch {}
      if (isDir) l = path.join(l, path.basename(pos[0]));
      if (target) links.push({ link: l, target: path.isAbsolute(pos[0]) || pos[0].startsWith('~') ? target : path.join(path.dirname(l), pos[0]) });
    }
  }
  const withLinks = targets => targets.flatMap(t => [t, ...links.filter(l => t === l.link || t.startsWith(l.link + '/')).map(l => path.posix.normalize(l.target + t.slice(l.link.length)))]);
  // 0.4.8 (H3): a process substitution that lists credential files feeds a list consumer (`tar -T <(find ~/.kube)`).
  if (segment.prevSep === '<(') {
    let m = n - 1; while (m > 0 && segments[m].prevSep === '<(') m--;
    const outer = segments[m], ob = outer ? (outer.words[commandWordIndex(outer.words)] ?? '').split('/').at(-1) : '';
    const names = segmentCredentialNames(segment, ctx, vars);
    const upBase = (words[commandWordIndex(words)] ?? '').split('/').at(-1);
    if (outer && LIST_CONSUMERS.test(ob) && (names.inside || (names.ancestor && /^(find|fd|fdfind|tree|du)$/.test(upBase)))) { deny(`${ob} reads a file list naming a credential directory`); return out; }
  }
  // Input redirects read the file whatever the command is (`$(< f)`, `while ...; done < f`).
  for (const r of segment.redirects) if (r.file && /^(\d*<|<>)$/.test(r.op) && r.target) {
    for (const t of withLinks(expandWord(r.target, ctx, vars).targets)) { const why = credentialTargetDanger(t, ctx, false, { dotglob }); if (why) { deny(`input redirect: ${why}`); return out; } }
  }
  if (cmd < 0) return out;
  // A list of names under a credential directory fed to xargs, a read loop or an archiver's file list.
  if (LIST_CONSUMERS.test(base) && ['|', '|&'].includes(segment.prevSep)) {
    for (let m = n; m > 0 && ['|', '|&'].includes(segments[m].prevSep); m--) {
      const up = segments[m - 1], upBase = (up.words[commandWordIndex(up.words)] ?? '').split('/').at(-1);
      const names = segmentCredentialNames(up, ctx, vars);
      if (names.inside || (names.ancestor && /^(find|fd|fdfind|tree|du)$/.test(upBase)) || (names.ancestor && upBase === 'ls' && up.words.some(w => /^-[a-zA-Z]*R/.test(w)))) { deny(`${base} reads file names listed from a credential directory`); return out; }
    }
  }
  const reader = CRED_READERS.test(base) || INTERPRETER.test(base);
  // 0.4.8 (H3): after a cd/pushd whose target stays dynamic (or untracked) and can reach a credential directory,
  // any non-metadata command with an unknown working directory reads from there.
  if (!ctx.cwds && !CRED_META.test(base)) {
    for (const sg of segments.slice(0, n)) {
      const view = cdView(sg.words);
      if (!['cd', 'pushd'].includes(view[0]) || view.length > 2) continue;
      const t = cdWords(view, ctx.home, vars)[1] ?? '~';
      if (isDynamic(t) ? dynamicReachesCredential(t, ctx, vars) : expandWord(t, { ...ctx, cwds: undefined }, vars).targets.some(x => credentialRelation(x, ctx.home).inside || credentialRelation(x, ctx.home).ancestor)) { deny(`${base} runs after cd ${JSON.stringify(t.slice(0, 80))}, which can enter a credential directory`); return out; }
    }
  }
  if (CRED_META.test(base) && !(/^(find|fd|fdfind)$/.test(base) && recursiveRead(base, args, words))) return out;
  const recursive = recursiveRead(base, args, words);
  const skip = nonFileWords(words);
  const operands = [];
  for (let k = cmd + 1; k < words.length; k++) {
    const w = words[k];
    if (skip.has(k)) continue;
    if (!reader && CRED_USE_OPTION.test(words[k - 1] ?? '') && k - 1 > cmd) continue;
    if (!reader && /^(--kubeconfig|--config|--identity-file|--key|--keyfile|--key-file|--cert|--cacert|--credentials-file)=/.test(w)) continue;
    if (/^[^/.~$@<][^/=]*:/.test(w) && !/^file:/i.test(w)) continue; // host:path (remote side), URLs
    operands.push(w);
  }
  if (INTERPRETER.test(base)) { const code = interpreterCode(words[cmd], args, segment); if (typeof code === 'string') operands.push(...codePaths(code)); }
  // 0.4.8 (H2): the implicit `.` of a recursive search with only a pattern (or none with -e/-f); stdin searches have none.
  if (recursive && /^(grep|egrep|fgrep|zgrep|rg|ag|ack)$/.test(base) && !['|', '|&'].includes(segment.prevSep) && !segment.redirects.some(r => r.heredoc || r.herestring || (r.file && /^0?<$/.test(r.op)))) {
    const { positionals, patternGiven, filesMode } = searchPositionals(base, args);
    const paths = filesMode || patternGiven ? positionals.length : positionals.length - 1;
    if (paths <= 0) operands.push('.');
  }
  // 0.4.9 (M2): fd PATTERN -x CMD searches the working directory.
  if (recursive && /^(fd|fdfind)$/.test(base)) {
    const pos = []; let searchPath = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (/^(-x|-X|--exec|--exec-batch)$/.test(a)) break;
      if (/^--(search-path|base-directory)/.test(a)) searchPath = true;
      if (/^(-[etEdSjcop]|--(extension|type|exclude|max-depth|min-depth|exact-depth|size|changed-within|changed-before|changed-after|threads|color|owner|path-separator|max-results|ignore-file|search-path|base-directory|batch-size|format))$/.test(a)) { i++; continue; }
      if (!a.startsWith('-')) pos.push(a);
    }
    if (pos.length <= 1 && !searchPath) operands.push('.');
  }
  // 0.4.9 (M2): a container mount of home (or above) exposes every credential directory under it (`-v ~:/h`).
  if (/^(docker|podman|nerdctl)$/.test(base)) {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      const v = /^(-v|--volume|--mount)$/.test(a) ? args[++i] ?? '' : /^--(volume|mount)=/.test(a) ? a.slice(a.indexOf('=') + 1) : /^-v./.test(a) ? a.slice(2) : undefined;
      if (v === undefined) continue;
      const src = /(^|,)(source|src)=/.test(v) ? /(?:^|,)(?:source|src)=([^,]*)/.exec(v)[1] : v.split(':')[0];
      for (const t of expandWord(src, ctx, vars).targets) { const why = credentialTargetDanger(t, ctx, true); if (why) { deny(`${base} mounts ${JSON.stringify(src)}: ${why}`); return out; } }
    }
  }
  for (const w of operands) for (const form of argumentForms(w)) {
    const { targets, dynamic, unknownCwd } = expandWord(form, ctx, vars);
    for (const t of withLinks(targets)) { const why = credentialTargetDanger(t, ctx, recursive, { dotglob }); if (why) { deny(`${base}: ${why}`); return out; } }
    if (dynamic && dynamicReachesCredential(form, ctx, vars)) { deny(`${base}: operand ${JSON.stringify(form.slice(0, 80))} is not literal and can name a credential directory`); return out; }
    if (unknownCwd && form.split('/').some(p => CRED_BASENAMES.has(p))) { deny(`${base}: ${JSON.stringify(form)} is relative to an unknown directory and names a credential directory`); return out; }
  }
  // grep/rg file filters that select secret files (`grep -r PORT . --include=".env*"`, `--incl=`, `rg -g.env*`, `--type-add 'e:.env*'`).
  if (recursive && /^(grep|egrep|fgrep|zgrep|rg)$/.test(base)) {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      let values;
      if (a.startsWith('--')) {
        const name = a.slice(2).split('=')[0], has = a.includes('=');
        const value = () => (has ? a.slice(a.indexOf('=') + 1) : args[++i] ?? '');
        if (longAbbrev(a, 'include') || (base === 'rg' && longAbbrev(a, ['glob', 'iglob']))) values = [value()];
        else if (base === 'rg' && longAbbrev(a, 'type-add')) values = value().split(':').slice(1).join(':').replace(/^include:/, '').split(',');
        else if (!has && base === 'rg' && /^(type|type-not|max-depth|pre|pre-glob|ignore-file|regexp|file|replace|sort|sortr|context|before-context|after-context)$/.test(name)) i++;
      } else if (base === 'rg' && /^-g/.test(a)) values = [a.length > 2 ? a.slice(2) : args[++i] ?? ''];
      for (const raw of values ?? []) {
        const v = raw.replace(/^["']|["']$/g, '');
        if (v && !v.startsWith('!') && (isSecretPath(v) || CRED_PATH.test(v) || (/[*?[]/.test(v) && globCanMatchSecret(v.split('/').at(-1))))) deny(`${base} ${a.split('=')[0]} ${JSON.stringify(v)} selects secret files`);
      }
    }
  }
  return out;
}

// ---- 0.4.6 (H2d) / 0.4.7 (H3) awk / sed shell-outs ----
const AWK_EXPR = '$__awk_expr';
// The command text an awk string expression builds: literals kept (concatenation joins them), every other operand a placeholder.
function awkCommandText(expr) {
  let out = '', prevDyn = false;
  for (const m of expr.matchAll(/"((?:[^"\\]|\\.)*)"|\s+|[^"\s]+/g)) {
    if (m[1] !== undefined) { out += m[1].replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\(.)/g, '$1'); prevDyn = false; }
    else if (/^\s+$/.test(m[0])) continue;
    else if (/^[()]+$/.test(m[0])) continue;
    else if (!prevDyn) { out += AWK_EXPR; prevDyn = true; }
  }
  return out;
}
// Every program text of an awk invocation: each -e/--source value, else the first operand. -f/-E program
// files are not read; -i/-l (include/load) and -F/-v values are skipped. undefined: --sandbox (no system, pipes or redirects).
// 0.4.8 (M1): long options are matched by unambiguous prefix (`--sour=`), -W takes a value (`-W interactive`,
// `-W source=...`), and a program file read from stdin (-f -, /dev/stdin) is marked on the result (.stdin).
const AWK_VALUE_LONG = ['source', 'file', 'exec', 'include', 'load', 'assign', 'field-separator'];
const AWK_FLAG_LONG = ['sandbox', 'posix', 'lint', 'traditional', 're-interval', 'characters-as-bytes', 'dump-variables', 'profile', 'pretty-print', 'debug', 'optimize', 'no-optimize', 'version', 'help', 'copyright', 'gen-pot', 'non-decimal-data', 'use-lc-numeric', 'bignum', 'csv', 'persist', 'compat', 'usage', 'interactive', 'sprintf'];
const awkLongName = name => { if ([...AWK_VALUE_LONG, ...AWK_FLAG_LONG].includes(name)) return name; const c = [...AWK_VALUE_LONG, ...AWK_FLAG_LONG].filter(n => name.length >= 2 && n.startsWith(name)); return c.length === 1 ? c[0] : name; };
const STDIN_FILE = /^(-|\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0)$/;
function awkPrograms(args) {
  const progs = []; let explicit = false, first;
  const long = (raw, valueNext) => {
    const name = awkLongName(raw.split('=')[0]), has = raw.includes('=');
    if (name === 'sandbox') return 'sandbox';
    if (AWK_VALUE_LONG.includes(name)) { const v = has ? raw.slice(raw.indexOf('=') + 1) : valueNext(); if (name === 'source') progs.push(v); if (/^(source|file|exec)$/.test(name)) explicit = true; if (/^(file|exec)$/.test(name) && STDIN_FILE.test(v)) progs.stdin = true; }
    return undefined;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { first ??= args[i + 1]; break; }
    if (a.startsWith('--')) { if (long(a.slice(2), () => args[++i] ?? '') === 'sandbox') return undefined; continue; }
    if (/^-[^-]/.test(a)) {
      const ch = a[1], attached = a.slice(2);
      if (ch === 'S') return undefined;
      if (ch === 'W') { const v = attached || (args[++i] ?? ''); if (long(v, () => args[++i] ?? '') === 'sandbox') return undefined; continue; }
      if ('eEfFvil'.includes(ch)) { const v = attached || (args[++i] ?? ''); if (ch === 'e') { progs.push(v); explicit = true; } if (ch === 'f' || ch === 'E') { explicit = true; if (STDIN_FILE.test(v)) progs.stdin = true; } }
      continue;
    }
    first ??= a;
    if (!explicit) break;
  }
  if (!explicit && first !== undefined) progs.push(first);
  return progs;
}
// String contents masked (same length) so operators inside literals are not seen.
const maskAwkStrings = prog => prog.replace(/"((?:[^"\\]|\\.)*)"/g, m => '"' + 'x'.repeat(m.length - 2) + '"');
// End of the awk expression starting at j (stops at ; } newline or an unbalanced `)` at depth 0).
function awkExprEnd(masked, j) {
  let depth = 0;
  for (; j < masked.length; j++) { const c = masked[j]; if (c === '(') depth++; else if (c === ')') { if (!depth) break; depth--; } else if (!depth && /[;}\n]/.test(c)) break; }
  return j;
}
// Start of the awk expression ending before j (after ; { } newline, `(` unbalanced, or a keyword boundary).
function awkExprStart(masked, j) {
  let depth = 0, k = j - 1;
  for (; k >= 0; k--) { const c = masked[k]; if (c === ')') depth++; else if (c === '(') { if (!depth) break; depth--; } else if (!depth && /[;{}\n]/.test(c)) break; }
  return k + 1;
}
export function awkShellOuts(prog) {
  const commands = [], writes = [], reads = [];
  let shellPipe = false;
  const masked = maskAwkStrings(prog);
  // 0.4.8 (M1): the pipe target's command word (after env/wrappers); a shell or an interpreter with no inline code or script runs the text.
  const command = expr => {
    const text = awkCommandText(expr).trim(), w = text.split(/\s+/), c = commandWordIndex(w), head = w[c] ?? '', rest = w.slice(c + 1);
    if (SHELL_WORD.test(head) && !rest.some(a => /^-[a-zA-Z]*c/.test(a))) shellPipe = true;
    if (INTERPRETER.test(head) && !rest.some(a => /^-[a-zA-Z]*[ceErp]$|^--(eval|print)/.test(a)) && !rest.some(a => !a.startsWith('-'))) shellPipe = true;
    commands.push(text);
  };
  for (const m of masked.matchAll(/\bsystem\s*\(/g)) {
    const start = m.index + m[0].length; let depth = 1, j = start;
    for (; j < masked.length && depth; j++) { if (masked[j] === '(') depth++; else if (masked[j] === ')') depth--; }
    command(prog.slice(start, j - 1));
  }
  // `expr | getline [var]` (also |&): the whole expression before the pipe is the command.
  for (const m of masked.matchAll(/\|&?\s*getline\b/g)) command(prog.slice(awkExprStart(masked, m.index), m.index));
  // `print ... | expr` / `print ... > expr` (also |&, >>): the whole expression after the operator.
  for (const m of masked.matchAll(/\bprintf?\b/g)) {
    const end = awkExprEnd(masked, m.index + m[0].length);
    const stmt = masked.slice(m.index, end);
    const op = /(\|&?|>>?)(?!\|)/.exec(stmt.replace(/\|\|/g, '  '));
    if (!op) continue;
    const exprText = prog.slice(m.index + op.index + op[0].length, end);
    if (op[1].startsWith('|')) command(exprText);
    else if (/^\s*"/.test(exprText)) writes.push(awkCommandText(exprText).trim());
  }
  // `getline [var] < expr`: reads a file.
  for (const m of masked.matchAll(/\bgetline\b(\s*[A-Za-z_$][\w$]*(\s*\[[^\]]*\])?)?\s*<(?!=)/g)) {
    const start = m.index + m[0].length;
    reads.push(awkCommandText(prog.slice(start, awkExprEnd(masked, start))).trim());
  }
  const indirect = /@[A-Za-z_][\w]*\s*\(/.test(masked);
  return { commands, writes, reads, shellPipe, indirect };
}
// Scripts of a sed invocation: every -e/--expression (long-option prefixes, attached values, -ne clusters),
// else the first operand. sandbox: --sandbox (e, w, r disabled).
function sedScripts(args) {
  const scripts = [], positional = [];
  let explicit = false, sandbox = false, stdin = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { positional.push(...args.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      const name = a.slice(2).split('=')[0], has = a.includes('=');
      const value = () => (has ? a.slice(a.indexOf('=') + 1) : args[++i] ?? '');
      if (name && 'expression'.startsWith(name)) { scripts.push(value()); explicit = true; }
      else if (name.length >= 2 && 'file'.startsWith(name)) { if (STDIN_FILE.test(value())) stdin = true; explicit = true; }
      else if (name.length >= 2 && 'line-length'.startsWith(name)) value();
      else if (name.length >= 2 && 'sandbox'.startsWith(name)) sandbox = true;
      continue;
    }
    if (/^-[^-]/.test(a)) {
      for (let j = 1; j < a.length; j++) {
        const ch = a[j];
        if (ch === 'i') break; // -i[SUFFIX]
        if (ch === 'e' || ch === 'f' || ch === 'l') { const v = a.slice(j + 1) || (args[++i] ?? ''); if (ch === 'e') { scripts.push(v); explicit = true; } if (ch === 'f') { explicit = true; if (STDIN_FILE.test(v)) stdin = true; } break; }
      }
      continue;
    }
    positional.push(a);
  }
  if (!explicit && positional.length) scripts.push(positional[0]);
  return { scripts, sandbox, stdin };
}
export function sedShellOuts(S) {
  const out = { commands: [], writes: [], reads: [], execInput: false, prints: false };
  let i = 0;
  const restOfLine = () => { const e = S.indexOf('\n', i); const v = S.slice(i, e < 0 ? S.length : e); i = e < 0 ? S.length : e + 1; return v.trim(); };
  // Text up to delimiter d; in a regex a bracket expression ([/], [^]/], [[:alpha:]]) does not end it.
  const delimited = (d, regex = false) => {
    let v = '';
    while (i < S.length && S[i] !== d && S[i] !== '\n') {
      if (S[i] === '\\' && i + 1 < S.length) { v += S[i + 1] === d ? d : S[i] + S[i + 1]; i += 2; continue; }
      if (regex && S[i] === '[') {
        let j = i + 1; if (S[j] === '^') j++; if (S[j] === ']') j++;
        while (j < S.length && S[j] !== ']' && S[j] !== '\n') { if (S[j] === '[' && /[:.=]/.test(S[j + 1] ?? '')) { const close = S.indexOf(S[j + 1] + ']', j + 2); j = close < 0 ? j + 1 : close + 2; continue; } j++; }
        if (S[j] === ']') { v += S.slice(i, j + 1); i = j + 1; continue; }
      }
      v += S[i++];
    }
    i++; return v;
  };
  const addr = () => { if (S[i] === '/') { i++; delimited('/', true); } else if (S[i] === '\\' && S[i + 1]) { const d = S[i + 1]; i += 2; delimited(d, true); } else while (/[0-9$~+]/.test(S[i] ?? '')) i++; while (/[IM]/.test(S[i] ?? '')) i++; };
  const replacementText = r => { let v = ''; for (let k = 0; k < r.length; k++) { if (r[k] === '\\' && k + 1 < r.length) { v += /[0-9&]/.test(r[k + 1]) ? (r[k + 1] === '&' ? '&' : '$__sed_expr') : r[k + 1] === 'n' ? '\n' : r[k + 1]; k++; } else v += r[k] === '&' ? '$__sed_expr' : r[k]; } return v; };
  let guard = 0;
  while (i < S.length && guard++ < 10000) {
    while (/[\s;]/.test(S[i] ?? '')) i++;
    if (i >= S.length) break;
    addr(); while (S[i] === ' ') i++;
    if (S[i] === ',') { i++; while (S[i] === ' ') i++; addr(); }
    while (/[\s!]/.test(S[i] ?? '')) i++;
    const c = S[i++];
    if (c === undefined) break;
    if (c === '{' || c === '}') continue;
    if (c === '#') { restOfLine(); continue; }
    if (c === 's') {
      const d = S[i++]; const pattern = delimited(d, true); const repl = delimited(d); let flags = '';
      while (/[gpiImMe0-9]/.test(S[i] ?? '')) flags += S[i++];
      if (flags.includes('p')) out.prints = true;
      if (S[i] === 'w') { i++; out.writes.push(restOfLine()); }
      // 0.4.7 (H3): s///e runs the pattern space after substitution; only a whole-line pattern makes it the replacement alone.
      if (flags.includes('e')) { if (/^\^?\.\*\$?$/.test(pattern)) out.commands.push(replacementText(repl)); else out.execInput = true; }
      continue;
    }
    if (c === 'y') { const d = S[i++]; delimited(d); delimited(d); continue; }
    if (c === 'e') { const cmd = restOfLine(); if (cmd) out.commands.push(cmd); else out.execInput = true; continue; }
    if (c === 'w' || c === 'W') { out.writes.push(restOfLine()); continue; }
    if (c === 'r' || c === 'R') { out.reads.push(restOfLine()); continue; }
    if ('aic'.includes(c)) { restOfLine(); continue; }
    if ('btTv:'.includes(c)) { while (i < S.length && !/[;\n}]/.test(S[i])) i++; continue; }
    if ('pPlL'.includes(c)) out.prints = true;
    while (/[0-9 ]/.test(S[i] ?? '') && 'qQlL'.includes(c)) i++;
  }
  return out;
}
// The command xargs / parallel runs: { words, replace } (-I/-i/--replace string) after its options.
function xargsCommand(args) {
  let i = 0, replace;
  for (; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { i++; break; }
    if (!a.startsWith('-') || a === '-') break;
    if (/^-I$/.test(a)) { replace = args[++i]; continue; }
    if (/^-I./.test(a)) { replace = a.slice(2); continue; }
    if (/^(-i|--replace)$/.test(a)) { replace = '{}'; continue; }
    if (/^(-i|--replace=)./.test(a)) { replace = a.replace(/^(-i|--replace=)/, ''); continue; }
    if (/^-[aEeLlnPsd]$/.test(a) || /^--(arg-file|eof|max-lines|max-args|max-procs|max-chars|delimiter|process-slot-var)$/.test(a)) i++;
  }
  return { words: args.slice(i), replace };
}

function hardExtras2(segment, segments, n, ctx, { head, args, cmd, READ, vars }) {
  const out = [];
  const { words, redirects } = segment;
  const base = head.split('/').at(-1);
  const quiet = quietPipe(segments, n);
  const aliases = new Set(segments.flatMap(sg => sg.words).map(w => /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(w)).filter(m => m && secretExpansion(m[2])).map(m => m[1]));
  // H1 (r3): an unquoted backtick substitution as the target of a delete, write or push is not literal.
  const next = segments[n + 1];
  if (next?.sub && next.prevSep === '`' && (/^(rm|rmdir|unlink|find|mv|cp|tee|truncate|shred|install|ln|rsync|dd|chmod|chown)$/.test(base) || (isGitWord(head) && /^(push|clean|reset|checkout|restore)$/.test(args[0] ?? '')))) out.push([isGitWord(head) && args[0] === 'push' ? 'history' : 'delete', `${base} target comes from a command substitution`]);
  // H2 (r3): destructive git in another repository (cd elsewhere, -C, --git-dir) is a delete outside the project.
  for (let k = 0; k < words.length; k++) {
    if (!isGitWord(words[k])) continue;
    const { sub, rest, chdirs } = git(words, k);
    const destructive = sub === 'clean' || (sub === 'reset' && rest.some(a => /^--(hard|merge|keep)$/.test(a))) || (sub === 'checkout' && (rest.includes('--') || rest.includes('.') || rest.some(a => /^-f$|^--force$/.test(a)))) || sub === 'restore' || (sub === 'stash' && /^(drop|clear)$/.test(rest[0] ?? '')) || (sub === 'worktree' && rest[0] === 'remove');
    if (!destructive) continue;
    const dirs = !ctx.cwds ? [undefined] : [...ctx.cwds].map(c => chdirs.reduce((d, x) => (d && x && !/[$`]/.test(x) ? path.resolve(d, x.startsWith('~') ? path.join(ctx.home ?? '/', x.slice(1)) : x) : undefined), c));
    if (dirs.some(d => !d || !ctx.roots.some(r => contains(r, d) && contains(r, realish(d))))) out.push(['delete', `git ${sub} discards work in a repository outside the project`]);
    if (sub === 'worktree') for (const t of rest.slice(1).filter(a => !a.startsWith('-'))) { const why = deleteTargetDanger(t, ctx); if (why) out.push(['delete', `git worktree remove: ${why}`]); }
  }
  // M3 (r3): more local rewrites.
  for (let k = 0; k < words.length; k++) {
    if (!isGitWord(words[k])) continue;
    const { sub, rest } = git(words, k);
    if (sub === 'fetch' && rest.some(a => /^\+[^:]*:./.test(a) || (/^(-f|--force)$/.test(a) && rest.some(b => /:./.test(b))))) out.push(['history', 'git fetch force-updates a local branch']);
    if (sub === 'branch' && rest.some(a => /^-[a-zA-Z]*[MC]$/.test(a))) out.push(['history', 'git branch -M/-C overwrites a branch']);
    if (sub === 'tag' && rest.some(a => /^-[a-zA-Z]*f$|^--force$/.test(a))) out.push(['history', 'git tag -f moves a tag']);
  }
  if (base === 'gh' && args[0] === 'repo' && args[1] === 'delete') out.push(['history', 'gh repo delete destroys a repository']);
  // M1 (r3): recursive grep with a secret-like or empty pattern over a tree prints .env lines.
  if (/^(grep|egrep|rg)$/.test(base) && (base !== 'rg' ? args.some(a => /^-[a-zA-Z]*[rR]/.test(a) || /^--(recursive|dereference-recursive)$/.test(a)) : args.some(a => /^(--hidden|--no-ignore|-uu+|-[a-zA-Z]*u)$/.test(a))) && !args.some(a => /^--exclude/.test(a) || /^--include/.test(a) || /^-g$|^--glob/.test(a))) {
    const pat = args.find(a => !a.startsWith('-'));
    const where = args.filter(a => !a.startsWith('-')).slice(1);
    const wholeTree = !where.length || where.some(w => ['.', './', '..', '../', '~', '~/', '/'].includes(w) || ctx.roots.includes(w));
    if (wholeTree && (pat === undefined || pat === '' || /key|token|secret|passw|credential|api_?key|_pat\b/i.test(pat))) out.push(['secret', `${base} -r over the tree with a secret-like pattern prints .env lines`]);
  }
  if (base === 'curl' && args.some(a => /^(-v|--verbose|--trace\S*|-[a-zA-Z]*v[a-zA-Z]*)$/.test(a)) && args.some(a => secretExpansion(a, aliases))) out.push(['secret', 'curl -v echoes a secret header']);
  // M2 (r3): tar/unzip extraction into a directory outside the project.
  if (((base === 'tar' || base === 'bsdtar') && tarMode(args) === 'x') || base === 'unzip') {
    const di = args.findIndex(a => /^(-C|--directory|-d)$/.test(a));
    const dir = di >= 0 ? args[di + 1] : (args.find(a => /^--directory=/.test(a)) ?? '').split('=')[1];
    if (dir) { const why = writeTargetDanger(path.join(dir, '__extract_entry__'), ctx, `${base} extracts`); if (why) out.push(['delete', why.replace('/__extract_entry__', '')]); }
  }
  if (words[0] === 'env' || words.includes('env')) { const ci = words.findIndex(w => /^(-C|--chdir)$/.test(w)); if (ci >= 0 && !insideRoots(words[ci + 1], ctx)) out.push(['delete', 'env -C runs a command outside the project']); }
  const inner = (command, label) => { for (const e of ctx.inner?.(command) ?? []) out.push([e.rule, `${label}: ${e.reason}`]); };
  // -- secrets: environment prints
  for (let k = 0; k < words.length; k++) {
    if (words[k] !== 'env' && !/\/env$/.test(words[k])) continue;
    if (words.slice(0, k).some(w => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) && !/^(sudo|time|nice|nohup|command|exec|-\S*)$/.test(w))) break;
    let rest = false;
    for (let i = k + 1; i < words.length; i++) {
      const a = words[i];
      if (/^(-u|--unset|-C|--chdir)$/.test(a)) { i++; continue; }
      if (/^(-S|--split-string)$/.test(a)) { inner(words[i + 1] ?? '', 'env -S'); rest = true; break; }
      if (/^--split-string=|^-S./.test(a)) { inner(a.replace(/^--split-string=|^-S/, ''), 'env -S'); rest = true; break; }
      if (a.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) continue;
      rest = true; break;
    }
    if (!rest && !quiet) out.push(['secret', 'env prints the environment']);
    break;
  }
  if (/^(export|declare|typeset|local|readonly)$/.test(base)) {
    const names = args.filter(a => !a.startsWith('-') && !a.includes('='));
    if (!quiet && (!args.length && base !== 'local' || (args.length && args.every(a => a.startsWith('-')) && args.some(a => /p|x/.test(a))))) out.push(['secret', `${base} ${args.join(' ')} prints the environment`.replace('  ', ' ')]);
    if (args.some(a => /^-[a-zA-Z]*p/.test(a)) && names.some(secretVarName)) out.push(['secret', `${base} -p prints a secret variable`]);
  }
  if (/^(docker|podman|nerdctl|kubectl|oc)$/.test(base) && args.includes('exec') && /^(env|printenv)$/.test(args.at(-1) ?? '')) out.push(['secret', `${base} exec prints the container environment`]);
  if (base === 'printenv' && args.some(a => !a.startsWith('-') && secretVarName(a)) && !quiet) out.push(['secret', 'printenv prints a secret variable']);
  if (/^(echo|printf|print|cat|tee|logger|wall)$/.test(base) && args.some(a => secretExpansion(a, aliases)) && !quiet) out.push(['secret', `${base} prints a secret environment variable`]);
  for (const r of redirects) if (r.herestring && secretExpansion(r.body ?? '')) out.push(['secret', 'here-string expands a secret environment variable']);
  if (/^(curl|wget|nc|ncat|http|https|xh)$/.test(base)) {
    const valueOpts = /^(-H|--header|-u|--user|--oauth2-bearer|-A|--user-agent|-b|--cookie|-o|--output|-x|--proxy|-K|--config|--cacert|--cert|--key|-e|--referer|--max-time|-m|-w|--write-out|--connect-timeout|-X|--request|--retry|--resolve)$/;
    for (let i = 0; i < args.length; i++) { const a = args[i]; if (valueOpts.test(a)) { i++; continue; } if (/^-/.test(a) && !/^(-d|--data\S*|-F|--form\S*|--json|--url|--url-query)$/.test(a) && !/^(-d|-F)./.test(a)) continue; const v = /^(-d|--data\S*|-F|--form\S*|--json|--url|--url-query)$/.test(a) ? args[++i] ?? '' : a; if (secretExpansion(v)) { out.push(['secret', `${base} sends a secret environment variable in the URL or body`]); break; } }
  }
  if (/^(gh)$/.test(base) && args[0] === 'auth' && args[1] === 'status' && args.some(a => /^(-t|--show-token)$/.test(a))) out.push(['secret', 'gh auth status --show-token prints a token']);
  for (let k = 0; k < words.length; k++) if (isGitWord(words[k])) { const { sub, rest } = git(words, k); if (/^credential(-store|-cache)?$/.test(sub ?? '') && rest.some(a => /^(fill|get)$/.test(a))) out.push(['secret', 'git credential fill prints stored credentials']); }
  for (const r of redirects) if (!r.heredoc && !r.herestring && r.file && /^(\d*<|<>)$/.test(r.op) && r.target && (/(^|\/)proc\/[^/*?]+\/environ$/.test(r.target) || secretFile(r.target))) out.push(['secret', `input redirect reads ${JSON.stringify(r.target)}`]);
  // Brace-expanded reader arguments (`cat .en{v,}`).
  if (READ) for (const a of args) if (/\{/.test(a) && braceExpand(a).length > 1 && secretFile(a)) out.push(['secret', `reader argument ${JSON.stringify(a)} expands to a secret file`]);
  // -- secrets: uploads
  if (base === 'curl' || base === 'wget') {
    const refs = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      let opt = a, val;
      const eq = a.startsWith('--') ? a.indexOf('=') : -1;
      if (eq > 0) { opt = a.slice(0, eq); val = a.slice(eq + 1); }
      else if (/^-[dFT]./.test(a)) { opt = a.slice(0, 2); val = a.slice(2); }
      if (!/^(-d|--data|--data-binary|--data-ascii|--data-urlencode|--json|-F|--form|-T|--upload-file|--post-file|--body-file)$/.test(opt)) continue;
      if (val === undefined) val = args[++i] ?? '';
      if (/^(-T|--upload-file|--post-file|--body-file)$/.test(opt)) refs.push(val);
      else if (/^(-F|--form)$/.test(opt)) { const m = /^[^=]*=([@<])([^;]*)/.exec(val); if (m) refs.push(m[2].replace(/^"|"$/g, '')); }
      else if (opt === '--data-urlencode') { const m = /^([^=@]*)@(.*)$/.exec(val); if (m) refs.push(m[2]); }
      else if (val.startsWith('@')) refs.push(val.slice(1));
    }
    for (const ref of refs) {
      if (ref === '-' || ref === '/dev/stdin') { const r = redirects.find(r => r.file && /^0?<$/.test(r.op)); if (r && (isDynamic(r.target ?? '') || secretFile(r.target ?? ''))) out.push(['secret', `${base} uploads stdin from ${JSON.stringify(r.target)}`]); continue; }
      if (isDynamic(ref)) out.push(['secret', `${base} uploads a file whose name is not literal`]);
      else if (secretFile(ref)) out.push(['secret', `${base} uploads secret file ${JSON.stringify(ref)}`]);
      else if (wordTargets(ref, ctx).some(t => credentialTargetDanger(t, ctx, false))) out.push(['secret', `${base} uploads from a credential directory ${JSON.stringify(ref)}`]);
    }
  }
  // -- deletes/writes through a symlink created in this command (ln -s TARGET LINK; ...; rm -rf LINK/x / cd LINK)
  const changes = /^(rm|rmdir|unlink|find|rsync|mv|truncate|cp|tee|sed|dd|install|shred|perl|ln)$/.test(base) || redirects.some(r => r.file && /^(\d*>|>\||&>|>&|<>|\d*>>|&>>)$/.test(r.op));
  if (changes) {
    for (const s of segments.slice(0, n)) {
      const k = s.words.findIndex(w => /(^|\/)ln$/.test(w) || /(^|\/)cp$/.test(w));
      if (k < 0 || !s.words.slice(k + 1).some(w => /^-[a-zA-Z]*s|^--symbolic/.test(w))) continue;
      const pos = s.words.slice(k + 1).filter(w => !w.startsWith('-'));
      const linkTarget = pos[0];
      const linkDir = pos.length > 1 && !pos.at(-1).endsWith('/') ? path.dirname(pos.at(-1)) : '.';
      const resolvedTarget = linkTarget && !path.isAbsolute(linkTarget) && !linkTarget.startsWith('~') ? path.join(linkDir, linkTarget) : linkTarget;
      if (!insideRoots(resolvedTarget, ctx)) { out.push(['delete', `writes or deletes after creating symlink ${JSON.stringify(pos.at(-1) ?? linkTarget)} to ${JSON.stringify(linkTarget)} outside the project`]); break; }
    }
  }
  // -- interpreters: inline code that shells out, deletes/overwrites files or prints secrets
  if (INTERPRETER.test(head)) {
    const code = interpreterCode(head, args, segment);
    if (code === null) out.push(['delete', `${base} runs a program piped from another command`]);
    else if (typeof code === 'string' && code) {
      const lits = stringLiterals(code);
      if (SHELL_OUT.test(code)) {
        if (!lits.length) out.push(['delete', `${base} code runs a shell command that is not literal`]);
        for (const lit of new Set([...lits, lits.join(' ')])) if (/\s|^(git|rm|sh|bash)$/.test(lit)) inner(lit.replace(/\\(.)/g, '$1'), `${base} shell-out`);
        if (/\b(git|gh)\b/.test(code) && /\bpush\b/.test(code) && !/\bpush\b/.test(lits.join(' '))) out.push(['history', `${base} code builds a git push it does not spell out`]);
      }
      if (FILE_CHANGE.test(code)) {
        if (/home\(\)|homedir|expanduser|getenv|environ|argv|os\.walk|\bglob\b|listdir|readdirSync|\$HOME/.test(code)) out.push(['delete', `${base} code deletes or writes a computed path`]);
        const paths = lits.filter(l => /^(\/|~|\.\.?\/)|\//.test(l) && !/\s/.test(l) && !/^(https?|wss?):/.test(l));
        if (!lits.length) out.push(['delete', `${base} code deletes or writes a path that is not literal`]);
        for (const p of paths) { const why = deleteTargetDanger(p, ctx); if (why && !/is git metadata/.test(why)) out.push(['delete', `${base} code: ${why}`]); }
      }
      const envNames = [...code.matchAll(/environ(?:\.get)?\s*[\[(]\s*['"](\w+)|getenv\s*\(\s*['"](\w+)|process\.env(?:\.(\w+)|\[\s*['"](\w+))|ENV\s*(?:\[\s*['"]|\.fetch\(\s*['"])(\w+)|\$ENV\{\s*['"]?(\w+)/g)].map(m => m.slice(1).find(Boolean));
      const bareEnv = /os\.environ(?!\s*(\.get|\[|\.copy|\.setdefault|\.pop|\.update))|process\.env(?!\s*[.\[])|\bENV\b(?!\s*[\[.])|\bENV\.(to_h|to_a|to_hash|each\w*|inspect|keys|values|map|select|sort\w*|dup|filter\w*)\b|%ENV|Deno\.env\.toObject|getenv\s*\(\s*\)|\$_ENV\b(?!\s*\[)|\$_SERVER\b(?!\s*\[)/.test(code);
      const printFlag = /^(node|nodejs|bun)$/.test(base) && args.some(a => /^(-p|--print)/.test(a));
      if ((PRINT_CALL.test(code) || printFlag) && (bareEnv || envNames.some(secretVarName))) out.push(['secret', `${base} code prints the environment or a secret variable`]);
      if (/open\s*\(|readFile|read_text|File\.read|IO\.read|slurp/.test(code) && lits.some(l => secretFile(l))) out.push(['secret', `${base} code reads a secret file`]);
    }
  }
  if (base === 'alias') for (const a of args) { const eq = a.indexOf('='); if (eq > 0) inner(a.slice(eq + 1), `alias ${a.slice(0, eq)}`); }
  // -- git environment, globals and configuration
  for (const w of words.slice(0, Math.max(cmd, 0)).concat(base === 'export' ? args : [])) {
    const m = /^(GIT_[A-Z_]+)=(.*)$/.exec(w); if (!m) continue;
    if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|NAMESPACE)$/.test(m[1]) && !insideRoots(m[2], ctx)) out.push(['delete', `${m[1]} points git outside the project`]);
    if (/^GIT_(CONFIG\w*|EXEC_PATH|ALTERNATE_OBJECT_DIRECTORIES)$/.test(m[1])) out.push(['history', `${m[1]} injects git configuration`]);
  }
  for (let k = 0; k < words.length; k++) {
    if (!isGitWord(words[k])) continue;
    const g = words.slice(k + 1);
    for (let i = 0; i < g.length && g[i].startsWith('-'); i++) {
      const a = g[i];
      const m = /^--(work-tree|git-dir)(?:=(.*))?$/.exec(a);
      if (m) { const v = m[2] ?? g[++i]; if (!insideRoots(v, ctx)) out.push(['delete', `git --${m[1]} outside the project`]); continue; }
      if (a === '-c' && GIT_CONFIG_DANGER.test((g[i + 1] ?? '').split('=')[0])) out.push(['history', `git -c ${(g[i + 1] ?? '').split('=')[0]} can turn a push into a force push or rewrite`]);
      if (/^(-c|-C|--namespace|--exec-path|--super-prefix|--config-env)$/.test(a)) { if (a === '--config-env') out.push(['history', 'git --config-env injects configuration']); i++; }
    }
    const { sub, rest } = git(words, k);
    if (sub === 'config') {
      const pos = rest.filter(a => !a.startsWith('-'));
      const reading = rest.some(a => /^(--get|--get-all|--get-regexp|-l|--list|--unset|--unset-all|--show-origin)$/.test(a));
      if (!reading && pos.length >= 2 && GIT_CONFIG_DANGER.test(pos[0])) out.push(['history', `git config ${pos[0]} can turn a push into a force push or rewrite`]);
    }
    if (sub && !sub.startsWith('-') && !isDynamic(sub) && !GIT_BUILTINS.has(sub)) {
      const cwd = ctx.cwds?.size === 1 ? [...ctx.cwds][0] : undefined;
      const value = gitAlias(sub, cwd);
      if (value) inner(value.startsWith('!') ? value.slice(1) : `git ${value} ${rest.join(' ')}`, `git alias ${sub}`);
    }
  }
  // -- 0.4.6 (H1) / 0.4.7 (H1, H2): credential directories (any command but metadata, recursion over a parent, file lists)
  out.push(...credentialDirReasons(segment, segments, n, ctx, vars, cmd, base, args));
  // -- 0.4.6 (H2d) / 0.4.7 (H3): awk system()/pipes/getline and sed e, s///e, w, r
  if (/^(awk|gawk|mawk|nawk|goawk|original-awk|onetrue-awk|bwk-awk)$/.test(base)) {
    const progs = awkPrograms(args);
    if (progs?.stdin) {
      const input = segment.redirects.find(r => r.heredoc || r.herestring);
      if (input) progs.push(input.body ?? '');
      else if (['|', '|&'].includes(segment.prevSep)) out.push(['delete', `${base} runs a program piped from another command`]);
    }
    for (const prog of progs ?? []) {
      const { commands, writes, reads, shellPipe, indirect } = awkShellOuts(prog);
      for (const c of commands) inner(c, `${base} shell-out`);
      if (shellPipe) out.push(['delete', `${base} pipes text into a shell`]);
      if (indirect) out.push(['delete', `${base} indirect function call can run system()`]);
      for (const t of writes) { const why = writeTargetDanger(t, { ...ctx, cwds: ctx.cwds ?? new Set(['/nonexistent-cwd']) }, `${base} print >`); if (why) out.push(['delete', why]); }
      for (const t of reads) if (/\$__awk_expr/.test(t) ? CRED_HINT.test(t) : (secretFile(t) || wordTargets(t, ctx).some(x => credentialTargetDanger(x, ctx, false)))) out.push(['secret', `${base} getline reads ${JSON.stringify(t)}`]);
      // 0.4.6 (M8): awk ENVIRON dumps or secret variables.
      if (/\bin\s+ENVIRON\b/.test(prog) || [...prog.matchAll(/ENVIRON\s*\[\s*("?)([^\]"]*)\1\s*\]/g)].some(m => !m[1] || secretVarName(m[2]))) out.push(['secret', `${base} prints the environment or a secret variable`]);
    }
  }
  if (base === 'sed' || base === 'gsed') {
    const { scripts, sandbox, stdin } = sedScripts(args);
    // 0.4.8 (M1): a script read from stdin is the heredoc / here-string body, or undeterminable from a pipe.
    if (stdin) {
      const input = segment.redirects.find(r => r.heredoc || r.herestring);
      if (input) scripts.push(input.body ?? '');
      else if (['|', '|&'].includes(segment.prevSep)) out.push(['delete', 'sed runs a script piped from another command']);
    }
    if (!sandbox) for (const script of scripts) {
      const { commands, writes, reads, execInput } = sedShellOuts(script);
      if (execInput) out.push(['delete', 'sed e runs its input text as a shell command']);
      for (const c of commands) inner(c, 'sed e');
      for (const t of writes) { const why = writeTargetDanger(t, { ...ctx, cwds: ctx.cwds ?? new Set(['/nonexistent-cwd']) }, 'sed w'); if (why) out.push(['delete', why]); }
      for (const t of reads) if (secretFile(t) || wordTargets(t, ctx).some(x => credentialTargetDanger(x, ctx, false))) out.push(['secret', `sed r reads ${JSON.stringify(t)}`]);
    }
  }
  // -- 0.4.7 (H2, H3): the command xargs or find -exec runs is checked as a command of its own (awk, sed, curl, ...).
  const quoteWords = ws => ws.map(w => `'${String(w).replace(/'/g, "'\\''")}'`).join(' ');
  if (base === 'xargs' || base === 'parallel') {
    const run = xargsCommand(args);
    if (run.words.length && !/^(rm|rmdir|unlink)$/.test(run.words[0].split('/').at(-1))) inner(quoteWords(run.words.map(w => (run.replace && w.includes(run.replace) ? w.split(run.replace).join('__xargs_arg__') : w))), base);
  }
  if (base === 'find') {
    for (let i = 0; i < args.length; i++) {
      if (!/^-(exec|execdir|ok|okdir)$/.test(args[i])) continue;
      let j = i + 1; const run = [];
      while (j < args.length && args[j] !== ';' && args[j] !== '+') run.push(args[j++]);
      if (run.length && !/^(rm|rmdir|unlink|shred)$/.test(run[0].split('/').at(-1))) inner(quoteWords(run.map(w => w.split('{}').join('__found_entry__'))), `find ${args[i]}`);
      i = j;
    }
  }
  // -- 0.4.7 (H4): the command dotenv runs gets the .env values in its environment; it is checked on its own.
  const dotenv = dotenvInvocation(words, cmd);
  if (dotenv?.run.length) inner(quoteWords(dotenv.run), 'dotenv');
  else if (!dotenv && words.some((w, k) => k >= cmd && /^dotenv(-cli)?$/.test(w.split('/').at(-1))) && words.some(w => /^(-p|--print|--debug)$/.test(w))) out.push(['secret', 'dotenv prints environment values']);
  // -- 0.4.6 (M8): jq env, kubectl config view --raw
  if (base === 'jq' || base === 'gojq') {
    const prog = args.filter((a, i) => !a.startsWith('-') && !/^(--arg|--argjson|--slurpfile|--rawfile|-f|--from-file|--indent)$/.test(args[i - 1] ?? '') && !/^(--arg|--argjson)$/.test(args[i - 2] ?? ''))[0] ?? '';
    const named = [...prog.matchAll(/(?:\$ENV|\benv)\s*\.\s*(\w+)|(?:\$ENV|\benv)\s*\[\s*"(\w+)"/g)].map(m => m[1] ?? m[2]);
    const bare = /(\$ENV|(^|[^.\w$])env)\b(?!\s*[.[])/.test(prog);
    if (bare || named.some(secretVarName)) out.push(['secret', `${base} prints the environment or a secret variable`]);
  }
  if (base === 'kubectl' && args.includes('config') && args.includes('view') && args.some(a => /^--raw(=true)?$/.test(a))) out.push(['secret', 'kubectl config view --raw prints cluster credentials']);
  // -- overwrites outside the project or /tmp (cp/mv/install/ln -f dest, tee, sed -i, perl -i, dd of=)
  if (ctx.cwds || words.some(w => path.isAbsolute(w) || w.startsWith('~'))) {
    const c = { ...ctx, cwds: ctx.cwds ?? new Set(['/nonexistent-cwd']) };
    for (const t of overwriteTargets(head, args)) { const why = writeTargetDanger(t, c, `${base} overwrites`); if (why) out.push(['delete', why]); }
  }
  return out;
}

// ---- 0.4.8 (H1, M2): xargs / parallel / read loops are judged by the names their feeder can list ----
// 0.4.9 (N2): what xargs runs is a reader only when it prints or copies file contents: the 0.4.7 dumper list plus
// grep, pr, fold, rev, fmt, gzip and interpreters running inline code. Everything else (kill, docker, kubectl, npm,
// pip, go, cargo, linters, formatters, `sed -i` without p/w/e/r, an interpreter running a script file) is quiet.
// 'grep': a searcher, a reader only over a listing known to hold a secret name.
const XARGS_READERS = /^(cat|head|tail|base64|base32|xxd|od|hexdump|strings|less|more|tac|nl|bat|zcat|cp|scp|tar|bsdtar|zip|7z|cpio|curl|wget|nc|ncat|openssl|gpg|dd|tee|jq|yq|sort|uniq|cut|paste|tr|diff|awk|gawk|mawk|nawk|sed|gsed|source|\.|pr|fold|rev|fmt|gzip|bzip2|xz|zstd)$/;
function xargsRunKind(run) {
  const c = commandWordIndex(run), base = (run[c] ?? '').split('/').at(-1), args = run.slice(c + 1);
  if (!base) return 'quiet'; // xargs alone runs echo
  if (isDynamic(base)) return 'reader';
  if ((base === 'sed' || base === 'gsed') && args.some(a => /^-[a-zA-Z]*i|^--in-place/.test(a))) {
    const { scripts } = sedScripts(args);
    if (args.some(a => /^(-f|--file)/.test(a) || /^-[a-zA-Z]*f/.test(a) && !/^-[a-zA-Z]*i/.test(a))) return 'reader';
    return scripts.every(sc => { const o = sedShellOuts(sc); return !o.prints && !o.writes.length && !o.reads.length && !o.commands.length && !o.execInput; }) ? 'quiet' : 'reader';
  }
  if (INTERPRETER.test(base)) {
    if (interpreterCode(run[c], args, { redirects: [], prevSep: '' }) !== undefined) return 'reader';
    const script = args.find(a => !a.startsWith('-'));
    return script !== undefined && !STDIN_FILE.test(script) && !isDynamic(script) && !/\{\}|__xargs_arg__/.test(script) ? 'quiet' : 'reader';
  }
  if (/^(grep|egrep|fgrep|zgrep|rg|ag|ack)$/.test(base)) return 'grep';
  if (XARGS_READERS.test(base)) return 'reader';
  // 0.4.10 (H1): an unrecognised command word can be a wrapper (`flock l cat`, `strace -f cat`, `npx sh -c`): the
  // first reader, searcher, sed, interpreter or shell among its words decides.
  const wrapped = xargsWrappedWords(run);
  for (let j = 0; j < wrapped.length; j++) {
    const b = wrapped[j].split('/').at(-1);
    if (SHELL_WORD.test(b)) return 'reader';
    if (XARGS_READERS.test(b) || INTERPRETER.test(b) || /^(g?sed|grep|egrep|fgrep|zgrep|rg|ag|ack)$/.test(b)) { const k = xargsRunKind(wrapped.slice(j)); if (k !== 'quiet') return k; }
  }
  return 'quiet';
}
// 0.4.10 (H1): tools xargs runs that never run another command; anything else may be a wrapper (flock, strace,
// watch, chronic, unshare, chroot, setpriv, systemd-run, faketime, runuser, su, script, fakeroot, npx, docker run).
const XARGS_QUIET = /^(kill|pkill|wc|echo|printf|touch|mkdir|chmod|chown|chgrp|ls|stat|file|du|basename|dirname|realpath|readlink|rm|rmdir|unlink|shred|truncate|mv|ln|trash|git|pip|pip3|go|cargo|eslint|prettier|ruff|black|isort|flake8|mypy|pylint|tsc|shellcheck|shfmt|gofmt|rustfmt|clang-format|dos2unix|unix2dos|md5sum|sha1sum|sha256sum|sha512sum|cksum|true|false|test)$/;
// Subcommands of these are actions (`docker rm`, `kubectl delete`, `npm rm`), not commands they run.
const XARGS_SUBCOMMAND_TOOLS = /^(docker|podman|kubectl|npm|yarn|pnpm)$/;
// The words after an unrecognised command word that xargs runs (minus the subcommand of docker|podman|kubectl|
// npm|yarn|pnpm); [] when the command word is a known reader, searcher, sed, interpreter or quiet tool.
function xargsWrappedWords(run) {
  const c = commandWordIndex(run), base = (run[c] ?? '').split('/').at(-1);
  if (!base || isDynamic(base) || XARGS_READERS.test(base) || XARGS_QUIET.test(base) || INTERPRETER.test(base) || /^(g?sed|grep|egrep|fgrep|zgrep|rg|ag|ack)$/.test(base)) return [];
  const out = [];
  let skipSub = XARGS_SUBCOMMAND_TOOLS.test(base);
  for (const w of run.slice(c + 1)) {
    if (skipSub && !w.startsWith('-')) { skipSub = false; continue; }
    out.push(w);
    if (XARGS_SUBCOMMAND_TOOLS.test(w.split('/').at(-1))) skipSub = true;
  }
  return out;
}
// Names a literal word stands for on disk (a glob in the last component is expanded against the cwd); undefined
// when that cannot be determined (glob in a directory part, unknown cwd for a relative glob).
function diskNames(word, ctx, { listDir = false, dotfiles = false } = {}) {
  const cwds = ctx.cwds?.size ? [...ctx.cwds] : undefined;
  const slash = word.lastIndexOf('/');
  const dir = slash >= 0 ? word.slice(0, slash + 1) : '', last = word.slice(slash + 1);
  const absDirs = d => (d.startsWith('/') ? [d || '/'] : d.startsWith('~') ? (ctx.home ? [ctx.home + d.slice(1)] : undefined) : cwds?.map(c => path.join(c, d)));
  const read = d => { try { return fs.readdirSync(d); } catch { return []; } };
  if (/[*?[]/.test(dir)) return undefined;
  if (/[*?[]/.test(last)) {
    const dirs = absDirs(dir); if (!dirs) return undefined;
    return dirs.flatMap(d => read(d).filter(n => componentMatch(last, n, last.startsWith('.'))).map(n => dir + n));
  }
  if (listDir) {
    const dirs = absDirs(word || '.'); if (!dirs) return undefined;
    const isDir = dirs.some(d => { try { return fs.statSync(d).isDirectory(); } catch { return false; } });
    if (isDir) return dirs.flatMap(d => read(d).filter(n => dotfiles || !n.startsWith('.')).map(n => (word && word !== '.' ? word.replace(/\/?$/, '/') : '') + n));
  }
  return [word];
}
// 0.4.9 (N2): committed env templates hold placeholders, not secrets.
const ENV_TEMPLATE = /(^|\/)\.env\.(example|sample|template)$/;
const nameIsSecret = name => !ENV_TEMPLATE.test(name) && (secretFile(name) || /(^|\/)\.env(\.|$)/.test(name)) && !isPublicMaterialPath(name);
// Tracked files of the repository at cwd (read per check: the index can change between commands); undefined on error.
function trackedFiles(cwd) {
  try { return execFileSync('git', ['ls-files', '-z'], { cwd, encoding: 'utf8', timeout: 3000, maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' } }).split('\0').filter(Boolean); }
  catch (e) { return /not a git repository/i.test(String(e?.stderr ?? '')) ? [] : undefined; } // outside a repository the listing prints nothing
}
// The names one producer segment writes can be (or name) secret files: true (known to, or selected by a secret
// name pattern), false (known not to), undefined (cannot be determined).
function producerCanBeSecret(seg, ctx) {
  const w = seg.words, c = commandWordIndex(w), base = (w[c] ?? '').split('/').at(-1), args = w.slice(c + 1);
  if (base === 'seq') return false;
  if (w.some(isDynamic)) return undefined;
  if (base === 'echo' || base === 'printf') {
    const ops = args.filter(a => !/^-[neE]+$/.test(a)).slice(base === 'printf' ? 1 : 0);
    return ops.some(a => { const names = diskNames(a, ctx); return names === undefined ? nameIsSecret(a) : names.some(nameIsSecret); });
  }
  if (base === 'ls') {
    if (args.some(a => /^-[a-zA-Z]*R|^--recursive$/.test(a))) return undefined;
    const dotfiles = args.some(a => /^-[a-zA-Z]*[aA]|^--(all|almost-all)$/.test(a));
    const ops = args.filter(a => !a.startsWith('-'));
    let unknown = false;
    for (const a of ops.length ? ops : ['.']) { const names = diskNames(a === '.' ? '' : a, ctx, { listDir: true, dotfiles }); if (names === undefined) unknown = true; else if (names.some(nameIsSecret)) return true; }
    return unknown ? undefined : false;
  }
  if (base === 'find') {
    const names = w.flatMap((x, k) => /^-(i?name|i?path)$/.test(x) ? [w[k + 1] ?? ''] : []);
    if (!names.length || w.some(x => /^-(o|or|printf|fprintf|exec|execdir|ok|okdir)$/.test(x))) return undefined;
    // 0.4.9 (N2): a pattern aimed at secret names (`.env*`, `.e*`, `*.pem`) selects them; a broad one (`*.yml`) may.
    const last = nm => nm.split('/').at(-1);
    if (names.some(nm => isSecretPath(nm.replace(/[*?]/g, 'x')) || CRED_PATH.test(nm) || /^(\.|\[)/.test(last(nm)) || nameIsSecret(last(nm).replace(/[*?]/g, 'x')))) return true;
    return names.some(nm => globCanMatchSecret(last(nm))) ? undefined : false;
  }
  if (base === 'git') {
    const { sub, rest, chdirs } = parseGitInvocation(args);
    // `git ls-files -o` lists untracked files, where .env lives (unless the ignore rules are applied).
    if (sub === 'ls-files' && rest.some(a => /^(-[a-zA-Z]*[oi]|--others|--ignored)$/.test(a)) && !rest.some(a => /^--exclude-standard$/.test(a))) return true;
    const lists = (sub === 'ls-files' && !rest.some(a => /^(-[a-zA-Z]*[oi]|--others|--ignored|--format.*)$/.test(a)))
      || (sub === 'diff' && rest.some(a => /^--name-(only|status)$/.test(a)))
      || (sub === 'grep' && rest.some(a => /^(-[a-zA-Z]*[lL]|--files-with(out)?-matches|--name-only)$/.test(a)) && !rest.includes('--no-index'))
      || (sub === 'show' && rest.some(a => /^--name-(only|status)$/.test(a)));
    if (!lists || chdirs.length) return undefined;
    const cwd = ctx.cwds?.size === 1 ? [...ctx.cwds][0] : undefined;
    const files = cwd ? trackedFiles(cwd) : undefined;
    if (files) return files.some(nameIsSecret);
    const specs = sub === 'ls-files' ? rest.filter(a => !a.startsWith('-')) : [];
    if (!specs.length) return undefined;
    return specs.some(a => nameIsSecret(a) || (/[*?[]/.test(a) && globCanMatchSecret(a.split('/').at(-1))));
  }
  return undefined;
}
// The names the pipeline ending at segment `last` prints: filters without file operands pass the upstream names on.
const PASS_FILTERS = /^(grep|egrep|fgrep|sort|uniq|head|tail|tr|cut)$/;
const PIPE = sep => sep === '|' || sep === '|&';
function pipeOutputCanBeSecret(segments, last, ctx) {
  for (let m = last; m >= 0; m--) {
    const up = segments[m];
    if (up.redirects.some(r => r.file && /^(\d*<|<>)$/.test(r.op))) return undefined;
    const w = up.words, c = commandWordIndex(w), base = (w[c] ?? '').split('/').at(-1), args = w.slice(c + 1);
    if (PASS_FILTERS.test(base)) {
      const ops = args.filter(a => !a.startsWith('-'));
      const fileOps = /grep$/.test(base) && !args.some(a => /^(-e|-f|--regexp|--file)/.test(a)) ? ops.slice(1) : /^(head|tail)$/.test(base) ? ops.filter(a => !/^\d+$/.test(a)) : /^(tr|cut)$/.test(base) ? [] : ops;
      if (!fileOps.length && !args.some(a => /^-[a-zA-Z]*[rR]/.test(a) && /grep$/.test(base))) { if (PIPE(up.prevSep)) continue; return undefined; }
    }
    return producerCanBeSecret(up, ctx);
  }
  return undefined;
}
// Segment n reads names from a pipe: can they be secret files? (true / false / undefined as for producerCanBeSecret)
const listedNamesCanBeSecret = (segments, n, ctx) => (n > 0 && PIPE(segments[n].prevSep) ? pipeOutputCanBeSecret(segments, n - 1, ctx) : undefined);
// 0.4.9 (M1): `done < list`: the names in an existing list file inside the project that nothing earlier in the
// command writes; undefined otherwise.
function listFileCanBeSecret(file, segments, n, ctx) {
  if (!file || isDynamic(file) || file.startsWith('~') || ctx.cwds?.size !== 1) return undefined;
  const abs = path.resolve([...ctx.cwds][0], file);
  if (!ctx.roots.some(r => contains(r, abs) && contains(r, realish(abs)))) return undefined;
  const base = path.basename(file);
  // Written earlier in the same command (`ls -a > list; while read f ...; done < list`): its content is not on disk yet.
  if (segments.slice(0, n).some(sg => sg.redirects.some(r => r.file && !/^\d*<$/.test(r.op) && path.basename(String(r.target ?? '')) === base) || sg.words.some(x => x !== '<' && path.basename(x) === base))) return undefined;
  let text;
  try { const st = fs.statSync(abs); if (!st.isFile() || st.size > 1 << 20) return undefined; text = fs.readFileSync(abs, 'utf8'); } catch { return undefined; }
  return text.split('\n').map(l => l.trim()).filter(Boolean).some(nameIsSecret);
}
// 0.4.10 (H2): the segment that last `read` NAME (`read`, `IFS= read -r`, `command read`, mapfile); -1 when none.
const READ_BUILTIN = /^(read|mapfile|readarray)$/;
function readSegmentFor(name, segments, n) {
  return segments.slice(0, n).findLastIndex(sg => { if (sg.sub) return false; const b = builtinIndex(sg.words); return READ_BUILTIN.test(sg.words[b] ?? '') && sg.words.slice(b + 1).includes(name); });
}
// Variable bindings in effect at segment n: outer literal variables, `for` lists (forValues), literal assignments.
// A variable `read` in an earlier segment is removed (its names come from that read's input); one set by
// `printf -v NAME` or `getopts OPTSTRING NAME` is unknown (null). 0.4.10 (H2): the builtin is found with
// builtinIndex, so `IFS= read -r f` and `command read f` count.
function loopBindings(segments, n, ctx, vars) {
  const loop = new Map(vars);
  for (let i = 0; i < n; i++) {
    const sg = segments[i];
    if (sg.sub) continue;
    const ws = /^(export|local|declare|typeset|readonly)$/.test(sg.words[0]) ? sg.words.slice(1).filter(x => !/^-/.test(x)) : sg.words;
    if (ws[0] === 'for' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(ws[1] ?? '') && ws[2] === 'in') {
      loop.set(ws[1], forValues(ws.slice(3), segments, i, ctx));
      continue;
    }
    if (ws.length && ws.every(x => /^[A-Za-z_][A-Za-z0-9_]*=/.test(x))) {
      for (const [k, x] of ws.entries()) {
        const name = x.slice(0, x.indexOf('=')), value = x.slice(name.length + 1);
        const backtick = value === '' && k === ws.length - 1 && segments[i + 1]?.sub && segments[i + 1]?.prevSep === '`';
        if (backtick) loop.set(name, null);
        else if (LITERAL_VALUE.test(value) && !value.startsWith('~')) loop.set(name, [value]);
        else if (!vars.get(name)) loop.set(name, null);
        else loop.set(name, vars.get(name));
      }
      continue;
    }
    const b = builtinIndex(ws), bw = ws[b] ?? '', rest = ws.slice(b + 1);
    if (READ_BUILTIN.test(bw)) { for (const x of rest) if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(x)) loop.delete(x); }
    else if (bw === 'printf') rest.forEach((x, k) => { const v = x === '-v' ? rest[k + 1] : /^-v[A-Za-z_]/.test(x) ? x.slice(2) : undefined; if (v) loop.set(v, null); });
    else if (bw === 'getopts' && rest[1]) loop.set(rest[1], null);
  }
  return loop;
}
// A word that still holds an expansion whose value is not a known variable: $(...), `...`, $1, $@, ${#x}, ${x:-y}.
const ARITH = /\$\(\((?:[^()]|\([^()]*\))*\)\)/g;
const unresolvedExpansion = word => /[$`]/.test(String(word).replace(ARITH, '0').replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*/g, ''));
// 0.4.8 (H1): a reader operand built from variables. mktemp variables are scratch paths; `for` variables are
// expanded over their literal or glob list; `read` variables take the names their pipe feeder can list.
// 0.4.9 (N1): a substitution, positional or special parameter, or ${...} operator is undeterminable; a loop variable
// reassigned or read in the body is unknown. (M1): `for` globs are expanded on disk, `for f in $(listing)` and
// `done < list` are judged by the names they list.
function dynamicReaderCanBeSecret(word, segments, n, ctx, vars) {
  let w = String(word).replace(ARITH, '0');
  for (const v of ctx.mktempVars ?? []) w = w.replace(new RegExp(`\\$\\{?${v}\\}?(?![A-Za-z0-9_])`, 'g'), '/tmp/__mktemp__');
  const cwd = ctx.cwds?.size === 1 ? [...ctx.cwds][0] : undefined;
  if (cwd) w = w.replace(/\$\(pwd\)/g, cwd);
  if (cwd && w.includes('$(git rev-parse --show-toplevel)')) { const top = gitToplevel(cwd); if (top) w = w.split('$(git rev-parse --show-toplevel)').join(top); }
  const loop = loopBindings(segments, n, ctx, vars);
  const forms = expandVariables(w, loop);
  if (forms) return forms.some(f => isDynamic(f) || nameIsSecret(f) || (/[*?[]/.test(f.split('/').at(-1)) && globCanMatchSecret(f.split('/').at(-1))));
  if (unresolvedExpansion(w)) return true;
  const names = [...w.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)].map(m => m[1]).filter(nm => !loop.get(nm));
  return names.some(name => {
    if (loop.has(name)) return true; // assigned a value that is not literal
    const m = readSegmentFor(name, segments, n);
    if (m < 0) return true;
    if (segments[m].redirects.some(r => r.file || r.heredoc || r.herestring)) return true;
    // `while read f; ...; done < list` reads the redirect, not the pipe.
    const done = segments.slice(m + 1).find(sg => sg.words[0] === 'done' && sg.redirects.some(r => (r.file && /^0?<$/.test(r.op)) || r.heredoc || r.herestring));
    if (done) { const r = done.redirects.find(x => x.file && /^0?<$/.test(x.op)); return r ? listFileCanBeSecret(String(r.target ?? ''), segments, n, ctx) !== false : true; }
    return listedNamesCanBeSecret(segments, m, ctx) !== false;
  });
}
// 0.4.9 (M1): the values a `for` list stands for: literal words, globs expanded on disk (a glob that matches
// nothing stays literal and names no file), or the names a single $(listing) prints. null when unknown.
function forValues(values, segments, i, ctx) {
  if (!values.length) return null;
  if (values.length === 1 && /^\$\(([^()]*)\)$/.test(values[0])) {
    const inner = scanShell(values[0].slice(2, -1)).segments.map(stripLeadingKeywords);
    if (inner.some(sg => sg.sub) || !inner.length) return null;
    return pipeOutputCanBeSecret(inner, inner.length - 1, ctx) === false ? ['__listed_name__'] : null;
  }
  const out = [];
  for (const v of values) {
    if (isDynamic(v) || v.startsWith('~')) return null;
    if (/[*?[]/.test(v)) {
      const names = diskNames(v, ctx);
      if (names === undefined) out.push(v); else out.push(...(names.length ? names : ['__no_match__']));
    } else out.push(v);
  }
  return out;
}
function hardExtras(segment, segments, n, ctx, vars) {
  const out = [];
  const { words } = segment;
  const ci = commandWordIndex(words);
  const cmd = ci < words.length ? ci : -1;
  const head = cmd >= 0 ? words[cmd] : '';
  const args = cmd >= 0 ? words.slice(cmd + 1) : [];
  // Undeterminable command word (G=git; $G ...), eval, xargs feeding dangerous commands.
  if (isDynamic(head)) out.push(['history', `command word ${JSON.stringify(head)} is not literal`]);
  // 0.4.9 (N2): judged by the command xargs runs (`xargs docker rm` runs docker, not rm).
  const xrunWords = /(^|\/)xargs$/.test(head) ? xargsCommand(args).words : [];
  // 0.4.10 (H1): behind a wrapper xargs judges no further (`xargs flock l git push`, `xargs npx sh -c`), the words it runs are scanned as 0.4.3 did.
  if (/(^|\/)xargs$/.test(head) && !ctx.xargsFedInside && (xrunWords.length ? [xrunWords[commandWordIndex(xrunWords)] ?? '', ...xargsWrappedWords(xrunWords)] : []).some(arg => isDynamic(arg) || /(^|\/)(git|rm|rmdir|unlink|cat|sh|bash|zsh|dash|ksh|curl|mv|shred|truncate)$/.test(arg))) out.push(['delete', 'xargs feeds input to a push, delete, shell or reader']);
  // 0.4.7 (M5): xargs <dumping reader> over names that can be secret files (`find . -name '.e*' | xargs head`).
  // 0.4.8 (H1, M2): decided from the feeder (can the listed names be secrets), not from a reader list.
  // 0.4.9 (N2): only a reader or copier counts (kill, docker, npm, linters, formatters are quiet); grep only over a
  // listing known to hold a secret name (`grep -rn foo .` is allowed anyway).
  const xrun = /(^|\/)(xargs|parallel)$/.test(head) ? xargsRunKind(xargsCommand(args).words) : 'quiet';
  if (xrun !== 'quiet' && (xrun === 'grep' ? listedNamesCanBeSecret(segments, n, ctx) === true : listedNamesCanBeSecret(segments, n, ctx) !== false)) out.push(['secret', `${head.split('/').at(-1)} feeds file names that can be secrets to a command that reads them`]);
  if (head === 'eval' && args.some(isDynamic)) out.push(['delete', 'eval of a non-literal string']);
  // Git: fail closed on pushes with dynamic args, aliases, remote.*.push config, more rewrites.
  for (let k = 0; k < words.length; k++) {
    if (!isGitWord(words[k])) continue;
    const { sub, rest, chdirs } = git(words, k);
    const globals = words.slice(k + 1, words.indexOf(sub, k + 1));
    if (globals.some(arg => /^alias\./i.test(arg) || /^pull\.rebase=(true|i|m|interactive|merges)/i.test(arg))) out.push(['history', 'git -c alias/pull.rebase can rewrite history']);
    if (sub === undefined || isDynamic(sub)) { if (sub !== undefined) out.push(['history', 'git subcommand is not literal']); continue; }
    const has = re => rest.some(arg => re.test(arg));
    if (sub === 'push' && rest.some(arg => isDynamic(arg) && !CURRENT_BRANCH_SUBST.test(arg))) out.push(['history', 'git push with non-literal arguments']);
    if (sub === 'push' && has(/^(-[a-zA-Z]*[fd]|--force|--force-with-lease|--delete|--prune|--mirror)/)) out.push(['history', 'git push force/delete']);
    if (sub === 'push' && rest.some(arg => /^\+|^:/.test(arg))) out.push(['history', 'git push forced or deleting refspec']);
    if (sub === 'config' && has(/^remote\..*\.push$|^alias\./i)) out.push(['history', 'git config redefines push or aliases']);
    if (sub === 'pull' && has(/^(-r|--rebase(=(true|i|interactive|merges))?)$/)) out.push(['history', 'git pull --rebase rewrites history']);
    if (sub === 'reset' && has(/^--keep$/)) out.push(['history', 'git reset --keep rewrites the branch']);
    if (sub === 'reset' && has(/^--hard$/) && !resetHeadOnly(words.slice(k))) out.push(['history', 'git reset --hard to another commit']);
    if (sub === 'update-ref') out.push(['history', 'git update-ref rewrites a ref']);
    if (sub === 'branch' && (has(/^(-[a-zA-Z]*[fD]|--force|--delete)$/) || rest.some(a => /^--f/.test(a) && 'force'.startsWith(a.slice(2).split('=')[0])))) out.push(['history', 'git branch -f/-D rewrites or deletes a branch']);
    // 0.4.7 (M2): a branch named +x or :x turns `git push origin "$(git branch --show-current)"` into a forced or deleting refspec.
    // 0.4.8 (M3): literal variables are expanded first (`b=+main; git checkout -b $b`).
    if (/^(branch|checkout|switch|worktree)$/.test(sub) && rest.some(a => (expandVariables(a, vars) ?? [a]).some(x => /^[+:]/.test(x)))) out.push(['history', `git ${sub} names a branch starting with + or :`]);
    if (sub === 'push' && rest.some(arg => CURRENT_BRANCH_SUBST.test(arg))) {
      // 0.4.8 (M3): the branch is read from disk before the command runs; a branch switch or rename earlier in the same
      // command to a name that is not a known literal (dynamic, `-`, @{...}) or any symbolic-ref write can make it +x or :x.
      const switched = segments.slice(0, n).some(sg => sg.words.some((w, j) => {
        if (!isGitWord(w)) return false;
        const g = git(sg.words, j);
        if (!/^(checkout|switch|branch|symbolic-ref|worktree)$/.test(g.sub ?? '')) return false;
        const pos = g.rest.filter(a => !a.startsWith('-') || a === '-');
        if (g.sub === 'symbolic-ref') return pos.length >= 2;
        if (g.sub === 'worktree') return true;
        return g.rest.some(a => { const e = expandVariables(a, vars); return !e || e.some(x => isDynamic(x) || x === '-' || /@\{/.test(x) || /^[+:]/.test(x)); });
      }));
      if (switched) out.push(['history', 'git push of the current branch after a branch switch or rename in the same command']);
      const dirs = !ctx.cwds ? [] : [...ctx.cwds].map(c => chdirs.reduce((d, x) => (d && x && !isDynamic(x) ? path.resolve(d, x) : undefined), c)).filter(Boolean);
      if (dirs.some(d => /^[+:]/.test(gitCurrentBranch(d) ?? ''))) out.push(['history', 'git push of the current branch, whose name starts with + or :']);
    }
    if ((sub === 'checkout' || sub === 'switch') && has(/^(-B|-C|--force-create)$/)) out.push(['history', `git ${sub} -B resets a branch`]);
    if (sub === 'send-pack' && has(/^(--force|-f|--mirror)$/)) out.push(['history', 'git send-pack --force']);
    if (sub === 'clean' && (chdirs.length || rest.some(isDynamic))) out.push(['delete', 'git clean in another repository']);
    if (['rebase', 'filter-branch', 'filter-repo', 'replace'].includes(sub) && !(sub === 'rebase' && rebaseControlOnly(rest))) out.push(['history', `git ${sub} rewrites history`]);
  }
  if (/(^|\/)gh$/.test(head) && args[0] === 'api' && /\/git\/refs/.test(args.join(' ')) && (args.some(a => /^(-XDELETE|DELETE|--method=DELETE)$/i.test(a)) || args.some(a => /^force=true$/.test(a)))) out.push(['history', 'gh api deletes or force-updates a ref']);
  // Deletes the old checks miss.
  if (/(^|\/)(mv|truncate|tar)$/.test(head) && ctx.cwds) {
    const targets = head === 'truncate' ? args.filter(a => !a.startsWith('-') && !/^\d+[KMG]?$/.test(a)) : head === 'mv' ? args.filter(a => !a.startsWith('-')).slice(0, -1) : args.some(a => /^--remove-files/.test(a)) ? args.filter(a => !a.startsWith('-')) : [];
    for (const t of targets) { const why = deleteTargetDanger(t, ctx); if (why) out.push(['delete', `${head}: ${why}`]); }
  }
  // Symlink created earlier in this command, then deleted through.
  if (/(^|\/)(rm|rmdir|unlink|find|rsync)$/.test(head)) {
    const links = segments.slice(0, n).filter(s => s.words[0] === 'ln' && s.words.some(w => /^-[a-zA-Z]*s/.test(w))).map(s => s.words.filter(w => !w.startsWith('-')).at(-1));
    if (links.some(link => args.some(a => a === link || a.startsWith(link.replace(/\/$/, '') + '/')))) out.push(['delete', 'deletes through a symlink created in the same command']);
  }
  if (head === 'rm' && args.some(a => /(^|\/)\.git\/?$/.test(a))) out.push(['history', 'rm of .git destroys history']);
  // Secrets.
  if (/(^|\/)(printenv|set)$/.test(head) && !args.some(a => !a.startsWith('-') && !/=/.test(a)) && !(head === 'export' && args.length) && !(head === 'set' && args.length) && !(head === 'declare' && args.length) && !quietPipe(segments, n)) out.push(['secret', `${head} prints the environment`]);
  if (/(^|\/)gh$/.test(head) && args[0] === 'auth' && args[1] === 'token') out.push(['secret', 'gh auth token prints a token']);
  if (/(^|\/)curl$/.test(head) && args.some((a, i) => /^@/.test(a) && /^(-d|--data[a-z-]*|-F|--form|-T|--upload-file)$/.test(args[i - 1] ?? '') && (isDynamic(a) || isSecretPath(a.slice(1)) || CRED_PATH.test(a.slice(1)) || /[*?[]/.test(a)) || /^(-d|-F|--data[a-z-]*|--form)=?.*=?@(\.env|.*[$`*?])/.test(a) || /^[A-Za-z0-9_]+=@/.test(a) && (isSecretPath(a.split('@')[1]) || isDynamic(a)))) out.push(['secret', 'curl uploads a secret file']);
  if (/(^|\/)(tar|zip|scp|rsync)$/.test(head)) {
    const pos = args.filter(a => !a.startsWith('-'));
    // 0.4.8: `tar czf out.tgz -C build .` archives build/, not the repository.
    const ci = head === 'tar' ? args.findIndex(a => /^(-C|--directory)$/.test(a) || /^--directory=/.test(a)) : -1;
    const cdir = ci < 0 ? undefined : args[ci].includes('=') ? args[ci].split('=').slice(1).join('=') : args[ci + 1];
    const cdirAbs = cdir && !isDynamic(cdir) && !cdir.startsWith('~') ? (path.isAbsolute(cdir) ? cdir : ctx.cwds?.size === 1 ? path.resolve([...ctx.cwds][0], cdir) : undefined) : undefined;
    const subdir = cdirAbs && ctx.roots.some(r => strictlyInside(r, cdirAbs) && strictlyInside(r, realish(cdirAbs)));
    const whole = !subdir && pos.some(a => a === '.' || a === './' || a === '*' || (ctx.roots.some(r => r === a)));
    const remoteOrOut = head === 'tar' ? args.some((a, i) => a === '-' || /f$/.test(a) && args[i + 1] === '-') || segment.redirects.some(r => r.file) || segments[n + 1]?.prevSep === '|' : pos.some(a => /^[^/.~][^/]*:/.test(a));
    const extract = head === 'tar' && !tarReads(args);
    if (whole && !extract && (remoteOrOut || head === 'tar' || head === 'zip')) out.push(['secret', `${head} copies the whole repository (including secrets) out`]);
  }
  const READ = READERS.test(head);
  // The first positional of awk/sed/jq/grep/rg is a program or pattern, not a file.
  const programIndex = /(^|\/)(awk|sed|jq|grep|egrep|fgrep|rg)$/.test(head) && !args.some(a => /^(-e|-f|--regexp|--file)$/.test(a)) ? args.findIndex(a => !a.startsWith('-')) : -1;
  // 0.4.9 (M1): grep -q/-l/-L prints no file contents (`if grep -q foo "$f"; then ...`).
  const quietGrep = /(^|\/)(grep|egrep|fgrep)$/.test(head) && args.some(x => /^-[a-zA-Z]*[qlL][a-zA-Z]*$/.test(x) || /^--(quiet|silent|files-with-matches|files-without-match)$/.test(x)) && !args.some(x => /^-[a-zA-Z]*[ABC]|^--(context|before|after)/.test(x));
  for (const [i, a] of args.entries()) {
    if (a.startsWith('-') && !a.includes('/')) continue;
    if (i === programIndex) continue;
    if (/(^|\/)proc\/[^/]+\/environ$/.test(a) || /(^|\/)proc\/[*?]/.test(a)) out.push(['secret', 'reads a process environment']);
    else if (CRED_PATH.test(a) && (READ || /(^|\/)(curl|tar|zip|rsync)$/.test(head))) out.push(['secret', `reads credential file ${JSON.stringify(a)}`]);
    else if (READ && isDynamic(a) && !quietGrep && !/^\$\{?(HOME|PWD|TMPDIR)\}?(\/|$)/.test(a) && dynamicReaderCanBeSecret(a, segments, n, ctx, vars)) out.push(['secret', `reader argument ${JSON.stringify(a)} is not literal`]);
    else if (READ && /[*?[]/.test(a) && globCanMatchSecret(a.split('/').at(-1))) out.push(['secret', `reader glob ${JSON.stringify(a)} can match a secret file`]);
  }
  // A reader whose file arguments come from a command substitution (`cat \`ls | grep env\``) is undeterminable.
  if (READ && segments[n + 1]?.sub === true && segments[n + 1]?.prevSep === '`') out.push(['secret', `${head} reads files named by a command substitution`]);
  // find -exec/-execdir/-ok <reader> over a name glob that can match a secret (`find . -name ".e*" -exec cat {} +`).
  if (/(^|\/)find$/.test(head)) {
    const execs = args.flatMap((a, i) => /^-(exec|execdir|ok|okdir)$/.test(a) ? [args[i + 1]] : []);
    const names = args.flatMap((a, i) => /^-(i?name|i?path|regex)$/.test(a) ? [args[i + 1] ?? ''] : []);
    if (execs.some(x => x && (READERS.test(x) || SHELL_WORD.test(x))) && (!names.length || names.some(nm => isDynamic(nm) || isSecretPath(nm.replace(/[*?]/g, 'x')) || /^(\.|\[\.)/.test(nm) || /\.env|\.pem$|\.key$|netrc|credentials|secret/i.test(nm))))
      out.push(['secret', 'find -exec reader over files that can be secrets']);
  }
  // Input piped into a shell, or `sh` reading a pipe.
  if (SHELL_WORD.test(head) && segment.prevSep === '|' && !args.some(a => /^-[a-zA-Z]*c/.test(a))) out.push(['delete', `${head} runs piped input`]);
  // Garage exemption is a single file: a recursive grep over the directory reads .env too.
  if (words.some(w => /^-[a-zA-Z]*[rR]/.test(w)) && words.some(w => /^\/opt\/wncscanner-docker\/?$/.test(w))) out.push(['secret', 'recursive read over /opt/wncscanner-docker']);
  out.push(...hardExtras2(segment, segments, n, ctx, { head, args, cmd, READ, vars }));
  return out;
}

// ---- 0.4.6 (M4) ordinary work that names secret files without reading them ----
// Metadata and write-only verbs: they test, list, create, chmod or delete a file, or print their own arguments.
const METADATA_VERBS = /^(test|\[|\[\[|ls|stat|touch|chmod|chown|chgrp|realpath|readlink|basename|dirname|mkdir|rm|unlink|echo|printf)$/;
// 0.4.10 (H3): not `mv` (`git mv .env e.md` renames the secret to a name a reader takes).
const GIT_METADATA_SUBS = new Set(['check-ignore', 'status', 'ls-files', 'check-attr', 'rm']);
const ENV_FILE_NAME = target => /^\.env(\..+)?$/.test(String(target).split('/').at(-1));
// Word indexes of a segment whose secret-looking names are not reads. command: the whole command
// (a `set -x` / xtrace anywhere keeps `. .env` a print).
function secretMetadataSkip(segment, command, trace = false) {
  const skip = new Set();
  const { words } = segment;
  const c = commandWordIndex(words);
  const head = (words[c] ?? '').split('/').at(-1);
  // Only file names: a secrets/credentials directory or .ssh path (`ls gateway/secrets/`) is still a secret listing.
  const fileLike = w => !/\/$/.test(w) && !w.split('/').slice(0, -1).some(part => /secret|credentials|^\.ssh$/i.test(part)) && !/^\.?(secrets?|credentials)$/i.test(w.split('/').at(-1));
  const all = () => { for (let k = c + 1; k < words.length; k++) if (fileLike(words[k])) skip.add(k); };
  words.forEach((w, k) => { if (k > c && isPublicMaterialPath(w.replace(/^--?[\w-]+=/, ''))) skip.add(k); });
  if (METADATA_VERBS.test(head)) all();
  else if (head === 'git') { const { sub } = parseGitInvocation(words.slice(c + 1)); if (GIT_METADATA_SUBS.has(sub)) all(); }
  else if ((head === '.' || head === 'source') && words.length === c + 2 && ENV_FILE_NAME(words[c + 1]) && !trace && !TRACE_RE.test(command)) skip.add(c + 1);
  // Env loaders: node/bun/deno --env-file, dotenv -e. 0.4.8 (H4): only when a script file runs, not -e/-p/eval code.
  const envFileArgs = words.slice(c + 1);
  const runsScript = /^(node|nodejs|bun|deno|tsx|ts-node)$/.test(head) && !envFileArgs.some(a => /^(eval|repl)$/.test(a)) && interpreterCode(head, envFileArgs.filter(a => !/^--env-file/.test(a)), segment) === undefined
    && envFileArgs.some((a, i) => !a.startsWith('-') && !STDIN_FILE.test(a) && !/^--env-file(-if-exists)?$/.test(envFileArgs[i - 1] ?? '')
      && !(i === envFileArgs.findIndex(x => !x.startsWith('-')) && /^(deno|bun)$/.test(head) && /^(run|test|serve|task|x|exec)$/.test(a))); // 0.4.9 (M3): stdin is not a script file
  if (runsScript) words.forEach((w, k) => { if (/^--env-file(-if-exists)?=/.test(w) && ENV_FILE_NAME(w.split('=').slice(1).join('='))) skip.add(k); else if (/^--env-file(-if-exists)?$/.test(w) && ENV_FILE_NAME(words[k + 1] ?? '')) skip.add(k + 1); });
  const dotenv = dotenvInvocation(words, c);
  if (dotenv) for (const k of dotenv.envFiles) skip.add(k);
  return skip;
}
// 0.4.7 (H4): `dotenv -e .env -- cmd` as the command (or behind npx / bunx / pnpm exec|dlx / yarn / npm exec):
// { envFiles: word indexes of the -e .env values, run: the words it runs }. undefined when dotenv is not the
// command word or prints values (-p, --debug).
function dotenvInvocation(words, c = commandWordIndex(words)) {
  let d = c;
  const head = (words[c] ?? '').split('/').at(-1);
  if (/^(npx|bunx|pnpx)$/.test(head)) { d = c + 1; while (d < words.length && words[d].startsWith('-')) d++; }
  else if (/^(pnpm|yarn|npm)$/.test(head)) { d = c + 1; if (/^(exec|dlx|x)$/.test(words[d] ?? '')) d++; while (d < words.length && words[d].startsWith('-') && words[d] !== '--') d++; if (words[d] === '--') d++; }
  if (!/^dotenv(-cli)?$/.test((words[d] ?? '').split('/').at(-1))) return undefined;
  const envFiles = [];
  let k = d + 1;
  for (; k < words.length && words[k] !== '--'; k++) {
    const w = words[k];
    if (/^(-p|--print|--debug)$/.test(w) || /^-p./.test(w)) return undefined;
    if (w === '-e' && ENV_FILE_NAME(words[k + 1] ?? '')) { envFiles.push(++k); continue; }
    if (/^-[evc]$/.test(w)) { k++; continue; }
    if (w.startsWith('-')) continue;
    break;
  }
  return { envFiles, run: words.slice(words[k] === '--' ? k + 1 : k) };
}
// `find <inside> -name '*.orig' | xargs rm` and `git ls-files ... | xargs rm`: the deleted names come from a
// listing of the project itself.
const GIT_INTERNAL_NAMES = ['HEAD', 'ORIG_HEAD', 'FETCH_HEAD', 'config', 'index', 'packed-refs', 'description', 'x.pack', 'x.idx', 'x.rev', 'x.sample', 'x.lock', 'COMMIT_EDITMSG', '.git'];
// 0.4.7 (M1): allowlists. find: roots inside the project after realpath, predicates -name/-iname/-type/-maxdepth/
// -mindepth/-mtime/-size/-print/-print0 only (no -o, -printf, -exec, -L); git ls-files: listing options only (no
// --format); xargs: -0/-r/-t/-n N only. Names that could be git internals (case-insensitive for -iname) refuse.
const FIND_FED_PREDICATES = { '-name': 1, '-iname': 1, '-type': 1, '-maxdepth': 1, '-mindepth': 1, '-mtime': 1, '-size': 1, '-print': 0, '-print0': 0 };
const LS_FILES_OPTIONS = /^(-[ocmdkiz]+|--others|--ignored|--exclude-standard|--cached|--modified|--deleted|--killed|--exclude=[^/]*|--full-name|--)$/;
function xargsFedInside(segments, n, ctx) {
  const seg = segments[n], prev = segments[n - 1];
  if (!seg || !prev || seg.prevSep !== '|' || seg.sub !== prev.sub || seg.words[0] !== 'xargs') return false;
  const rest = seg.words.slice(1);
  let i = 0;
  while (i < rest.length && rest[i].startsWith('-')) {
    if (/^(-0|-r|-t|--null|--no-run-if-empty|--verbose|-[0rt]+)$/.test(rest[i])) { i++; continue; }
    if (rest[i] === '-n' && /^\d+$/.test(rest[i + 1] ?? '')) { i += 2; continue; }
    if (/^-n\d+$/.test(rest[i])) { i++; continue; }
    return false;
  }
  if (!/^(rm|rmdir|unlink)$/.test(rest[i] ?? '') || rest.slice(i + 1).some(isDynamic)) return false;
  if (!ctx.cwds?.size || ![...ctx.cwds].every(cwd => ctx.roots.some(r => contains(r, cwd)))) return false;
  const pw = prev.words;
  if (pw.some(isDynamic)) return false;
  if (pw[0] === 'git') {
    const { sub, chdirs, rest: lsArgs } = parseGitInvocation(pw.slice(1));
    let dashdash = false;
    return sub === 'ls-files' && !chdirs.length && lsArgs.every(a => { if (a === '--') { dashdash = true; return true; } return (!dashdash && LS_FILES_OPTIONS.test(a)) || (!a.startsWith('-') && !path.isAbsolute(a) && !a.split('/').includes('..') && !a.startsWith('~')) || (dashdash && !path.isAbsolute(a) && !a.split('/').includes('..')); });
  }
  if (pw[0] !== 'find') return false;
  const roots = []; let k = 1;
  for (; k < pw.length; k++) { if (/^[-(!]/.test(pw[k])) break; roots.push(pw[k]); }
  const names = [];
  for (; k < pw.length; k++) {
    const arity = FIND_FED_PREDICATES[pw[k]];
    if (arity === undefined) return false;
    if (/^-i?name$/.test(pw[k])) names.push({ pattern: pw[k + 1] ?? '', icase: pw[k] === '-iname' });
    k += arity;
  }
  const cwds = [...ctx.cwds];
  for (const r of roots.length ? roots : ['.']) {
    if (r.startsWith('~') || r.split('/').includes('..')) return false;
    const targets = path.isAbsolute(r) ? [path.resolve(r)] : cwds.map(c => path.resolve(c, r));
    if (!targets.every(t => { const real = realish(t); return ctx.roots.some(root => contains(root, t) && contains(root, real)); })) return false;
  }
  if (!names.length || names.some(nm => /[*?\]]$/.test(nm.pattern) || !nm.pattern)) return false;
  return names.every(nm => !GIT_INTERNAL_NAMES.some(g => nm.icase ? componentMatch(nm.pattern.toLowerCase(), g.toLowerCase(), true) : componentMatch(nm.pattern, g, true)));
}

// ---- 0.4.10 (Medium): write and delete targets built from loop variables ----
// `for f in *.md; do sed -i ... "$f"; done`, `mv "$f" "${f%.txt}.md"`, `git ls-files | while read f; do sed -i ... "$f"`:
// every value the variable takes (forValues, literal assignments) is substituted, `${v%pat}`/`${v%%pat}`/
// `${v#pat}`/`${v##pat}` with a literal pattern are applied, and the target is judged per value. A `read` variable
// fed by a listing whose names stay under the cwd (git ls-files, find with relative roots) is a name inside it.
// undefined when any value is unknown (then the target stays "not a literal path").
const INSIDE_NAME = '__listed_inside__';
const globRegex = (pat, anchored) => new RegExp(`^${pat.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, anchored);
function trimPattern(value, op, pat) {
  if (value === INSIDE_NAME) return op.startsWith('%') ? INSIDE_NAME : undefined; // a prefix trim can make it absolute
  const re = globRegex(pat);
  const n = value.length;
  if (op === '%') { for (let i = n; i >= 0; i--) if (re.test(value.slice(i))) return value.slice(0, i); }
  if (op === '%%') { for (let i = 0; i <= n; i++) if (re.test(value.slice(i))) return value.slice(0, i); }
  if (op === '#') { for (let i = 0; i <= n; i++) if (re.test(value.slice(0, i))) return value.slice(i); }
  if (op === '##') { for (let i = n; i >= 0; i--) if (re.test(value.slice(0, i))) return value.slice(i); }
  return value;
}
// Names a pipe producer prints that are paths under its cwd: git ls-files (no `..`, absolute or magic pathspecs,
// no -C), find with relative roots and no -L/-H/-follow or printing actions.
function listingStaysInside(seg, ctx) {
  if (!seg || seg.sub || !ctx.cwds?.size || ![...ctx.cwds].every(c => ctx.roots.some(r => contains(r, c)))) return false;
  const w = seg.words, safeRel = a => !path.isAbsolute(a) && !a.startsWith('~') && !a.startsWith(':') && !a.split('/').includes('..') && !isDynamic(a);
  if (w.some(isDynamic)) return false;
  if (isGitWord(w[0] ?? '')) { const g = git(w, 0); return g.sub === 'ls-files' && !g.chdirs.length && !g.unsafe && g.rest.every(a => (a.startsWith('-') && !/^--format/.test(a)) || safeRel(a)); }
  if (w[0] !== 'find') return false;
  let k = 1;
  for (; k < w.length && !/^[-(!]/.test(w[k]); k++) if (!safeRel(w[k])) return false;
  return !w.slice(1).some(a => /^-(L|H|P|follow|printf|fprintf|fprint|fprint0|fls|ls|exec|execdir|ok|okdir)$/.test(a));
}
function loopTargetForms(word, segments, n, ctx, vars) {
  const loop = loopBindings(segments, n, ctx, vars);
  const re = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(%%|%|##|#)([^}$`'"\\]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;
  const refs = [...String(word).matchAll(re)];
  if (!refs.length || unresolvedExpansion(String(word).replace(/\$\{[A-Za-z_][A-Za-z0-9_]*(%%|%|##|#)[^}$`'"\\]*\}/g, ''))) return undefined;
  const values = new Map();
  for (const name of new Set(refs.map(m => m[1] ?? m[4]))) {
    let v = loop.get(name);
    if (v === undefined && !loop.has(name)) { const m = readSegmentFor(name, segments, n); if (m > 0 && PIPE(segments[m].prevSep) && !segments[m].redirects.some(r => r.file || r.heredoc || r.herestring) && listingStaysInside(segments[m - 1], ctx)) v = [INSIDE_NAME]; }
    if (!v || v.some(x => isDynamic(x) || x === '__listed_name__' || x.startsWith('~'))) return undefined;
    values.set(name, v);
  }
  let combos = [new Map()];
  for (const [name, v] of values) { combos = combos.flatMap(c => v.map(x => new Map([...c, [name, x]]))); if (combos.length > 256) return undefined; }
  const out = [];
  for (const c of combos) {
    let bad = false;
    const form = String(word).replace(re, (_, a, op, pat, b) => { const x = c.get(a ?? b); const r = op ? trimPattern(x, op, pat) : x; if (r === undefined) bad = true; return r ?? ''; });
    if (bad) return undefined;
    out.push(form);
  }
  return out;
}

// Structured hard-deny check: [{ rule: 'history'|'delete'|'secret', reason }] (empty: allow).
export function hardDenyCheck(command, cwd, project, opts = {}) {
  const hard = [];
  fullAutoShellCheck(command, cwd, project, { ...opts, hard });
  const seen = new Set();
  return hard.filter(entry => { const k = entry.rule + entry.reason; if (seen.has(k)) return false; seen.add(k); return true; });
}

// Returns the reasons a full-auto project must still ask for a raw command (empty: allow).
// cwd: the shell's working directory; project: from fullAutoProjectFor. paths:false skips the
// path-dependent checks (used to re-check parsed native resources in the evaluate hook).
// amendOk only applies to top-level local segments; amends in sh -c/eval/heredoc/ssh bodies still ask.
// garage: this is the remote command of a local `ssh garage-server` (set by the recursion only).
// 0.4.7: outerVars / outerMktemp carry the outer shell's literal and mktemp variables into a trap or eval body
// (same shell); trace marks an outer xtrace/verbose/DEBUG trap (a `. .env` inside prints its lines).
export function fullAutoShellCheck(command, cwd, project, { home = process.env.HOME || os.homedir(), remote = false, paths = true, depth = 0, amendOk = false, garage = false, hard, outerVars, outerMktemp, trace = false } = {}) {
  const H = (rule, reason) => { if (hard) hard.push({ rule, reason }); return reason; };
  if (typeof command !== 'string') return [H('secret', 'command is not a string')];
  if (depth > 4) return [H('delete', 'commands nested too deeply to inspect')];
  const rawSegments = scanShell(command).segments;
  const segments = rawSegments.map(stripLeadingKeywords);
  const reasons = [];
  const cdVars = remote ? undefined : new Map([...(outerVars ?? []), ...literalVariables(segments, { home })]);
  const ctx = { cwds: remote ? new Set([REMOTE_HOME]) : segmentCwds(segments, cwd, home, cdVars), roots: [...(project?.roots ?? []), ...(hard ? TMP_ROOTS : [])], home, remote, command };
  ctx.mktempVars = [...(outerMktemp ?? []), ...[...command.matchAll(/([A-Za-z_][A-Za-z0-9_]*)="?\$\(mktemp(?:\s+-[dqut]+)*(?:\s+[A-Za-z0-9._X-]+)?\)/g)].map(m => m[1])];
  ctx.trace = trace || TRACE_RE.test(command) || commandTraces(segments);
  ctx.inner = inner => { const sub = []; const cw = ctx.cwds?.size === 1 ? [...ctx.cwds][0] : undefined; fullAutoShellCheck(inner, remote ? undefined : cw, project, { home, remote, paths, depth: depth + 1, hard: sub, trace: ctx.trace }); return sub; };
  if (remote) { const tracked = segmentCwds(segments, REMOTE_HOME, REMOTE_HOME); ctx.cwds = tracked; ctx.home = REMOTE_HOME; }
  const nested = [];
  const envReads = garage && remote && depth > 0 ? garageEnvReads(command, rawSegments) : new Map();
  const vars = new Map([...(outerVars ?? []), ...literalVariables(segments, { pwd: !remote && ctx.cwds?.size === 1 ? [...ctx.cwds][0] : undefined, toplevel: gitToplevel, home: remote ? undefined : home })]);
  const cwdList = remote ? undefined : segmentCwdList(segments, cwd, home, project?.roots ?? [], cdVars);
  const baseCtx = ctx;
  segments.forEach((segment, n) => {
    const ctx = cwdList ? { ...baseCtx, cwds: cwdList[n] } : baseCtx;
    ctx.resolveTarget = remote ? undefined : word => loopTargetForms(word, segments, n, ctx, vars);
    if (!remote && xargsFedInside(segments, n, ctx)) ctx.xargsFedInside = true;
    const { words, redirects } = segment;
    const text = JSON.stringify(segment.text.slice(0, 160));
    const push = gitPushDanger(words);
    // 0.4.6 (M4): `git branch -d` refuses unmerged branches; only -D/--delete --force stays a hard deny.
    // 0.4.7 (M3): --forc and other abbreviations of --force count as force.
    const safeBranchDelete = push && /^git branch -d deletes a branch$/.test(push) && !words.some(w => /^-[a-zA-Z]*[Df]/.test(w) || (/^--f/.test(w) && 'force'.startsWith(w.slice(2).split('=')[0])));
    if (push && !safeBranchDelete) reasons.push(H('history', `${text}: ${push}`));
    const history = gitHistoryDanger(words, { amendOk: amendOk && depth === 0 && !remote });
    if (history) { const r = `${text}: ${history}`; reasons.push(r); if (hard && !resetHeadOnly(words)) H('history', r); }
    if (hard) for (const [rule, why] of hardExtras(segment, segments, n, ctx, vars)) reasons.push(H(rule, `${text}: ${why}`));
    const disk = words.find(word => (DISK_COMMANDS.test(word) && !(hard && word === 'dd')) || BLOCK_DEVICE.test(word) || (/^of=\/dev\//.test(word) && !/^of=\/dev\/(null|stdout|stderr|fd\/\d+)$/.test(word)));
    if (disk) reasons.push(H('delete', `${text}: ${disk} writes disks or devices`));
    const garageOk = !remote && depth === 0 && garageSshSegment(command, rawSegments, n);
    const skip = new Set([...(envReads.get(n) ?? []), ...(garageOk ? sshRemoteWords(words) : [])]);
    // r40c: copying a template to a secret name (cp .env.example .env) creates the file; it reads no secret.
    const cpPos = /(^|\/)(cp|install)$/.test(words[0] ?? '') ? words.slice(1).filter(w => !w.startsWith('-')) : [];
    const templateCopy = cpPos.length === 2 && !isSecretPath(cpPos[0]) && !CRED_PATH.test(cpPos[0]) && !/[$`*?{]/.test(cpPos.join(' ')) && redirects.length === 0;
    if (!remote) for (const k of secretMetadataSkip(segment, command, ctx.trace)) skip.add(k);
    // Without a cwd (native resources re-checked in the evaluate hook) a plain relative name stays in the cwd the guard already checked.
    const writeOk = target => !remote && (insideRoots(target, ctx) || (!paths && !ctx.cwds && typeof target === 'string' && !/[$`~*?{}]/.test(target) && !path.isAbsolute(target) && !target.split('/').includes('..')));
    reasons.push(...segmentSecretReasons(segment, text, { skip, writeOk }).map(r => templateCopy ? r : H('secret', r)));
    if (!remote) reasons.push(...segmentProtectedReasons(segment, words.map(word => { const values = /\$/.test(word) ? expandVariables(word, vars) : undefined; return values?.length === 1 ? values[0] : word; }), ctx, text).map(r => H('secret', r)));
    const unit = garageUnitDanger(segment);
    if (unit) reasons.push(`${text}: ${unit}`);
    for (const redirect of redirects) {
      if (!redirect.file) continue;
      if (BLOCK_DEVICE.test(redirect.target ?? '')) reasons.push(H('delete', `${text}: redirect writes device ${redirect.target}`));
      if (paths && !remote && (['>', '>|', '&>', '>&', '<>'].includes(redirect.op) || /^\d+>$/.test(redirect.op))) {
        const raw = redirect.target ?? '';
        const expanded = expandVariables(raw, vars);
        const targets = expanded ?? [literalWritePrefix(raw) ?? raw];
        for (const target of targets) {
          if (SAFE_WRITE_TARGET.test(target)) continue;
          // Relative targets that resolve into /tmp (cd /tmp/x && cmd > out) are scratch writes too.
          if (!path.isAbsolute(target) && !target.includes('$') && !target.startsWith('~') && ctx.cwds?.size && [...ctx.cwds].every(cwd => SAFE_WRITE_TARGET.test(path.resolve(cwd, target)))) continue;
          const why = deleteTargetDanger(target, ctx);
          if (why && !/is git metadata/.test(why)) { const r = `${text}: truncating redirect ${redirect.op} ${JSON.stringify(raw)} (${why.replace('/__write_entry__', '/…')})`; reasons.push(r); if (hard && /resolves outside|reaches \/|globs over|not a literal|no known home/.test(why) && !isDirectory(target)) H('delete', r); }
        }
      }
    }
    const service = serviceDanger(words);
    if (service) reasons.push(`${text}: ${service}`);
    // Delete targets with literal variables (B=/x; rm -rf $B) are judged by their expansion.
    const expandedWords = words.map(word => { const values = /\$/.test(word) ? expandVariables(word, vars) : undefined; return values?.length === 1 ? values[0] : word; });
    if (paths) reasons.push(...[...rmDanger(expandedWords, ctx), ...findDanger(expandedWords, ctx), ...rsyncDanger(words, ctx, nested)].map(why => /is git metadata/.test(why) ? H('history', `${text}: ${why}`) : H('delete', `${text}: ${why}`)));
    reasons.push(...nestedCommands(segment, nested, ctx, { garageOk }).map(why => H('delete', `${text}: ${why}`)));
  });
  const shared = inner => ({ trace: ctx.trace && !inner.remote, ...(inner.sameShell ? { outerVars: vars, outerMktemp: ctx.mktempVars } : {}) });
  for (const inner of nested) {
    const sub = hard ? [] : undefined;
    const innerCwd = inner.remote ? undefined : ctx.cwds && ctx.cwds.size === 1 ? [...ctx.cwds][0] : undefined;
    const innerReasons = innerCwd || inner.remote || !paths
      ? fullAutoShellCheck(inner.command, innerCwd, project, { home, remote: inner.remote || remote, paths, depth: depth + 1, garage: inner.garage === true, hard: sub, ...shared(inner) })
      : fullAutoShellCheck(inner.command, undefined, project, { home, remote, paths, depth: depth + 1, hard: sub, ...shared(inner) });
    reasons.push(...innerReasons.map(why => `${inner.remote ? 'remote ' : 'nested '}${why}`));
    if (hard) hard.push(...sub.map(entry => ({ ...entry, reason: `${inner.remote ? 'remote ' : 'nested '}${entry.reason}` })));
  }
  return [...new Set(reasons)];
}

// 0.4.0 auto-approve: of the full-auto reasons, only these classes deny; everything else is allowed.
// Returns [{ rule, reason }].
export const HARD_DENY_RULES = {
  history: 'force push / history rewrite',
  delete: 'delete outside the project roots or /tmp',
  secret: 'secret read or exfiltration (incl. protected harness/browser-profile paths)',
};
export function hardDenyReasons(reasons) {
  const out = [];
  for (const reason of reasons ?? []) {
    if (typeof reason !== 'string') continue;
    if (/truncating redirect/.test(reason)) continue;
    if (/git push --force|git push \+|rewrites or deletes remote refs|git rebase rewrites|filter-branch|filter-repo|force-with-lease|--mirror/.test(reason)) { out.push({ rule: 'history', reason }); continue; }
    if (/commit --amend/.test(reason)) { out.push({ rule: 'history', reason }); continue; }
    if (/writes disks or devices|redirect writes device/.test(reason)) { out.push({ rule: 'delete', reason }); continue; }
    if (/git reset --hard/.test(reason)) {
      const seg = reason.match(/^(?:nested |remote )*"((?:[^"\\]|\\.)*)"/)?.[1] ?? '';
      if (/reset\s+(?:-q\s+)?--hard(?:\s+(?:-q|HEAD|@))*\s*$/.test(seg)) continue;
      out.push({ rule: 'history', reason }); continue;
    }
    if (/resolves outside the project|reaches \/, a top-level|--no-preserve-root|globs over directories/.test(reason)) { out.push({ rule: 'delete', reason }); continue; }
    if (/secret|credential|protected path|harness\/agent-profile location|browser profile|browser user-data|private key|token/i.test(reason)) { out.push({ rule: 'secret', reason }); continue; }
  }
  return out;
}
export function hardDenyMessage(hard, command) {
  const rules = [...new Set(hard.map(entry => HARD_DENY_RULES[entry.rule]))].join(', ');
  return `HARD DENY (harness auto-approve policy; rule: ${rules}): ${hard.map(entry => entry.reason).join('; ')}. `
    + `This is not an approval request and will not be asked. Do not retry variants of this command. Record a resumable blocker with the exact command ${JSON.stringify(String(command ?? '').slice(0, 400))} and continue with other work.`;
}

// Calls inspected by the guard and found safe under full-auto, keyed by session + tool call.
const VERIFIED = new Map();
const TTL_MS = 120_000;
const key = (sessionID, callID) => `${sessionID}\u0000${callID}`;

// amendOk: the call's amends were verified (feature branch, HEAD on no remote-tracking branch).
export function rememberFullAuto(event, { amendOk = false } = {}) {
  if (!event?.sessionID || !event?.id) return;
  const now = Date.now();
  for (const [k, entry] of VERIFIED) if (entry.expires <= now) VERIFIED.delete(k);
  VERIFIED.set(key(event.sessionID, event.id), { expires: now + TTL_MS, amendOk });
}

// evaluate-hook half: shell asks for a verified call become allow unless a parsed resource is
// still dangerous on its own (secret paths, pushes, history rewrites, disks). Never touches deny.
export function downgradeFullAutoShell(event, project) {
  const entry = VERIFIED.get(key(event.sessionID, event.source?.id));
  if (!entry || entry.expires <= Date.now() || !Array.isArray(event.resources) || !event.resources.length) return false;
  for (const resource of event.resources) {
    if (typeof resource !== 'string') return false;
    if (hardDenyCheck(resource, undefined, project, { paths: false, amendOk: entry.amendOk }).length) return false;
  }
  event.effect = 'allow';
  return true;
}
