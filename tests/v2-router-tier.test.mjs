// harness-router-high (0.4.18) is the router on another model: every role check treats it as the router.
import './setup-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalHarnessRole, harnessRoleIDs, hideCoordinatorMutationTools } from '../plugins/v2/agent-mode.mjs';
import { ROLE_TIERS } from '../plugins/v2/dispatch-routing.mjs';

test('both router IDs resolve to the router role; look-alikes do not', () => {
  for (const id of ['router', 'harness-router', 'router-high', 'harness-router-high']) assert.equal(canonicalHarnessRole(id), 'router', id);
  for (const id of ['router-higher', 'harness-router-max', 'my-router-high']) assert.equal(canonicalHarnessRole(id), undefined, id);
  assert.deepEqual(harnessRoleIDs('router-high'), ['router', 'harness-router']);
  assert.equal(canonicalHarnessRole('harness-builder-high'), 'builder-high');
});
test('the escalated router sees no mutation tools either', () => {
  const event = { agent: 'harness-router-high', tools: { shell: {}, edit: {}, write: {}, read: {}, task_dispatch: {} } };
  hideCoordinatorMutationTools(event);
  assert.deepEqual(Object.keys(event.tools), ['read', 'task_dispatch']);
});
test('the router tier table matches the configure.py default', () => {
  assert.equal(ROLE_TIERS.router, 'BALANCED');
});
