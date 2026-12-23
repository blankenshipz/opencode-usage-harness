// dec10 item 1 (b1 H1): the masking trigger uses the real context of the last completed step.
import './setup-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { installObservationMasking, contextTokensFromUsage, triggerContext, effectiveTriggerTokens, estimateTokens } from '../plugins/v2/observation-masking.mjs';
import { mergeTokenSavingConfig } from '../plugins/v2/token-saving.mjs';

class Msg { constructor(v) { Object.assign(this, v); } }
function conversation(turns, size) {
  const messages = [new Msg({ role: 'user', content: [{ type: 'text', text: 'task' }] })];
  for (let i = 0; i < turns; i++) {
    messages.push(new Msg({ role: 'assistant', content: [{ type: 'tool-call', id: `c${i}`, name: 'read', input: { path: `f${i}` } }] }));
    messages.push(new Msg({ role: 'tool', content: [{ type: 'tool-result', id: `c${i}`, name: 'read', result: { type: 'text', value: `${i}:`.padEnd(size, 'x') } }] }));
  }
  return messages;
}
const hookCtx = () => { const hooks = {}; return { hooks, session: { hook: async (name, fn) => { (hooks[name] ??= []).push(fn); } } }; };
const defaults = () => mergeTokenSavingConfig({}, {}).observationMasking;
const maskConfig = (over = {}) => () => ({ observationMasking: { ...defaults(), ...over } });
const memoryState = () => { const data = new Map(); return { data, load: async id => new Map(data.get(id) ?? []), save: async (id, m) => { data.set(id, [...m]); } }; };
const noTimer = () => ({ unref() {} });
async function install(over = {}, options = {}) {
  const ctx = hookCtx(), logs = [];
  const stop = await installObservationMasking(ctx, { loadConfig: maskConfig(over), log: r => logs.push(r), saveOriginal: async ({ id }) => `/s/${id}/chunks.jsonl`,
    state: memoryState(), setTimer: noTimer, prune: null, compactionThreshold: () => 120_000, ...options });
  return { ctx, logs, stop };
}

test('dec10 #1: usage tokens = input + cache read + cache write, in V2 and flat shapes', () => {
  assert.equal(contextTokensFromUsage({ input: 10, output: 999, cache: { read: 100_000, write: 2_000 } }), 102_010);
  assert.equal(contextTokensFromUsage({ input: 5, cache_read: 7, cache_write: 1 }), 13);
  assert.equal(contextTokensFromUsage({}), undefined);
  assert.equal(contextTokensFromUsage(null), undefined);
  assert.equal(contextTokensFromUsage({ input: -4, cache: { read: 'x' } }), undefined);
});

test('dec10 #1: config defaults and validation for the calibration factor', () => {
  const d = defaults();
  assert.equal(d.estimateCalibration, 1.7); assert.equal(d.useObservedUsage, true); assert.equal(d.compactionMargin, 0.75);
  assert.equal(mergeTokenSavingConfig({ observationMasking: { estimateCalibration: 2.2 } }, {}).observationMasking.estimateCalibration, 2.2);
  const bad = mergeTokenSavingConfig({ observationMasking: { estimateCalibration: 9 } }, {});
  assert.deepEqual(bad.invalid, ['observationMasking']); assert.equal(bad.observationMasking.estimateCalibration, 1.7);
});

test('dec10 #1: the trigger prefers observed usage, else the calibrated estimate', () => {
  const event = { system: [], messages: conversation(10, 4000) }; // ~10k estimate
  const estimate = estimateTokens(event);
  assert.deepEqual(triggerContext(event, defaults(), 130_000), { tokens: 130_000, basis: 'observed_usage', estimate });
  assert.equal(triggerContext(event, defaults(), undefined).tokens, Math.ceil(estimate * 1.7));
  assert.equal(triggerContext(event, defaults(), undefined).basis, 'calibrated_estimate');
  assert.equal(triggerContext(event, { ...defaults(), useObservedUsage: false }, 130_000).basis, 'calibrated_estimate');
  // An observation smaller than the estimate never lowers the size below what is visible now.
  assert.equal(triggerContext(event, defaults(), 10).tokens, estimate);
});

test('dec10 #1: the effective trigger always sits below the compaction threshold', () => {
  assert.equal(effectiveTriggerTokens(defaults(), 120_000), 80_000);
  assert.equal(effectiveTriggerTokens(defaults(), 60_000), 45_000);
  assert.equal(effectiveTriggerTokens({ ...defaults(), triggerTokens: 200_000 }, 120_000), 90_000);
  assert.equal(effectiveTriggerTokens(defaults(), undefined), 80_000);
});

test('dec10 #1: a session whose estimate is below the trigger masks once the real step usage is above it', async () => {
  // 24 turns x 10k chars = ~60k estimate; real context (as live data shows) is ~1.7x higher.
  const messages = () => conversation(24, 10_000);
  const raw = await install({ estimateCalibration: 1 }); // old behaviour: estimate only
  await raw.ctx.hooks.context[0]({ sessionID: 's1', agent: 'builder', system: [], messages: messages() });
  assert.equal(raw.logs.filter(r => r.event === 'observation_mask_batch').length, 0, 'estimate alone is below 80k');
  raw.stop();

  const { ctx, logs, stop } = await install({ estimateCalibration: 1 });
  stop.observe({ type: 'session.step.ended', data: { sessionID: 's1', assistantMessageID: 'm9', tokens: { input: 3, output: 500, cache: { read: 98_000, write: 4_000 } } } });
  await ctx.hooks.context[0]({ sessionID: 's1', agent: 'builder', system: [], messages: messages() });
  const batch = logs.find(r => r.event === 'observation_mask_batch');
  assert.ok(batch, 'real usage triggers masking');
  assert.equal(batch.tokenBasis, 'observed_usage'); assert.equal(batch.tokensBefore, 102_003);
  assert.ok(batch.estimatedTokens < 80_000); assert.equal(batch.triggerTokens, 80_000);
  stop();
});

test('dec10 #1: without usage, the calibrated estimate triggers before compaction would', async () => {
  const { ctx, logs, stop } = await install();
  await ctx.hooks.context[0]({ sessionID: 's2', agent: 'builder', system: [], messages: conversation(24, 10_000) });
  const batch = logs.find(r => r.event === 'observation_mask_batch');
  assert.ok(batch); assert.equal(batch.tokenBasis, 'calibrated_estimate');
  assert.ok(batch.tokensBefore >= 80_000 && batch.tokensBefore < 120_000, 'fires before the 120k compaction threshold');
  stop();
});

test('dec10 #1: the observation is dropped after compaction and is fed from the event stream', async () => {
  const events = [];
  let push;
  const ctx = hookCtx();
  ctx.event = { subscribe: () => ({ async *[Symbol.asyncIterator]() { while (true) { if (events.length) yield events.shift(); else await new Promise(r => { push = r; }); } } }) };
  const logs = [];
  const stop = await installObservationMasking(ctx, { loadConfig: maskConfig({ estimateCalibration: 1 }), log: r => logs.push(r), saveOriginal: async ({ id }) => `/s/${id}`,
    state: memoryState(), setTimer: noTimer, prune: null, compactionThreshold: () => 120_000 });
  const send = async e => { events.push(e); push?.(); await new Promise(r => setImmediate(r)); };
  await send({ type: 'session.step.ended', data: { sessionID: 's3', tokens: { input: 1, cache: { read: 110_000 } } } });
  await send({ type: 'session.compacted', data: { sessionID: 's3' } });
  await ctx.hooks.context[0]({ sessionID: 's3', agent: 'builder', system: [], messages: conversation(24, 10_000) });
  assert.equal(logs.filter(r => r.event === 'observation_mask_batch').length, 0, 'compaction cleared the stale observation');
  await send({ type: 'session.step.ended', data: { sessionID: 's3', tokens: { input: 1, cache: { read: 110_000 } } } });
  await ctx.hooks.context[0]({ sessionID: 's3', agent: 'builder', system: [], messages: conversation(24, 10_000) });
  assert.equal(logs.filter(r => r.event === 'observation_mask_batch').length, 1);
  stop();
});
