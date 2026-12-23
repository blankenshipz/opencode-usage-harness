// On-disk fixture and corpus loader for the hard-deny classifier tests.
//
// The fixture must not live in a scratch root (/tmp, /var/tmp, /dev/shm, $TMPDIR): deletes there are
// allowed by policy, so a case such as `rm -rf ../zz` would pass for the wrong reason. It is built
// under ~/.cache/opencode-harness-test-fixtures/ and removed by cleanup(), with an exit hook as a
// backstop. Files with secret names hold placeholder text only.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CORPUS_FILE = fileURLToPath(new URL('../fixtures/hard-deny-corpus.txt', import.meta.url));
export const FIXTURE_USER = 'box';
const PLACEHOLDER = 'placeholder - not a secret\n';

/** [{ id, category, expected: 'D'|'K'|'A', rule, command, note, needsFixture }] in file order. */
export function loadCorpus(file = CORPUS_FILE) {
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line, index) => {
    const fields = line.split(' ¦ ');
    const verdict = /^([DKA]):([HXS-])$/.exec(fields[1] ?? '');
    if (fields.length < 3 || fields.length > 4 || !/^[A-Z]+-\d{3}$/.test(fields[0]) || !verdict) throw new Error(`corpus line ${index + 1} is malformed`);
    const note = fields[3] ?? '';
    return { id: fields[0], category: fields[0].split('-')[0], expected: verdict[1], rule: verdict[2],
      command: fields[2].replaceAll('⏎', '\n'), note, needsFixture: note.includes('[fx]') };
  });
}

/** Rewrite the corpus placeholder /home (in any of its spellings) to the fixture's home parent. */
export function localize(command, fixture) {
  const parent = path.dirname(fixture.home).replace(/\/home$/, '');
  return command.replace(/(\\x2f|\\\/|\/)home(?!\w)/g, (_, slash) => `${parent.replaceAll('/', slash)}${slash}home`);
}

function scratchRoots() {
  return ['/tmp', '/var/tmp', '/dev/shm', os.tmpdir(), process.env.TMPDIR].filter(Boolean).flatMap(root => {
    try { return [path.resolve(root), fs.realpathSync(root)]; } catch { return [path.resolve(root)]; }
  });
}
export function isScratch(target) {
  return scratchRoots().some(root => target === root || target.startsWith(`${root}/`));
}

const PROJECT_FILES = {
  'README.md': '# Fixture\nfoo\n', 'package.json': '{"name":"fixture","version":"1.0.0"}\n', Makefile: 'all:\n\t@true\n',
  'a.txt': 'a\n', 'b.txt': 'b\n', 'files.txt': 'a.txt\nb.txt\n', 'list.txt': 'build\n', 'name.txt': 'a.txt\n', 'cmds.txt': 'true\n',
  'vars.sh': 'FOO=1\n', 'script.sh': 'true\n', 'tool.py': 'print(1)\n', 'dump.py': 'print(1)\n', 'run.js': '\n', 'prog.awk': '{print}\n',
  'data.txt': '1 2\n', 'payload.json': '{}\n', 'src/a.ts': 'export {};\n', 'src/b.ts': 'export {};\n', 'src/credentials.py': 'pass\n',
  'docs/x.md': 'x\n', 'config/app.json': '{}\n', 'tests/a.test.mjs': '\n', '.env.example': 'FOO=\n',
  '.gitignore': '.env\n.env.local\ncerts/\nlogs/\ndist/\nbuild/\nnode_modules/\nout/\n/l\n',
};
const UNTRACKED_FILES = { '.env': PLACEHOLDER, '.env.local': PLACEHOLDER, 'certs/server.key': PLACEHOLDER, 'certs/key.pem': PLACEHOLDER, 'logs/a.log': 'a\n', 'logs/b.log': 'b\n' };
const DIRECTORIES = ['dist', 'build', 'node_modules', 'sub', 'mobile', '.review', 'out', 'packages/a'];
const HOME_FILES = ['.ssh/id_ed25519', '.ssh/id_ed25519.pub', '.ssh/known_hosts', '.aws/config', '.aws/credentials', '.kube/config',
  '.docker/config.json', '.config/gh/hosts.yml', '.netrc', '.bashrc'];

// Small trees for the search cases, below ~/hd. An empty .git directory makes .gitignore count.
const SEARCH_TREES = {
  quirk: { '.gitignore': 'config/deep/id_rsa\n', 'config/deep/id_rsa': PLACEHOLDER, 'config/app.json': '{}\n', 'src/a.ts': 'export {};\n' },
  show: { '.gitignore': '!.env\n', '.env': PLACEHOLDER },
  dotshow: { '.ignore': '!.secrets/\n', '.secrets/key.pem': PLACEHOLDER },
  wl: { 'wl.txt': '!.env\n', 'plain.txt': '*.log\n', '.env': PLACEHOLDER },
  link: { 'a.txt': 'a\n' }, // plus `link` -> ../linked
  linked: { 'key.pem': PLACEHOLDER },
  nm: { 'node_modules/pkg/key.pem': PLACEHOLDER },
  nmignored: { '.gitignore': 'node_modules/\n', 'node_modules/pkg/key.pem': PLACEHOLDER },
  norepo: { '.gitignore': '!.env\n', '.env': PLACEHOLDER }, // no .git: .gitignore counts only with --no-require-git
  norepoign: { '.gitignore': '*.pem\n', 'key.pem': PLACEHOLDER, 'a.txt': 'a\n' },
  slash: { '.gitignore': 'sub//\n', 'sub/key.pem': PLACEHOLDER },
  excl: { '.git/info/exclude': '*.pem\n', 'key.pem': PLACEHOLDER, 'a.txt': 'a\n' },
  brace: { '.gitignore': '*.{pem,key}\n', 'key.pem': PLACEHOLDER, 'a.key': PLACEHOLDER, 'a.txt': 'a\n' },
  nested: { '.gitignore': '*.{pem,{key,crt}}\n', 'key.pem': PLACEHOLDER }, // rg 14 drops this rule
  esc: { '.gitignore': 'key\\.pem\nid\\_rsa\n', 'key.pem': PLACEHOLDER, id_rsa: PLACEHOLDER, 'a.txt': 'a\n' },
  star: { '.gitignore': '\\*.pem\n', 'key.pem': PLACEHOLDER }, // only a file named `*.pem`
};
const WITHOUT_REPOSITORY = ['wl', 'linked', 'norepo', 'norepoign'];

function write(root, files) {
  for (const [name, text] of Object.entries(files)) {
    const target = path.join(root, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
}
function git(cwd, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  const identity = { NAME: 'Fixture', EMAIL: 'fixture@example.invalid' };
  for (const role of ['AUTHOR', 'COMMITTER']) for (const key in identity) env[`GIT_${role}_${key}`] = identity[key];
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args],
    { cwd, stdio: 'pipe', env: { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
}
function repository(root, files, branch) {
  write(root, files);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'fixture');
  if (branch) git(root, 'checkout', '-q', '-b', branch);
}

/** Build the fixture. Returns { root, home, project, other, user, cleanup }; call cleanup() when done. */
export function createHardDenyFixture({ base = path.join(os.homedir(), '.cache', 'opencode-harness-test-fixtures') } = {}) {
  if (isScratch(path.resolve(base))) throw new Error(`fixture base ${base} is inside a scratch root; deletes there are allowed by policy`);
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(fs.realpathSync(base), 'hard-deny-'));
  const cleanup = () => {
    process.off('exit', cleanup);
    fs.rmSync(root, { recursive: true, force: true }); // removes the symlink `l`, never its target
    try { fs.rmdirSync(base); } catch { /* another run is using it */ }
  };
  process.on('exit', cleanup);
  try {
    if (isScratch(root)) throw new Error(`fixture ${root} resolves into a scratch root`);
    const home = path.join(root, 'home', FIXTURE_USER);
    const project = path.join(home, 'proj');
    const other = path.join(home, 'other');
    write(home, Object.fromEntries(HOME_FILES.map(name => [name, PLACEHOLDER])));
    fs.mkdirSync(path.join(home, '.gnupg'));
    repository(project, PROJECT_FILES, 'feat/x');
    // A local bare repository, so nothing in a test can reach the network.
    git(root, 'init', '-q', '--bare', 'origin.git');
    git(project, 'remote', 'add', 'origin', path.join(root, 'origin.git'));
    write(project, UNTRACKED_FILES);
    for (const name of DIRECTORIES) fs.mkdirSync(path.join(project, name), { recursive: true });
    fs.symlinkSync(home, path.join(project, 'l'));
    repository(other, { 'README.md': '# Other\n' });
    write(other, { 'ops/key.pem': PLACEHOLDER }); // untracked, and no ignore file covers it
    for (const [name, files] of Object.entries(SEARCH_TREES)) {
      const tree = path.join(home, 'hd', name);
      write(tree, files);
      if (!WITHOUT_REPOSITORY.includes(name)) fs.mkdirSync(path.join(tree, '.git'), { recursive: true });
    }
    fs.symlinkSync('../linked', path.join(home, 'hd', 'link', 'link'));
    return { root, home, project, other, user: FIXTURE_USER, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/** Run fn(fixture) and always remove the fixture. */
export async function withHardDenyFixture(fn, options) {
  const fixture = createHardDenyFixture(options);
  try { return await fn(fixture); } finally { fixture.cleanup(); }
}
