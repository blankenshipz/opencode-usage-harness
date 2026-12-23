// 0.4.7: hard denies write workrelay 0.6.0 deny records to the park log (Fable dec6 M3).
import './setup-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDenyLogger, denyIDFor, denyRecord, noteSession, parentSessionFor } from '../plugins/v2/deny-records.mjs';
import { installShellGuard } from '../plugins/v2/shell-guard.mjs';
import { installAutoPermission } from '../plugins/v2/auto-permission.mjs';
import { createParkMonitor, parkLogger } from '../plugins/v2/park-yield.mjs';
import { loadFullAutoProjects } from '../plugins/v2/full-auto.mjs';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'deny-records-')));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const P = path.join(tmp, 'proj');
fs.mkdirSync(P);
const choices = path.join(tmp, 'configure-choices.json');
fs.writeFileSync(choices, JSON.stringify({ shell_policy: 'permissive', full_auto_projects: [{ directory: P, data_dirs: [] }] }));
const PROJECTS = () => loadFullAutoProjects({ choicesPath: choices });
const settle = () => new Promise(resolve => setTimeout(resolve, 10));
const REQUIRED = ['event', 'denyID', 'callID', 'permissionID', 'sessionID', 'rule', 'action', 'ts'];

async function guard({ lookup, denyLog } = {}) {
  const hooks = {}, records = [];
  const ctx = { location: { directory: P }, tool: { hook: async (name, fn) => { hooks[name] = fn; } }, agent: { list: async () => [] } };
  await installShellGuard(ctx, { fullAutoProjects: PROJECTS, denyLog: denyLog ?? createDenyLogger({ log: r => records.push(r), lookup }) });
  return { run: (sessionID, id, command) => hooks['execute.before']({ tool: 'shell', sessionID, id, agent: 'build', messageID: 'msg_1', input: { command } }), records };
}

test('denyRecord: workrelay shape, denyID = callID, no command text', () => {
  const r = denyRecord({ sessionID: 'ses_c', parentSessionID: 'ses_p', callID: 'call_1', permissionID: null, rule: 'delete', action: 'shell', source: 'shell_guard', ts: 0 });
  for (const key of REQUIRED) assert.ok(key in r, key);
  assert.equal(r.event, 'ask_hard_denied'); assert.equal(r.denyID, 'call_1'); assert.equal(r.callID, 'call_1');
  assert.equal(r.permissionID, null); assert.equal(r.parentSessionID, 'ses_p'); assert.equal(r.ts, '1970-01-01T00:00:00.000Z'); assert.equal(r.at, r.ts);
  assert.equal('parentSessionID' in denyRecord({ sessionID: 's', callID: 'c', ts: 0 }), false, 'root sessions omit parentSessionID');
  assert.equal(denyIDFor({ permissionID: 'per_1' }), 'per_1');
  const a = denyIDFor({ sessionID: 's', source: 'x', rule: 'r', ts: 't' });
  assert.match(a, /^deny_[0-9a-f]{32}$/); assert.equal(a, denyIDFor({ sessionID: 's', source: 'x', rule: 'r', ts: 't' }), 'stable');
});

test('shell guard hard deny writes one record with callID, denyID and the parent session; still throws', async () => {
  let lookups = 0;
  const g = await guard({ lookup: async () => { lookups++; return [{ id: 'ses_child1', parentID: 'ses_root1' }, { id: 'ses_root1', parentID: null }]; } });
  await assert.rejects(g.run('ses_child1', 'call_force', 'git push --force origin main'), /Harness shell guard/);
  await settle();
  assert.equal(g.records.length, 1);
  const [r] = g.records;
  for (const key of REQUIRED) assert.ok(key in r, key);
  assert.equal(r.event, 'ask_hard_denied'); assert.equal(r.denyID, 'call_force'); assert.equal(r.callID, 'call_force');
  assert.equal(r.permissionID, null); assert.equal(r.sessionID, 'ses_child1'); assert.equal(r.parentSessionID, 'ses_root1');
  assert.equal(r.action, 'shell'); assert.equal(r.source, 'shell_guard'); assert.equal(typeof r.rule, 'string'); assert.ok(r.rule);
  assert.ok(!JSON.stringify(r).includes('git push'), 'no command text in the record');
  // A root session gets no parentSessionID; the parent map is cached (one lookup).
  await assert.rejects(g.run('ses_root1', 'call_rm', 'rm -rf /'), /Harness shell guard/);
  await settle();
  assert.equal(g.records.length, 2); assert.equal('parentSessionID' in g.records[1], false); assert.equal(lookups, 1);
});

test('shell guard: allowed commands write nothing; a failing lookup or logger never changes the deny', async () => {
  const g = await guard({ lookup: async () => { throw new Error('db down'); } });
  await g.run('ses_x', 'call_ok', 'ls -la');
  await assert.rejects(g.run('ses_unknown', 'call_d', 'rm -rf /'), /Harness shell guard/);
  await settle();
  assert.equal(g.records.length, 1); assert.equal(g.records[0].denyID, 'call_d'); assert.equal('parentSessionID' in g.records[0], false);
  const broken = await guard({ denyLog: () => { throw new Error('disk full'); } });
  await assert.rejects(broken.run('ses_x', 'call_e', 'rm -rf /'), /Harness shell guard/);
});

test('auto-permission hook deny: denyID = callID, permissionID kept, parent from the session cache', async () => {
  noteSession({ id: 'ses_hook_child', parentID: 'ses_hook_root' });
  const hooks = {}, records = [];
  const ctx = { location: { directory: P }, permission: { hook: async (n, fn) => { hooks[n] = fn; } }, tool: { hook: async (n, fn) => { hooks[n] = fn; } } };
  await installAutoPermission(ctx, { log: () => {}, home: '/home/box', now: () => 5, realpath: p => p, fullAutoProjects: PROJECTS,
    hardDenyLog: createDenyLogger({ log: r => records.push(r), lookup: async () => [] }) });
  hooks['execute.before']({ sessionID: 'ses_hook_child', id: 'call_h', tool: 'read', input: { filePath: '/home/box/.ssh/id_rsa' } });
  const event = { effect: 'ask', sessionID: 'ses_hook_child', source: { id: 'call_h' }, action: 'external_directory', resources: ['/home/box/.ssh/*'] };
  hooks.evaluate(event);
  await settle();
  assert.equal(event.effect, 'deny');
  assert.equal(records.length, 1);
  assert.equal(records[0].denyID, 'call_h'); assert.equal(records[0].callID, 'call_h'); assert.equal(records[0].permissionID, null);
  assert.equal(records[0].parentSessionID, 'ses_hook_root'); assert.equal(records[0].source, 'auto_permission'); assert.equal(records[0].ts, new Date(5).toISOString());
});

test('ask timeout deny records carry denyID, callID and ts', async () => {
  const logs = [];
  const m = createParkMonitor({ now: () => 900_000, askTimeout: 900_000, log: r => logs.push(r), reject: async () => {} });
  m.asked({ id: 'per_t', sessionID: 'ses_t', action: 'bash', since: 0, callID: 'call_t' });
  await m.tick();
  const r = logs.find(l => l.event === 'ask_timeout_denied');
  assert.equal(r.denyID, 'per_t'); assert.equal(r.permissionID, 'per_t'); assert.equal(r.callID, 'call_t'); assert.equal(r.ts, new Date(900_000).toISOString());
});

test('records reach the park log file as one JSON line each, written once per call', async () => {
  const file = path.join(tmp, 'telemetry', 'permission-park.jsonl');
  const g = await guard({ denyLog: createDenyLogger({ log: parkLogger({ file }), lookup: async () => [] }) });
  await assert.rejects(g.run('ses_f', 'call_file', 'rm -rf /'));
  await assert.rejects(g.run('ses_f', 'call_file', 'rm -rf /'));
  await settle();
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].denyID, 'call_file'); assert.equal(lines[0].event, 'ask_hard_denied');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('parentSessionFor: cached, shared lookup, undefined for unknown sessions', async () => {
  let calls = 0;
  const lookup = async () => { calls++; return [{ id: 'ses_pf', parentID: 'ses_pr' }]; };
  const [a, b] = await Promise.all([parentSessionFor('ses_pf', { lookup }), parentSessionFor('ses_pf', { lookup })]);
  assert.equal(a, 'ses_pr'); assert.equal(b, 'ses_pr'); assert.equal(calls, 1);
  assert.equal(await parentSessionFor('ses_nope', { lookup: async () => [] }), undefined);
});

test('0.4.8 Low: parentSessionFor has a per-session negative cache; a new session still triggers a listing', async () => {
  let calls = 0, at = 0;
  const lookup = async () => { calls++; return at > 0 ? [{ id: 'ses_late', parentID: 'ses_root' }] : []; };
  const opts = { lookup, clock: () => at };
  assert.equal(await parentSessionFor('ses_gone', opts), undefined); assert.equal(calls, 1);
  for (let i = 0; i < 5; i++) assert.equal(await parentSessionFor('ses_gone', opts), undefined);
  assert.equal(calls, 1, 'no listing per deny for a missing session');
  at = 1; assert.equal(await parentSessionFor('ses_late', opts), 'ses_root'); assert.equal(calls, 2, 'an unseen session is looked up');
  at = 60_001; await parentSessionFor('ses_gone', opts); assert.equal(calls, 3, 'looked up again after the TTL');
});
