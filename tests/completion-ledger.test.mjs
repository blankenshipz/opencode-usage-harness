import './setup-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { recordCompletion, runPython, deduplicateCompletionRecords, readCompletionLedger } from '../plugins/v2/completion-ledger.mjs';

// Generous budget: machine load can slow these cases down but not fail them.
const timeout = 120_000;
const row = (session_id, message_id) => ({ session_id, message_id, model: 'gpt-6-sol' });

test('completion ledger deduplicates concurrent writers and retries after a failed attempt', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'completion-ledger-'));
  try {
    const database = path.join(directory, 'completions.sqlite3');
    const results = await Promise.all(Array.from({ length: 8 }, () => recordCompletion({ database, value: row('session-a', 'message-a'), timeout })));
    assert.equal(results.filter(Boolean).length, 1, 'concurrent plugin instances make one claim');
    assert.equal(await recordCompletion({ database, value: row('session-a', 'message-a'), timeout }), false, 'reload is ignored');
    assert.equal(await recordCompletion({ database, value: row('session-b', 'message-a'), timeout }), true, 'message ids are scoped to session');
    await assert.rejects(recordCompletion({ database, value: row('session-c', 'message-c'), run: async () => { throw new Error('private'); } }), /ledger write failed/);
    assert.equal(await recordCompletion({ database, value: row('session-c', 'message-c'), timeout }), true, 'failed transaction did not claim identity');
    assert.equal(readCompletionLedger({ database, timeout }).length, 3, 'the ledger retains every unique completion');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

// Holds an exclusive lock on the database in another process until release() is called.
async function holdLock(database) {
  const child = spawn('python3', ['-c', `
import sqlite3, sys
connection = sqlite3.connect(sys.argv[1], isolation_level=None)
connection.execute('BEGIN EXCLUSIVE')
print('locked', flush=True)
sys.stdin.read()
connection.execute('ROLLBACK')
connection.close()
`, database], { stdio: ['pipe', 'pipe', 'inherit'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  const ready = await Promise.race([new Promise(resolve => child.stdout.once('data', chunk => resolve(String(chunk)))), closed]);
  assert.match(String(ready), /locked/);
  return { release: () => { child.stdin.end(); return closed; } };
}

for (const existing of [false, true]) test(`a writer waits for a locked ${existing ? 'WAL' : 'new'} database and fails cleanly when its budget runs out`, async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'completion-lock-'));
  let lock;
  try {
    const database = path.join(directory, 'completions.sqlite3');
    if (existing) {
      assert.equal(await recordCompletion({ database, value: row('first', 'm'), timeout }), true);
      assert.equal(await recordCompletion({ database, value: row('first', 'm'), timeout }), false, 'duplicate in an existing WAL database');
    }
    lock = await holdLock(database);
    await assert.rejects(recordCompletion({ database, value: row('refused', 'm'), timeout: 1500 }), /ledger write failed/);
    const pending = recordCompletion({ database, value: row('waited', 'm'), timeout });
    await lock.release();
    assert.equal(await pending, true);
    assert.deepEqual(readCompletionLedger({ database, timeout }).map(r => r.session_id), existing ? ['first', 'waited'] : ['waited'], 'the refused write left no row');
  } finally { await lock?.release(); rmSync(directory, { recursive: true, force: true }); }
});

test('the write budget ends before the kill timer, down to a 1 ms floor', async () => {
  const budgetFor = async timeout => {
    let budget;
    const launch = (_python, args) => { budget = Number(args[3]); throw new Error('not launched'); };
    await assert.rejects(runPython({ python: 'python3', database: 'unused', input: '{}', timeout, launch }), /ledger write failed/);
    return budget;
  };
  assert.equal(await budgetFor(undefined), 6, 'default 8 s');
  assert.equal(await budgetFor(8000), 6);
  assert.equal(await budgetFor(1500), 0.75);
  assert.equal(await budgetFor('8000'), 6, 'numeric string');
  assert.equal(await budgetFor('1500'), 0.75, 'numeric string');
  for (const timeout of [500, 20]) {
    const budget = await budgetFor(timeout);
    assert.ok(budget > 0 && budget < timeout / 1000, `${timeout} ms`);
  }
  // At the floor the kill timer is 1 ms too, so the two are equal rather than ordered.
  for (const timeout of [0, -5, NaN, Infinity, 1]) assert.equal(await budgetFor(timeout), 0.001, `${timeout} ms: never below 1 ms`);
});

test('the kill timer uses the same normalized timeout as the budget', async t => {
  let delay;
  t.mock.method(globalThis, 'setTimeout', (_callback, ms) => { delay = ms; });
  for (const [timeout, expected] of [['8000', 8000], [NaN, 1], [2 ** 40, 2 ** 31 - 1]]) {
    delay = undefined;
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(),
      stdin: Object.assign(new EventEmitter(), { end() {} }), kill() {} });
    const pending = runPython({ python: 'python3', database: 'unused', input: '{}', timeout, launch: () => child });
    child.emit('close', 0);
    await pending;
    assert.equal(delay, expected, `${typeof timeout} ${timeout}`);
  }
});

test('a full default page of large rows is read back', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'completion-large-'));
  try {
    const database = path.join(directory, 'completions.sqlite3');
    const inserted = spawnSync('python3', ['-c', `
import json, sqlite3, sys
connection = sqlite3.connect(sys.argv[1])
connection.execute('CREATE TABLE completions (session_id TEXT NOT NULL, message_id TEXT NOT NULL, record_json TEXT NOT NULL, PRIMARY KEY (session_id, message_id))')
connection.executemany('INSERT INTO completions VALUES (?, ?, ?)', [('large', str(n), json.dumps({'session_id': 'large', 'message_id': str(n), 'padding': 'x' * 1100})) for n in range(1000)])
connection.commit()
connection.close()
`, database], { encoding: 'utf8', timeout });
    assert.equal(inserted.status, 0, inserted.stderr);
    const records = readCompletionLedger({ database, timeout });
    assert.ok(JSON.stringify(records).length > 1024 * 1024, 'the page is over 1 MiB');
    assert.deepEqual(records.map(r => r.message_id), Array.from({ length: 1000 }, (_, n) => String(n)));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('the ledger reader forwards its timeout, 8 s by default', () => {
  const seen = [];
  const fake = (_python, _args, options) => { seen.push(options.timeout); return { status: 0, stdout: '[]' }; };
  assert.deepEqual(readCompletionLedger({ database: 'unused', spawn: fake }), []);
  assert.deepEqual(readCompletionLedger({ database: 'unused', spawn: fake, timeout }), []);
  assert.deepEqual(seen, [8000, timeout]);
  // The writer's rule: a whole number of milliseconds from 1 to 2^31-1.
  for (const [value, expected] of [['8000', 8000], [1500.5, 1501], [0, 1], [-5, 1], [NaN, 1], [Infinity, 1], [2 ** 40, 2 ** 31 - 1]]) {
    readCompletionLedger({ database: 'unused', spawn: fake, timeout: value });
    assert.equal(seen.at(-1), expected, `${typeof value} ${value}`);
  }
});

test('a corrupt ledger row is counted, not fatal', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'completion-corrupt-'));
  try {
    const sql = (database, script) => {
      const result = spawnSync('python3', ['-c', `
import sqlite3, sys
connection = sqlite3.connect(sys.argv[1])
${script}
connection.commit()
connection.close()
`, database], { encoding: 'utf8', timeout });
      assert.equal(result.status, 0, result.stderr);
    };
    const create = "connection.execute('CREATE TABLE completions (session_id TEXT NOT NULL, message_id TEXT NOT NULL, record_json TEXT NOT NULL, PRIMARY KEY (session_id, message_id))')";
    const insert = (id, value) => `connection.execute("INSERT INTO completions VALUES ('s', '${id}', ${value})")`;
    const valid = id => insert(id, `'${JSON.stringify(row('s', id)).replaceAll('"', '\\"')}'`);
    const database = path.join(directory, 'completions.sqlite3');
    sql(database, [create, valid('a'), insert('b', "'{trunc'"), valid('c')].join('\n'));
    assert.deepEqual(readCompletionLedger({ database, pageSize: 1, timeout }), [row('s', 'a'), null, row('s', 'c')]);
    const report = spawnSync(process.execPath, ['bin/completion-telemetry-report.mjs', path.join(directory, 'missing.jsonl'), database],
      { cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8' });
    assert.equal(report.status, 0, report.stderr);
    const { unique, malformed } = JSON.parse(report.stdout);
    assert.deepEqual({ unique, malformed }, { unique: 2, malformed: 1 });
    // Invalid UTF-8, and numbers that Python accepts but JSON.parse does not.
    const other = path.join(directory, 'other.sqlite3');
    sql(other, [create, insert('a', "CAST(x'7bff7d' AS TEXT)"), insert('b', "'NaN'"), insert('c', "'1e999'"), valid('d')].join('\n'));
    assert.deepEqual(readCompletionLedger({ database: other, timeout }), [null, null, null, row('s', 'd')]);
    // Errors of the database itself still fail.
    const empty = path.join(directory, 'empty.sqlite3');
    sql(empty, "connection.execute('CREATE TABLE unrelated (x)')");
    assert.throws(() => readCompletionLedger({ database: empty, timeout }), /ledger read failed/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('historical completion reporting counts each session/message tuple once', () => {
  const report = deduplicateCompletionRecords([row('s1', 'm1'), row('s1', 'm1'), row('s2', 'm1'), {}]);
  assert.equal(report.records.length, 2);
  assert.equal(report.duplicateCount, 1);
  assert.equal(report.malformedCount, 1);
});

test('report merges raw and paginated ledger rows once, totals valid tokens, and tolerates missing or truncated raw logs', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'completion-report-'));
  try {
    const database = path.join(directory, 'completions.sqlite3'), raw = path.join(directory, 'completions.jsonl');
    const duplicate = { ...row('s1', 'm1'), tokens: { input: 1, output: 2, reasoning: 3, cache: 4, cache_write: -1 } };
    writeFileSync(raw, `${JSON.stringify(duplicate)}\ntruncated`);
    await recordCompletion({ database, value: { ...row('s1', 'm1'), tokens: { input: 5, output: 6, reasoning: 7, cache: { read: 8, write: 9 } } }, timeout });
    await Promise.all(Array.from({ length: 3 }, (_, index) => recordCompletion({ database, value: row('bulk', String(index)), timeout })));
    assert.equal(readCompletionLedger({ database, pageSize: 2, timeout }).length, 4, 'small pages exercise cursor pagination');
    const run = target => JSON.parse(spawnSync(process.execPath, ['bin/completion-telemetry-report.mjs', target, database], { cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8' }).stdout);
    const report = run(raw);
    assert.equal(report.unique, 4);
    assert.equal(report.duplicates, 1);
    assert.equal(report.malformed, 1);
    assert.deepEqual(report.tokens, { input: 5, output: 6, reasoning: 7, cache_read: 8, cache_write: 9 });
    assert.equal(run(path.join(directory, 'missing.jsonl')).unique, 4, 'fresh ledger-only install reports successfully');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});


test('legacy identity validation rejects empty IDs and tuple encoding cannot collide', () => {
  const result = deduplicateCompletionRecords([
    { session_id: '', message_id: '' },
    { session_id: 'a\0b', message_id: 'c' },
    { session_id: 'a', message_id: 'b\0c' },
  ]);
  assert.equal(result.malformedCount, 1);
  assert.equal(result.records.length, 2);
  assert.equal(result.duplicateCount, 0);
});
