import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

// SQLite is the completion source of truth.  A unique key is necessary here
// because the event stream is process-global and more than one loaded plugin
// can observe the same ended step.
// Contention: every statement waits for a locked database for what is left of the budget (argv[2],
// seconds). SQLite can also report "locked" without waiting, for example while two processes switch a
// new database to WAL, so the whole attempt is retried until the budget is spent.
const writer = String.raw`
import json, os, sqlite3, sys, time
os.umask(0o077)
database = sys.argv[1]
budget = float(sys.argv[2])
record = json.load(sys.stdin)
deadline = time.monotonic() + budget
connection = sqlite3.connect(database, timeout=budget, isolation_level=None)

def wait_for_remaining_budget():
    connection.execute('PRAGMA busy_timeout=%d' % max(1, int((deadline - time.monotonic()) * 1000)))

def write():
    wait_for_remaining_budget()
    if connection.execute('PRAGMA journal_mode').fetchone()[0].lower() != 'wal':
        connection.execute('PRAGMA journal_mode=WAL').fetchone()
    wait_for_remaining_budget()
    connection.execute('BEGIN IMMEDIATE')
    connection.execute('CREATE TABLE IF NOT EXISTS completions (session_id TEXT NOT NULL, message_id TEXT NOT NULL, record_json TEXT NOT NULL, PRIMARY KEY (session_id, message_id))')
    cursor = connection.execute('INSERT OR IGNORE INTO completions (session_id, message_id, record_json) VALUES (?, ?, ?)', (record['session_id'], record['message_id'], json.dumps(record, separators=(',', ':'))))
    inserted = cursor.rowcount == 1
    connection.execute('COMMIT')
    return inserted

try:
    while True:
        try:
            inserted = write()
            break
        except sqlite3.OperationalError as error:
            if connection.in_transaction:
                connection.execute('ROLLBACK')
            message = str(error).lower()
            if not ('locked' in message or 'busy' in message) or time.monotonic() + 0.05 >= deadline:
                raise
            time.sleep(0.05)
    os.chmod(database, 0o600)
    print(json.dumps({'inserted': inserted}))
finally:
    connection.close()
`;

// Prints [[rowid, record], ...]. A row whose record is not valid JSON becomes null, so one corrupt row does
// not hide the rest; the caller counts it as malformed. Text is read as bytes because sqlite3 would raise
// for the whole query on invalid UTF-8, and NaN/Infinity are refused because JSON.parse rejects them.
const reader = String.raw`
import json, os, sqlite3, sys, urllib.parse

def decode(text):
    try:
        return json.dumps(json.loads(text), allow_nan=False)
    except (ValueError, TypeError, RecursionError):
        return 'null'

uri = 'file:' + urllib.parse.quote(os.path.abspath(sys.argv[1])) + '?mode=ro'
connection = sqlite3.connect(uri, uri=True)
connection.text_factory = bytes
rows = connection.execute('SELECT rowid, record_json FROM completions WHERE rowid>? ORDER BY rowid LIMIT ?', (int(sys.argv[2]), int(sys.argv[3])))
print('[' + ','.join('[%d,%s]' % (rowid, decode(text)) for rowid, text in rows) + ']')
connection.close()
`;

// Whole milliseconds, at least 1 and at most 2^31-1. Never zero, negative or NaN: sqlite3.connect() must not
// get such a budget, and spawnSync takes 0 as "no limit". Never a fraction, which spawnSync rejects, nor
// more than the maximum, because Node turns a longer timer delay into 1 ms.
function normalizeTimeout(value) {
  const requested = Number(value);
  return Number.isFinite(requested) && requested > 0 ? Math.min(Math.ceil(requested), 2 ** 31 - 1) : 1;
}

const cleanEnvironment = env => Object.fromEntries(['HOME', 'PATH', 'LANG'].flatMap(name =>
  env[name] === undefined ? [] : [[name, env[name]]]));

export function runPython({ python, database, input, timeout = 8000, maxOutput = 4096, env = process.env, launch = spawn }) {
  return new Promise((resolve, reject) => {
    // Two seconds of the kill timer (half of a short one) are left for interpreter start-up and exit.
    // Both come from one normalized limit. The budget ends before the kill timer, except at the 1 ms floor,
    // where they can be equal.
    const limit = normalizeTimeout(timeout);
    const budget = Math.max(0.001, (limit - Math.min(2000, limit / 2)) / 1000);
    let child;
    try { child = launch(python, ['-c', writer, database, String(budget)], { env: cleanEnvironment(env), stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch { reject(new Error('completion telemetry ledger write failed')); return; }
    let stdout = '', stderr = '', settled = false;
    const finish = error => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve(stdout); };
    const collect = target => chunk => {
      target.value += chunk;
      if (target.value.length > maxOutput) { child.kill(); finish(new Error('completion telemetry ledger write failed')); }
    };
    const out = { value: stdout }, err = { value: stderr };
    child.stdout.on('data', collect(out)); child.stderr.on('data', collect(err));
    child.once('error', () => finish(new Error('completion telemetry ledger write failed')));
    child.once('close', status => { stdout = out.value; stderr = err.value; finish(status === 0 ? null : new Error('completion telemetry ledger write failed')); });
    const timer = setTimeout(() => { child.kill(); finish(new Error('completion telemetry ledger write failed')); }, limit);
    child.stdin.once('error', () => finish(new Error('completion telemetry ledger write failed')));
    child.stdin.end(input);
  });
}

export async function recordCompletion({ database, value, python = 'python3', timeout, env, run = runPython }) {
  if (!value || typeof value.session_id !== 'string' || !value.session_id ||
      typeof value.message_id !== 'string' || !value.message_id)
    throw new Error('completion telemetry requires non-empty session_id and message_id');
  mkdirSync(path.dirname(database), { recursive: true, mode: 0o700 });
  let stdout;
  try { stdout = await run({ python, database, input: JSON.stringify(value), timeout, env }); }
  catch { throw new Error('completion telemetry ledger write failed'); }
  try {
    const output = JSON.parse(stdout);
    if (typeof output.inserted !== 'boolean') throw new Error('invalid result');
    return output.inserted;
  } catch { throw new Error('completion telemetry ledger write failed'); }
}

export function deduplicateCompletionRecords(records) {
  const unique = new Map();
  let malformed = 0;
  for (const record of records) {
    if (!record || typeof record.session_id !== 'string' || !record.session_id || typeof record.message_id !== 'string' || !record.message_id) {
      malformed++;
      continue;
    }
    unique.set(JSON.stringify([record.session_id, record.message_id]), record);
  }
  return { records: [...unique.values()], duplicateCount: records.length - malformed - unique.size, malformedCount: malformed };
}

export function readCompletionLedger({ database, python = 'python3', spawn = spawnSync, pageSize = 1000, timeout = 8000 }) {
  const records = [];
  let cursor = 0;
  while (true) {
    const result = spawn(python, ['-c', reader, database, String(cursor), String(pageSize)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      env: cleanEnvironment(process.env), timeout: normalizeTimeout(timeout), maxBuffer: 64 * 1024 * 1024 });
    if (result.error || result.status !== 0) throw new Error('completion telemetry ledger read failed');
    let page;
    try { page = JSON.parse(result.stdout); }
    catch { throw new Error('completion telemetry ledger read failed'); }
    if (!Array.isArray(page) || page.some(row => !Array.isArray(row) || !Number.isInteger(row[0])))
      throw new Error('completion telemetry ledger read failed');
    records.push(...page.map(row => row[1]));
    if (page.length < pageSize) return records;
    cursor = page.at(-1)[0];
  }
}
