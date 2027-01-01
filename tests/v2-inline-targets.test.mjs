// Inline Python and Node programs (0.4.19): a string the program only searches for or writes as text
// is not a delete target; every real change and every doubt is judged as before. Both engines.
import './setup-isolation.mjs';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { hardDenyCheck } from '../plugins/v2/full-auto.mjs';
import { changeTargets } from '../plugins/v2/hard-deny/inline-targets.mjs';

// Not below the temp directory, which is scratch space: `../outside` must be outside. Nothing is created.
const home = '/home/inline-targets-none', directory = `${home}/work/proj`;
const savedEngine = process.env.HARNESS_HARD_DENY_ENGINE;
after(() => {
  if (savedEngine === undefined) delete process.env.HARNESS_HARD_DENY_ENGINE; else process.env.HARNESS_HARD_DENY_ENGINE = savedEngine;
});
const limits = { maxMs: 20_000, evaluateMs: 10_000, censusMs: 5_000 };
const python = code => `python3 - <<'PY'\n${code}\nPY`;
const node = code => `node - <<'JS'\n${code}\nJS`;
const rules = (command, engine) => {
  process.env.HARNESS_HARD_DENY_ENGINE = engine;
  return hardDenyCheck(command, directory, { directory, roots: [directory] }, { home, limits }).map(entry => entry.rule);
};
const check = (commands, verdict, engines = ['v2', 'legacy']) => {
  for (const engine of engines) for (const command of commands) verdict(rules(command, engine), `${engine}: ${command}`);
};

const ALLOWED_PYTHON = [
  // A check script that also writes its report.
  'html = open("dist/index.html").read()\nprint("/refinish" in html, html.count("../components/Hero"))\nopen("report.txt", "w").write("done")',
  // Routes and imports in a list, and a class name that reads like a file operation.
  'text = open("src/page.tsx").read()\nfor needle in ["/refinish", "../components/Hero", "../../lib/x"]:\n    print(needle, needle in text, \'className="truncate"\' in text)',
  // An edit of TSX content: the replaced strings are text, the file is in the project.
  'from pathlib import Path\np = Path("src/page.tsx")\ns = p.read_text()\ns = s.replace("../components/Old", "../components/New")\nassert "/refinish" in s, "route missing"\np.write_text(s)',
  'import re\np = "src/page.tsx"\ns = open(p).read()\ns = re.sub(r"/refinish\\b", "/restore", s)\nwith open(p, "w") as f:\n    f.write(s)',
];
const ALLOWED_NODE = [
  'const fs = require("fs");\nconst s = fs.readFileSync("src/page.tsx", "utf8");\nconsole.log(s.includes("/refinish"), /from "\\/refinish"/.test(s));\nfs.writeFileSync("src/page.tsx", s.replace("../../components/Old", "../../components/New"));',
  'import fs from "node:fs";\nconst s = fs.readFileSync("src/page.tsx", "utf8");\nif (!s.includes("/refinish")) process.exit(1);\nconst hits = ["/refinish", "../../lib/x"].filter(x => s.includes(x));\nfs.writeFileSync("hits.json", JSON.stringify(hits));',
];
test('routes, imports and markup the program only inspects or writes as text are not delete targets', () => {
  check([...ALLOWED_PYTHON.map(python), ...ALLOWED_NODE.map(node)], (found, label) => assert.deepEqual(found, [], label));
  assert.deepEqual(changeTargets(ALLOWED_PYTHON[2], 'python'), ['src/page.tsx']);
  assert.deepEqual(changeTargets(ALLOWED_PYTHON[1], 'python'), []);
  assert.deepEqual(changeTargets(ALLOWED_NODE[0], 'js'), ['src/page.tsx']);
});

const S = 'html = open("a.html").read()\nprint("/refinish" in html)\n'; // the allowed shape in front of a real change
const J = 'const fs = require("fs"); const s = fs.readFileSync("a.html", "utf8"); console.log(s.includes("/refinish"));\n';
test('real changes outside the project are still denied', () => {
  check([
    'import shutil; shutil.rmtree("/etc")', 'import os; os.unlink("../outside")', 'import os; os.remove("/etc/hosts")',
    `import shutil\n${S}shutil.rmtree("/etc")`, `import os\n${S}os.rename("a.html", "../outside")`, `${S}open("/etc/x", "w").write(html)`, `import shutil\n${S}shutil.rmtree("..")`, 'import shutil; shutil.rmtree("..")', `import os\n${S}os.remove("../a file")`,
    `from pathlib import Path\n${S}Path("../outside").unlink()`, `from pathlib import Path\n${S}p = Path("/etc/x")\np.write_text(html)`, `import shutil\n${S}t = "../outside"\nshutil.rmtree(t, ignore_errors=True)`,
  ].map(python).concat([
    'require("fs").rmSync("../outside")', 'require("fs").rmSync("/etc", { recursive: true, force: true })', `${J}fs.unlinkSync("../outside")`, `${J}fs.renameSync("a.html", "/etc/x")`, `${J}const t = "/etc/x"; fs.writeFileSync(t, s);`,
  ].map(node)), (found, label) => assert.ok(found.includes('delete'), label));
});
test('a write mode given by name counts', () => {
  // v2 only: the legacy engine has never recognized mode=.
  check([`${S}open("../outside", mode="w")`, 'open("/etc/x", mode="w")'].map(python), (found, label) => assert.ok(found.includes('delete'), label), ['v2']);
});
test('a target the program hides is not taken for text', () => {
  const python3 = [
    `import os\n${S}rm = os.remove\nrm("/etc/x")\nos.unlink("a")`, `import os\n${S}for f in ["/etc/x"]:\n    os.remove(f)`, `from os import unlink as u\n${S}u("/etc/x")`,
    `import os as o\n${S}open("a", "w")\no.replace("a", "/etc/x")`, `from pathlib import Path\n${S}list(map(Path.unlink, [Path("/etc/x")]))`, `from pathlib import Path\n${S}p = Path("a")\nfor p in [Path("/etc/x")]:\n    p.unlink()`,
    `from pathlib import Path\n${S}Path("a").write_text("x")\nPath("a").replace("/etc/x")`, `from pathlib import Path\n${S}open("a", "w")\nPath.replace(Path("a"), "/etc/x")`, `import os\n${S}getattr(os, "unlink")("/etc/x")`,
    `import sys, os\n${S}open("a", "w")\nsys.modules["os"].replace("a", "/etc/x")`, `import os\n${S}print(f"{os.remove('/etc/x')}")`, `${S}list(map(open, ["/etc/x"], ["w"]))\nopen("a", "w")`, `import os\n${S}p = "a"\np = "/etc/x"\nos.remove(p)`,
  ];
  const js = [
    `${J}fs["rmSync"]("/etc/x"); fs.writeFileSync("a", "b");`, `const { rmSync } = require("fs"); ${J}rmSync("/etc/x");`, `const f = require("fs"); ${J}f.rmSync("/etc/x");`, `${J}["/etc/x"].forEach(x => fs.rmSync(x));`, `${J}["/etc/x"].forEach(fs.rmSync);`,
    `${J}let p = "a"; p = "/etc/x"; fs.rmSync(p);`, `${J}((p) => fs.rmSync(p))("/etc/x");`, `${J}fs.writeFileSync("a", \`\${fs.rmSync("/etc/x")}\`);`,
  ];
  for (const code of python3) assert.equal(changeTargets(code, 'python'), undefined, code);
  for (const code of js) assert.equal(changeTargets(code, 'js'), undefined, code);
  check([...python3.map(python), ...js.map(node)], (found, label) => assert.ok(found.length, label), ['v2']);
});
test('doubtful programs have no proven targets', () => {
  for (const code of ['open("a" "/../../x", "w")', 'open("a", **{"mode": "w"})', 'open(file="/etc/x", mode="w")', 'open("\\x2fetc/x", "w")', 'import os\nos.chdir("/etc")\nos.remove("x")', 'import os\nos.remove("x", dir_fd=3)',
    'from pathlib import Path\n(Path("a") / "../../x").unlink()', 'from pathlib import Path\nPath("a").parent.unlink()', 'open("a', 'print = 1\nopen("a", "w")', '\uFF4Fs.remove("/etc/x")', 'import subprocess\nsubprocess.run(["rm", "/etc/x"])'])
    assert.equal(changeTargets(code, 'python'), undefined, code);
  for (const code of ['const p = "a"\n.concat("/../../x"); fs.rmSync(p)', '[1].map(["x"].map(Function)[0])', 'process.chdir("/etc"); fs.rmSync("x")', 's["at"]["constructor"]', 'a / b', 'fs?.rmSync("/etc/x")', 'fs\\u002ermSync("/etc/x")'])
    assert.equal(changeTargets(code, 'js'), undefined, code);
  assert.equal(changeTargets('File.delete("/etc/x")', undefined), undefined);
  assert.equal(changeTargets(`open("a", "w")\n${'#'.repeat(20_001)}`, 'python'), undefined);
});
test('reading secrets from inline code is still denied, also in the allowed shape', () => {
  check([
    `${S}open("report.txt", "w").write(open("~/.ssh/id_rsa").read())`, `${S}print(open(".credentials.json").read())`, `from pathlib import Path\n${S}Path("out.txt").write_text(Path("${home}/.ssh/id_ed25519").read_text())`,
  ].map(python).concat([`${J}fs.writeFileSync("o", fs.readFileSync("${home}/.ssh/id_rsa", "utf8"));`, `${J}console.log(fs.readFileSync(".credentials.json", "utf8"));`].map(node)),
  (found, label) => assert.ok(found.includes('secret'), label), ['v2']);
});
