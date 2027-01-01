// Per-project "full-auto" permission profile.
//
// configure.py persists `full_auto_projects` ([{directory, data_dirs, no_push_deploy, no_push_main_or_deploy}]) in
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
import { hardDenyCheckV2 } from './hard-deny/index.mjs';
import { changeTargets } from './hard-deny/inline-targets.mjs';
import { scanShell, gitPushDanger, isSecretPath, secretWords, secretLiterals, wildcardMatch, parseGitInvocation, isGitWord, cdTarget, literalPath, nonFileWords } from './shell-guard.mjs';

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
  // 0.4.18: both flags are enforced (see pushDeployDanger). A hand-written value other than false,
  // such as "true" or 1, counts as set.
  const on = value => value !== undefined && value !== null && value !== false;
  return { directory, roots: [directory, ...dataDirs], ...(on(raw.no_push_deploy) && { noPushDeploy: true }), ...(on(raw.no_push_main_or_deploy) && { noPushMainOrDeploy: true }) };
}

// 0.3.4 (r36): protected locations. Read tools and read-only shell must ask for them even under
// full-auto: browser profile data (Chrome/Chromium user-data dirs and their Cookies, Login Data,
// Web Data, Local State files), the agents' logged-in browser profiles, browser-probe profile
// copies, and the harness install itself (bridge config, gateway, claude-config, xdg, state).
// Exceptions that stay readable: <state>/check-receipts/** (sessions read their own test receipts),
// the harness code <install>/harness/** (sessions run harness/releases/<v>/src/check_receipt.py)
// and OpenCode's shell-output files <xdg data>/opencode/shell/** (a session's own command output).
// 0.4.18: also OpenCode's managed worktrees, <xdg data>/opencode/worktree/** (checkouts that sessions
// work in). Secret names inside them, and protected roots placed inside them, stay closed.
export const PROTECTED_DIRS = ['/home/box/work/agent-profiles', '/home/box/work/ocharness'];
export const READABLE_DIRS = ['/home/box/work/ocharness/state/check-receipts', '/home/box/work/ocharness/harness', '/home/box/work/ocharness/xdg/data/opencode/shell'];
export const WORKTREE_DIRS = ['/home/box/work/ocharness/xdg/data/opencode/worktree'];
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
  const roots = new Set(PROTECTED_DIRS), readable = new Set(READABLE_DIRS), worktrees = new Set(WORKTREE_DIRS);
  const add = dir => { if (typeof dir === 'string' && path.isAbsolute(dir)) { const r = path.resolve(dir); if (r !== '/' && r !== path.resolve(home)) roots.add(r); } };
  if (state && path.isAbsolute(state)) {
    add(state); readable.add(path.join(path.resolve(state), 'check-receipts'));
    if (path.basename(state) === 'state') { const install = path.dirname(path.resolve(state)); add(install); worktrees.add(path.join(install, 'xdg/data/opencode/worktree')); }
  }
  add(env.OCH); add(env.CLAUDE_CONFIG_DIR);
  if (env.OCH && path.isAbsolute(env.OCH)) { readable.add(path.join(path.resolve(env.OCH), 'harness')); worktrees.add(path.join(path.resolve(env.OCH), 'xdg/data/opencode/worktree')); }
  if (env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME)) { readable.add(path.join(path.resolve(env.XDG_DATA_HOME), 'opencode', 'shell')); worktrees.add(path.join(path.resolve(env.XDG_DATA_HOME), 'opencode', 'worktree')); }
  for (const dir of String(env.HARNESS_PROTECTED_DIRS ?? '').split(':').filter(Boolean)) add(dir);
  return { roots: [...roots], readable: [...readable], worktrees: [...worktrees] };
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
  const worktree = roots.worktrees?.find(dir => contains(dir, resolved));
  const root = roots.roots.find(dir => contains(dir, resolved) && !(worktree && contains(dir, worktree)));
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
    const targets = path.isAbsolute(word) ? [word, physicalResolve('/', word)] : [...(ctx.cwds ?? [])].flatMap(cwd => [path.resolve(cwd, word), physicalResolve(cwd, word)]);
    for (const target of targets) {
      const why = check(target) ?? check(realish(target));
      if (why) { reasons.push(`${text}: names protected path ${JSON.stringify(raw.slice(0, 120))} (${why})`); break; }
    }
  }
  if (segment.hasCommand !== false && ctx.cwds) for (const cwd of ctx.cwds) {
    const why = check(cwd) ?? check(realish(cwd));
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
// The main checkout that a linked git worktree (`.git` is a file) belongs to, or undefined.
function mainCheckout(directory) {
  const text = file => { try { const stat = fs.statSync(file); return stat.isFile() && stat.size < 4096 ? fs.readFileSync(file, 'utf8').trim() : undefined; } catch { return undefined; } };
  for (let dir = directory; ; dir = path.dirname(dir)) {
    const link = path.join(dir, '.git');
    if (fs.existsSync(link)) {
      const target = /^gitdir: (.+)/.exec(text(link) ?? '')?.[1];
      const gitDir = target && path.resolve(dir, target), common = gitDir && text(path.join(gitDir, 'commondir'));
      if (!common) return undefined;
      const shared = realish(path.resolve(gitDir, common));
      return path.basename(shared) === '.git' ? path.dirname(shared) : shared;
    }
    if (dir === path.dirname(dir)) return undefined;
  }
}
// 0.4.18: the push and deploy flags follow the repository. A session in a linked worktree (OpenCode's
// managed worktrees lie outside the project) gets the flags of the listed project it was made from,
// and a nested project those of every listed project around it.
export function fullAutoProjectFor(directory, projects = loadFullAutoProjects()) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) return undefined;
  const resolved = realish(path.resolve(directory));
  const holds = project => contains(project.directory, resolved) || contains(project.directory, path.resolve(directory));
  const found = projects.find(holds);
  const flagged = projects.filter(project => project.noPushDeploy || project.noPushMainOrDeploy);
  if (!flagged.length) return found;
  const main = mainCheckout(resolved);
  const owners = flagged.filter(project => holds(project) || (main && contains(project.directory, main)));
  const flags = { ...(owners.some(project => project.noPushDeploy) && { noPushDeploy: true }), ...(owners.some(project => project.noPushMainOrDeploy) && { noPushMainOrDeploy: true }) };
  if (!owners.some(project => project !== found)) return found;
  const base = found ?? defaultFullAutoProject(directory);
  return base && { ...base, ...flags };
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
function segmentSecretReasons(segment, text, { envFiles = true, skip } = {}) {
  const reasons = [];
  const skipped = envFiles ? dockerEnvFileValues(segment.words) : new Set();
  for (const k of skip ?? []) skipped.add(k);
  const secret = secretWords(segment.words, skipped)[0];
  if (secret !== undefined) reasons.push(`${text}: names secret-looking path ${JSON.stringify(secret)}`);
  for (const redirect of segment.redirects) {
    if (redirect.file && isSecretPath(redirect.target)) reasons.push(`${text}: redirect to secret-looking path ${JSON.stringify(redirect.target)}`);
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

// For hard-deny v2: the exempted file when the local `ssh <args>` in `command` may read it, else
// undefined. Every use of the file in the remote command must be an exempted read, and so must
// every occurrence of the same ssh in the local command.
export function garageRemoteRead(command, args) {
  const { segments } = scanShell(command);
  const same = segments.map((segment, n) => n).filter(n => /(^|\/)ssh$/.test(segments[n].words[0] ?? '') && JSON.stringify(segments[n].words.slice(1)) === JSON.stringify(args));
  if (!same.length || !same.every(n => garageSshSegment(command, segments, n))) return undefined;
  const remote = args.slice(sshInvocation(args).hostIndex + 1).join(' ');
  const inner = scanShell(remote).segments;
  const uses = inner.filter(segment => segment.words.some(word => word.includes(GARAGE_ENV_FILE))).length;
  return uses > 0 && garageEnvReads(remote, inner).size === uses ? GARAGE_ENV_FILE : undefined;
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

// ---- 0.4.18: no_push_deploy and no_push_main_or_deploy (per project, set with configure.py) ----
// no_push_deploy: every push, publish and deploy is refused. no_push_main_or_deploy: deploys, sudo, ssh
// and pushes that reach main/master are refused; a push of a named feature branch is allowed.
// Judged by command name and arguments: what a script file or a git hook does is not seen, but a
// script or target that is itself named deploy/publish is refused.
// Words may hold UNKNOWN (text only known at run time) or PLAIN (the same, without `/` and `:`).
export const UNKNOWN_TEXT = '\u0000', PLAIN_TEXT = '\u0001';
const unclear = word => /[\u0000\u0001$`]/.test(word);
const PROTECTED_BRANCH = /^(refs\/heads\/|heads\/)?(main|master)$/i;
const PUBLISH_TARGET = /(^|:)(deploy|publish)($|[:._-])|^release$/i;
const PUBLISH_SCRIPT = /^(deploy|publish)($|[._-])/i;
const set = text => new Set(text.split(' '));
const REMOTE_SPEC = /^[^/.~\-][^/\s]*:/;
// First arguments, joined by spaces, that publish. Options are left out.
const publishes = (verbs, values = '') => ({ verbs, values: set(values) });
const DEPLOY_COMMANDS = {
  railway: publishes(/^(up|deploy|redeploy|down)\b/, '-s --service -e --environment -p --project'),
  fly: publishes(/^(deploy|launch|redeploy|machines? (run|update)|m (run|update))\b/, '-a --app -c --config -t --access-token -o --org'),
  netlify: publishes(/^deploy\b/, '--auth --site -s --filter'),
  heroku: publishes(/^(deploy|rollback|container:(push|release)|releases:rollback|pipelines:promote|builds:create)\b/, '-a --app -r --remote'),
  eas: publishes(/^(submit|deploy|update($| |:(republish|rollback|roll-back-to-embedded|edit|revert-update-rollout))|channel:(edit|rollout)|workflow:run|worker:deploy)/),
  expo: publishes(/^(publish|upload(:\w+)?)\b/),
  firebase: publishes(/^(deploy|\S+:(deploy|distribute|clone))\b/, '-P --project --token --config'),
  wrangler: publishes(/^((pages |versions |triggers |functions )?(deploy|publish)|rollback|versions upload|deployments create)\b/, '-c --config -e --env --cwd'),
  serverless: publishes(/^(deploy|rollback|remove)\b/, '-s --stage -r --region -c --config'),
  cdk: publishes(/^(deploy|destroy|import)\b/, '-a --app -c --context --profile'),
  sst: publishes(/^(deploy|remove)\b/, '--stage --profile'), sam: publishes(/^(deploy|sync)\b/), amplify: publishes(/^(push|publish)\b/), copilot: publishes(/\bdeploy\b/),
  terraform: publishes(/^(apply|destroy)\b/), pulumi: publishes(/^(up|update|destroy)\b/, '-C --cwd -s --stack'),
  kubectl: publishes(/^(apply|create|replace|patch|set|scale|delete|edit|autoscale|run|rollout (restart|undo|pause|resume))\b/, '-n --namespace --context --kubeconfig --cluster -s --server --user'),
  helm: publishes(/^(install|upgrade|rollback|uninstall|push)\b/, '-n --namespace --kube-context --kubeconfig'), argocd: publishes(/^app (sync|create|set|rollback)\b/),
  gcloud: publishes(/\b(deploy|submit|promote|set-traffic|update-traffic|rolling-action|services update|jobs update)\b/, '--project --region --zone --account'),
  aws: publishes(/^(deploy|cloudformation (deploy|create-stack|update-stack|execute-change-set)|lambda (update-function-code|publish-\S+|create-function|update-alias)|ecs (update-service|deploy|run-task)|elasticbeanstalk (update-environment|create-\S+)|cloudfront create-invalidation|amplify (start|create)-\S+|apprunner start-deployment|codepipeline start-pipeline-execution|codebuild start-build)\b/, '--profile --region --output --endpoint-url'),
  az: publishes(/\b(up|deploy|deployment|config-zip|webapp create|webapp update|containerapp (create|update)|acr build)\b/, '--subscription -g --resource-group'),
  doctl: publishes(/^apps (create|update|create-deployment)\b/, '-t --access-token --context'), render: publishes(/^(deploys create|blueprints? launch)\b/),
  supabase: publishes(/^(functions deploy|db push|config push|secrets set)\b/), convex: publishes(/^deploy\b/), modal: publishes(/^deploy\b/), kamal: publishes(/^(deploy|redeploy|setup|rollback)\b/),
  cap: publishes(/\bdeploy\b/), clasp: publishes(/^(deploy|push)\b/), fastlane: publishes(/\b(deploy|release|beta|pilot|deliver|supply|testflight|appstore|playstore|upload_to_\w+)\b/),
  twine: publishes(/^upload\b/), cargo: publishes(/^publish\b/), poetry: publishes(/^publish\b/), uv: publishes(/^publish\b/), hatch: publishes(/^publish\b/), flit: publishes(/^publish\b/), gem: publishes(/^push\b/),
  dotnet: publishes(/^nuget push\b/), vsce: publishes(/^publish\b/), ovsx: publishes(/^publish\b/), lerna: publishes(/^publish\b/), changeset: publishes(/^publish\b/), goreleaser: publishes(/^release\b/),
  crane: publishes(/^(push|copy|cp)\b/), oras: publishes(/^(push|copy|cp)\b/), jsr: publishes(/^publish\b/), deno: publishes(/^(publish|deploy)\b/), deployctl: publishes(/^deploy\b/),
};
const ALWAYS_PUBLISH = /^(surge|gh-pages|semantic-release|np|release-it|ansible-playbook)$/;
// Other names of the same tools, among them the npm packages that provide them (`npx eas-cli submit`).
const TOOL_NAMES = { flyctl: 'fly', ntl: 'netlify', 'netlify-cli': 'netlify', 'eas-cli': 'eas', 'firebase-tools': 'firebase', '@railway/cli': 'railway', sls: 'serverless', 'aws-cdk': 'cdk', cdktf: 'cdk', tofu: 'terraform', terragrunt: 'terraform', oc: 'kubectl',
  vc: 'vercel', now: 'vercel', '@vscode/vsce': 'vsce', '@changesets/cli': 'changeset', '@google/clasp': 'clasp', '@expo/cli': 'expo', '@sentry/wizard': 'wizard', 'docker-compose': 'docker', podman: 'docker', 'podman-compose': 'docker', nerdctl: 'docker', buildah: 'docker' };
const toolName = word => { const bare = word.replace(/^npm:/, '').replace(/(?<=.)@[^/@]*$/, ''); const base = bare.startsWith('@') ? bare : bare.split('/').at(-1); return Object.hasOwn(TOOL_NAMES, base) ? TOOL_NAMES[base] : base; };
/** The arguments that are no options; `values`: options that take the next word. */
function plainArguments(args, values = new Set()) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--') { out.push(...args.slice(i + 1)); break; }
    if (values.has(args[i])) i++;
    else if (!args[i].startsWith('-') || args[i] === '-') out.push(args[i]);
  }
  return out;
}
const PACKAGE_VALUES = set('-w --workspace --prefix -C --dir --cwd --filter -F --registry --tag --otp -p --package');
const VERCEL_VALUES = set('-t --token -S --scope -T --team --cwd -A --local-config -Q --global-config');
const VERCEL_OTHER = set('ls list logs log inspect whoami env dev develop build link pull login logout switch teams help init git project projects domains dns certs bisect telemetry curl integration');

// What a tool other than git, gh, ssh and sudo publishes: a reason, or undefined.
function deployDanger(name, args, depth) {
  const again = words => (words.length && depth < 6 ? deployDanger(toolName(words[0]), words.slice(1), depth + 1) : undefined);
  const off = what => `${what} publishes or deploys`;
  if (PUBLISH_SCRIPT.test(name)) return off(name);
  if (ALWAYS_PUBLISH.test(name)) return name === 'ansible-playbook' && args.some(arg => /^--(syntax-check|list-(hosts|tasks|tags))$/.test(arg)) ? undefined : off(name);
  if (/^(npx|bunx|pnpx|uvx|corepack)$/.test(name)) return again(plainRest(args, PACKAGE_VALUES));
  if (/^(npm|pnpm|yarn|bun)$/.test(name)) {
    const rest = plainRest(args, PACKAGE_VALUES);
    const [verb, ...more] = rest;
    if (verb === undefined) return undefined;
    if (/^(publish|unpublish|deprecate|dist-tag|stage)$/.test(verb)) return verb === 'dist-tag' && /^(ls|list)$/.test(plainArguments(more)[0] ?? '') ? undefined : off(`${name} ${verb}`);
    if (/^(run|run-script|rum|urn)$/.test(verb)) { const target = plainArguments(more, PACKAGE_VALUES)[0]; return target && PUBLISH_TARGET.test(target) ? off(`${name} run ${target}`) : name === 'npm' ? undefined : again(plainRest(more, PACKAGE_VALUES)); }
    if (/^(exec|x|dlx)$/.test(verb)) return again(plainRest(more, PACKAGE_VALUES));
    if (name === 'yarn' && /^(npm|workspace)$/.test(verb)) return deployDanger(name, verb === 'npm' ? more : more.slice(1), depth + 1);
    if (name === 'npm') return undefined;
    return PUBLISH_TARGET.test(verb) ? off(`${name} ${verb}`) : again(rest);
  }
  if (/^(poetry|uv|pipenv|bundle|railway|doppler|op|mise|hatch|pdm)$/.test(name) && /^(run|exec|x)$/.test(args[0] ?? '')) return again(plainRest(args.slice(1), set('-s --service -e --environment -p --project -c --config --with --env-file')));
  if (/^(make|gmake|just|task|rake|invoke|inv|ant|turbo|nx|gradle|gradlew|mvn|mvnw|grunt|gulp|doit|nox|tox|mise)$/.test(name)) {
    const target = plainArguments(args, set('-f -C --file --directory -I -j')).find(word => PUBLISH_TARGET.test(word) || /^:?([\w-]+:)*(publish\w*|appDistributionUpload\w*)$/.test(word));
    return target ? off(`${name} ${target}`) : undefined;
  }
  if (/^(sh|bash|zsh|dash|ksh|ash|source|\.|node|tsx|ts-node|python[0-9.]*|ruby|perl|php)$/.test(name)) {
    if (/^python/.test(name) && args[0] === '-m') return again(args.slice(1));
    if (args.some(arg => (/^(node|tsx|ts-node|python|ruby|perl|php)/.test(name) ? /^-[a-zA-Z]*[cepr]$|^--(eval|print)/ : /^-[a-zA-Z]*c[a-zA-Z]*$/).test(arg) && !(arg === '-r' && /^(node|tsx|ts-node)$/.test(name)))) return undefined; // the program text is judged by itself
    const script = plainArguments(args, set('-r --require --import --loader -o -O'))[0];
    return script && PUBLISH_SCRIPT.test(script.split('/').at(-1)) ? off(script) : undefined;
  }
  if (name === 'docker') {
    const words = plainArguments(args, set('-H --host -c --context --config -l --log-level -f --file -p --project-name --profile'));
    const line = words.slice(0, 3).join(' ');
    if (/^((image|manifest|compose|artifact|plugin|model) )?push\b/.test(line) || /^(stack (deploy|up)|service (create|update|scale|rollback))\b/.test(line)) return off(`docker ${line}`);
    if (/^(buildx |builder |image |compose )?(build|bake|b)\b/.test(line) && args.some((arg, i) => /^--push(=true)?$/.test(arg) || /(^|[=,])(type=registry|push=true)/.test(arg) && /^(-o|--output)/.test(arg + (args[i - 1] ?? '')) || /(^|,)(type=registry|push=true)/.test(arg) && /^(-o|--output)$/.test(args[i - 1] ?? ''))) return off(`docker ${line} to a registry`);
    return undefined;
  }
  if (name === 'skopeo') return /^(copy|sync)$/.test(plainArguments(args)[0] ?? '') && /^docker:/.test(plainArguments(args).at(-1)) ? off('skopeo') : undefined;
  if (name === 'vercel') {
    const [verb] = plainArguments(args, VERCEL_VALUES);
    if (verb === undefined ? args.some(arg => /^(-h|--help|-v|--version)$/.test(arg)) : VERCEL_OTHER.has(verb)) return undefined;
    return off(`vercel ${verb ?? ''}`.trim());
  }
  if (name === 'eas' && plainArguments(args)[0]?.startsWith('build') && args.some(arg => /^(--auto-submit|-[a-zA-Z]*s$)/.test(arg))) return off('eas build --auto-submit');
  if (name === 'aws' && /^s3 (sync|cp|mv)\b/.test(plainArguments(args, DEPLOY_COMMANDS.aws.values).join(' '))) return args.filter(arg => !arg.startsWith('-')).slice(3).some(arg => /^s3:/.test(arg)) ? off('aws s3 upload') : undefined;
  if (name === 'goreleaser' && args.includes('--snapshot')) return undefined;
  const spec = Object.hasOwn(DEPLOY_COMMANDS, name) ? DEPLOY_COMMANDS[name] : undefined;
  if (!spec) return undefined;
  const words = plainArguments(args, spec.values), line = words.slice(0, 4).join(' ');
  if (spec.verbs.test(line)) return off(`${name} ${line}`);
  return words[0] !== undefined && unclear(words[0]) ? { unsure: `the ${name} subcommand is only known at run time` } : undefined;
}
// From the first word that is no option on, with everything after it.
function plainRest(args, values) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--') return args.slice(i + 1);
    if (values.has(args[i])) i++;
    else if (!args[i].startsWith('-')) return args.slice(i);
  }
  return [];
}

// What decides where a push without a destination goes: the current branch and the push settings, or
// undefined when git cannot say.
function pushSetup(cwd) {
  if (!cwd) return undefined;
  const run = args => {
    try { return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch (error) { if (error.status === 1) return ''; throw error; }
  };
  try {
    const branch = run(['symbolic-ref', '-q', 'HEAD']).replace(/^refs\/heads\//, '');
    const settings = run(['config', '--get-regexp', '^(push\\.default|remote\\..*\\.(push|mirror)|branch\\..*\\.merge)$']).split('\n').filter(Boolean).map(line => { const at = line.indexOf(' '); return at < 0 ? [line, ''] : [line.slice(0, at), line.slice(at + 1)]; });
    return { branch, settings };
  } catch { return undefined; }
}
const PUSH_VALUES = ['--push-option', '--receive-pack', '--exec', '--repo'];
const NAME_IT = 'name the feature branch: git push -u origin <feature-branch>';
/** Why `git push <rest>` reaches main or master: a reason, { unsure } when that cannot be told, or undefined. */
function pushMainDanger(rest, { cwd, command = '', subtree = false, plumbing = false }) {
  const plain = [];
  let unsure;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--') { plain.push(...rest.slice(i + 1)); break; }
    if (!arg.startsWith('-') || arg === '-') { plain.push(arg); continue; }
    const [name] = arg.split('=');
    // Git accepts every unambiguous start of a long option.
    if (/^--(al|all|mi\w*|b|br\w*)$/.test(name) && ['--all', '--mirror', '--branches'].some(full => full.startsWith(name))) return `git push ${arg} pushes main or master too`;
    if (unclear(name)) unsure = 'git push has an option that is only known at run time';
    if (!arg.includes('=') && (arg === '-o' || (name.length > 4 && PUSH_VALUES.some(full => full.startsWith(name))) || (subtree && /^(-P|--prefix)$/.test(name)))) i++;
  }
  const refspecs = plain.slice(1).flatMap((ref, i, all) => (all[i - 1] === 'tag' ? [`refs/tags/${ref}`] : ref === 'tag' && i + 1 < all.length ? [] : [ref]));
  if (plumbing && !refspecs.length) return 'git send-pack without a ref pushes every matching branch';
  // Settings changed in the command itself are not on disk yet.
  const settingsMoved = /remote\.[^\s=]*\.(push|mirror)|push\.default|branch\.[^\s=]*\.merge|include(if)?\.|GIT_CONFIG/i.test(command);
  const setup = pushSetup(cwd);
  const value = key => setup?.settings.findLast(([name]) => name.toLowerCase() === key)?.[1];
  const mapped = ref => {
    // A source without a destination goes through remote.<name>.push and, for push.default=upstream, branch.<name>.merge.
    if (settingsMoved) { unsure ??= `git push after a change of the push settings; ${NAME_IT.replace('<feature-branch>', '<feature-branch>:<feature-branch>')}`; return undefined; }
    if (setup?.settings.some(([name, text]) => /^remote\..*\.push$/i.test(name) && (PROTECTED_BRANCH.test(text.replace(/^\+/, '').split(':').at(-1)) || /\*|^\+?:$/.test(text)))) return 'the remote.*.push setting sends pushes to main or master';
    if (setup?.settings.some(([name, text]) => /^remote\..*\.mirror$/i.test(name) && !/^(false|no|off|0)$/i.test(text))) return 'the remote.*.mirror setting pushes every branch';
    if (/^(upstream|tracking)$/i.test(value('push.default') ?? '') && setup.settings.some(([name, text]) => name.toLowerCase() === `branch.${ref.replace(/^refs\/heads\//, '')}.merge`.toLowerCase() && PROTECTED_BRANCH.test(text))) return `branch ${ref} is set up to push to main or master`;
    return undefined;
  };
  const current = what => {
    const moved = /\bgit\b[^;&|\n]*\b(checkout|switch|symbolic-ref|worktree|branch|init|clone|bisect|rebase)\b|\bGIT_[A-Z_]+=/.test(command);
    if (!setup?.branch || moved) { unsure ??= `${what} pushes the current branch, which could not be determined; ${NAME_IT}`; return undefined; }
    if (PROTECTED_BRANCH.test(setup.branch)) return `${what} pushes the current branch ${setup.branch}`;
    return mapped(setup.branch);
  };
  let found;
  if (!refspecs.length) {
    if (/^matching$/i.test(value('push.default') ?? '')) return 'push.default=matching pushes main or master too';
    found = current('git push without a branch');
  }
  for (const spec of refspecs) {
    const ref = spec.replace(/^\+/, '');
    const at = ref.lastIndexOf(':');
    const target = at < 0 ? ref : ref.slice(at + 1);
    if (/\*/.test(ref)) found ??= `git push ${JSON.stringify(spec)} matches every branch`;
    else if (ref === ':' || (at >= 0 && !target)) found ??= `git push ${JSON.stringify(spec)} pushes matching branches`;
    else if (PROTECTED_BRANCH.test(target)) found ??= `git push ${JSON.stringify(spec)} targets ${target}`;
    else if (unclear(target)) { if (!/^(?!(refs\/)?heads\/)[^:\u0000$`]*\/[^:\u0000$`]*$/.test(target)) unsure ??= `the branch to push is only known at run time; ${NAME_IT}`; }
    else if (at < 0 && /^(HEAD|@)$/.test(ref)) found ??= current(`git push ${ref}`);
    else if (/^(HEAD|@)$/.test(target)) unsure ??= `git push ${JSON.stringify(spec)} has no branch as its destination; ${NAME_IT}`;
    else if (at < 0) found ??= mapped(ref);
  }
  return found ?? (unsure ? { unsure } : undefined);
}

const GH_API_PUBLISH = /\/(pulls\/[^/]+\/merge|merges|merge-upstream|git\/refs(\/.*)?|contents\/.*|dispatches|releases(\/.*)?|deployments(\/.*)?|pages\/(builds|deployments))$/;
function ghDanger(args, { main }) {
  const [group, sub] = plainArguments(args, set('-R --repo --hostname'));
  if (group === 'pr' ? sub === 'merge' || (sub === 'create' && !main) : /^(release (create|upload|edit)|repo (sync|create)|workflow run)$/.test(`${group} ${sub}`)) return `gh ${group} ${sub} publishes`;
  if (group !== 'api') return undefined;
  const at = args.findIndex(arg => /^(-X|--method)$/.test(arg));
  const method = at >= 0 ? args[at + 1] : args.map(arg => /^(?:-X|--method=)(.+)$/.exec(arg)?.[1]).find(Boolean);
  const fields = args.some(arg => /^(-[fF]|--(raw-)?field|--input)/.test(arg));
  if (/^get$/i.test(method ?? (fields ? 'POST' : 'GET'))) return undefined;
  const route = args.map(arg => arg.replace(/^https:\/\/api\.github\.com/i, '').split('?')[0]).find(arg => /^\/?repos\//.test(arg));
  if (route && GH_API_PUBLISH.test(route)) return `gh api changes ${JSON.stringify(route)}`;
  return args.some(arg => /\b(mergePullRequest|enablePullRequestAutoMerge|mergeBranch|createCommitOnBranch|updateRefs?|createRef|createDeployment)\b/.test(arg)) ? 'a GitHub API call merges, pushes or deploys' : undefined;
}

/**
 * Why `words` (one command, its name first) is refused by the project's push and deploy flags:
 * { reason, certain }, or undefined. certain: false when the target could not be determined.
 * command: the whole shell command; cwd: undefined when it is not known or on another host.
 */
export function pushDeployDanger(words, project = { noPushDeploy: true }, { cwd, command } = {}) {
  const { noPushDeploy, noPushMainOrDeploy } = project ?? {};
  if ((!noPushDeploy && !noPushMainOrDeploy) || !words.length) return undefined;
  const flag = noPushDeploy ? 'no_push_deploy' : 'no_push_main_or_deploy';
  const refuse = (why, by = flag) => !why ? undefined : typeof why === 'string' ? { reason: `${why.replace(/[\u0000\u0001]/g, '…')} (this project has ${by})`, certain: true } : { reason: `${why.unsure} (this project has ${by})`, certain: false };
  const name = toolName(words[0]), args = words.slice(1);
  if (noPushMainOrDeploy) {
    const by = 'no_push_main_or_deploy';
    if (/^(sudo|doas|su|pkexec|run0)$/.test(name)) return refuse(`${name} runs commands as another user`, by);
    // Without a host (GIT_SSH_COMMAND="ssh -i key") nothing is contacted.
    if ((name === 'ssh' || name === 'autossh') && sshInvocation(args).host !== undefined) return refuse(`${name} opens a remote session`, by);
    if (/^(mosh|sftp|ssh-copy-id)$/.test(name) && args.length) return refuse(`${name} opens a remote session`, by);
    if (/^(scp|rsync)$/.test(name) && args.some(arg => REMOTE_SPEC.test(arg))) return refuse(`${name} connects to a remote host`, by);
    if ((name === 'gcloud' && /^compute (ssh|scp)\b/.test(plainArguments(args).join(' '))) || (/^(fly|railway|heroku|render)$/.test(name) && /^(ssh|ps:exec)$/.test(plainArguments(args)[0] ?? ''))) return refuse(`${name} opens a remote session`, by);
  }
  if (/^(scp|rsync|sftp)$/.test(name)) {
    if (name === 'sftp') return args.length ? refuse('sftp to a remote host deploys') : undefined;
    const target = plainArguments(args, set('-e --rsh -i -F -P -l -o -J -S --exclude --include --exclude-from --include-from --files-from --port --chmod --chown')).at(-1) ?? '';
    return REMOTE_SPEC.test(target) ? refuse(`${name} to a remote host deploys`) : /^[\u0000\u0001$`]/.test(target) ? refuse({ unsure: `the target of ${name} is only known at run time` }) : undefined;
  }
  if (name === 'git') {
    const parsed = parseGitInvocation(args);
    const { sub } = parsed;
    const rest = sub === 'subtree' ? parsed.rest.slice(parsed.rest.indexOf('push') + 1) : parsed.rest;
    const pushes = /^(push|send-pack|http-push)$/.test(sub ?? '') || (sub === 'subtree' && parsed.rest.includes('push'));
    if (!pushes && !(sub === 'lfs' && parsed.rest[0] === 'push')) return undefined;
    if (noPushDeploy) return refuse(`git ${/^(subtree|lfs)$/.test(sub) ? `${sub} push` : sub}`);
    if (sub === 'lfs') return undefined;
    if (sub === 'http-push') return refuse('git http-push updates remote branches');
    const elsewhere = parsed.chdirs.reduce((dir, next) => (dir && typeof next === 'string' && !unclear(next) && !next.startsWith('~') ? path.resolve(dir, next) : undefined), cwd);
    const direct = args.slice(0, args.indexOf(sub)).some(arg => /^--(git-dir|work-tree|bare)/.test(arg));
    return refuse(pushMainDanger(rest, { cwd: direct ? undefined : elsewhere, command, subtree: sub === 'subtree', plumbing: sub === 'send-pack' }));
  }
  if (name === 'gh') return refuse(ghDanger(args, { main: !noPushDeploy }));
  return refuse(deployDanger(name, args, 0));
}

// The commands of one lexically split segment (legacy engine): the command itself and what simple wrappers run.
function* segmentCommands(words) {
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) || /^(\{|\(|!|do|then|else|elif|if|while|until|coproc)$/.test(word)) continue;
    yield words.slice(i);
    if (!/^(?:.*\/)?(sudo|doas|env|timeout|nice|nohup|command|exec|time|xargs|setsid|stdbuf|builtin|watch|parallel)$/.test(word)) return;
    while (/^-|^\d+(\.\d+)?[smhd]?$/.test(words[i + 1] ?? '')) i += /^-[ugnPILos]$/.test(words[i + 1]) && !/^(git|gh|npm|npx)$/.test(words[i + 2] ?? '') ? 2 : 1;
  }
}

// 0.3.3: literal shell variables. `B=/abs/dir; ... > $B/x` and `for L in a b; do ... $L ...` are
// expanded before path checks. Values with $, backticks, globs or quotes stay unknown.
const LITERAL_VALUE = /^[A-Za-z0-9_./@%+=:,~-]*$/;
export function literalVariables(segments) {
  const vars = new Map();
  for (const segment of segments) {
    if (segment.sub) continue;
    const words = segment.words[0] === 'export' ? segment.words.slice(1) : segment.words;
    if (words.length && words.every(word => /^[A-Za-z_][A-Za-z0-9_]*=/.test(word))) {
      for (const word of words) {
        const name = word.slice(0, word.indexOf('=')), value = word.slice(name.length + 1);
        vars.set(name, LITERAL_VALUE.test(value) && !value.startsWith('~') ? [value] : null);
      }
    } else if (words[0] === 'for' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(words[1] ?? '') && words[2] === 'in') {
      const values = words.slice(3);
      vars.set(words[1], values.length && values.every(value => LITERAL_VALUE.test(value) && !value.includes('/') && value !== '..') ? values : null);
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

// amendOk: skip `commit --amend` (the guard verified every amend in the command is on an unpushed
// feature-branch HEAD; see checkFullAutoAmends in shell-guard.mjs).
function gitHistoryDanger(words, { amendOk = false } = {}) {
  for (let k = 0; k < words.length; k++) {
    if (!isGitWord(words[k])) continue;
    const { sub, rest } = git(words, k);
    const args = []; for (const arg of rest) { if (arg === '--') break; args.push(arg); }
    const long = (arg, name, min = 3) => arg.startsWith('--') && arg.length >= min && name.startsWith(arg.slice(2).split('=')[0]);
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
    for (const v of ctx.mktempVars ?? []) t = t.replace(new RegExp(`^\\$\\{?${v}\\}?(?=/|$)`), '/tmp/__mktemp__');
    if (t !== target) return deleteTargetDanger(t, ctx);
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
    if (words.slice(0, k).some(word => /(^|\/)(xargs|parallel)$/.test(word))) { reasons.push(`${words[k]} gets its targets from input`); continue; }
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
    } else if (word === 'eval' && k === 0) {
      nested.push({ command: words.slice(k + 1).join(' '), remote: ctx.remote });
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

// 0.3.3: per-segment working directories. After a top-level `cd T`, the segments joined to it by
// `&&` (and the subshells opened by `&& (`) run only if the cd succeeded, so they run in T alone; a
// `;`, newline, `||` or `&` at the top level ends that, and later segments get the union (as before).
function segmentCwdList(segments, base, home, roots = []) {
  const union = segmentCwds(segments, base, home);
  const list = [];
  let exact, moved = false, exactKeep = false;
  for (const segment of segments) {
    const sep = segment.prevSep === '(' && segment.outer !== undefined ? segment.outer : segment.prevSep;
    const top = !segment.sub || segment.prevSep === '(';
    // 0.4.0 (4.1): a literal existing cd target inside the project roots stays exact across `;` and newlines.
    const keep = exactKeep && [';', '\n'].includes(sep);
    if (exact && top && !keep && ['', ';', '\n', '||', '&', '|', '|&', ')'].includes(sep) && !(sep === '' && segment.sub)) exact = undefined;
    list.push(exact ?? union);
    const { words } = segment;
    if (!segment.sub && words[0] === 'cd' && words.length <= 2 && union) {
      const from = exact ?? (!moved && base ? new Set([base]) : undefined);
      moved = true;
      const target = from && from.size === 1 ? cdTarget([...from][0], words, home) : undefined;
      exact = target ? new Set([realish(target)]) : undefined;
      exactKeep = Boolean(target && roots.some(root => contains(root, target)) && /^[A-Za-z0-9_./@%+=:,~-]+$/.test(words[1] ?? '') && (() => { try { fs.accessSync(target, fs.constants.X_OK); return fs.statSync(target).isDirectory(); } catch { return false; } })()); // M6: only a cd that will succeed (existing, enterable directory) stays exact
    } else if (words.some(word => ['cd', 'pushd', 'popd', 'chdir'].includes(word))) { exact = undefined; exactKeep = false; moved = true; }
  }
  return list;
}

function segmentCwds(segments, base, home) {
  let cwds = base ? new Set([base]) : undefined;
  for (const segment of segments) {
    const { words } = segment;
    for (let k = 0; k < words.length; k++) {
      const word = words[k];
      if (['pushd', 'popd', 'chdir'].includes(word) || (word === 'cd' && k > 0)) return undefined;
      if (word !== 'cd') continue;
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
const CRED_PATH = /(^|\/)(\.netrc|\.npmrc|\.pypirc|\.pgpass|\.git-credentials|hosts\.yml|\.docker\/config\.json|\.kube\/config|\.[A-Za-z0-9_]*_history|\.vault-token|\.envrc|\.dev\.vars|[^/]*\.tfvars|kubeconfig|\.histfile|shadow|gshadow|[^/]*\.p12|[^/]*\.pfx|service-account[^/]*\.json|[^/]*\.tfstate(\.backup)?|token[^/]*\.txt|environ)$/;
const SECRET_GLOB = /(^|\/)[.\[]?[\[\]?*]*\.?\[?e[\]?*]|(^|\/)\.[^/]*[*?[]/;
const isDynamic = word => /[$`]/.test(word);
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
const SECRET_CANDIDATES = ['.env', '.env.local', '.env.production', '.netrc', '.npmrc', '.pgpass', '.git-credentials', '.bash_history', 'id_rsa', 'id_ed25519', 'server.key', 'cert.pem', 'credentials', 'credentials.json', 'secrets.yaml', 'secret.txt', 'prod.env', 'auth.json', 'service-account.json', 'terraform.tfstate', 'environ', 'token.txt'];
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
const PRINT_CALL = /\b(print|pprint|dumps?|console\.(log|error|info|dir)|puts|pp|p\s|say|warn|die|write|stringify|inspect|repr|str\(|items|keys|values|to_h|to_a|each|Dumper|log)\b/;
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
  return [];
}
const GIT_BUILTINS = new Set('add am annotate apply archive bisect blame branch bundle cat-file check-attr check-ignore check-mailmap check-ref-format checkout checkout-index cherry cherry-pick citool clean clone column commit commit-graph commit-tree config count-objects credential describe diff diff-files diff-index diff-tree difftool fast-export fast-import fetch fetch-pack filter-branch fmt-merge-msg for-each-ref for-each-repo format-patch fsck gc get-tar-commit-id grep gui hash-object help hook index-pack init instaweb interpret-trailers log ls-files ls-remote ls-tree mailinfo mailsplit maintenance merge merge-base merge-file merge-index merge-tree mergetool mktag mktree multi-pack-index mv name-rev notes pack-objects pack-refs patch-id prune prune-packed pull push range-diff read-tree rebase reflog remote repack replace request-pull rerere reset restore rev-list rev-parse revert rm send-email send-pack shortlog show show-branch show-index show-ref sparse-checkout stash status stripspace submodule switch symbolic-ref tag unpack-file unpack-objects update-index update-ref update-server-info var verify-commit verify-pack verify-tag version whatchanged worktree write-tree lfs filter-repo'.split(' '));
const GIT_CONFIG_DANGER = /^(alias\.|remote\..*\.(push|mirror)$|push\.default$|pull\.rebase$|branch\..*\.rebase$|include\.path$|includeif\.)/i;
function gitAlias(sub, cwd) {
  if (!cwd || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(sub)) return undefined;
  try { return execFileSync('git', ['config', '--get', `alias.${sub}`], { cwd, encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined; } catch { return undefined; }
}
const insideRoots = (target, ctx) => { if (!target || /[$`{}*?]/.test(target)) return false; const t = target === '~' || target.startsWith('~/') ? path.join(ctx.home ?? '/nonexistent', target.slice(2)) : target; const abs = path.isAbsolute(t) ? t : ctx.cwds?.size === 1 ? path.resolve([...ctx.cwds][0], t) : undefined; if (!abs) return false; const real = realish(abs); return ctx.roots.some(r => contains(r, abs) && contains(r, real)); };

function hardExtras2(segment, segments, n, ctx, { head, args, cmd, READ }) {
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
  if ((base === 'tar' && args.some(a => /^-?[a-zA-Z]*x/.test(a) && !a.startsWith('--'))) || base === 'unzip') {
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
    }
  }
  // -- deletes/writes through a symlink created in this command (ln -s TARGET LINK; ...; rm -rf LINK/x / cd LINK)
  const changes = /^(rm|rmdir|unlink|find|rsync|mv|truncate|cp|tee|sed|dd|install|shred|perl|ln)$/.test(base) || redirects.some(r => r.file && /^(\d*>|>\||&>|<>|\d*>>|&>>)$/.test(r.op));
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
        // 0.4.19: the targets themselves when the program is simple enough to know them, else every string
        // that looks like a path. A known target is judged whatever it looks like (`..`).
        const language = /^(python|pypy)/.test(base) ? 'python' : /^node(js)?$/.test(base) ? 'js' : undefined;
        const paths = changeTargets(code, language)?.filter(Boolean) ?? lits.filter(l => /^(\/|~|\.\.?\/)|\//.test(l) && !/\s/.test(l) && !/^(https?|wss?):/.test(l));
        if (!lits.length) out.push(['delete', `${base} code deletes or writes a path that is not literal`]);
        for (const p of paths) { const why = deleteTargetDanger(p, ctx); if (why && !/is git metadata/.test(why)) out.push(['delete', `${base} code: ${why}`]); }
      }
      const envNames = [...code.matchAll(/environ(?:\.get)?\s*[\[(]\s*['"](\w+)|getenv\s*\(\s*['"](\w+)|process\.env(?:\.(\w+)|\[\s*['"](\w+))|ENV\s*(?:\[\s*['"]|\.fetch\(\s*['"])(\w+)|\$ENV\{\s*['"]?(\w+)/g)].map(m => m.slice(1).find(Boolean));
      const bareEnv = /os\.environ(?!\s*(\.get|\[|\.copy|\.setdefault|\.pop|\.update))|process\.env(?!\s*[.\[])|\bENV\b(?!\s*[\[.])|%ENV|Deno\.env\.toObject/.test(code);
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
  // -- overwrites outside the project or /tmp (cp/mv/install/ln -f dest, tee, sed -i, perl -i, dd of=)
  if (ctx.cwds || words.some(w => path.isAbsolute(w) || w.startsWith('~'))) {
    const c = { ...ctx, cwds: ctx.cwds ?? new Set(['/nonexistent-cwd']) };
    for (const t of overwriteTargets(head, args)) { const why = writeTargetDanger(t, c, `${base} overwrites`); if (why) out.push(['delete', why]); }
  }
  return out;
}

function hardExtras(segment, segments, n, ctx, vars) {
  const out = [];
  const { words } = segment;
  const cmd = words.findIndex(word => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) && !['sudo', 'env', 'time', 'nice', 'nohup', 'command', 'timeout'].includes(word));
  const head = cmd >= 0 ? words[cmd] : '';
  const args = cmd >= 0 ? words.slice(cmd + 1) : [];
  // Undeterminable command word (G=git; $G ...), eval, xargs feeding dangerous commands.
  if (isDynamic(head)) out.push(['history', `command word ${JSON.stringify(head)} is not literal`]);
  if (/(^|\/)xargs$/.test(head) && args.some(arg => /(^|\/)(git|rm|rmdir|unlink|cat|sh|bash|curl|mv|shred|truncate)$/.test(arg))) out.push(['delete', 'xargs feeds input to a push, delete, shell or reader']);
  if (head === 'eval' && args.some(isDynamic)) out.push(['delete', 'eval of a non-literal string']);
  // Git: fail closed on pushes with dynamic args, aliases, remote.*.push config, more rewrites.
  for (let k = 0; k < words.length; k++) {
    if (!isGitWord(words[k])) continue;
    const { sub, rest, chdirs } = git(words, k);
    const globals = words.slice(k + 1, words.indexOf(sub, k + 1));
    if (globals.some(arg => /^alias\./i.test(arg) || /^pull\.rebase=(true|i|m|interactive|merges)/i.test(arg))) out.push(['history', 'git -c alias/pull.rebase can rewrite history']);
    if (sub === undefined || isDynamic(sub)) { if (sub !== undefined) out.push(['history', 'git subcommand is not literal']); continue; }
    const has = re => rest.some(arg => re.test(arg));
    if (sub === 'push' && rest.some(isDynamic)) out.push(['history', 'git push with non-literal arguments']);
    if (sub === 'push' && has(/^(-[a-zA-Z]*[fd]|--force|--force-with-lease|--delete|--prune|--mirror)/)) out.push(['history', 'git push force/delete']);
    if (sub === 'push' && rest.some(arg => /^\+|^:/.test(arg))) out.push(['history', 'git push forced or deleting refspec']);
    if (sub === 'config' && has(/^remote\..*\.push$|^alias\./i)) out.push(['history', 'git config redefines push or aliases']);
    if (sub === 'pull' && has(/^(-r|--rebase(=(true|i|interactive|merges))?)$/)) out.push(['history', 'git pull --rebase rewrites history']);
    if (sub === 'reset' && has(/^--keep$/)) out.push(['history', 'git reset --keep rewrites the branch']);
    if (sub === 'reset' && has(/^--hard$/) && !resetHeadOnly(words.slice(k))) out.push(['history', 'git reset --hard to another commit']);
    if (sub === 'update-ref') out.push(['history', 'git update-ref rewrites a ref']);
    if (sub === 'branch' && has(/^(-[a-zA-Z]*[fD]|--force|--delete)$/)) out.push(['history', 'git branch -f/-D rewrites or deletes a branch']);
    if ((sub === 'checkout' || sub === 'switch') && has(/^(-B|-C|--force-create)$/)) out.push(['history', `git ${sub} -B resets a branch`]);
    if (sub === 'send-pack' && has(/^(--force|-f|--mirror)$/)) out.push(['history', 'git send-pack --force']);
    if (sub === 'clean' && (chdirs.length || rest.some(isDynamic))) out.push(['delete', 'git clean in another repository']);
    if (['rebase', 'filter-branch', 'filter-repo', 'replace'].includes(sub)) out.push(['history', `git ${sub} rewrites history`]);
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
    const whole = pos.some(a => a === '.' || a === './' || a === '*' || (ctx.roots.some(r => r === a)));
    const remoteOrOut = head === 'tar' ? args.some((a, i) => a === '-' || /f$/.test(a) && args[i + 1] === '-') || segment.redirects.some(r => r.file) || segments[n + 1]?.prevSep === '|' : pos.some(a => /^[^/.~][^/]*:/.test(a));
    const extract = head === 'tar' && args.some(a => /^-?[a-zA-Z]*x/.test(a) && !a.startsWith('--') || a === '--extract');
    if (whole && !extract && (remoteOrOut || head === 'tar' || head === 'zip')) out.push(['secret', `${head} copies the whole repository (including secrets) out`]);
  }
  const READ = READERS.test(head);
  // The first positional of awk/sed/jq/grep/rg is a program or pattern, not a file.
  const programIndex = /(^|\/)(awk|sed|jq|grep|egrep|fgrep|rg)$/.test(head) && !args.some(a => /^(-e|-f|--regexp|--file)$/.test(a)) ? args.findIndex(a => !a.startsWith('-')) : -1;
  for (const [i, a] of args.entries()) {
    if (a.startsWith('-') && !a.includes('/')) continue;
    if (i === programIndex) continue;
    if (/(^|\/)proc\/[^/]+\/environ$/.test(a) || /(^|\/)proc\/[*?]/.test(a)) out.push(['secret', 'reads a process environment']);
    else if (CRED_PATH.test(a) && (READ || /(^|\/)(curl|tar|zip|rsync)$/.test(head))) out.push(['secret', `reads credential file ${JSON.stringify(a)}`]);
    else if (READ && isDynamic(a) && !/^\$\{?(HOME|PWD|TMPDIR)\}?(\/|$)/.test(a)) out.push(['secret', `reader argument ${JSON.stringify(a)} is not literal`]);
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
  out.push(...hardExtras2(segment, segments, n, ctx, { head, args, cmd, READ }));
  return out;
}

// The hard-deny engine: v2 (plugins/v2/hard-deny/) unless HARNESS_HARD_DENY_ENGINE=legacy selects
// the 0.4.3 classifier below. Any other value means v2, so a typo never weakens the guard.
export const hardDenyEngine = (env = process.env) => env.HARNESS_HARD_DENY_ENGINE === 'legacy' ? 'legacy' : 'v2';

// Structured hard-deny check: [{ rule, reason }] (empty: allow). rule: history | delete | secret, and
// from v2 also opaque (outcome ASK: not provably safe, not a violation) and guard_error.
export function hardDenyCheck(command, cwd, project, opts = {}) {
  if (hardDenyEngine() === 'legacy') return legacyHardDenyCheck(command, cwd, project, opts);
  const publish = project?.noPushDeploy || project?.noPushMainOrDeploy ? (words, at) => pushDeployDanger(words, project, { command, ...at }) : undefined;
  return hardDenyCheckV2(command, cwd, project, { gitAlias, publish, remoteRead: garageRemoteRead, remoteSecrets: [GARAGE_ENV_FILE], ...opts })?.entries ?? [];
}
export function legacyHardDenyCheck(command, cwd, project, opts = {}) {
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
export function fullAutoShellCheck(command, cwd, project, { home = process.env.HOME || os.homedir(), remote = false, paths = true, depth = 0, amendOk = false, garage = false, hard } = {}) {
  const H = (rule, reason) => { if (hard) hard.push({ rule, reason }); return reason; };
  if (typeof command !== 'string') return [H('secret', 'command is not a string')];
  if (depth > 4) return [H('delete', 'commands nested too deeply to inspect')];
  const { segments } = scanShell(command);
  const reasons = [];
  const ctx = { cwds: remote ? new Set([REMOTE_HOME]) : segmentCwds(segments, cwd, home), roots: [...(project?.roots ?? []), ...(hard ? TMP_ROOTS : [])], home, remote };
  ctx.mktempVars = [...command.matchAll(/([A-Za-z_][A-Za-z0-9_]*)="?\$\(mktemp(?:\s+-[dqut]+)*(?:\s+[A-Za-z0-9._X-]+)?\)/g)].map(m => m[1]);
  ctx.inner = inner => { const sub = []; const cw = ctx.cwds?.size === 1 ? [...ctx.cwds][0] : undefined; fullAutoShellCheck(inner, remote ? undefined : cw, project, { home, remote, paths, depth: depth + 1, hard: sub }); return sub; };
  if (remote) { const tracked = segmentCwds(segments, REMOTE_HOME, REMOTE_HOME); ctx.cwds = tracked; ctx.home = REMOTE_HOME; }
  const nested = [];
  const envReads = garage && remote && depth > 0 ? garageEnvReads(command, segments) : new Map();
  const vars = literalVariables(segments);
  const cwdList = remote ? undefined : segmentCwdList(segments, cwd, home, project?.roots ?? []);
  const baseCtx = ctx;
  segments.forEach((segment, n) => {
    const ctx = cwdList ? { ...baseCtx, cwds: cwdList[n] } : baseCtx;
    const { words, redirects } = segment;
    const text = JSON.stringify(segment.text.slice(0, 160));
    const push = gitPushDanger(words);
    if (push) reasons.push(H('history', `${text}: ${push}`));
    const history = gitHistoryDanger(words, { amendOk: amendOk && depth === 0 && !remote });
    if (history) { const r = `${text}: ${history}`; reasons.push(r); if (hard && !resetHeadOnly(words)) H('history', r); }
    if (hard) for (const [rule, why] of hardExtras(segment, segments, n, ctx, vars)) reasons.push(H(rule, `${text}: ${why}`));
    // 0.4.18: the project's push and deploy flags. With paths:false a doubt was already settled for the whole command.
    if (project?.noPushDeploy || project?.noPushMainOrDeploy) {
      const literal = words.map(word => { const values = /\$/.test(word) ? expandVariables(word, vars) : undefined; return values?.length === 1 ? values[0] : word; });
      for (const part of segmentCommands(literal)) {
        const why = pushDeployDanger(part, project, { command, cwd: ctx.cwds?.size === 1 && !remote ? [...ctx.cwds][0] : undefined });
        if (why && (why.certain || paths)) reasons.push(H(why.certain ? 'publish' : 'opaque', `${text}: ${why.reason}`));
      }
    }
    const disk = words.find(word => (DISK_COMMANDS.test(word) && !(hard && word === 'dd')) || BLOCK_DEVICE.test(word) || (/^of=\/dev\//.test(word) && !/^of=\/dev\/(null|stdout|stderr|fd\/\d+)$/.test(word)));
    if (disk) reasons.push(H('delete', `${text}: ${disk} writes disks or devices`));
    const garageOk = !remote && depth === 0 && garageSshSegment(command, segments, n);
    const skip = new Set([...(envReads.get(n) ?? []), ...(garageOk ? sshRemoteWords(words) : [])]);
    // r40c: copying a template to a secret name (cp .env.example .env) creates the file; it reads no secret.
    const cpPos = /(^|\/)(cp|install)$/.test(words[0] ?? '') ? words.slice(1).filter(w => !w.startsWith('-')) : [];
    const templateCopy = cpPos.length === 2 && !isSecretPath(cpPos[0]) && !CRED_PATH.test(cpPos[0]) && !/[$`*?{]/.test(cpPos.join(' ')) && redirects.length === 0;
    reasons.push(...segmentSecretReasons(segment, text, { skip }).map(r => templateCopy ? r : H('secret', r)));
    if (!remote) reasons.push(...segmentProtectedReasons(segment, words.map(word => { const values = /\$/.test(word) ? expandVariables(word, vars) : undefined; return values?.length === 1 ? values[0] : word; }), ctx, text).map(r => H('secret', r)));
    const unit = garageUnitDanger(segment);
    if (unit) reasons.push(`${text}: ${unit}`);
    for (const redirect of redirects) {
      if (!redirect.file) continue;
      if (BLOCK_DEVICE.test(redirect.target ?? '')) reasons.push(H('delete', `${text}: redirect writes device ${redirect.target}`));
      if (paths && !remote && (['>', '>|', '&>', '<>'].includes(redirect.op) || /^\d+>$/.test(redirect.op))) {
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
  for (const inner of nested) {
    const sub = hard ? [] : undefined;
    const innerCwd = inner.remote ? undefined : ctx.cwds && ctx.cwds.size === 1 ? [...ctx.cwds][0] : undefined;
    const innerReasons = innerCwd || inner.remote || !paths
      ? fullAutoShellCheck(inner.command, innerCwd, project, { home, remote: inner.remote || remote, paths, depth: depth + 1, garage: inner.garage === true, hard: sub })
      : fullAutoShellCheck(inner.command, undefined, project, { home, remote, paths, depth: depth + 1, hard: sub });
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
  publish: 'push or deploy that the project forbids (no_push_deploy / no_push_main_or_deploy)',
  guard_error: 'internal guard failure (nothing is allowed unchecked)',
};
export function hardDenyReasons(reasons) {
  const out = [];
  for (const reason of reasons ?? []) {
    if (typeof reason !== 'string') continue;
    if (/truncating redirect/.test(reason)) continue;
    if (/\(this project has no_push_\w+\)$/.test(reason)) { out.push({ rule: 'publish', reason }); continue; }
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
  // Nothing was proven: ask for a readable command instead of declaring a violation.
  if (hard.length && hard.every(entry => entry.rule === 'opaque')) {
    return `Not auto-approved because the guard could not verify this command: ${hard.map(entry => entry.reason).join('; ')}. `
      + 'This is not a policy violation. Re-issue it as plain commands with literal paths.';
  }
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
