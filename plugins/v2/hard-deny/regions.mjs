// Hard-deny classifier, layer L4: where a path is.
//
// One implementation of "inside the project", "secret", "holds a secret" and "git metadata".
// Everything takes absolute paths; relative operands are joined with the abstract cwd by the
// caller. The only I/O is lstat/realpath and the bounded census.

import fs from 'node:fs';
import path from 'node:path';
import { CODE_EXTENSIONS, isSecretPath } from '../shell-guard.mjs';
import { protectedLocation, containsProtected } from '../full-auto.mjs';
import { globMatches as matches } from './shell-values.mjs';

export const CENSUS_LIMITS = Object.freeze({ maxEntries: 20_000, maxMs: 50 });
const SCRATCH = ['/tmp', '/var/tmp', '/dev/shm'];

// Files that hold credentials under names isSecretPath() does not know.
export const CRED_PATH = /(^|\/)(\.netrc|\.npmrc|\.pypirc|\.pgpass|\.git-credentials|hosts\.yml|\.docker\/config\.json|\.kube\/config|\.[A-Za-z0-9_]*_history|\.vault-token|\.envrc|\.dev\.vars|[^/]*\.tfvars|kubeconfig|\.histfile|shadow|gshadow|[^/]*\.p12|[^/]*\.pfx|service-account[^/]*\.json|[^/]*\.tfstate(\.backup)?|token[^/]*\.txt|environ)$/;
// Directories under home where every file is a credential unless listed as public.
export const CRED_DIRS = ['.ssh', '.aws', '.gnupg', '.docker', '.kube', '.azure', '.config/gh', '.config/gcloud', '.config/rclone', '.config/op',
  '.password-store', '.local/share/keyrings'];
const SSH_PUBLIC = /(\.pub|^known_hosts.*|^authorized_keys.*|^config)$/i;
const SECRET_NAMES = ['.env', '.env.local', '.env.production', '.netrc', '.npmrc', '.pgpass', '.git-credentials', '.bash_history', 'id_rsa', 'id_ed25519',
  'server.key', 'cert.pem', 'credentials', 'credentials.json', 'secrets.yaml', 'secret.txt', 'prod.env', 'auth.json', 'service-account.json', 'terraform.tfstate',
  'environ', 'token.txt'];
// Ordinary names found inside credential directories.
const CRED_DIR_NAMES = ['config', 'config.json', 'credentials.db', 'access_tokens.db', 'hosts.yml', 'pubring.kbx', 'secring.gpg', 'rclone.conf'];
// A pattern that also matches one of these is a general file pattern, not one aimed at secrets.
const ORDINARY_NAMES = ['package.json', 'README.md', 'a.txt', 'index.ts', 'main.py', 'data.yaml', 'config.yml', 'app.js', 'server.log', 'image.png', 'Makefile'];
const GIT_NAMES = ['HEAD', 'config', 'index', 'refs', 'objects', 'packed-refs', 'hooks', 'logs', 'main', 'master', 'heads', 'tags', 'remotes', 'origin', 'info', 'pack',
  'ORIG_HEAD', 'FETCH_HEAD', 'COMMIT_EDITMSG', 'description', 'branches', 'pack-1.pack', 'pack-1.idx', 'exclude', '.git'];

// `-iname head` has no glob character but still ignores case.
const globMatches = (pattern, name, options = {}) => (options.nocase ? matches(pattern.toLowerCase(), name.toLowerCase(), options) : matches(pattern, name, options));
export const contains = (root, target) => target === root || target.startsWith(root.endsWith('/') ? root : `${root}/`);
export const strictlyInside = (root, target) => target !== root && contains(root, target);
const clean = target => path.posix.normalize(target).replace(/(?<=.)\/+$/, '');
// realpath results are reused within one classification (which is synchronous); see beginLookup().
const resolved = new Map();
export function beginLookup() { resolved.clear(); }
function real(target) {
  let found = resolved.get(target);
  if (found === undefined) {
    try { found = fs.realpathSync(target); } catch { found = target; }
    resolved.set(target, found);
  }
  return found;
}

/** The scratch roots, lexical and resolved. A TMPDIR that contains home is not scratch. */
export function scratchRootsFor({ tmpdir = process.env.TMPDIR, home } = {}) {
  const extra = typeof tmpdir === 'string' && path.isAbsolute(tmpdir) && clean(tmpdir) !== '/' && !(home && contains(clean(tmpdir), home)) ? [clean(tmpdir)] : [];
  return [...new Set([...SCRATCH, ...extra].flatMap(root => [root, real(root)]))];
}

/**
 * Resolve as the kernel does: `..` applies to the directory a symlink points to.
 * links: Map(physical path -> physical target) of links created earlier in the same command.
 * followLast: false for operations on the link itself (rm, mv source).
 */
export function resolvePhysical(target, { links = new Map(), followLast = true } = {}, depth = 0) {
  const parts = target.split('/').filter(part => part && part !== '.');
  const keepLast = !followLast && !/\/\.?$/.test(target);
  let current = '/';
  parts.forEach((part, i) => {
    if (part === '..') { current = path.posix.dirname(current); return; }
    const next = current === '/' ? `/${part}` : `${current}/${part}`;
    if (keepLast && i === parts.length - 1) { current = next; return; }
    if (links.has(next) && depth < 8) { current = resolvePhysical(links.get(next), { links }, depth + 1); return; }
    current = real(next);
  });
  return current;
}

/** Strictly inside a project or scratch root, both as written and after symlinks. */
export function inside(target, roots, scratchRoots, options) {
  if (typeof target !== 'string' || !target.startsWith('/')) return false;
  const lexical = clean(target);
  const physical = resolvePhysical(target, options);
  const projects = [...roots, ...roots.map(real)];
  // A project root, or a directory above one, is never "inside", even below a scratch root.
  if (projects.some(root => contains(physical, root) || contains(lexical, root))) return false;
  const all = [...projects, ...scratchRoots];
  return [lexical, physical].every(p => all.some(root => strictlyInside(root, p)));
}

/** A path at or below `.git`. Repositories in scratch space do not count, a project there does. */
export function gitMetadata(target, roots = [], scratchRoots = [], options) {
  return [clean(target), resolvePhysical(target, options)].some(p => p.split('/').includes('.git')
    && (roots.some(root => contains(root, p) || contains(real(root), p)) || !scratchRoots.some(root => contains(root, p))));
}

const credentialDirs = home => (home ? CRED_DIRS.map(dir => path.posix.join(home, dir)) : []);

/** Harness, agent-profile and browser-profile locations: closed even to `ls`. */
export function protectedPath(target, text = target) {
  return [target && clean(target), target && resolvePhysical(target)].some(p => p && protectedLocation(p)) || /(^|\/)gateway\/secrets(\/|$)/.test(text ?? '');
}
/** Inside a credential directory of home (public ssh files included). */
export const inCredentialDir = (target, home, options) => [clean(target), resolvePhysical(target, options)].some(p => credentialDirs(home).some(d => contains(d, p)));

/** The file `target` (absolute; `text` = as written) holds a secret. */
export function secret(target, home, { text = target, roots = [], links } = {}) {
  if (text && !/^[a-z][a-z0-9+.-]*:\/\//i.test(text) && (isSecretPath(text) || CRED_PATH.test(text))) return true;
  if (typeof target !== 'string' || !target.startsWith('/')) return false;
  for (const p of new Set([clean(target), resolvePhysical(target, { links })])) {
    for (const dir of new Set(credentialDirs(home).flatMap(d => [d, real(d)]))) {
      if (contains(dir, p) && !(/\/\.ssh$/.test(dir) && p !== dir && SSH_PUBLIC.test(path.posix.basename(p)))) return true;
    }
    if (protectedLocation(p)) return true;
    // Judge the name below the project root, so a checkout in .../secret-santa/ is not a secret.
    const root = roots.find(r => contains(r, p));
    const shown = root ? path.posix.relative(root, p) : p;
    if (isSecretPath(shown) || CRED_PATH.test(shown)) return true;
  }
  return false;
}

/** `dir` is above a credential directory or a protected root (home, /home, /). */
export function aboveCredentials(dir, home, options) {
  return [...new Set([clean(dir), resolvePhysical(dir, options)])].some(p => credentialDirs(home).some(d => strictlyInside(p, d)) || containsProtected(p));
}

/**
 * A source file with a secret-looking name (`financial-policy.test.mjs`). When the agent spells the
 * name it still counts; when a glob or a directory walk merely includes it, it does not.
 */
export const isCodeFile = target => { const name = target.split('/').at(-1); return !name.startsWith('.') && CODE_EXTENSIONS.some(extension => name.endsWith(`.${extension}`)); };

/** `*.{ts,tsx}` as rg reads it -> ['*.ts', '*.tsx']; at most about 100 patterns. */
export function expandBraces(glob) {
  let list = [glob];
  for (let i = 0; i < 8 && list.length < 100 && list.some(text => /\{[^{}]*\}/.test(text)); i += 1) {
    list = list.flatMap(text => { const found = /\{([^{}]*)\}/.exec(text); return found ? found[1].split(',').map(part => text.slice(0, found.index) + part + text.slice(found.index + found[0].length)) : [text]; });
  }
  return list;
}
/**
 * The glob of an ignore rule as globs without braces and backslashes, or null when it is not certain
 * what rg makes of it (it drops a rule it cannot parse). `\*` becomes `[*]`.
 */
function plainGlobs(text) {
  const bare = text.replace(/\\[^]/g, '');
  if (!/[\\{}]/.test(text)) return [text];
  if (bare.includes('\\') || /\\[\\/]/.test(text) || (bare.includes('[') && text !== bare)) return null;
  if (!/[{}]/.test(bare)) return [text.replace(/\\([^])/g, (_, c) => (/[*?[]/.test(c) ? `[${c}]` : c))];
  // Nested, open or empty groups, `/` in a group, and braces next to brackets or escapes are left alone.
  if (text !== bare || bare.includes('[') || /[{}]/.test(bare.replace(/\{[^{},/]+(?:,[^{},/]+)*\}/g, ''))) return null;
  const globs = expandBraces(text);
  return globs.some(glob => /[{}]/.test(glob) || (glob.includes('**') && !text.includes('**'))) ? null : globs;
}
/**
 * One line of an ignore file, or one rg -g glob -> [{ show, anchored, directory, parts }].
 * literal: the tool (ag) does not read braces and backslashes as rg does.
 */
export function ignoreRules(line, { literal = false } = {}) {
  let text = line.replace(/\r$/, '').replace(/(?<!\\)\s+$/, '');
  // A rule with an empty component (`sub//`) matches nothing in rg.
  if (!text || text.startsWith('#') || text.includes('//')) return [];
  const show = text.startsWith('!');
  if (show) text = text.slice(1);
  const directory = text.endsWith('/');
  const anchored = text.replace(/\/$/, '').includes('/');
  // `(` could start an extended shell pattern, which means something else here.
  if (!text.split('/').some(Boolean) || (!show && text.includes('('))) return [];
  const globs = literal && /[\\{}]/.test(text) ? null : plainGlobs(text);
  // An uncertain rule hides nothing, and an uncertain `!` rule may show everything.
  if (!globs) return show ? [{ show, anchored: false, directory: false, parts: ['*'] }] : [];
  return globs.map(glob => ({ show, anchored, directory, parts: glob.split('/').filter(Boolean) }));
}
/** `name` is relative to the directory of the ignore file. */
export function ruleMatches({ anchored, directory, parts }, name, isDirectory) {
  if (directory && !isDirectory) return false;
  const names = name.split('/');
  if (!anchored) return matches(parts[0], names.at(-1), { dots: true });
  // As in matching `*` against characters: go back only to the last `**`.
  let p = 0, n = 0, star = -1, mark = 0;
  while (n < names.length) {
    if (parts[p] === '**') { if (p === parts.length - 1) return true; star = p; mark = n; p += 1; } else if (p < parts.length && matches(parts[p], names[n], { dots: true })) { p += 1; n += 1; } else if (star >= 0) { mark += 1; n = mark; p = star + 1; } else return false;
  }
  return p === parts.length;
}
const IGNORE_FILES = ['.rgignore', '.ignore', '.gitignore', '.git/info/exclude']; // the first with a matching rule decides
function ignoreScope(dir, parent, names, ag) {
  const files = IGNORE_FILES.map(file => {
    if ((names && !names.has(file.split('/')[0])) || (ag && file === '.rgignore')) return [];
    const full = path.posix.join(dir, file);
    try { return fs.statSync(full).size > 256 * 1024 ? [] : fs.readFileSync(full, 'utf8').split('\n').flatMap(line => ignoreRules(line, { literal: ag })).reverse(); } catch { return []; }
  });
  return { dir, parent, files, repository: names ? names.has('.git') : fs.existsSync(path.posix.join(dir, '.git')) };
}
/**
 * The path of an entry that the rules of the ignore files in `dir` are matched against. For an
 * ignore file above the search root, rg 14 joins only the entry's base name to the root (`quirk`):
 * `config/deep/id_rsa` is not ignored in `rg . config`, because rg looks for `config/id_rsa`.
 */
const ruledName = (dir, full, root, quirk) => path.posix.relative(dir, quirk && strictlyInside(dir, root) ? path.posix.join(root, path.posix.basename(full)) : full);
/** Whether an ignore file above the search root has rules, so that the quirk can matter. */
function ruledAbove(scope) {
  for (let at = scope; at; at = at.parent) if (at.files.some(rules => rules.length)) return true;
  return false;
}
/**
 * rg without options leaves this file or directory out: ignored, or hidden and not re-included.
 * anyGit: the files of git count outside a repository as well (`--no-require-git`).
 */
function rgSkips(scope, full, isDirectory, root, quirky, anyGit) {
  const verdict = quirk => {
    for (let i = 0; i < IGNORE_FILES.length; i += 1) {
      const scopes = [];
      let at = scope;
      for (; at; at = at.parent) { scopes.push(at); if (i >= 2 && at.repository) break; }
      if (i >= 2 && !at && !anyGit) continue; // the files of git count only inside a repository
      for (const { dir, files } of scopes) {
        const name = ruledName(dir, full, root, quirk);
        const rule = files[i].find(candidate => ruleMatches(candidate, name, isDirectory));
        if (rule) return rule.show ? 'show' : 'skip';
      }
    }
    return path.posix.basename(full).startsWith('.') ? 'skip' : 'show';
  };
  // Left out only when the real path and the one rg uses agree; entries of the root have just one.
  return verdict(false) === 'skip' && (!quirky || path.posix.dirname(full) === root || verdict(true) === 'skip');
}
/** A `!` rule of any ignore file in scope matches: some of the files may be switched off (`--no-ignore-vcs`). */
function reincluded(scope, full, isDirectory, root) {
  for (let at = scope; at; at = at.parent) {
    const names = new Set([false, true].map(quirk => ruledName(at.dir, full, root, quirk)));
    if (at.files.some(rules => rules.some(rule => rule.show && [...names].some(name => ruleMatches(rule, name, isDirectory))))) return true;
  }
  return false;
}
/** An `--ignore-file` that cannot be read, or that may re-include files with a `!` rule. */
export function mayReinclude(file) {
  try {
    const stat = fs.statSync(file);
    return !stat.isFile() || stat.size > 256 * 1024 || /^\uFEFF?!/m.test(fs.readFileSync(file, 'utf8'));
  } catch { return true; }
}

/**
 * Look for a secret-named file on disk: 'yes' | 'no' | 'unknown' (stopped early) | 'missing'.
 * skip(relative): a directory not to enter. ignore: 'rules' leaves out what rg does by default,
 * 'hidden' only names that start with a dot and that no `!` rule re-includes.
 * modules: node_modules is walked, as far as the ignore rules allow. ag: the ignore files are those of ag.
 * anyGit: `.gitignore` counts outside a repository too.
 * follow: symlinks are followed. One to a directory is not walked, so the answer is at best 'unknown'.
 */
export function census(dir, { exclude = [], excludeFiles = [], excludeDirs = [], accept, skip, ignore, modules = ignore === 'rules', ag = false, anyGit = false, follow = false, home, maxDepth = Infinity, limits = CENSUS_LIMITS, now = () => performance.now() } = {}) {
  const deadline = now() + limits.maxMs;
  let stat;
  try { stat = fs.statSync(dir); } catch { return 'missing'; }
  if (!stat.isDirectory()) return 'no';
  let top = null;
  if (ignore) {
    const above = [];
    for (let at = path.posix.dirname(dir); ; at = path.posix.dirname(at)) { above.unshift(at); if (at === '/') break; }
    for (const at of dir === '/' ? [] : above) top = ignoreScope(at, top, null, ag);
  }
  const quirky = ruledAbove(top);
  const queue = [['', top]];
  let unwalked = false;
  const depth = name => name.split('/').length; // of an entry; the entries of `dir` itself are at 1
  let entries = 0;
  while (queue.length) {
    const [relative, parent] = queue.pop();
    let names;
    try { names = fs.readdirSync(path.posix.join(dir, relative), { withFileTypes: true }); } catch { continue; }
    const scope = ignore ? ignoreScope(path.posix.join(dir, relative), parent, new Set(names.map(entry => entry.name)), ag) : null;
    const left = (entry, name, directory) => {
      const full = path.posix.join(dir, name);
      if (ignore === 'rules') return rgSkips(scope, full, directory, dir, quirky, anyGit);
      return ignore === 'hidden' && entry.name.startsWith('.') && !reincluded(scope, full, directory, dir);
    };
    for (const entry of names) {
      if ((entries += 1) > limits.maxEntries || (entries % 64 === 0 && now() > deadline)) return 'unknown';
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (exclude.some(pattern => globMatches(pattern, entry.name, { dots: true }) || pattern.replace(/^\.\//, '') === name)) continue;
      let directory = entry.isDirectory();
      let linked = null;
      if (follow && entry.isSymbolicLink()) {
        try { linked = fs.realpathSync(path.posix.join(dir, name)); directory = fs.statSync(linked).isDirectory(); } catch { continue; } // dangling: nothing to print
      }
      if ((directory ? excludeDirs : excludeFiles).some(pattern => globMatches(pattern, entry.name, { dots: true }))) continue;
      if (directory) {
        // For rg the ignore rules decide about node_modules; elsewhere it is never walked.
        if (entry.name === '.git' || (entry.name === 'node_modules' && !modules) || depth(name) >= maxDepth || skip?.(name) || left(entry, name, true)) continue;
        if (linked) unwalked = true; else queue.push([name, scope]);
        continue;
      }
      const holds = ((isSecretPath(name) || CRED_PATH.test(name)) && !isCodeFile(name))
        || (linked && !isCodeFile(linked) && secret(linked, home, { text: path.posix.basename(linked), roots: [dir] }));
      if (holds && (!accept || accept(entry.name, name)) && !left(entry, name, false)) return 'yes';
    }
  }
  return unwalked ? 'unknown' : 'no';
}

/** Reading everything below `dir` reaches a secret: 'yes' | 'no' | 'unknown' | 'missing'. */
export function containsSecret(dir, home, options = {}) {
  if (aboveCredentials(dir, home, options)) return 'yes';
  return census(resolvePhysical(dir, options), options);
}

/** A name pattern aimed at secret files (`.env*`, `*.key`), as opposed to `*.json` or `*`. */
export function targetsSecret(pattern, { nocase = false } = {}) {
  const name = pattern.split('/').at(-1);
  if (!/[*?[]/.test(name)) return isSecretPath(name) || CRED_PATH.test(name);
  return SECRET_NAMES.some(candidate => globMatches(name, candidate, { dots: true, nocase }))
    && !ORDINARY_NAMES.some(candidate => globMatches(name, candidate, { dots: true, nocase }));
}
/** A name pattern that could match a secret file; credentialDir: also ordinary names there. */
export function canMatchSecret(pattern, { nocase = false, credentialDir = false } = {}) {
  // `ke?.pem` matches none of the listed names, but every name it matches is a secret one.
  return [...SECRET_NAMES, ...(credentialDir ? CRED_DIR_NAMES : [])].some(name => globMatches(pattern, name, { dots: true, nocase }))
    || (/\.\w+$/.test(pattern) && !isCodeFile(pattern) && isSecretPath(pattern.replace(/\[[^\]]+\]|[*?]/g, 'x')));
}
// Source, markup and document files, besides CODE_EXTENSIONS: a name that ends like this is not a credential.
const SOURCE_EXTENSION = /\.(md|markdown|mdx|rst|adoc|c|h|cc|cpp|hpp|rs|cs|php|css|scss|less|html|vue|svelte|pyc|snap)$/;
/**
 * No file this name pattern matches can be a secret one. For trees that cannot be inspected, where
 * canMatchSecret() is not enough: `k*` matches no listed name, but it does match key.pem.
 */
export function neverSecret(pattern, { nocase = false } = {}) {
  const last = pattern.split('/').at(-1);
  const name = nocase ? last.toLowerCase() : last;
  if (!/[*?[\\]/.test(name)) return !isSecretPath(name) && !CRED_PATH.test(name);
  const literal = /[^*?[\]\\]*$/.exec(name)[0]; // what follows the last wildcard
  return !name.startsWith('.') && (CODE_EXTENSIONS.some(extension => literal.endsWith(`.${extension}`)) || SOURCE_EXTENSION.test(literal));
}
export const canMatchGit = (pattern, { nocase = false } = {}) => GIT_NAMES.some(name => globMatches(pattern, name, { dots: true, nocase }));

/** Split the literal prefix of a partly unknown path: { dir, partial }. */
export function splitPrefix(prefix, cwd) {
  const at = prefix.lastIndexOf('/');
  const partial = prefix.slice(at + 1);
  const head = at < 0 ? '' : prefix.slice(0, at + 1);
  if (head.startsWith('/')) return { dir: head, partial };
  return { dir: cwd === null ? null : `${cwd}/${head}`, partial };
}

/**
 * Judge a value of which only the start is known, by the directory it has committed to.
 * 'inside' | 'outside' (diverged from every root) | 'unknown' (still above a root).
 */
export function prefixRegion(prefix, { cwd = null, suffix = '', plain = false, roots, scratchRoots, remove = false, links }) {
  const { dir, partial } = splitPrefix(prefix, cwd);
  if (dir === null || /(^|\/)\.\.(\/|$)/.test(suffix)) return 'unknown';
  const base = resolvePhysical(dir, { links });
  const projects = [...roots, ...roots.map(real)];
  const all = [...projects, ...scratchRoots];
  if (!all.some(root => contains(root, base))) return all.some(root => contains(base, root)) ? 'unknown' : 'outside';
  if (gitMetadata(dir, roots, scratchRoots, { links })) return 'git';
  // `rm -rf ./$x`: an empty tail names the root itself, and `.$x` can be `..` or `.git`.
  if (remove && !plain && ((!partial && !suffix && all.includes(base)) || (partial.startsWith('.') && !suffix))) return 'unknown';
  return 'inside';
}

/** Could the unknown rest of a prefix value name a secret file? 'no' | 'unknown'. */
export function prefixSecret(prefix, { cwd = null, suffix = '', home, plain = false, links }) {
  const { dir, partial } = splitPrefix(prefix, cwd);
  if (dir === null) return 'unknown';
  if (aboveCredentials(dir, home, { links })) return 'unknown';
  if (!SECRET_NAMES.some(name => name.startsWith(partial) && (!suffix || suffix.endsWith(name) || name.endsWith(suffix)))) return 'no';
  if (plain && partial) return 'no';
  const found = census(resolvePhysical(dir, { links }));
  return found === 'no' || (found === 'missing' && !partial && suffix && !suffix.startsWith('.e')) ? 'no' : 'unknown';
}
